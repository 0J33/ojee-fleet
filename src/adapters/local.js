/**
 * The machine this module is running on.
 *
 * Fleet runs on pavilion, so asking another service on the same host what
 * that host is doing is a round trip to learn something we can read directly.
 * This adapter reads `/proc`, `/sys` and the Docker socket instead — which is
 * also what lets the agent module stop being a monitoring tool and go back to
 * being about the thing it is actually for.
 *
 * Two container details that decide what is readable:
 *
 *   - `/proc/stat`, `/proc/meminfo`, `/proc/uptime` and `/proc/loadavg` inside
 *     a container already describe the HOST, not the container. No mount is
 *     needed for CPU, memory or uptime.
 *   - Filesystems come from our OWN mount table, because bind-mounting `/` is
 *     recursive and every host filesystem therefore appears in it as
 *     `/host/home` and so on. Reading the host's own `/proc/mounts` through
 *     the bind does NOT work: it is a symlink to `/proc/self/mounts`, which
 *     resolves in the reader's namespace and hands back the container's table.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import {
  joinStorage, num, offlineHost, parseOsRelease, pct,
} from '../normalize.js';

const execFileP = promisify(execFile);

/** Where the host's filesystem is visible from in here. '' means "we are it". */
const HOST_ROOT = (process.env.HOST_ROOT ?? (fs.existsSync('/host/etc/os-release') ? '/host' : '')).replace(/\/$/, '');
const DOCKER_SOCK = process.env.DOCKER_SOCK || '/var/run/docker.sock';

/* CPU and network percentages are deltas, so the previous sample has to live
   somewhere. One host per process, so one slot is enough. */
let prev = { cpu: null, net: null, at: 0 };

const read = async (p) => fsp.readFile(p, 'utf8');
const readOr = async (p, fallback = null) => read(p).catch(() => fallback);

/* ── pressure (PSI) ────────────────────────────────────────────────────── */

/**
 * /proc/pressure: the share of the last minute in which some task was stalled waiting on the CPU,
 * memory or I/O. Not namespaced, so inside a container it is the host's. This is what shows a
 * saturated disk that CPU% and load hide: pavilion's HDD held I/O pressure near 90% while the
 * CPU sat 60% idle (2026-11-30). Null on a kernel without PSI.
 */
export function parsePressure(text) {
  const out = {};
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/^(some|full)\s+avg10=([\d.]+)\s+avg60=([\d.]+)\s+avg300=([\d.]+)/);
    if (m) out[m[1]] = { avg10: Number(m[2]), avg60: Number(m[3]), avg300: Number(m[4]) };
  }
  return out.some ? out : null;
}

async function pressure() {
  const [cpu, memory, io] = await Promise.all(['cpu', 'memory', 'io'].map((k) => readOr(`/proc/pressure/${k}`, '')));
  const c = parsePressure(cpu); const m = parsePressure(memory); const i = parsePressure(io);
  if (!c && !m && !i) return null;
  return {
    cpu: c?.some?.avg60 ?? null,
    mem: m?.some?.avg60 ?? null,
    memFull: m?.full?.avg60 ?? null,
    io: i?.some?.avg60 ?? null,
    ioFull: i?.full?.avg60 ?? null,
    io5m: i?.some?.avg300 ?? null,
  };
}

/* ── battery ───────────────────────────────────────────────────────────── */

/**
 * A laptop's battery, from /sys/class/power_supply: charge, what it is doing,
 * the watts going in or out, and health (full charge now against new). Null
 * on a machine with none (pavilion), which is the truth there.
 */
async function battery() {
  const base = `${HOST_ROOT}/sys/class/power_supply`;
  let names = [];
  try { names = await fsp.readdir(base); } catch { return null; }
  for (const n of names.filter((x) => /^BAT/i.test(x)).sort()) {
    const r = (f) => readOr(path.join(base, n, f), null).then((v) => (v == null ? null : v.trim()));
    const [cap, status, power, eFull, eDesign] = await Promise.all(
      ['capacity', 'status', 'power_now', 'energy_full', 'energy_full_design'].map(r),
    );
    const pctNow = num(Number(cap));
    if (pctNow == null) continue;
    const st = String(status || '').toLowerCase();
    return {
      pct: pctNow,
      // "Not charging" is a full battery on AC held by charge limiting: not
      // draining, so not "discharging" either.
      state: st === 'charging' ? 'charging' : st === 'discharging' ? 'discharging' : st === 'full' || st === 'not charging' ? 'plugged in' : st || null,
      watts: power != null && Number(power) > 0 ? Math.round(Number(power) / 1e5) / 10 : null,
      health: eFull && eDesign && Number(eDesign) > 0 ? Math.round((Number(eFull) / Number(eDesign)) * 1000) / 10 : null,
    };
  }
  return null;
}

