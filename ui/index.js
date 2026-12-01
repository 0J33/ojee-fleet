/* ============================================================
   ojee-fleet — Machines.

   One page: a card per machine with the numbers that matter
   (CPU, temperature on the host's own scale, memory, disk, GPU),
   a two-hour line under each that survives a restart, the ways
   in (Screen / Shell / Files, from ojee-remote), and for the
   laptop that boots two systems, the switch between them. Below,
   services grouped by machine and folded away while healthy.

   Screen, Shell and Files open ojee-remote's own session pages
   in place: its gateway still does the streaming, ssh and sftp,
   so nothing about how those work changed — only where you find
   them.
   ============================================================ */

let ctx = null;
let root = null;
let ui = null;              // ojee-ui3.js helpers
let stopSession = null;     // teardown of an open Screen / Shell / Files
let remoteBase = null;      // where ojee-remote is mounted, if it is
let tickTimer = null;

const S = {
  data: null,
  error: null,
  live: false,
  confirm: null,            // host id with an armed "reboot to other OS"
  rebooting: {},            // host id -> { to, until }
  restarting: {},
  gameBusy: {},             // `${host}:${game}:${action}` -> 'armed' | 'busy'
  gamePack: {},             // host -> pack chosen in the Minecraft switch list           // `${host}:${svc}` -> 'armed' | 'busy'
  open: {},                 // host id -> services expanded by hand
  win: (() => { try { return localStorage.getItem('fl-win') === '24h' ? '24h' : '2h'; } catch { return '2h'; } })(), // chart window: '2h' | '24h'
  long: {},                 // host id -> { at, points } for 24h
  focus: null,              // view to scroll to after the next render
  det: {},                  // host id -> details open
  procs: {},                // host id -> { q, rows, busy }
  logs: {},                 // host id -> { unit, text, busy }
};

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ic = (n, c = 's') => `<svg class="i ${c}" aria-hidden="true"><use href="#${n}"/></svg>`;
const col = (s) => (s === 'err' ? 'var(--err)' : s === 'warn' ? 'var(--warn)' : s === 'ok' ? 'var(--ok)' : 'var(--fg-3)');
const fin = Number.isFinite;
const rnd = (v) => (fin(v) ? Math.round(v) : null);

const gb = (b) => b / 1024 ** 3;
function size(b, total) {
  // One unit for the pair, chosen by the total: "1.31/1.82 TB", "9.1/16 GB".
  if (!fin(b)) return { v: '—', u: '' };
  const ref = fin(total) ? total : b;
  const tb = ref >= 1024 ** 4;
  const k = tb ? 1024 ** 4 : 1024 ** 3;
  const f = (x) => { const v = x / k; return v >= 100 ? String(Math.round(v)) : v >= 10 ? v.toFixed(tb ? 2 : 0) : v.toFixed(tb ? 2 : 1); };
  return { v: f(b), u: fin(total) ? `/${f(total)} ${tb ? 'TB' : 'GB'}` : (tb ? ' TB' : ' GB') };
}
const fmtUp = (s) => {
  if (!fin(s) || s <= 0) return null;
  const d = Math.floor(s / 86400); const h = Math.floor((s % 86400) / 3600); const m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
};
const ago = (t) => {
  if (!fin(t)) return 'never';
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
};
const clock = (t) => new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

const mv = (v, u, s, cls = '') => `<div class="mv${cls ? ` ${cls}` : ''}"${s ? ` style="--c:${col(s)}"` : ''}>${esc(v)}${u ? `<span class="u">${esc(u)}</span>` : ''}</div>`;
const tag = (t, s) => `<span class="tag${s ? ` ${s}` : ''}">${esc(t)}</span>`;
const bar = (p, s) => {
  const v = Math.max(0, Math.min(100, Number(p) || 0));
  const c = s || (v >= 90 ? 'err' : v >= 80 ? 'warn' : null);
  return `<div class="bar"${c ? ` style="--c:${col(c)}"` : ''}><i style="width:${v}%"></i></div>`;
};
const pctState = (p) => (p >= 90 ? 'err' : p >= 80 ? 'warn' : null);

/* ── what a host looks like ───────────────────────────────────────────── */

const ICON = { Laptop: 'i-laptop', Server: 'i-server', VPS: 'i-cloud' };
const hostIcon = (h) => h.icon || ICON[h.tag] || (h.battery ? 'i-laptop' : 'i-server');

/** One decimal under 10 %, whole numbers above; "<0.1%" rather than "0%". */
const pct1 = (v) => (!fin(v) ? '—' : v < 0.1 ? '<0.1%' : v < 10 ? `${v.toFixed(1)}%` : `${Math.round(v)}%`);

/** The three busiest programs, by name (an older host may still send "Overwatch.exe" or a 15-character kernel name). */
function topProcs(h) {
  const seen = new Map();
  for (const p of h.top || []) {
    if (!p?.name || !fin(p.cpu)) continue;
    const name = String(p.name).replace(/\.exe$/i, '');
    seen.set(name, (seen.get(name) || 0) + p.cpu);
  }
  return [...seen].map(([name, cpu]) => ({ name, cpu: Math.min(100, cpu) })).sort((a, b) => b.cpu - a.cpu).slice(0, 3);
}

function hostState(h) {
  if (h.away) return null;
  if (!h.online) return h.pending ? 'warn' : 'err';
  if (h.status === 'ok' && (h.tempState === 'err' || h.tempState === 'warn')) return 'warn';
  return h.status === 'err' ? 'err' : h.status === 'warn' ? 'warn' : h.status === 'ok' ? 'ok' : null;
}

/**
 * The points to draw for a field, laid on a time axis: the 2 h window in
 * one-minute slots, the 24 h one in five-minute slots (average; the peak for
 * temperature). A slot with no reading is a gap, so a window that is only
 * partly recorded (history younger than the window, a laptop that slept)
 * shows as a short line on the right instead of being stretched across.
 */
const WIN = { '2h': { ms: 2 * 3600_000, step: 60_000 }, '24h': { ms: 24 * 3600_000, step: 300_000 } };
function points(h, field) {
  const w = WIN[S.win] || WIN['2h'];
  let ts; let vs;
  if (S.win === '24h' && S.long[h.id]) {
    const p = S.long[h.id].points;
    ts = p.map((x) => x.t);
    vs = p.map((x) => (field === 'temp' ? (x.tempMax ?? x.temp) : x[field]));
  } else {
    ts = h.series?.t || [];
    vs = h.series?.[field] || [];
  }
  const n = Math.round(w.ms / w.step);
  const end = Math.floor((S.data?.at || Date.now()) / w.step) * w.step;
  const from = end - (n - 1) * w.step;
  const out = new Array(n).fill(null);
  const cnt = new Array(n).fill(0);
  for (let i = 0; i < ts.length; i += 1) {
    const v = vs[i];
    if (!fin(v) || !fin(ts[i])) continue;
    const k = Math.floor((ts[i] - from) / w.step);
    if (k < 0 || k >= n) continue;
    if (field === 'temp') out[k] = Math.max(out[k] ?? -Infinity, v);
    else out[k] = (out[k] ?? 0) + v;
    cnt[k] += 1;
  }
  if (field !== 'temp') for (let k = 0; k < n; k += 1) if (cnt[k]) out[k] /= cnt[k];
  return out;
}

