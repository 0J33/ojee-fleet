/**
 * One shape for every machine, and the rules that decide what is wrong.
 *
 * Three hosts, three completely different APIs — a Flask dashboard, a Node
 * agent using systeminformation, and a Python sampler reading /proc directly.
 * Adapters translate; this file defines what they translate *into*, and holds
 * the one thing that must not live in three places: the thresholds.
 *
 * Every field is optional. A machine that cannot report its RAM reports no
 * RAM — it does not report zero, because a zero renders as a bar at 0% and
 * that is a lie about a working machine.
 */

export const UNKNOWN = null;

/** Percentage, guarding the two ways this normally goes wrong. */
export const pct = (used, total) => {
  if (!Number.isFinite(used) || !Number.isFinite(total) || total <= 0) return UNKNOWN;
  return Math.max(0, Math.min(100, (used / total) * 100));
};

export const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : UNKNOWN);

/** The empty state of a host we have not reached yet or cannot reach. */
export function offlineHost(host, error) {
  return {
    id: host.id,
    name: host.name || host.id,
    role: host.role || '',
    kind: host.kind,
    online: false,
    error: error || 'unreachable',
    at: Date.now(),
    cpu: null, mem: null, swap: null, gpu: null, net: null, battery: null,
    disks: [], services: [], alerts: [],
    os: null, uptime: null,
  };
}

/* ── thresholds ────────────────────────────────────────────────────────────
   Deliberately few, and each one is a number someone would act on. A page
   that warns about everything is a page nobody reads. */
export const LIMITS = {
  // Heat. Colour first: below warnC is normal, warnC..errC is warm, errC and
  // up is hot. Alerts are about HOLDING a temperature, not touching it — a
  // laptop that spikes to 96 °C compiling for twenty seconds is fine, one that
  // sits at 98 °C for six minutes is cooking (LOQ, 2026-11-26: a hard lockup
  // at a sustained 100 °C). Every one of these can be set per host (`limits`)
  // and from the console's settings (threshold of fleet.cpu-temp*).
  tempWarnC: 80,         // colour: warm
  tempErrC: 90,          // colour: hot
  cpuTempC: 90,          // alert `cpu-temp` (warn) when held for heatHoldMs
  cpuCritC: 95,          // alert `cpu-temp-critical` (err, blocking) when held for heatHoldMs
  gpuTempC: 87,          // alert `gpu-temp` (warn) when held for heatHoldMs
  heatHoldMs: 5 * 60_000,
  diskPct: 90,           // below 10% free is when ext4 starts fragmenting badly
  diskCritPct: 96,
  memPct: 93,
  swapPct: 60,           // swap in real use means something is over-committed
  batteryPct: 15,
  // Pressure (PSI, % of the last minute some task was stalled). Alerts must hold for
  // pressureHoldMs: a build or a backup stalls I/O for a few minutes and that is fine; a disk that
  // is saturated for a quarter of an hour is slowing everything on the machine.
  ioPressurePct: 50,
  memPressurePct: 20,
  pressureHoldMs: 15 * 60_000,
  staleMs: 120_000,      // a sample this old is not a live reading
  // Round trip from the console's server (pavilion) to the machine, as Remote
  // measures it. Colour only, never an alert: a machine on the same network
  // answers in a few ms; disinteg is in Canada and ~220 ms is its normal, so
  // its config raises these (limits.latencyWarnMs / latencyErrMs).
  latencyWarnMs: 150,
  latencyErrMs: 400,
};

/**
 * How long a problem has to hold before it is one.
 *
 * Every alert except `unreachable` (which has its own grace window) has to be
 * raised on 3 consecutive polls spanning at least 90 seconds before it can
 * colour a host, and therefore before it can reach Discord or a phone.
 *
 * Why those numbers, from what disinteg actually does: its units restart with
 * RestartSec=5s, and a deploy or a crash is a stop, five seconds, then a start
 * that takes anything from one second (node) to half a minute (gunicorn
 * loading FastF1). That is two, sometimes three, 10-second polls of "down" for
 * something that fixed itself. 90 s clears the slowest of those with a
 * margin, while a service that is really dead is still reported within two
 * minutes. Recovery does not wait at all.
 *
 * FLEET_SUSTAIN_MS / FLEET_SUSTAIN_CHECKS, or per host `sustainMs` /
 * `sustainChecks` (HOST_<ID>_SUSTAIN_MS), override it.
 */
export const HYSTERESIS = { ms: 90_000, checks: 3 };