/* ── lid ───────────────────────────────────────────────────────────────── */

/**
 * A laptop's lid, from ACPI: 'open', 'closed' or null (no lid, or not
 * exposed). /proc/acpi is not namespaced, so a container reads the host's.
 * Informational only — pavilion runs with its lid shut on purpose.
 */
async function lid() {
  for (const root of [...new Set([`${HOST_ROOT}/proc`, '/proc'])]) {
    const base = `${root}/acpi/button/lid`;
    let names = [];
    try { names = await fsp.readdir(base); } catch { continue; }
    for (const n of names.sort()) {
      const m = /state:\s*(open|closed)/i.exec((await readOr(path.join(base, n, 'state'), '')) || '');
      if (m) return m[1].toLowerCase();
    }
  }
  return null;
}

/* ── cpu ───────────────────────────────────────────────────────────────── */

function parseCpuLine(text) {
  const line = (text || '').split('\n').find((l) => l.startsWith('cpu '));
  if (!line) return null;
  const n = line.trim().split(/\s+/).slice(1).map(Number);
  const idle = (n[3] || 0) + (n[4] || 0);          // idle + iowait
  const total = n.reduce((a, b) => a + (b || 0), 0);
  return { idle, total };
}

/* ── memory ────────────────────────────────────────────────────────────── */

function parseMeminfo(text) {
  const kv = {};
  for (const line of (text || '').split('\n')) {
    const m = line.match(/^(\w+):\s+(\d+)/);
    if (m) kv[m[1]] = Number(m[2]) * 1024;
  }
  if (!kv.MemTotal) return { mem: null, swap: null };
  // MemAvailable is the kernel's own answer to "how much can a new process
  // have" — it accounts for reclaimable cache, which MemFree does not, and
  // getting this wrong is why so many dashboards claim a healthy box is at 95%.
  const available = kv.MemAvailable ?? (kv.MemFree + (kv.Buffers || 0) + (kv.Cached || 0));
  const used = kv.MemTotal - available;
  return {
    mem: { used, total: kv.MemTotal, pct: pct(used, kv.MemTotal) },
    swap: kv.SwapTotal
      ? { used: kv.SwapTotal - (kv.SwapFree || 0), total: kv.SwapTotal }
      : null,
  };
}

/* ── filesystems ───────────────────────────────────────────────────────── */

const SKIP_FS = new Set([
  'proc', 'sysfs', 'devtmpfs', 'devpts', 'tmpfs', 'securityfs', 'cgroup',
  'cgroup2', 'pstore', 'bpf', 'autofs', 'mqueue', 'hugetlbfs', 'debugfs',
  'tracefs', 'fusectl', 'configfs', 'ramfs', 'binfmt_misc', 'squashfs',
  'nsfs', 'overlay', 'efivarfs', 'rpc_pipefs',
]);

/**
 * The host's filesystems, read from THIS process's mount table.
 *
 * Not from `${HOST_ROOT}/proc/mounts`, which looks like the obvious source and
 * is not one: `/proc/mounts` is a symlink to `/proc/self/mounts`, so it
 * resolves in the reader's own mount namespace no matter whose procfs it is
 * bound from. Reading the host's /proc through a bind mount returns the
 * container's mount table.
 *
 * Bind-mounting `/` is recursive, though, so every real filesystem on the host
 * turns up in our OWN table as `/host/home`, `/host/boot/efi` and so on. That
 * is the list, and it needs no extra mount to get at. With HOST_ROOT unset —
 * running on the machine itself — the same code reads the same table with no
 * prefix to strip.
 */
