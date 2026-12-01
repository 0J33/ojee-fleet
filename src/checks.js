/**
 * "Should be running": a curated list per machine of what must be true, checked on that machine.
 *
 * Fleet already lists every container and unit a host reports. That says what IS there, not what
 * SHOULD be: a timer that stopped firing, a cron backup that has failed every hour for months, a
 * user unit that never came back after a reboot are all invisible in a raw list. Each machine
 * keeps a small manifest of the things that matter on it, and the satellite (which runs on the
 * machine, as the user) evaluates it.
 *
 *   ~/.config/ojee-fleet-satellite/manifest.json   (FLEET_MANIFEST overrides)
 *   { "checks": [
 *     { "id": "ha-agent", "label": "Console HA agent", "type": "unit", "unit": "ojee-ha-agent", "user": true },
 *     { "id": "jobs", "label": "Jobs daily run", "type": "timer", "unit": "jobs-daily", "user": true, "maxAgeH": 26 },
 *     { "id": "backup", "label": "Stack backup", "type": "log", "path": "~/stack/backup.log", "ok": "backup complete", "maxAgeH": 2 },
 *     { "id": "snap", "label": "Health backup", "type": "file-age", "path": "/data/backup/latest.tar.gz", "maxAgeH": 7 },
 *     { "id": "site", "label": "rep.", "type": "http", "url": "https://example/", "expect": 200 },
 *     { "id": "lag", "label": "rep replication lag", "type": "cmd", "argv": ["/usr/local/bin/rep-lag"], "timeoutS": 10 }
 *   ] }
 *
 * Every check: `severity` (warn | err, default warn), `group` (shown as a heading), `critical`.
 * The manifest is a local file on the machine and carries no secrets.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

const expand = (p) => String(p || '').replace(/^~(?=\/|$)/, os.homedir());

export function manifestPath(env = process.env) {
  return expand(env.FLEET_MANIFEST || '~/.config/ojee-fleet-satellite/manifest.json');
}

export function loadManifest(file = manifestPath()) {
  try {
    const m = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(m.checks) ? m.checks.filter((c) => c && c.id && c.type) : [];
  } catch {
    return null;
  }
}

function run(argv, timeoutS = 10) {
  return new Promise((resolve) => {
    execFile(argv[0], argv.slice(1), { timeout: timeoutS * 1000, maxBuffer: 256 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, out: String(stdout || ''), err: String(stderr || ''), timedOut: !!err?.killed });
    });
  });
}

const ago = (ms) => {
  const m = Math.round(ms / 60000);
  return m < 90 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};

/** systemctl show for one unit as a key=value map. */
async function show(unit, user, props) {
  const r = await run(['systemctl', ...(user ? ['--user'] : []), 'show', unit, ...props.flatMap((p) => ['-p', p])]);
  const out = {};
  for (const l of r.out.split('\n')) { const i = l.indexOf('='); if (i > 0) out[l.slice(0, i)] = l.slice(i + 1); }
  return out;
}

/** systemd's "Tue 2026-12-01 02:00:01 EET" (or "n/a"), as ms. */
const sdTime = (s) => {
  if (!s || s === 'n/a' || s === '0') return null;
  if (/^@\d+$/.test(s)) return Number(s.slice(1)) * 1000;
  const t = Date.parse(s.replace(/^\w{3} /, '').replace(/ ([A-Z]{2,5})$/, ''));
  return Number.isFinite(t) ? t : null;
};