/**
 * Kinds that have to hold longer than that. A failed systemd unit is most
 * often a timer's oneshot that failed one run (a download that timed out,
 * fwupd-refresh on disinteg, 2026-10-21) and is fine again at its next run;
 * it stays "failed" until then, which outlasts 90 s every time, so each such
 * run was an alert, a ping and a red card that then cleared by itself. Thirty
 * minutes of being failed is a unit that is actually broken.
 */
export const HYSTERESIS_BY_KIND = {
  'unit-failed': { ms: 30 * 60_000 },
  // Heat has to be HELD (LIMITS.heatHoldMs, overridable per host): see LIMITS.
  'cpu-temp': { ms: LIMITS.heatHoldMs },
  'cpu-temp-critical': { ms: LIMITS.heatHoldMs },
  'gpu-temp': { ms: LIMITS.heatHoldMs },
  'io-pressure': { ms: LIMITS.pressureHoldMs },
  'mem-pressure': { ms: LIMITS.pressureHoldMs },
  // checks are read once a minute; a timer late by one run or a unit restarting is not news
  check: { ms: 5 * 60_000 },
};

/** A host's effective limits: the defaults, then its config's `limits`. */
export function limitsFor(host) {
  const out = { ...LIMITS };
  for (const [k, v] of Object.entries(host?.limits || {})) {
    if (k in LIMITS && Number.isFinite(Number(v))) out[k] = Number(v);
  }
  return out;
}

/** ok / warn / err for a temperature, on a host's own scale. */
export function tempState(c, limits = LIMITS) {
  if (!Number.isFinite(c)) return null;
  return c >= limits.tempErrC ? 'err' : c >= limits.tempWarnC ? 'warn' : 'ok';
}

/**
 * What makes two alerts on consecutive polls "the same alert". Not the text:
 * "memory at 94%" and "memory at 95%" are one problem. An alert may carry its
 * own `key`; otherwise it is its kind plus its text with the numbers taken out.
 */
export const alertKey = (a) => a.key
  || `${a.kind}:${String(a.text || '').replace(/\d+(\.\d+)?/g, '#')}`;

/**
 * Every alert carries a `kind`. It is what makes an alert addressable — the
 * thing a host config can name to say "not on this machine". Without it the
 * only ways to silence a rule are to raise its threshold everywhere or to
 * special-case a hostname in the rules, and both are worse than a list.
 */
export const ALERT_KINDS = {
  unreachable: 'the host did not answer',
  stale: 'the host answered, but the reading is old',
  'cpu-temp': 'CPU held above its hot limit',
  'cpu-temp-critical': 'CPU held at a critical temperature',
  'cpu-throttle': 'the CPU throttled since the last sample',
  'gpu-temp': 'GPU temperature above the limit',
  disk: 'a filesystem is filling up',
  'disk-critical': 'a filesystem is nearly full',
  memory: 'memory pressure',
  swap: 'swap in real use',
  battery: 'battery low and not charging',
  'service-down': 'a unit or container is not running',
  smart: 'SMART reported something',
  'unit-failed': 'a systemd unit is in the failed state',
  'io-pressure': 'tasks held waiting on disk I/O',
  'mem-pressure': 'tasks held waiting on memory',
  'ha-agent': 'the console HA agent is not answering or is on hold',
  'ha-unhealthy': 'a console node cannot serve the console',
  'ha-failover': 'the console is served by the standby node',
  'ha-no-primary': 'no node is serving the console',
  check: 'something on the machine\'s should-be-running list is not',
};

/**
 * Derive alerts from a normalized host. Adapters may add their own (a service
 * the host itself calls failed, say); these are the ones that can be decided
 * from numbers alone, so they are decided in one place.
 */