async function filesystems() {
  const text = await readOr('/proc/mounts', '');
  const seen = new Map();
  for (const line of text.split('\n')) {
    const [device, mountRaw, fstype] = line.split(' ');
    if (!mountRaw || SKIP_FS.has(fstype)) continue;
    if (!device?.startsWith('/dev/') && !fstype?.startsWith('fuse')) continue;
    // Mount points are octal-escaped in /proc/mounts (a space is \040).
    const full = mountRaw.replace(/\\(\d{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));
    // Inside a container only what is under HOST_ROOT describes the host; the
    // rest is the container's own plumbing and its bind-mounted config.
    if (HOST_ROOT && !(full === HOST_ROOT || full.startsWith(`${HOST_ROOT}/`))) continue;
    const mount = HOST_ROOT ? (full.slice(HOST_ROOT.length) || '/') : full;
    if (mount.startsWith('/snap') || mount.startsWith('/var/snap')) continue;
    if (mount.startsWith('/var/lib/docker') || mount.startsWith('/var/lib/containerd')) continue;
    // One device, many mount points: keep the shortest path, which is the one
    // a person would name. Same reasoning as the teg adapter.
    const key = device;
    if (!seen.has(key) || mount.length < seen.get(key).mount.length) {
      seen.set(key, { device, mount, full, fstype });
    }
  }

  const out = [];
  for (const entry of seen.values()) {
    try {
      const s = fs.statfsSync(entry.full);
      const total = s.blocks * s.bsize;
      if (!total) continue;
      const free = s.bavail * s.bsize;
      // Used is what is allocated (blocks - bfree), not total - available:
      // the root-reserved 5% is neither used nor available to you, and
      // counting it as used made an empty disk read 5% full.
      const used = total - s.bfree * s.bsize;
      out.push({
        label: entry.mount,
        mount: entry.mount,
        device: entry.device,
        fstype: entry.fstype,
        // A share from another machine. Not `fuseblk`: that is ntfs-3g on a
        // disk in this machine (the laptop's SSD), which is as local as ext4.
        remote: NETWORK_FS.test(entry.fstype || ''),
        used,
        total,
        free,
        pct: pct(used, total),
      });
    } catch { /* a mount we cannot stat is a mount we do not report */ }
  }
  return out.sort((a, b) => b.total - a.total);
}

/** Filesystems that live on another machine. */
const NETWORK_FS = /^(fuse\.(sshfs|rclone|s3fs|gcsfuse|davfs2?)|nfs4?|cifs|smb3?|9p|ceph|glusterfs)$/;

/* ── physical disks ────────────────────────────────────────────────────── */

/**
 * Whole disks from /sys/block, with make and model. sysfs is not namespaced
 * for block devices, so the container's own /sys already lists the host's
 * disks; the bind under HOST_ROOT is tried first anyway.
 */
async function physicalDisks() {
  for (const base of [`${HOST_ROOT}/sys/block`, '/sys/block']) {
    let names;
    try { names = await fsp.readdir(base); } catch { continue; }
    const out = [];
    for (const name of names) {
      if (/^(loop|ram|zram|dm-|md|sr|fd|nbd)/.test(name)) continue;
      const size = Number(await readOr(`${base}/${name}/size`, '0')) * 512;
      if (!size) continue;
      const model = ((await readOr(`${base}/${name}/device/model`, ''))
        || (await readOr(`${base}/${name}/device/name`, '')) || '').trim() || null;
      const rot = (await readOr(`${base}/${name}/queue/rotational`, ''))?.trim();
      out.push({
        device: name, model, size, tempC: null,
        kind: rot === '1' ? 'HDD' : rot === '0' ? 'SSD' : null,
      });
    }
    return out.sort((a, b) => a.device.localeCompare(b.device));
  }
  return [];
}

/* ── temperature ───────────────────────────────────────────────────────── */

async function cpuTemp() {
  const base = `${HOST_ROOT}/sys/class/hwmon`;
  let dirs = [];
  try { dirs = await fsp.readdir(base); } catch { return null; }
  let best = null;
  for (const d of dirs) {
    const name = (await readOr(`${base}/${d}/name`, ''))?.trim();
    if (!name) continue;
    // coretemp/k10temp are the package sensors; acpitz is the case, which on
    // a laptop reads 20 degrees below the die and would hide a hot CPU.
    const rank = name === 'coretemp' || name === 'k10temp' ? 0
      : name.includes('cpu') ? 1 : name === 'acpitz' ? 3 : 2;
    let files = [];
    try { files = await fsp.readdir(`${base}/${d}`); } catch { continue; }
    for (const f of files.filter((x) => /^temp\d+_input$/.test(x))) {
      const raw = Number(await readOr(`${base}/${d}/${f}`, ''));
      if (!Number.isFinite(raw) || raw <= 0) continue;
      const c = raw > 1000 ? raw / 1000 : raw;
      if (c < 5 || c > 150) continue;
      if (!best || rank < best.rank || (rank === best.rank && c > best.c)) best = { rank, c };
    }
  }
  return best?.c ?? null;
}

/* ── gpu ───────────────────────────────────────────────────────────────── */

async function gpu() {
  try {
    const { stdout } = await execFileP('nvidia-smi', [
      '--query-gpu=name,utilization.gpu,temperature.gpu,memory.used,memory.total,power.draw',
      '--format=csv,noheader,nounits',
    ], { timeout: 4000 });
    const [name, util, temp, used, total, watts] = stdout.trim().split('\n')[0].split(',').map((x) => x.trim());
    if (!name) return null;
    return {
      model: name,
      pct: num(util),
      tempC: num(temp),
      vramUsed: Number.isFinite(Number(used)) ? Number(used) * 1024 * 1024 : null,
      vramTotal: Number.isFinite(Number(total)) ? Number(total) * 1024 * 1024 : null,
      watts: num(watts),
    };
  } catch {
    return null;                                  // no card, or no driver in here
  }
}

/* ── docker ────────────────────────────────────────────────────────────── */

/** A minimal Docker API call over the unix socket — no client library. */
function docker(pathname, { method = 'GET', timeout = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: DOCKER_SOCK, path: pathname, method, timeout }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        if (res.statusCode >= 400) return reject(new Error(`docker ${res.statusCode}: ${body.slice(0, 200)}`));
        try { return resolve(body ? JSON.parse(body) : null); } catch { return resolve(null); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('docker socket timed out')));
    req.on('error', reject);
    req.end();
  });
}

