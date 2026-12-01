import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluate, loadManifest, sdTime } from '../src/checks.js';
import { deriveAlerts } from '../src/normalize.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-checks-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

test('file-age, log, cmd and unknown checks', async () => {
  const f = path.join(dir, 'snap'); fs.writeFileSync(f, 'x');
  const log = path.join(dir, 'backup.log'); fs.writeFileSync(log, 'old line\n/bin/sh: backup.sh: Permission denied\n');
  const good = path.join(dir, 'good.log'); fs.writeFileSync(good, 'x\n[2026-12-01] backup complete -> /d\n');
  const r = await evaluate([
    { id: 'a', type: 'file-age', path: f, maxAgeH: 1 },
    { id: 'b', type: 'file-age', path: path.join(dir, 'nope'), maxAgeH: 1 },
    { id: 'c', type: 'log', path: log, ok: 'backup complete', maxAgeH: 2 },
    { id: 'd', type: 'log', path: good, ok: 'backup complete', maxAgeH: 2 },
    { id: 'e', type: 'cmd', argv: ['/bin/sh', '-c', 'echo lag 3s; exit 0'] },
    { id: 'f', type: 'cmd', argv: ['/bin/sh', '-c', 'echo lag 900s; exit 1'], severity: 'err' },
    { id: 'g', type: 'martian' },
  ]);
  const by = Object.fromEntries(r.map((x) => [x.id, x]));
  assert.equal(by.a.ok, true);
  assert.equal(by.b.ok, false);
  assert.equal(by.c.ok, false);
  assert.match(by.c.detail, /Permission denied/);
  assert.equal(by.d.ok, true);
  assert.deepEqual([by.e.ok, by.e.detail], [true, 'lag 3s']);
  assert.deepEqual([by.f.ok, by.f.severity], [false, 'err']);
  assert.equal(by.g.ok, null);
});

test('a missing manifest is null, not an empty list', () => {
  assert.equal(loadManifest(path.join(dir, 'none.json')), null);
  fs.writeFileSync(path.join(dir, 'm.json'), JSON.stringify({ checks: [{ id: 'x', type: 'unit', unit: 'y' }, { nope: 1 }] }));
  assert.equal(loadManifest(path.join(dir, 'm.json')).length, 1);
});

test('systemd timestamps', () => {
  assert.equal(sdTime('n/a'), null);
  assert.equal(sdTime('@1796083726'), 1796083726000);
  assert.ok(Number.isFinite(sdTime('Tue 2026-12-01 02:00:01 EET')));
});

test('a failing check is an alert with its own text; ok and unknown are not', () => {
  const h = { name: 'pavilion', online: true, at: Date.now(), disks: [], services: [],
    checks: [{ id: 'backup', label: 'Stack backup', ok: false, detail: 'last line: Permission denied', severity: 'warn' }, { id: 'u', label: 'x', ok: true }, { id: 'v', label: 'y', ok: null }] };
  const a = deriveAlerts(h);
  assert.deepEqual(a.map((x) => [x.kind, x.key]), [['check', 'check:backup']]);
  assert.match(a[0].text, /Stack backup on pavilion: last line: Permission denied/);
});

test('the deployment config carries the per-kind holds to the poller', async () => {
  const { loadConfig } = await import('../src/config.js');
  const cfg = loadConfig();
  assert.equal(cfg.sustain.byKind['unit-failed'].ms, 30 * 60_000);
  assert.equal(cfg.sustain.byKind.check.ms, 5 * 60_000);
});