export function deriveAlerts(h, limits = LIMITS) {
  const out = [];
  const add = (kind, severity, text, hint) => out.push({ kind, severity, text, hint });

  if (!h.online) {
    add('unreachable', 'err', `${h.name} is unreachable`, h.error || undefined);
    return out;                                   // nothing else is knowable
  }

  if (h.at && Date.now() - h.at > limits.staleMs) {
    add('stale', 'warn', `${h.name} has not reported for ${Math.round((Date.now() - h.at) / 60000)} min`);
  }

  // Raised on every poll the reading is over the line; whether it has been
  // over long enough to COUNT is the poller's call (HYSTERESIS_BY_KIND).
  const cpuTemp = h.cpu?.tempC;
  if (Number.isFinite(cpuTemp) && cpuTemp >= limits.cpuTempC) {
    out.push({ kind: 'cpu-temp', severity: 'warn', key: 'cpu-temp', text: `${h.name} CPU at ${Math.round(cpuTemp)} °C`, hint: 'sustained load or a fan problem' });
  }
  if (Number.isFinite(cpuTemp) && cpuTemp >= limits.cpuCritC) {
    out.push({ kind: 'cpu-temp-critical', severity: 'err', blocking: true, key: 'cpu-temp-critical', text: `${h.name} CPU at ${Math.round(cpuTemp)} °C`, hint: 'critical — close the load or check the fans' });
  }
  const gpuTemp = h.gpu?.tempC;
  if (Number.isFinite(gpuTemp) && gpuTemp >= limits.gpuTempC) {
    out.push({ kind: 'gpu-temp', severity: 'warn', key: 'gpu-temp', text: `${h.name} GPU at ${Math.round(gpuTemp)} °C` });
  }

  for (const d of h.disks || []) {
    const p = Number.isFinite(d.pct) ? d.pct : pct(d.used, d.total);
    if (!Number.isFinite(p)) continue;
    // One key for both levels: a disk going from 95% to 97% is the same
    // problem getting worse, not a new one that has to be waited out again.
    const key = `disk:${d.mount || d.label}`;
    const text = `${h.name} ${d.label} is ${Math.round(p)}% full`;
    if (p >= limits.diskCritPct) out.push({ kind: 'disk-critical', severity: 'err', text, hint: 'almost out of space', key });
    else if (p >= limits.diskPct) out.push({ kind: 'disk', severity: 'warn', text, key });
  }

  const memPct = h.mem ? (Number.isFinite(h.mem.pct) ? h.mem.pct : pct(h.mem.used, h.mem.total)) : UNKNOWN;
  if (Number.isFinite(memPct) && memPct >= limits.memPct) {
    add('memory', 'warn', `${h.name} memory at ${Math.round(memPct)}%`);
  }
  const swapPct = h.swap ? pct(h.swap.used, h.swap.total) : UNKNOWN;
  if (Number.isFinite(swapPct) && swapPct >= limits.swapPct) {
    add('swap', 'warn', `${h.name} is ${Math.round(swapPct)}% into swap`, 'something is over-committed');
  }

  for (const c of h.checks || []) {
    if (c.ok !== false) continue;
    out.push({ kind: 'check', severity: c.severity === 'err' ? 'err' : 'warn', blocking: !!c.critical, key: `check:${c.id}`,
      text: `${c.label} on ${h.name}: ${c.detail || 'failing'}`, service: c.id });
  }

  const pr = h.pressure;
  if (pr && Number.isFinite(pr.io) && pr.io >= limits.ioPressurePct) {
    out.push({ kind: 'io-pressure', severity: 'warn', key: 'io-pressure', text: `${h.name} disk I/O is saturated (${Math.round(pr.io)}% stalled)`, hint: 'everything that touches the disk is waiting on it' });
  }
  if (pr && Number.isFinite(pr.mem) && pr.mem >= limits.memPressurePct) {
    out.push({ kind: 'mem-pressure', severity: 'warn', key: 'mem-pressure', text: `${h.name} is stalling on memory (${Math.round(pr.mem)}%)`, hint: 'reclaim or swap is slowing tasks down' });
  }

  const bat = h.battery;
  if (bat && Number.isFinite(bat.pct) && bat.pct <= limits.batteryPct && bat.state !== 'charging') {
    add('battery', 'warn', `${h.name} battery at ${Math.round(bat.pct)}%`);
  }

  for (const s of h.services || []) {
    // Raised on every poll the service is down; whether it has been down
    // long enough to COUNT is the poller's call (see HYSTERESIS), because
    // only the poller can see more than one sample.
    if (s.ok === false) {
      out.push({
        kind: 'service-down',
        severity: s.critical ? 'err' : 'warn',
        text: `${s.name} is not running on ${h.name}`,
        hint: s.detail || undefined,
        key: `service-down:${s.id || s.name}`,
        service: s.id || s.name,
      });
    }
  }

  return out;
}

/**
 * Drop the alert kinds a host has asked not to be told about.
 *
 * A laptop compiling something runs hot and throttles; that is the hardware
 * doing its job, and an alert about it is a permanent one you learn to ignore
 * — which costs you the alerts that do matter. Muting is per host, because
 * 95°C means nothing on a laptop and means a failed fan on a server.
 *
 * Muted alerts are removed BEFORE status is rolled up, so a muted rule cannot
 * colour the host red, ping Discord, or raise a phone notification either.
 *
 * `services` mutes by service rather than by kind: a game server that is off
 * because nobody is playing is not an outage, but muting all of
 * `service-down` would hide the API next to it. An alert names its service in
 * `a.service` (the id, or the unit without ".service").
 */