/**
 * Containers that are SERVICES, which is not the same as every container the
 * daemon knows about.
 *
 * Three kinds of container are not services and were all being reported as
 * stopped ones:
 *
 *   - `8f3a91bc2d04_thing` — Docker renames a container it is replacing and
 *     leaves it behind until the new one is up. Redeploying this module
 *     therefore produced an alert about this module, in state `Created`,
 *     under a name nobody has ever typed.
 *   - `Created` but never started — the same recreate, caught mid-flight.
 *   - a one-shot job that ran and exited, which is a job that finished.
 *
 * What remains is: it is running, or it is stopped and its restart policy says
 * it should not be. That last check costs one inspect per NON-running
 * container, which is normally zero.
 */
const RENAMED = /^[0-9a-f]{8,}_/;          // docker's replace-in-progress prefix
const KEEP_RUNNING = new Set(['always', 'unless-stopped']);

async function containers() {
  try {
    const list = await docker('/v1.43/containers/json?all=1');
    const out = [];
    for (const c of list || []) {
      const name = (c.Names?.[0] || c.Id || '').replace(/^\//, '');
      if (!name || RENAMED.test(name)) continue;
      if (c.Labels?.['com.docker.compose.oneoff'] === 'True') continue;
      if (c.State === 'created') continue;

      const running = c.State === 'running';
      if (!running) {
        // `restarting` is a container trying, not a container that gave up.
        if (c.State === 'restarting') {
          out.push({
            id: name, name, ok: true, detail: c.Status || 'restarting',
            kind: 'container', image: c.Image || null, critical: false,
          });
          continue;
        }
        let policy = '';
        try {
          const info = await docker(`/v1.43/containers/${encodeURIComponent(c.Id)}/json`);
          policy = info?.HostConfig?.RestartPolicy?.Name || '';
        } catch { policy = ''; }
        // Exited with no policy to bring it back: that is a job, not a service.
        if (!KEEP_RUNNING.has(policy)) continue;
      }
      out.push({
        id: name,
        name,
        ok: running,
        detail: c.Status || null,
        kind: 'container',
        image: c.Image || null,
        critical: false,
      });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

/* ── network ───────────────────────────────────────────────────────────── */

function parseNetDev(text) {
  let rx = 0; let tx = 0;
  for (const line of (text || '').split('\n').slice(2)) {
    const [ifaceRaw, rest] = line.split(':');
    if (!rest) continue;
    const iface = ifaceRaw.trim();
    // Loopback would double every byte the host sends to itself, and docker
    // bridges would count container traffic twice.
    if (iface === 'lo' || /^(docker|br-|veth)/.test(iface)) continue;
    const n = rest.trim().split(/\s+/).map(Number);
    rx += n[0] || 0;
    tx += n[8] || 0;
  }
  return { rx, tx };
}

/* ── probe ─────────────────────────────────────────────────────────────── */

/* ── fans, package power, zram, top processes ──────────────────────────── */

/** Every fan hwmon reports, in rpm. Null when none does (the LOQ's own fans
    vanish whenever its platform driver cannot bind; that is the truth then). */
async function fans() {
  const base = `${HOST_ROOT}/sys/class/hwmon`;
  let dirs = [];
  try { dirs = await fsp.readdir(base); } catch { return null; }
  const out = [];
  for (const d of dirs) {
    let files = [];
    try { files = await fsp.readdir(`${base}/${d}`); } catch { continue; }
    for (const f of files.filter((x) => /^fan\d+_input$/.test(x)).sort()) {
      const rpm = Number(await readOr(`${base}/${d}/${f}`, ''));
      if (Number.isFinite(rpm) && rpm >= 0 && rpm < 30000) out.push(rpm);
    }
  }
  return out.length ? out : null;
}

/** CPU package watts from RAPL: a cumulative energy counter, so a delta. */
let raplPrev = null;
async function cpuWatts(now) {
  const raw = Number(await readOr(`${HOST_ROOT}/sys/class/powercap/intel-rapl:0/energy_uj`, ''));
  if (!Number.isFinite(raw)) return null;
  const was = raplPrev;
  raplPrev = { uj: raw, at: now };
  if (!was || now <= was.at || raw < was.uj) return null;       // first sample, or the counter wrapped
  return Math.round(((raw - was.uj) / 1e6 / ((now - was.at) / 1000)) * 10) / 10;
}

/** /proc/swaps split into zram (compressed RAM) and real swap on disk. */
function parseSwaps(text) {
  let zram = null;
  for (const line of String(text || '').split('\n').slice(1)) {
    const [name, , size, used] = line.trim().split(/\s+/);
    if (!name || !/zram/.test(name)) continue;
    zram = zram || { used: 0, total: 0 };
    zram.used += Number(used) * 1024;
    zram.total += Number(size) * 1024;
  }
  return zram;
}

/**
 * What a person would call a process. /proc/<pid>/comm is the kernel's name,
 * cut to 15 characters and often the runtime rather than the program
 * (wine64-preloader, electron, node, python3), so the command line decides:
 *   a Windows .exe under wine/Proton  -> the Steam/Heroic game folder, or the .exe's name
 *   an Electron app                   -> the folder it is installed in
 *   node/python running a script      -> the script (or its folder, for index.js/main.py)
 * then a few well-known names get their usual spelling. Kernel threads
 * (no command line) are "kernel".
 */
const PRETTY = {
  chrome: 'Chrome', chromium: 'Chromium', 'google-chrome': 'Chrome', firefox: 'Firefox', 'isolated web co': 'Firefox', 'web content': 'Firefox',
  code: 'VS Code', discord: 'Discord', spotify: 'Spotify', steam: 'Steam', steamwebhelper: 'Steam', slack: 'Slack',
  'gnome-shell': 'GNOME Shell', xorg: 'Xorg', claude: 'Claude Code', dockerd: 'Docker', containerd: 'containerd',
  pipewire: 'PipeWire', 'pipewire-pulse': 'PipeWire', wireplumber: 'WirePlumber', networkmanager: 'NetworkManager',
  'nvidia-powerd': 'nvidia-powerd', obs: 'OBS', heroic: 'Heroic', gamescope: 'gamescope',
  wineserver: 'Wine', 'wine64-preloader': 'Wine', 'wine-preloader': 'Wine', 'mongod-x64-zori': 'MongoDB', 'mongod-x64-zorin': 'MongoDB', mongod: 'MongoDB',
};
const WINE_HOUSEKEEPING = /^(explorer|services|winedevice|plugplay|svchost|rpcss|conhost|start|wineboot|tabtip|steam|steamwebhelper|services64|rundll32)$/i;
const RUNTIMES = /^(node|nodejs|bun|deno|python[\d.]*|ruby|perl|java|bash|sh)$/;
const GENERIC_SCRIPT = /^(index|main|server|app|cli|__main__|run)\.(m?js|cjs|ts|py)$/i;

const base = (p) => String(p || '').split(/[\\/]/).filter(Boolean).pop() || '';

export function processLabel(comm, argv = []) {
  if (!argv.length || !argv[0]) return 'kernel';
  const exe = argv.find((a) => /\.exe$/i.test(a));
  if (exe) {
    const unix = exe.replace(/\\/g, '/');
    const game = unix.match(/steamapps\/common\/([^/]+)\//i) || unix.match(/\/Games\/Heroic\/([^/]+)\//i);
    if (game) return game[1];
    const name = base(unix).replace(/\.exe$/i, '');
    return WINE_HOUSEKEEPING.test(name) ? 'Wine' : name;
  }
  const a0 = argv[0];
  const electron = a0.match(/([^/]+)\/([^/]+)\/node_modules\/electron\//);
  if (electron) return /^(desktop|app|electron|client|ui|shell)$/i.test(electron[2]) ? electron[1] : electron[2];
  let name = base(a0.split(' ')[0]);
  // comm is cut at 15; the command line's own name is whole.
  if (!name || (comm && comm.length < 15 && !name.toLowerCase().startsWith(comm.toLowerCase()))) name = comm || name;
  if (RUNTIMES.test(name)) {
    const script = argv.slice(1).find((x) => x && !x.startsWith('-') && /[/.]/.test(x));
    if (script) {
      const parts = script.split('/').filter(Boolean);
      const file = parts.pop();
      const dir = parts.filter((x) => !/^(src|dist|bin|lib|build)$/.test(x)).pop();
      return GENERIC_SCRIPT.test(file) && dir && dir !== 'app' ? dir : file;
    }
  }
  return PRETTY[name.toLowerCase()] || name;
}

/**
 * The top processes by CPU right now: a delta of utime+stime per pid between
 * two samples, like top. `ps`'s %CPU is a lifetime average and would put a
 * browser started a week ago above the game that is pinning the CPU now.
 * Percentages are of the whole machine (all cores = 100), summed over every
 * process with the same label (a browser's or a game's many processes).
 */
let procPrev = null;
async function topProcesses(now, cores) {
  const root = fs.existsSync(`${HOST_ROOT}/proc/1/stat`) ? `${HOST_ROOT}/proc` : '/proc';
  let pids = [];
  try { pids = (await fsp.readdir(root)).filter((x) => /^\d+$/.test(x)); } catch { return null; }
  const ticks = new Map();
  const names = new Map();
  await Promise.all(pids.map(async (pid) => {
    const st = await readOr(`${root}/${pid}/stat`, null);
    if (!st) return;
    const close = st.lastIndexOf(')');
    const name = st.slice(st.indexOf('(') + 1, close);
    const f = st.slice(close + 2).split(' ');
    ticks.set(pid, Number(f[11]) + Number(f[12]));
    names.set(pid, name);
  }));
  const was = procPrev;
  procPrev = { ticks, at: now };
  if (!was || now <= was.at) return null;
  const secs = (now - was.at) / 1000;
  const busy = [];
  for (const [pid, t] of ticks) {
    const before = was.ticks.get(pid);
    if (before == null || t < before) continue;
    const pctAll = ((t - before) / 100 / secs) * 100 / (cores || 1);
    if (pctAll > 0) busy.push([pid, pctAll]);
  }
  const byName = new Map();
  await Promise.all(busy.map(async ([pid, pct]) => {
    const raw = await readOr(`${root}/${pid}/cmdline`, '');
    const argv = String(raw || '').split('\0').filter((x, i, all) => x || i < all.length - 1);
    const label = processLabel(names.get(pid), argv);
    byName.set(label, (byName.get(label) || 0) + pct);
  }));
  return [...byName].filter(([, p]) => p >= 0.05).sort((a, b) => b[1] - a[1]).slice(0, 5)
    .map(([name, p]) => ({ name, cpu: Math.round(Math.min(100, p) * 10) / 10 }));
}

export async function probe(host) {
  try {
    const [stat, meminfo, uptimeRaw, loadRaw, netRaw, fsList, tempC, g, svcs, drives, bat] = await Promise.all([
      readOr(`${HOST_ROOT}/proc/stat`, '') ?? readOr('/proc/stat', ''),
      readOr('/proc/meminfo', ''),
      readOr('/proc/uptime', ''),
      readOr('/proc/loadavg', ''),
      readOr('/proc/net/dev', ''),
      filesystems(),
      cpuTemp(),
      gpu(),
      containers(),
      physicalDisks(),
      battery(),
    ]);
    const [fanList, swapsRaw, lidState, psi] = await Promise.all([fans(), readOr('/proc/swaps', ''), lid(), pressure()]);
    const storage = joinStorage(fsList, drives);

    const now = Date.now();
    const cpuNow = parseCpuLine(stat);
    let cpuPct = null;
    if (cpuNow && prev.cpu) {
      const dTotal = cpuNow.total - prev.cpu.total;
      const dIdle = cpuNow.idle - prev.cpu.idle;
      if (dTotal > 0) cpuPct = Math.max(0, Math.min(100, ((dTotal - dIdle) / dTotal) * 100));
    }

    const netNow = parseNetDev(netRaw);
    let net = null;
    if (prev.net && now > prev.at) {
      const dt = (now - prev.at) / 1000;
      net = {
        rx: Math.max(0, (netNow.rx - prev.net.rx) / dt),
        tx: Math.max(0, (netNow.tx - prev.net.tx) / dt),
      };
    }
    prev = { cpu: cpuNow, net: netNow, at: now };

    const { mem, swap } = parseMeminfo(meminfo);
    const load = (loadRaw || '').trim().split(/\s+/).slice(0, 3).map(Number);
    const cores = (stat || '').split('\n').filter((l) => /^cpu\d+ /.test(l)).length || null;
    const watts = await cpuWatts(now);
    const top = await topProcesses(now, cores).catch(() => null);
    const zram = parseSwaps(swapsRaw);
    const model = ((await readOr('/proc/cpuinfo', '')) || '')
      .split('\n').find((l) => l.startsWith('model name'))?.split(':')[1]?.trim() || null;
    const osRelease = await readOr(`${HOST_ROOT}/etc/os-release`, '');
    const osName = parseOsRelease(osRelease)
      || parseOsRelease(await readOr(`${HOST_ROOT}/usr/lib/os-release`, ''));

    return {
      id: host.id,
      name: host.name || host.id,
      role: host.role || '',
      kind: host.kind,
      online: true,
      error: null,
      at: now,
      os: osName,
      uptime: num(Number((uptimeRaw || '').split(' ')[0])),
      cpu: {
        model,
        // The first sample after a start has no previous one to diff against,
        // so there is no percentage yet. Null, not zero: "we do not know" and
        // "the machine is idle" are different claims.
        pct: cpuPct,
        cores,
        tempC,
        load: load.length === 3 && load.every(Number.isFinite) ? load : null,
        watts,
      },
      mem,
      swap,
      zram,
      pressure: psi,
      fans: fanList,
      top,
      gpu: g,
      net,
      battery: bat ? { pct: bat.pct, state: bat.state, watts: bat.watts, health: bat.health } : null,
      lid: lidState,
      disks: storage.disks,
      drives: storage.drives,
      services: svcs,
      alerts: [],
      links: host.links || [],
      capabilities: { logs: false, services: true, actions: true, local: true },
    };
  } catch (e) {
    return offlineHost(host, e.message || String(e));
  }
}

/** Restart a container by name — the only action this adapter performs. */
export async function action(name) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(name)) throw new Error('bad container name');
  await docker(`/v1.43/containers/${encodeURIComponent(name)}/restart`, { method: 'POST', timeout: 30_000 });
  return { ok: true, restarted: name };
}

export { parseSwaps };
export const describe = () => 'this machine (/proc, /sys, docker.sock)';
export { HOST_ROOT };