function sparkFor(h, field, opts) {
  const pts = points(h, field);
  return ui.spark(pts, { height: 28, ...opts });
}

function heatNote(h) {
  const a = (h.alerts || []).find((x) => x.kind === 'cpu-temp-critical') || (h.alerts || []).find((x) => x.kind === 'cpu-temp');
  if (a?.heldMin) return `Above ${a.kind === 'cpu-temp-critical' ? h.limits.cpuCritC : h.limits.cpuTempC} °C for ${a.heldMin} min`;
  const pend = (h.pendingAlerts || []).find((x) => x.kind === 'cpu-temp' || x.kind === 'cpu-temp-critical');
  if (pend) return `Over ${h.limits.cpuTempC} °C · alert if it holds`;
  return h.tempState === 'warn' ? 'Warm' : h.tempState === 'err' ? 'Hot' : 'Normal';
}

/* The collapsed card's storage tile: the machine's whole local storage, not one
   disk. Each device is counted once (bind mounts and a second mount of the
   same device would otherwise add up twice); network mounts are named apart.
   The colour and the warning still follow the fullest disk, since a full
   /home is a problem even when the total has room. */
function storage(h) {
  const seen = new Set();
  const local = [];
  const all = (h.disks || []).filter((x) => fin(x.total) && !x.remote);
  const mounts = all.map((x) => x.mount).filter(Boolean);
  const under = (m) => mounts.some((p) => p !== m && (p === '/' ? m.startsWith('/') : m.startsWith(`${p}/`)));
  for (const x of all) {
    const m = x.mount || '';
    if (m.startsWith('/boot')) continue;                 // a small partition of the system disk
    // An encrypted or loop volume mounted inside another disk is a file on that disk
    // (rep's vaults): already counted there. LVM-style top-level mounts are kept.
    if (/^\/dev\/(mapper|loop)/.test(x.device || '') && under(m) && !/^\/(home|var|srv|opt|data)$/.test(m)) continue;
    const k = x.device || x.label || m;
    if (seen.has(k)) continue;
    seen.add(k);
    local.push(x);
  }
  if (!local.length) return null;
  // Disks, not filesystems: sda1 + sda2 are one disk, nvme0n1p2 is nvme0n1.
  const drives = new Set(local.map((x) => (x.device || x.mount).replace(/^\/dev\//, '').replace(/(nvme\d+n\d+|mmcblk\d+)p\d+$/, '$1').replace(/^(sd[a-z]+|vd[a-z]+|hd[a-z]+)\d+$/, '$1')));
  const used = local.reduce((a, x) => a + (fin(x.used) ? x.used : 0), 0);
  const total = local.reduce((a, x) => a + x.total, 0);
  const free = local.reduce((a, x) => a + (fin(x.free) ? x.free : Math.max(0, x.total - (x.used || 0))), 0);
  const pctOf = (x) => (fin(x.pct) ? x.pct : fin(x.used) ? (x.used / x.total) * 100 : 0);
  const worst = local.slice().sort((a, b) => pctOf(b) - pctOf(a))[0];
  const network = (h.disks || []).filter((x) => x.remote && fin(x.total));
  return { local, drives: drives.size, used, total, free, pct: total ? (used / total) * 100 : 0, worst, worstPct: pctOf(worst), network };
}

function cells(h) {
  const L = h.limits || {};
  const cpu = h.cpu || {};
  const cores = cpu.cores ? `${cpu.cores} cores` : null;
  const load = Array.isArray(cpu.load) ? `load ${cpu.load[0].toFixed(2)}` : null;

  const mem = h.mem || {};
  const m = size(mem.used, mem.total);
  const swapUsed = h.swap?.used;
  const zram = h.zram;
  const memNote = [
    fin(swapUsed) && h.swap?.total ? (swapUsed < 64 * 1024 ** 2 ? 'Swap idle' : `Swap ${gb(swapUsed) >= 10 ? Math.round(gb(swapUsed)) : gb(swapUsed).toFixed(1)} GB`) : null,
    zram?.total ? `zram ${Math.round((zram.used / zram.total) * 100)}%` : null,
  ].filter(Boolean).join(' · ');

  const st = storage(h);
  const ds = st ? size(st.used, st.total) : null;
  const tbgb = (b) => (b >= 1024 ** 4 ? `${(b / 1024 ** 4).toFixed(2)} TB` : `${Math.round(gb(b))} GB`);
  const one = st && st.local.length === 1 ? st.local[0] : null;
  const worstName = st && st.worst ? (st.worst.mount && st.worst.mount !== '/' ? st.worst.mount.split('/').filter(Boolean).pop() : 'system') : null;
  const diskWarn = L.diskPct || 90;
  const diskCrit = L.diskCritPct || 96;
  const diskState = st ? (st.worstPct >= diskCrit ? 'err' : st.worstPct >= diskWarn ? 'warn' : null) : null;
  const diskNote = st ? [
    `${tbgb(st.free)} free`,
    one ? (one.model ? one.model.replace(/\s+\d+\s?(GB|TB)$/i, '') : null) : st.drives > 1 ? `${st.drives} disks` : null,
    !one && diskState ? `${worstName} ${Math.round(st.worstPct)}% full` : null,
    st.network.length ? `+${tbgb(st.network.reduce((a, x) => a + x.total, 0))} network` : null,
    fin(h.pressure?.io) && h.pressure.io >= 20 ? `I/O ${rnd(h.pressure.io)}% stalled` : null,
  ].filter(Boolean).join(' · ') : '';

  const g = h.gpu;
  const gName = g?.model ? g.model.replace(/^(NVIDIA |Intel\(R\) )/, '').replace(/ Laptop GPU$/, '').replace('GeForce ', '') : null;
  const gNote = g ? [fin(g.tempC) ? `${rnd(g.tempC)} °C` : null, fin(g.watts) ? `${rnd(g.watts)} W` : null,
    fin(g.vramUsed) && g.vramTotal ? `${(g.vramUsed / 1024 ** 3).toFixed(1)}/${Math.round(g.vramTotal / 1024 ** 3)} GB VRAM` : null].filter(Boolean).join(' · ') : '';

  const temp = cpu.tempC;
  return [
    { l: 'CPU', v: fin(cpu.pct) ? String(rnd(cpu.pct)) : '—', u: '%',
      viz: sparkFor(h, 'cpu', { min: 0, max: 100, label: 'CPU usage' }), note: [cores, load].filter(Boolean).join(' · ') },
    { l: 'CPU temp', v: fin(temp) ? String(rnd(temp)) : '—', u: fin(temp) ? '°C' : '', s: h.tempState,
      viz: fin(temp) || points(h, 'temp').some(fin)
        ? sparkFor(h, 'temp', { status: h.tempState, threshold: L.cpuTempC, label: 'CPU temperature' })
        : '<div class="hm-none">Not exposed by this host</div>',
      note: fin(temp) ? heatNote(h) : '' },
    { l: 'Memory', v: m.v, u: m.u, viz: fin(mem.pct) ? bar(mem.pct, pctState(mem.pct)) : '', note: memNote },
    { l: 'Storage', v: ds ? ds.v : '—', u: ds ? ds.u : '', viz: st ? bar(st.pct, diskState) : '', note: diskNote },
    { l: g ? `GPU · ${gName || 'GPU'}` : 'GPU', v: g && fin(g.pct) ? String(rnd(g.pct)) : '—', u: g && fin(g.pct) ? '%' : '',
      viz: g && fin(g.pct) ? bar(g.pct, h.gpuTempState === 'err' ? 'err' : null) : `<div class="hm-none">${g ? 'No utilisation reported' : 'None'}</div>`, note: gNote },
  ];
}

/* ── the ways in ──────────────────────────────────────────────────────── */

function ways(h) {
  const r = h.remote;
  if (!r || !remoteBase) return { screen: null, shell: null, boot: null };
  const live = r.devices.filter((d) => d.online || d.shellOnline);
  const screen = r.devices.find((d) => d.screen && d.online) || r.devices.find((d) => d.screen && d.id === r.current) || r.devices.find((d) => d.screen);
  const shell = r.devices.find((d) => d.shell && d.shellOnline) || r.devices.find((d) => d.shell);
  const boot = live.map((d) => d.boot).find(Boolean) || null;
  return { screen, shell, boot, os: r.os, locked: r.locked };
}

function actBtn(act, h, dev, label, icon, up) {
  if (!dev) return '';
  const off = !up;
  return `<button class="btn sm${off ? ' fl-off' : ''}" data-act="${act}" data-host="${esc(h.id)}" data-dev="${esc(dev.id)}"
    ${off ? 'aria-disabled="true"' : ''} title="${esc(off ? `${dev.name} is not answering` : `${label} · ${dev.name}`)}">${ic(icon)}${label}</button>`;
}

/* ── game servers (fleet src/games.js) ─────────────────────────────────── */

const playersText = (p) => (!p ? null : `${p.online}${fin(p.max) ? `/${p.max}` : ''} playing${p.names?.length ? `: ${p.names.join(', ')}` : ''}`);

/** One line on the card: what is running right now. */
function gamesLine(h) {
  const on = (h.games || []).filter((g) => g.running);
  if (!h.online || !on.length) return '';
  return `<span class="m">${ic('i-play')}${esc(on.map((g) => `${g.id === 'minecraft' && g.detail ? `Minecraft: ${g.detail}` : g.name}${g.players ? ` (${g.players.online})` : ''}`).join(' · '))}</span>`;
}

function gameBtn(h, g, action, label, extra = '') {
  const key = `${h.id}:${g.id}:${action}`;
  const st = S.gameBusy[key];
  return `<button class="btn sm${action === 'stop' ? ' danger' : ''}" data-act="game" data-host="${esc(h.id)}" data-game="${esc(g.id)}" data-action="${esc(action)}" ${extra}
    ${st === 'busy' ? 'aria-busy="true"' : ''}>${st === 'armed' ? `Tap again to ${esc(label.toLowerCase())}` : st === 'busy' ? 'Working…' : esc(label)}</button>`;
}

function gamesDetails(h) {
  const games = h.games || [];
  if (!games.length) return '';
  const row = (g) => {
    const facts = [
      g.running ? (g.state === 'running' || g.state === 'online' ? 'running' : g.state) : g.state === 'unknown' ? 'not answering' : 'stopped',
      g.detail && !(g.id === 'minecraft' && !g.running) ? g.detail : null,
      g.version && g.id === 'minecraft' ? g.version : null,
      g.running ? playersText(g.players) || (g.id === 'factorio' ? 'players unknown' : null) : null,
      g.running && fin(g.memory) ? fmtB(g.memory) : null,
      g.running && fmtUp(g.uptime) ? `up ${fmtUp(g.uptime)}` : null,
      g.target ? `switching to ${g.target}` : null,
    ].filter(Boolean);
    let btns = '';
    if (h.online && g.reachable !== false) {
      if (g.id === 'minecraft') {
        const pick = S.gamePack[h.id] || (g.packs || []).find((p) => p.id !== g.pack)?.id || '';
        btns = `<select class="input sm" data-gamepack="${esc(h.id)}" aria-label="Modpack">${(g.packs || []).map((p) => `<option value="${esc(p.id)}"${p.id === pick ? ' selected' : ''}>${esc(p.name)} ${esc(p.version || '')}${p.id === g.pack && g.running ? ' (running)' : ''}</option>`).join('')}</select>
          ${gameBtn(h, g, 'switch', g.running ? 'Switch' : 'Start')}${g.running ? gameBtn(h, g, 'restart', 'Restart') + gameBtn(h, g, 'stop', 'Stop') : ''}`;
      } else {
        btns = g.running ? gameBtn(h, g, 'restart', 'Restart') + gameBtn(h, g, 'stop', 'Stop') : gameBtn(h, g, 'start', 'Start');
      }
    }
    return `<div class="fl-game">
      <div class="fl-svc${g.running ? '' : ' bad'}"><span class="dot ${g.running ? 'ok' : ''}"></span><span class="fl-svc-n">${esc(g.name)}</span>
        <span class="fl-svc-d m">${esc(facts.join(' · '))}</span><span></span><span></span></div>
      ${g.address ? `<div class="fl-fs-meta">${esc(g.address)}</div>` : ''}
      ${btns ? `<div class="btns fl-game-btns">${btns}</div>` : ''}</div>`;
  };
  const on = games.filter((g) => g.running).length;
  return `<div class="fl-det-sec"><h3>Games <span class="m">${on ? `${on} of ${games.length} running` : 'none running'} · Minecraft runs one pack at a time</span></h3>${games.map(row).join('')}</div>`;
}

async function gameAction(hostId, game, action) {
  const key = `${hostId}:${game}:${action}`;
  if (S.gameBusy[key] !== 'armed') {
    S.gameBusy[key] = 'armed';
    render();
    setTimeout(() => { if (S.gameBusy[key] === 'armed') { delete S.gameBusy[key]; render(); } }, 4000);
    return;
  }
  const h = S.data.hosts.find((x) => x.id === hostId);
  const g = (h?.games || []).find((x) => x.id === game);
  const pack = game === 'minecraft' && action === 'switch'
    ? (S.gamePack[hostId] || (g?.packs || []).find((p) => p.id !== g.pack)?.id) : undefined;
  S.gameBusy[key] = 'busy';
  render();
  try {
    const r = await ctx.api(`/hosts/${encodeURIComponent(hostId)}/games/${encodeURIComponent(game)}`, { method: 'POST', body: JSON.stringify({ confirm: true, action, pack }) });
    const packName = pack ? (g?.packs || []).find((p) => p.id === pack)?.name || pack : '';
    ctx.toast('ok', `${g?.name || game}: ${action}${packName ? ` to ${packName}` : ''}`, r?.message || 'Sent. It can take a few minutes.');
  } catch (e) {
    ctx.toast('err', `Could not ${action} ${g?.name || game}`, e.message);
  } finally {
    delete S.gameBusy[key];
    render();
  }
}

/* ── render ───────────────────────────────────────────────────────────── */

/** Console HA (fleet src/ha.js): does this node serve the console right now? */
function haChip(h) {
  const a = h.ha;
  if (!a || !h.online) return '';
  if (!a.ok) return tag('HA agent silent', 'warn');
  if (a.serving && a.role === 'leader') return tag('Serving console', 'ok');
  if (a.role === 'follower' && a.healthy && a.seeded) return tag('Console standby');
  return tag('Console not ready', 'warn');
}

/** The machine's "should be running" list (fleet src/checks.js), grouped. */
function checksDetails(h) {
  const list = h.checks || [];
  if (!list.length) return '';
  const groups = new Map();
  for (const c of list) { const g = c.group || 'Checks'; if (!groups.has(g)) groups.set(g, []); groups.get(g).push(c); }
  const bad = list.filter((c) => c.ok === false).length;
  return `<div class="fl-det-sec"><h3>Should be running <span class="m">${bad ? `${bad} of ${list.length} failing` : `all ${list.length} ok`}</span></h3>
    ${[...groups].map(([g, cs]) => `${groups.size > 1 ? `<div class="fl-fs-meta"><b>${esc(g)}</b></div>` : ''}${cs.map((c) => `<div class="fl-svc${c.ok === false ? ' bad' : ''}">
      <span class="dot ${c.ok === false ? (c.severity === 'err' ? 'err' : 'warn') : c.ok ? 'ok' : ''}"></span>
      <span class="fl-svc-n">${esc(c.label)}</span><span class="fl-svc-d m">${esc(c.detail || '')}</span><span></span><span></span></div>`).join('')}`).join('')}
  </div>`;
}

function haDetails(h) {
  const a = h.ha;
  if (!a) return '';
  if (!a.ok) return `<div class="fl-det-sec"><h3>Console HA</h3><div class="fl-fs-meta">The HA agent did not answer: ${esc(a.error || 'unknown')}</div></div>`;
  const kv = (k, v) => `<div><dt>${esc(k)}</dt><dd>${v}</dd></div>`;
  const singles = Object.entries(a.singletons || {}).map(([k, on]) => `${esc(k)} ${on ? 'running' : 'stopped'}`).join(' · ');
  return `<div class="fl-det-sec"><h3>Console HA</h3><dl class="fl-kv">
    ${kv('Role', esc(a.serving ? `${a.role}, holds the VIP` : a.role))}
    ${kv('Healthy', a.healthy ? 'yes' : `no${!a.stackOk ? ' · console stack not answering' : ''}${!a.linkOk ? ' · link lossy' : ''}`)}
    ${kv('State synced', a.seeded ? 'yes' : 'not yet: cannot take over')}
    ${kv('VIP held by', esc(a.primary))}
    ${singles ? kv('Singletons', singles) : ''}
    ${(a.pinned || []).length ? kv('Only here', `${esc(a.pinned.join(', '))} <span class="m">· no failover</span>`) : ''}
    ${a.hold ? kv('Hold', 'on: failover frozen') : ''}
  </dl></div>`;
}

function hostCard(h, i) {
  const w = ways(h);
  const state = hostState(h);
  // OS tag only for dual-boot machines (loq); everything else shows its role tag (e.g. Home server)
  const osTag = w.os && (w.boot || w.os === 'windows') ? tag(w.os === 'windows' ? 'Windows' : 'Linux') : (h.tag ? tag(h.tag) : '');
  const stateTag = h.away
    ? tag(h.stateText)
    : tag(h.stateText, state === 'ok' ? 'ok' : state);
  const haTag = haChip(h);
  const up = fmtUp(h.uptime);
  const sub = [
    `<span>${esc(h.role || '')}${h.os ? ` · ${esc(h.os)}` : ''}</span>`,
    h.online && up ? `<span class="m">up ${up}</span>` : '',
    // Round trip from pavilion, only when it says something (a machine on the home
    // network answers in a few ms). Coloured on the host's own baseline:
    // ~220 ms is disinteg's normal (Canada), so it reads as plain text there.
    fin(h.latencyMs) && h.latencyMs >= 20 ? `<span class="m fl-lat"${h.latencyState && h.latencyState !== 'ok' ? ` style="--c:${col(h.latencyState)}"` : ''} title="Round trip from pavilion${h.latencyState === 'ok' ? ' · normal for this machine' : ''}">${rnd(h.latencyMs)} ms from pavilion</span>` : '',
    !h.online && h.lastSeen ? `<span class="m">last seen ${ago(h.lastSeen)}</span>` : '',
    gamesLine(h),
    w.locked === true ? `<span class="fl-lock">${ic('i-lock')}Locked</span>` : w.locked === false ? `<span class="fl-lock">${ic('i-unlock')}Unlocked</span>` : '',
  ].filter(Boolean).join('');

  const rb = S.rebooting[h.id];
  const bootBtn = w.boot && !rb
    ? `<button class="btn sm" data-act="boot" data-host="${esc(h.id)}" aria-expanded="${S.confirm === h.id}">${ic('i-power')}${esc(w.boot.label)}</button>` : '';
  const acts = `<div class="btns fl-acts">
    ${actBtn('screen', h, w.screen, 'Screen', 'i-monitor', w.screen?.online)}
    ${actBtn('shell', h, w.shell, 'Shell', 'i-shell', w.shell?.shellOnline)}
    ${actBtn('files', h, w.shell, 'Files', 'i-folder', w.shell?.shellOnline)}
    ${bootBtn}</div>`;

  const otherOs = w.boot ? (/windows/i.test(w.boot.label) ? 'Windows' : 'Linux') : '';
  const confirm = S.confirm === h.id && w.boot ? `<div class="confirm fl-confirm" role="group" aria-label="Confirm reboot">
      <p><b>Reboot ${esc(h.name)} into ${otherOs}?</b> Sets a one-shot BootNext; the boot after that returns to ${otherOs === 'Windows' ? 'Linux' : 'Windows'} on its own.${topProcs(h).length ? ` Open now: ${esc(topProcs(h).map((p) => p.name).join(', '))}.` : ''}</p>
      <div class="acts"><button class="btn sm" data-act="cancel">Cancel</button><button class="btn sm danger solid" data-act="boot-go" data-host="${esc(h.id)}">Reboot now</button></div></div>` : '';
  const rebootNote = rb ? `<div class="confirm fl-confirm fl-rb"><p><b>Rebooting into ${esc(rb.to)}.</b> <span class="m" data-count="${rb.until}">${Math.max(0, Math.ceil((rb.until - Date.now()) / 1000))} s</span> — this card follows it back.</p></div>` : '';

  const why = !h.online
    ? `<div class="fl-why">${h.away
      ? (w.os === 'windows' ? `Running Windows${w.screen?.online ? ' — Screen works' : ''}. These are the last Linux readings, from ${ago(h.lastSeen)}.` : `Asleep or away since ${ago(h.lastSeen)} — normal for a laptop that moves around. These are its last readings.`)
      : `${esc(h.error || 'Not answering')} · ${h.pending ? 'retrying' : `down since ${ago(h.downSince)}`}`}</div>`
    : '';

  const top = topProcs(h);
  const procs = (top.length || h.fans?.length || fin(h.cpu?.watts) || h.battery || h.lid) ? `<div class="fl-procs">
      ${top.length ? `<span class="fl-top"><span class="fl-tl">Top by CPU</span>${top.map((p) => `<b title="${esc(p.name)} · ${pct1(p.cpu)} of the whole CPU"><span class="n">${esc(p.name)}</span><span class="m">${pct1(p.cpu)}</span></b>`).join('')}</span>` : ''}
      <span class="m fl-hw">${[
        h.fans?.length ? `fans ${h.fans.map((f) => f.toLocaleString('en-US')).join(' · ')} rpm` : null,
        fin(h.cpu?.watts) ? `CPU ${rnd(h.cpu.watts)} W` : null,
        h.battery ? `battery ${h.battery.pct}%${h.battery.state ? ` ${h.battery.state}` : ''}` : null,
        h.lid ? `lid ${h.lid}` : null,
      ].filter(Boolean).join(' · ')}</span></div>` : '';

  return `<section class="panel clip fl-host${h.online ? '' : ' fl-stale'}" data-host="${esc(h.id)}" style="--i:${i}">
    <div class="fl-hh">
      <div class="fl-who"><span class="sic">${ic(hostIcon(h), '')}</span>
        <div><div class="sname fl-name">${esc(h.name)}${osTag}${stateTag}${haTag}</div><div class="fl-sub">${sub}</div></div></div>
      ${acts}
    </div>
    ${confirm}${rebootNote}${why}
    <div class="hm fl-hm">${cells(h).map((c) => `<div><div class="ml">${esc(c.l)}</div>${mv(c.v, c.u, c.s)}${c.viz}${c.note ? `<div class="note">${esc(c.note)}</div>` : ''}</div>`).join('')}</div>
    <div class="fl-foot">${procs || '<span class="fl-procs"></span>'}<button class="btn sm ghost fl-dtog" data-act="det" data-host="${esc(h.id)}" aria-expanded="${!!S.det[h.id]}">Details${ic('i-chevdown', 's fl-chev')}</button></div>
    ${hostDetails(h)}
  </section>`;
}

const fmtB = (n) => {
  if (!fin(n)) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let v = n; let i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i += 1; }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${u[i]}`;
};

/** Everything the card leaves out, for the host that asked: facts, every
    filesystem and spare drive, graphics, battery, network, alerts still
    being confirmed, processes and logs where the host serves them. */
function hostDetails(h) {
  if (!S.det[h.id]) return '';
  const kv = (k, v) => (v == null || v === '' ? '' : `<div><dt>${esc(k)}</dt><dd>${v}</dd></div>`);
  const facts = `<dl class="fl-kv">
    ${kv('CPU', esc(h.cpu?.model || '—'))}${kv('OS', esc(h.os || '—'))}${kv('Hostname', esc(h.hostname || ''))}
    ${kv('Sampled', esc(ago(h.at)))}${kv('Read by', esc(h.kind))}
    ${h.net ? kv('Network', `<span class="m">↓ ${fmtB(h.net.rx)}/s · ↑ ${fmtB(h.net.tx)}/s</span>`) : ''}
    ${fin(h.latencyMs) ? kv('Round trip', `<span class="m">${rnd(h.latencyMs)} ms</span> from pavilion${h.latencyState === 'ok' && h.latencyMs >= 100 ? ' · normal for this machine' : ''}`) : ''}
    ${h.lid ? kv('Lid', esc(h.lid)) : ''}
    ${h.pressure ? kv('Stalled (1 min)', `<span class="m">CPU ${rnd(h.pressure.cpu ?? 0)}% · memory ${rnd(h.pressure.mem ?? 0)}% · I/O ${rnd(h.pressure.io ?? 0)}%</span>`) : ''}
    ${h.battery ? kv('Battery', `<span class="m">${h.battery.pct}%</span> ${esc(h.battery.state || '')}${fin(h.battery.health) ? ` · health ${h.battery.health}%` : ''}${fin(h.battery.watts) ? ` · ${h.battery.watts} W` : ''}`) : ''}
    ${(h.links || []).length ? kv('Links', h.links.map((l) => `<a class="fl-link" href="${esc(l.href)}" target="_blank" rel="noopener">${esc(l.label)}${ic('i-external')}</a>`).join(' ')) : ''}
  </dl>`;
  const fs = (h.disks || []).map((d) => `<div class="fl-fs"><div class="fl-fs-top"><span class="m">${esc(d.label)}</span><span class="m">${fmtB(d.used)} / ${fmtB(d.total)}${fin(d.free) ? ` · ${fmtB(d.free)} free` : ''}</span></div>
      ${fin(d.pct) ? bar(d.pct, d.pct >= 96 ? 'err' : d.pct >= 90 ? 'warn' : null) : ''}
      <div class="fl-fs-meta">${esc([d.device, d.fstype, d.model, d.remote ? 'network' : null].filter(Boolean).join(' · '))}</div></div>`).join('');
  const spare = (h.drives || []).filter((d) => d.mounted === false || !(h.disks || []).length);
  const drives = spare.map((d) => `<div class="fl-fs-meta">${esc(d.device)} · ${esc([d.model, d.kind].filter(Boolean).join(' · '))} · ${fmtB(d.size)} · ${(h.disks || []).length ? 'not mounted' : ''}${fin(d.tempC) ? ` ${rnd(d.tempC)} °C` : ''}</div>`).join('');
  const gpus = !h.gpu && (h.gpus || []).length
    ? `<div class="fl-fs-meta">${h.gpus.map((g) => esc(`${g.model}${g.driver ? ` · ${g.driver}` : ''}${g.inUse ? ' · in use' : ''}`)).join('<br>')}</div>` : '';
  const pend = (h.pendingAlerts || []).length
    ? `<div class="fl-det-sec"><h3>Waiting to confirm</h3>${h.pendingAlerts.map((a) => `<div class="fl-fs-meta">${esc(a.text)} · confirms ${a.confirmsAt ? esc(new Date(a.confirmsAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })) : 'soon'}</div>`).join('')}</div>` : '';
  const muted = (h.muted || []).length ? `<div class="fl-fs-meta">Muted here: ${esc(h.muted.join(', '))}</div>` : '';

  let procs = '';
  if (h.capabilities?.processes) {
    const p = S.procs[h.id] || {};
    procs = `<div class="fl-det-sec"><div class="fl-det-h"><h3>Processes</h3><input class="input fl-q" type="search" placeholder="Filter" value="${esc(p.q || '')}" data-procq="${esc(h.id)}" aria-label="Filter processes"></div>
      ${p.rows ? `<div class="scroll"><table class="t"><thead><tr><th>Process</th><th>User</th><th class="num">CPU</th><th class="num">Memory</th></tr></thead><tbody>
        ${p.rows.map((r) => `<tr><td title="${esc(r.cmdline || r.name)}">${esc(r.name)}</td><td>${esc(r.user || '—')}</td><td class="num m">${(r.cpuPct ?? 0).toFixed(1)}%</td><td class="num m">${fmtB((r.memKb || 0) * 1024)}</td></tr>`).join('') || '<tr><td colspan="4">Nothing matches.</td></tr>'}
      </tbody></table></div>` : '<div class="fl-fs-meta">Reading…</div>'}</div>`;
  }
  let logs = '';
  if (h.capabilities?.logs) {
    const l = S.logs[h.id] || {};
    logs = `<div class="fl-det-sec"><h3>Logs</h3><div class="btns">${(h.services || []).slice(0, 16).map((x) => `<button class="chip" data-act="log" data-host="${esc(h.id)}" data-unit="${esc(x.id)}" aria-pressed="${l.unit === x.id}">${esc(x.id)}</button>`).join('')}</div>
      ${l.unit ? `<pre class="fl-log">${l.busy ? 'Reading…' : esc(l.text || '(empty)')}</pre>` : ''}</div>`;
  }
  return `<div class="fl-det">
    <div class="fl-det-grid"><div class="fl-det-sec"><h3>About</h3>${facts}${muted}</div>
      <div class="fl-det-sec"><h3>Storage</h3>${fs || '<div class="fl-fs-meta">This host does not report storage.</div>'}${drives}${gpus ? `<h3>Graphics</h3>${gpus}` : ''}</div></div>
    ${gamesDetails(h)}${haDetails(h)}${checksDetails(h)}${pend}${procs}${logs}</div>`;
}

function svcGroup(h) {
  // Order: stopped (wrong), running, then muted ones that are off on purpose.
  const rank = (s) => (s.ok === false ? (s.muted ? 2 : 0) : 1);
  const list = (h.services || []).slice().sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  if (!list.length) return '';
  const down = list.filter((s) => s.ok === false && !s.muted);
  const quiet = list.filter((s) => s.ok === false && s.muted);
  const standby = list.filter((s) => s.standby);
  const open = S.open[h.id] ?? down.length > 0;
  const canRestart = h.capabilities?.actions && h.online;
  const rows = list.map((s) => {
    const key = `${h.id}:${s.id}`;
    const r = S.restarting[key];
    const mem = fin(s.memory) ? `${(s.memory / 1024 ** 2) >= 1024 ? (s.memory / 1024 ** 3).toFixed(1) + ' GB' : Math.round(s.memory / 1024 ** 2) + ' MB'}` : '';
    const off = s.ok === false && s.muted;
    const detail = off ? 'off · muted'
      : s.ok === false
        ? (s.downSince ? `stopped ${ago(s.downSince)}` : (s.detail || 'stopped'))
        : (s.detail || '');
    // A standby node's singletons are stopped on purpose (console HA): never offer a restart,
    // starting one there would run it on both nodes at once.
    return `<div class="fl-svc${s.ok === false && !off ? ' bad' : ''}${off || s.standby ? ' muted' : ''}">
      <span class="dot ${off || s.standby ? '' : s.ok === false ? (s.unknown ? 'warn' : 'err') : 'ok'}"></span>
      <span class="fl-svc-n">${esc(s.name)}</span>
      <span class="fl-svc-d m">${esc(detail)}</span>
      <span class="fl-svc-m m">${esc(mem)}</span>
      ${canRestart && !s.standby ? `<button class="btn sm ghost fl-rs" data-act="restart" data-host="${esc(h.id)}" data-svc="${esc(s.id)}" ${r === 'busy' ? 'aria-busy="true"' : ''}>${r === 'armed' ? 'Confirm' : r === 'busy' ? 'Restarting…' : `${ic('i-restart')}<span>Restart</span>`}</button>` : '<span></span>'}
    </div>`;
  }).join('');
  return `<details class="panel clip fl-svcs" data-host="${esc(h.id)}" ${open ? 'open' : ''}>
    <summary><span class="dot ${down.length ? 'err' : h.away ? '' : 'ok'}"></span><b>${esc(h.name)}</b>
      <span class="m fl-count">${down.length ? `${down.length} stopped · ` : ''}${list.length - down.length - quiet.length - standby.length}/${list.length - quiet.length - standby.length} running${standby.length ? ` · ${standby.length} standby` : ''}${quiet.length ? ` · ${quiet.length} muted` : ''}</span>
      ${h.away ? '<span class="tag">last known</span>' : ''}${ic('i-chevdown', 's fl-chev')}</summary>
    <div class="fl-svc-list">${rows}</div>
  </details>`;
}

function alertsBlock(d) {
  // Several stopped services on one machine are one thing to look at.
  const list = [];
  const svc = new Map();
  for (const a of d.alerts || []) {
    if (a.kind !== 'service-down') { list.push(a); continue; }
    if (!svc.has(a.host)) { svc.set(a.host, []); list.push({ group: a.host }); }
    svc.get(a.host).push(a);
  }
  for (let i = 0; i < list.length; i += 1) {
    if (!list[i].group) continue;
    const g = svc.get(list[i].group);
    list[i] = g.length === 1 ? g[0] : {
      kind: 'service-down', severity: g.some((x) => x.severity === 'err') ? 'err' : 'warn',
      text: `${g.length} services stopped on ${g[0].hostName}`, hint: g.map((x) => x.service).join(', '), host: g[0].host, hostName: g[0].hostName,
    };
  }
  if (!list.length) return '';
  return `<section class="sec fl-alerts"><div class="sh"><h2>Needs attention</h2><span class="cnt${list.some((a) => a.severity === 'err') ? ' err' : ''}">${list.length}</span></div>
    <ul class="panel needs">${list.map((a) => `<li class="need"><span class="sev ${a.severity === 'err' ? 'err' : 'warn'}">${ic(a.kind.includes('temp') ? 'i-temp' : a.kind === 'unreachable' ? 'i-power' : a.kind.startsWith('disk') ? 'i-archive' : 'i-alert', '')}</span>
      <div class="b"><div class="t">${esc(a.heldMin ? `${a.text} for ${a.heldMin} min` : a.text)}${a.blocking ? tag('Blocking', 'err') : ''}</div>${a.hint ? `<div class="d">${esc(a.hint)}</div>` : ''}</div>
      <div class="mm m">${esc(a.hostName || a.host)}</div></li>`).join('')}</ul></section>`;
}

/**
 * The line under the shell's "Machines" title. The console keeps a line set
 * with setSub until we clear it or the route changes. Consoles from before
 * that only drew the <p> once the summary headline had loaded and put the
 * headline back every 20 s over any <p> not marked custom, so for them the
 * line is also written straight into the header.
 */
function setHeaderSub(text) {
  ctx.header.setSub?.(text);
  const ph = ctx.header.actions?.closest('.ph');
  if (!text || !ph?.querySelector('h1')) return;
  let p = ph.querySelector(':scope > div:first-child > p');
  if (!p) { p = document.createElement('p'); ph.querySelector('h1').after(p); }
  if (p.textContent !== text) p.textContent = text;
  p.dataset.custom = '1';
}

/** The page padding is the shell's when it already wraps us in one. */
const pageCls = () => (ctx.ui3 || root.parentElement?.closest('.page') ? 'fl-in' : 'page');

function render() {
  if (!root || stopSession) return;
  const d = S.data;
  if (!d) {
    root.innerHTML = `<div class="${pageCls()} fl"><div class="ph"><div><h1>Machines</h1><p>${S.error ? esc(S.error) : 'Reading every machine…'}</p></div></div>
      ${S.error ? `<div class="panel"><div class="empty">${ic('i-alert', '')}<b>Could not read the fleet</b><p>${esc(S.error)}</p><button class="btn sm" data-act="retry">Try again</button></div></div>` : '<div class="fl-hosts">' + '<div class="panel skeleton fl-sk"></div>'.repeat(3) + '</div>'}</div>`;
    return;
  }
  const hosts = d.hosts || [];
  const dual = hosts.find((h) => (h.remote?.devices || []).length > 1);
  const sub = `${hosts.length} host${hosts.length === 1 ? '' : 's'} · ${d.online} up${dual ? ` · ${esc(dual.name)} boots Linux or Windows` : ''}`;
  const services = hosts.filter((h) => !h.away).flatMap((h) => h.services || []).filter((s) => !s.standby);
  const muted = services.filter((s) => s.ok === false && s.muted).length;
  const stopped = services.filter((s) => s.ok === false && !s.muted).length;
  const scrollY = root.closest('.main')?.scrollTop;

  const typing = document.activeElement?.dataset?.procq;
  const caret = typing ? document.activeElement.selectionStart : null;
  const settled = S.rendered;
  S.rendered = true;
  const hdrActs = `<div class="seg sm" data-seg="fl-win" aria-label="Chart window"><span class="ind"></span>
        <button data-act="win" data-v="2h" aria-pressed="${S.win === '2h'}">2 h</button>
        <button data-act="win" data-v="24h" aria-pressed="${S.win === '24h'}">24 h</button></div>
        <span class="upd m fl-live"><span class="dot ${S.live ? 'ok live' : 'warn'}"></span> ${S.live ? 'Live' : 'Reconnecting'} · ${clock(d.at)}</span>`;
  // Inside the redesigned console the shell draws the page header; the
  // module fills its subtitle and its right side. Elsewhere it draws its own.
  const shellHead = ctx.header && ctx.header.actions;
  if (shellHead) {
    setHeaderSub(sub);
    let box = ctx.header.actions.querySelector('.fl-hacts');
    if (!box) {
      box = document.createElement('div');
      box.className = 'fl-hacts fl';
      box.addEventListener('click', onClick);
      ctx.header.actions.prepend(box);
    }
    box.innerHTML = hdrActs;
    ui.placeSegs?.(box);
  }
  root.innerHTML = `<div class="${pageCls()} fl${settled ? ' fl-settled' : ''}">
    ${shellHead ? '' : `<div class="ph"><div><h1>Machines</h1><p>${sub}</p></div><div class="acts">${hdrActs}</div></div>`}
    ${alertsBlock(d)}
    <section class="sec" id="fl-hosts"><div class="fl-hosts">${hosts.map(hostCard).join('')}</div></section>
    <section class="sec" id="fl-services"><div class="sh"><h2>Services</h2><span class="note">${stopped ? `${stopped} stopped · ` : ''}${services.length - stopped - muted} of ${services.length - muted} running${muted ? ` · ${muted} muted` : ''}</span></div>
      <div class="fl-svc-groups">${hosts.map(svcGroup).join('')}</div></section>
  </div>`;
  ui.placeSegs?.(root);
  if (S.win === '24h' && hosts.some((h) => longStale(h.id))) loadLong();
  if (typing) {
    const q = root.querySelector(`[data-procq="${CSS.escape(typing)}"]`);
    if (q) { q.focus(); q.setSelectionRange(caret, caret); }
  }
  if (S.focus) {
    const target = S.focus === 'services' ? root.querySelector('#fl-services') : S.focus === 'alerts' ? root.querySelector('.fl-alerts') : null;
    S.focus = null;
    target?.scrollIntoView({ block: 'start' });
  } else if (fin(scrollY) && root.closest('.main')) {
    root.closest('.main').scrollTop = scrollY;
  }
}

/* ── actions ──────────────────────────────────────────────────────────── */

function remoteCtx() {
  const api = async (p, o = {}) => {
    const res = await fetch(`${remoteBase}/api${p.startsWith('/') ? p : `/${p}`}`, { headers: { 'content-type': 'application/json', ...(o.headers || {}) }, ...o });
    if (!res.ok) {
      let detail = res.statusText;
      try { const j = await res.json(); detail = j.detail || j.error || detail; } catch { /* not json */ }
      throw new Error(detail);
    }
    return res.status === 204 ? null : res.json();
  };
  const streams = [];
  const sse = (p, h = {}) => {
    const es = new EventSource(`${remoteBase}/api${p}`);
    for (const [n, fn] of Object.entries(h.events || {})) es.addEventListener(n, (e) => { try { fn(JSON.parse(e.data), e); } catch { fn(e.data, e); } });
    streams.push(es);
    return { stop: () => es.close() };
  };
  return { ctx: { ...ctx, base: remoteBase, api, sse, moduleId: 'remote' }, close: () => streams.forEach((s) => s.close()) };
}

function css(id, href) {
  if (document.getElementById(id)) return;
  const l = document.createElement('link');
  l.id = id; l.rel = 'stylesheet'; l.href = href;
  document.head.appendChild(l);
}

async function openWay(kind, deviceId) {
  const h = S.data.hosts.find((x) => (x.remote?.devices || []).some((d) => d.id === deviceId));
  const dev = h?.remote.devices.find((d) => d.id === deviceId);
  const file = kind === 'screen' ? 'session' : kind;
  try {
    const mod = await import(`${remoteBase}/ui/${file}.js`);
    // remote.css carries the shared controls (.rs-chip, .rs-icon) every session page uses.
    css('rm-remote-css', `${remoteBase}/ui/remote.css`);
    css(`rm-${file}-css`, `${remoteBase}/ui/${file}.css`);
    const r = remoteCtx();
    const start = kind === 'screen' ? mod.startSession : kind === 'shell' ? mod.startShell : mod.startFiles;
    root.innerHTML = '';
    const stop = start({
      host: root, ctx: r.ctx, deviceId, deviceName: dev?.name || deviceId,
      onExit: () => { closeWay(); },
    });
    stopSession = () => { try { stop?.(); } finally { r.close(); } };
  } catch (e) {
    stopSession = null;
    ctx.toast('err', `Could not open ${kind}`, e.message);
    render();
  }
}

function closeWay() {
  const s = stopSession;
  stopSession = null;
  try { s?.(); } catch { /* already gone */ }
  render();
}

async function restart(hostId, svc) {
  const key = `${hostId}:${svc}`;
  if (S.restarting[key] !== 'armed') {
    // Two taps, three seconds apart at most: quiet, but not one stray tap.
    S.restarting[key] = 'armed';
    render();
    setTimeout(() => { if (S.restarting[key] === 'armed') { delete S.restarting[key]; render(); } }, 3000);
    return;
  }
  S.restarting[key] = 'busy';
  render();
  try {
    await ctx.api(`/hosts/${encodeURIComponent(hostId)}/action`, { method: 'POST', body: JSON.stringify({ action: `restart-${svc}` }) });
    ctx.toast('ok', `Restarted ${svc}`, '');
  } catch (e) {
    ctx.toast('err', `Could not restart ${svc}`, e.message);
  } finally {
    delete S.restarting[key];
    render();
  }
}

async function boot(hostId) {
  const h = S.data.hosts.find((x) => x.id === hostId);
  const w = ways(h);
  const to = /windows/i.test(w.boot?.label || '') ? 'windows' : 'linux';
  S.confirm = null;
  try {
    await ctx.api(`/hosts/${encodeURIComponent(hostId)}/boot`, { method: 'POST', body: JSON.stringify({ confirm: true, to }) });
    S.rebooting[hostId] = { to: to === 'windows' ? 'Windows' : 'Linux', until: Date.now() + 90_000 };
    setTimeout(() => { delete S.rebooting[hostId]; render(); }, 90_000);
  } catch (e) {
    ctx.toast('err', `Could not reboot ${h.name}`, e.message);
  }
  render();
}

async function loadProcs(hostId) {
  const p = S.procs[hostId] || (S.procs[hostId] = { q: '' });
  try {
    const r = await ctx.api(`/hosts/${encodeURIComponent(hostId)}/processes?limit=30${p.q ? `&q=${encodeURIComponent(p.q)}` : ''}`);
    p.rows = r.processes || r || [];
  } catch (e) { p.rows = []; ctx.toast('warn', 'Could not list processes', e.message); }
  render();
}

async function loadLog(hostId, unit) {
  S.logs[hostId] = { unit, busy: true };
  render();
  try {
    const r = await ctx.api(`/hosts/${encodeURIComponent(hostId)}/logs/${encodeURIComponent(unit)}`);
    S.logs[hostId] = { unit, text: Array.isArray(r.lines) ? r.lines.join('\n') : (r.lines || r.error || '(nothing logged)') };
  } catch (e) { S.logs[hostId] = { unit, text: e.message }; }
  render();
}

function onInput(e) {
  const gp = e.target.closest?.('[data-gamepack]');
  if (gp) { S.gamePack[gp.dataset.gamepack] = gp.value; return; }
  const q = e.target.closest?.('[data-procq]');
  if (!q) return;
  const id = q.dataset.procq;
  (S.procs[id] || (S.procs[id] = {})).q = q.value;
  clearTimeout(onInput.t);
  onInput.t = setTimeout(() => loadProcs(id), 300);
}

const longTried = {};
/** A host's 24 h points are due (none yet, or a minute old) and not just tried. */
const longStale = (id) => (!S.long[id] || Date.now() - S.long[id].at > 60_000) && !(Date.now() - (longTried[id] || 0) < 60_000);

async function loadLong() {
  if (loadLong.busy) return;
  loadLong.busy = true;
  try { await fetchLong(); } finally { loadLong.busy = false; }
}

async function fetchLong() {
  const ids = (S.data?.hosts || []).map((h) => h.id).filter(longStale);
  if (!ids.length) return;
  await Promise.all(ids.map(async (id) => {
    longTried[id] = Date.now();
    try {
      const r = await ctx.api(`/hosts/${encodeURIComponent(id)}/history?window=24h`);
      S.long[id] = { at: Date.now(), points: r.points || [] };
    } catch { /* that card keeps its 2 h line */ }
  }));
  render();
}

function onClick(e) {
  const b = e.target.closest('[data-act]');
  if (!b || !(root.contains(b) || b.closest('.fl-hacts'))) return;
  const act = b.dataset.act;
  const host = b.dataset.host;
  if (b.getAttribute('aria-disabled') === 'true') {
    ctx.toast('warn', b.title || 'Not available', '');
    return;
  }
  if (act === 'retry') { refresh(); return; }
  if (act === 'screen' || act === 'shell' || act === 'files') { openWay(act, b.dataset.dev); return; }
  if (act === 'boot') { S.confirm = S.confirm === host ? null : host; render(); return; }
  if (act === 'cancel') { S.confirm = null; render(); return; }
  if (act === 'boot-go') { boot(host); return; }
  if (act === 'restart') { restart(host, b.dataset.svc); return; }
  if (act === 'game') { gameAction(host, b.dataset.game, b.dataset.action); return; }
  if (act === 'det') {
    S.det[host] = !S.det[host];
    const h = S.data.hosts.find((x) => x.id === host);
    if (S.det[host] && h?.capabilities?.processes && !S.procs[host]?.rows) loadProcs(host);
    render();
    return;
  }
  if (act === 'log') { loadLog(host, b.dataset.unit); return; }
  if (act === 'win') {
    if (b.dataset.v === S.win) return;
    S.win = b.dataset.v === '24h' ? '24h' : '2h';
    try { localStorage.setItem('fl-win', S.win); } catch { /* private mode */ }
    render();
    if (S.win === '24h') loadLong();
  }
}

function onToggle(e) {
  const d = e.target.closest?.('details.fl-svcs');
  if (d) S.open[d.dataset.host] = d.open;
}

async function refresh() {
  try {
    S.data = await ctx.api('/hosts');
    S.error = null;
  } catch (e) {
    S.error = e.message;
  }
  render();
}

async function findRemote() {
  if (!ctx.base) return null;            // standalone: no console, no gateway beside us
  const base = ctx.base.replace(/[^/]+$/, 'remote');
  try {
    const r = await fetch(`${base}/module.json`, { signal: AbortSignal.timeout(4000) });
    return r.ok ? base : null;
  } catch { return null; }
}

async function loadUi() {
  for (const u of ['/ojee-ui3.js', `${ctx.base}/ojee-ui3.js`]) {
    try { return await import(u); } catch { /* next */ }
  }
  throw new Error('ojee-ui3.js not found');
}

export default {
  async mount(el, context) {
    root = el;
    ctx = context;
    css('fl-css', `${ctx.base}/ui/fleet.css`);
    ui = await loadUi();
    S.focus = ctx.view && ctx.view !== 'machines' ? ctx.view : null;
    root.addEventListener('click', onClick);
    root.addEventListener('toggle', onToggle, true);
    root.addEventListener('input', onInput);
    render();
    [remoteBase] = await Promise.all([findRemote(), refresh()]);
    render();
    ctx.sse('/events', {
      onOpen: () => { S.live = true; },
      onError: () => { S.live = false; render(); },
      events: { state: (s) => { S.data = s; S.live = true; S.error = null; render(); } },
    });
    // The reboot countdown is the only thing that moves between polls.
    tickTimer = setInterval(() => {
      root?.querySelectorAll('[data-count]').forEach((n) => { n.textContent = `${Math.max(0, Math.ceil((Number(n.dataset.count) - Date.now()) / 1000))} s`; });
    }, 1000);
  },

  async setView(view) {
    if (stopSession) closeWay();
    S.focus = view && view !== 'machines' ? view : null;
    render();
  },

  async unmount() {
    if (stopSession) { try { stopSession(); } catch { /* gone */ } }
    stopSession = null;
    clearInterval(tickTimer);
    root?.removeEventListener('click', onClick);
    root?.removeEventListener('toggle', onToggle, true);
    root?.removeEventListener('input', onInput);
    ctx?.header?.actions?.querySelector('.fl-hacts')?.remove();
    root = null;
    ctx = null;
  },
};