/** Does this host's muteServices list quiet the service with this id? */
export function serviceMuted(id, services) {
  if (!id || !services?.length) return false;
  return services.some((x) => (x.endsWith('*') ? id.startsWith(x.slice(0, -1)) : x === id));
}

export function applyMutes(alerts, mute, services) {
  if (!mute?.length && !services?.length) return alerts;
  const kinds = new Set(mute || []);
  // A trailing * matches a prefix: "odysseus-*" quiets a whole compose project.
  const exact = new Set((services || []).filter((x) => !x.endsWith('*')));
  const prefixes = (services || []).filter((x) => x.endsWith('*')).map((x) => x.slice(0, -1));
  const quiet = (svc) => exact.has(svc) || prefixes.some((p) => svc.startsWith(p));
  return alerts.filter((a) => !kinds.has(a.kind) && !(a.service && quiet(a.service)));
}

/** err beats warn beats ok — for rolling a list of things up into one word. */
export const worst = (list) => (list.some((a) => a.severity === 'err') ? 'err'
  : list.some((a) => a.severity === 'warn') ? 'warn' : 'ok');

export const fmtBytes = (n) => {
  if (!Number.isFinite(n)) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let v = n; let i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i += 1; }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${u[i]}`;
};

export const fmtUptime = (s) => {
  if (!Number.isFinite(s) || s <= 0) return '—';
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  return `${m}m`;
};

/**
 * /etc/os-release, properly: values may be double- or single-quoted or bare,
 * may contain escaped quotes, and comment lines are allowed. PRETTY_NAME is
 * what the distribution wants shown ("Zorin OS 18.1", "Ubuntu 24.04.1 LTS");
 * without it, NAME plus VERSION (or VERSION_ID). Null when neither exists —
 * never "Linux", which is true of every machine here and says nothing.
 */
export function parseOsRelease(text) {
  const kv = {};
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v.at(-1) === v[0]) v = v.slice(1, -1);
    kv[m[1]] = v.replace(/\\(["'$`\\])/g, '$1');
  }
  const pretty = kv.PRETTY_NAME?.trim();
  if (pretty && pretty !== 'Linux') return pretty;
  const composed = [kv.NAME, kv.VERSION || kv.VERSION_ID].filter(Boolean).join(' ').trim();
  return composed || null;
}

/**
 * The best OS name among several candidates. A bare kernel string
 * ("Linux 7.0.0-31-generic", "Linux") is what platform.system() gives you and
 * is only used when nothing names the distribution.
 */
export function pickOs(...candidates) {
  const list = candidates.map((c) => (typeof c === 'string' ? c.trim() : '')).filter(Boolean);
  return list.find((c) => !/^linux\b/i.test(c)) || list[0] || null;
}

/** /dev/sda1 -> sda, /dev/nvme0n1p2 -> nvme0n1, /dev/mmcblk0p1 -> mmcblk0. */
export function parentDisk(dev) {
  const name = String(dev || '').replace(/^\/dev\//, '');
  if (!name) return null;
  const m = name.match(/^(nvme\d+n\d+|mmcblk\d+)(p\d+)?$/);
  if (m) return m[1];
  const sd = name.match(/^((?:s|v|xv|h)d[a-z]+)\d*$/);
  if (sd) return sd[1];
  return name;
}

/**
 * Join a host's mounted filesystems to its physical disks: each filesystem
 * gets the model of the disk it lives on, and each disk says whether anything
 * is mounted from it. A disk with nothing mounted is still listed — a spare
 * SSD or an enclosure that was plugged in but not mounted is exactly what you
 * would want to find on this page.
 */
export function joinStorage(disks, drives) {
  const byName = new Map((drives || []).map((d) => [d.device, d]));
  const used = new Set();
  const fs = (disks || []).map((d) => {
    const parent = d.disk || parentDisk(d.device);
    if (parent) used.add(parent);
    const drive = byName.get(parent);
    return { ...d, disk: parent || null, model: d.model || drive?.model || null };
  });
  const dr = (drives || []).map((d) => ({ ...d, mounted: used.has(d.device) }));
  return { disks: fs, drives: dr };
}