const CHECKS = {
  async unit(c) {
    const s = await show(c.unit.includes('.') ? c.unit : `${c.unit}.service`, c.user, ['ActiveState', 'SubState', 'UnitFileState', 'NRestarts']);
    const ok = s.ActiveState === 'active';
    const restarts = Number(s.NRestarts || 0);
    return { ok, detail: ok ? (restarts > 5 ? `running · ${restarts} restarts` : 'running') : `${s.ActiveState || 'unknown'}${s.SubState ? ` (${s.SubState})` : ''}${s.UnitFileState && s.UnitFileState !== 'enabled' ? ` · ${s.UnitFileState}` : ''}` };
  },

  async timer(c) {
    const timer = c.unit.endsWith('.timer') ? c.unit : `${c.unit}.timer`;
    const service = c.service || timer.replace(/\.timer$/, '.service');
    const [t, s] = await Promise.all([
      show(timer, c.user, ['ActiveState', 'LastTriggerUSec', 'NextElapseUSecRealtime']),
      show(service, c.user, ['Result', 'ExecMainStatus', 'ActiveState']),
    ]);
    if (t.ActiveState !== 'active') return { ok: false, detail: `timer ${t.ActiveState || 'missing'}` };
    const last = sdTime(t.LastTriggerUSec);
    const next = sdTime(t.NextElapseUSecRealtime);
    const failed = s.Result && !['success', ''].includes(s.Result) && s.ActiveState !== 'activating';
    // A timer that has not run yet but is scheduled (a new daily one) is fine; one with no next
    // run is stuck (systemd's "elapsed": an interval timer whose boot delay passed before it started).
    if (!last && next && next > Date.now()) {
      return { ok: !failed, detail: `not run yet · next ${new Date(next).toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit' })}` };
    }
    const late = c.maxAgeH && (!last || Date.now() - last > c.maxAgeH * 3600_000);
    return {
      ok: !failed && !late,
      detail: [last ? `ran ${ago(Date.now() - last)}` : 'never ran', failed ? `last run ${s.Result} (exit ${s.ExecMainStatus})` : null, late ? `expected every ${c.maxAgeH} h` : null].filter(Boolean).join(' · '),
      at: last,
    };
  },

  async 'file-age'(c) {
    try {
      const st = await fsp.stat(expand(c.path));
      const age = Date.now() - st.mtimeMs;
      return { ok: !c.maxAgeH || age <= c.maxAgeH * 3600_000, detail: `updated ${ago(age)}`, at: st.mtimeMs };
    } catch {
      return { ok: false, detail: 'missing' };
    }
  },

  /** A log a cron job appends to: fresh, and its last line says it worked. */
  async log(c) {
    const p = expand(c.path);
    let st; let text;
    try {
      st = await fsp.stat(p);
      const fh = await fsp.open(p, 'r');
      const len = Math.min(st.size, 8192);
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, st.size - len);
      await fh.close();
      text = buf.toString('utf8');
    } catch {
      return { ok: false, detail: 'no log' };
    }
    const last = text.trim().split('\n').pop() || '';
    const age = Date.now() - st.mtimeMs;
    const good = c.ok ? new RegExp(c.ok, 'i').test(last) : true;
    const late = c.maxAgeH && age > c.maxAgeH * 3600_000;
    return { ok: good && !late, detail: good ? `ok · ${ago(age)}` : `last line: ${last.slice(0, 100)}`, at: st.mtimeMs };
  },

  async http(c) {
    const t0 = Date.now();
    try {
      const r = await fetch(c.url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout((c.timeoutS || 8) * 1000) });
      const expect = [].concat(c.expect || [200, 301, 302, 308]);
      return { ok: expect.includes(r.status), detail: `HTTP ${r.status} · ${Date.now() - t0} ms` };
    } catch (e) {
      return { ok: false, detail: e.name === 'TimeoutError' ? 'timed out' : (e.cause?.code || e.message) };
    }
  },

  /** A command of the machine's own (from its local manifest): exit 0 is ok, its first line is the detail. */
  async cmd(c) {
    const r = await run(c.argv.map(expand), c.timeoutS || 10);
    const line = (r.out.trim() || r.err.trim()).split('\n')[0].slice(0, 120);
    return { ok: r.code === 0, detail: r.timedOut ? 'timed out' : (line || `exit ${r.code}`) };
  },
};

/** Evaluate every check of a manifest. Never throws: a broken check is a failed check. */
export async function evaluate(checks) {
  return Promise.all((checks || []).map(async (c) => {
    const base = { id: String(c.id), label: c.label || c.id, group: c.group || null, severity: c.severity === 'err' ? 'err' : 'warn', critical: !!c.critical };
    const fn = CHECKS[c.type];
    if (!fn) return { ...base, ok: null, detail: `unknown check type ${c.type}` };
    try {
      return { ...base, ...(await fn(c)) };
    } catch (e) {
      return { ...base, ok: false, detail: e.message };
    }
  }));
}

let cache = null;
/** The machine's checks, evaluated at most once a minute (a timer's state does not move faster). */
export async function machineChecks({ maxAgeMs = 60_000, file = manifestPath() } = {}) {
  if (cache && Date.now() - cache.at < maxAgeMs && cache.file === file) return cache.v;
  const m = loadManifest(file);
  const v = m ? { at: Date.now(), checks: await evaluate(m) } : null;
  cache = { at: Date.now(), v, file };
  return v;
}

export { CHECKS, sdTime };
export const manifestDir = () => path.dirname(manifestPath());
