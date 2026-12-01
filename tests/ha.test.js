/**
 * Console HA on the Machines page and pressure (PSI) alerts.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { Poller, ADAPTERS } from '../src/poller.js';
import { markStandby, haAlerts } from '../src/ha.js';
import { parsePressure } from '../src/adapters/local.js';
import { deriveAlerts, LIMITS, HYSTERESIS_BY_KIND } from '../src/normalize.js';

const SINGLE = ['aios', 'n8n', 'ojee-health', 'ojee-music'];
const view = (over = {}) => ({
  ok: true, role: 'follower', healthy: true, serving: false, primary: 'pavilion', advertising: false,
  seeded: true, hold: false, peerReachable: true, stackOk: true, linkOk: true,
  singletons: { n8n: false, aios: false }, singletonContainers: SINGLE, pinned: [], peer: 'pavilion', ...over,
});
const svc = (id, ok) => ({ id, name: id, ok });

test('a follower\'s stopped singletons are standby, not down', () => {
  const out = markStandby([svc('n8n', false), svc('caddy', true), svc('aios', false), svc('home', false)], view());
  assert.deepEqual(out.map((s) => [s.id, s.ok, !!s.standby]), [
    ['n8n', true, true], ['caddy', true, false], ['aios', true, true], ['home', false, false],
  ]);
  assert.match(out[0].detail, /runs on pavilion/);
});

test('on the leader a stopped singleton stays an outage', () => {
  const out = markStandby([svc('n8n', false)], view({ role: 'leader', serving: true }));
  assert.equal(out[0].ok, false);
  assert.equal(out[0].standby, undefined);
});

test('an agent that does not answer marks nothing standby', () => {
  const out = markStandby([svc('n8n', false)], { ok: false, error: 'timed out' });
  assert.equal(out[0].ok, false);
});

test('HA alerts', () => {
  const pref = { id: 'pavilion', ha: 'x', haPreferred: true };
  const other = { id: 'prodesk', ha: 'x' };
  const kinds = (a) => a.map((x) => x.kind).sort();
  assert.deepEqual(haAlerts(view(), other, 'prodesk'), []);
  assert.deepEqual(haAlerts(view({ role: 'leader', serving: true, primary: 'pavilion' }), pref, 'pavilion'), []);
  assert.deepEqual(kinds(haAlerts(view({ role: 'leader', serving: true, primary: 'prodesk' }), other, 'prodesk')), ['ha-failover']);
  assert.deepEqual(kinds(haAlerts(view({ healthy: false, stackOk: false }), other, 'prodesk')), ['ha-unhealthy']);
  assert.deepEqual(kinds(haAlerts(view({ seeded: false }), other, 'prodesk')), ['ha-unhealthy']);
  assert.deepEqual(kinds(haAlerts({ ok: false, error: 'timed out' }, other, 'prodesk')), ['ha-agent']);
  const none = haAlerts(view({ role: 'leader', primary: 'none' }), pref, 'pavilion');
  assert.deepEqual(kinds(none), ['ha-no-primary']);
  assert.equal(none[0].severity, 'err');
  // only the preferred node raises "nobody serves", so it is one alert, not two
  assert.deepEqual(haAlerts(view({ primary: 'none' }), other, 'prodesk'), []);
  assert.deepEqual(haAlerts(view(), { id: 'loq' }, 'loq'), []);
});

test('the poller reads HA, marks standby and keeps the host green', async () => {
  ADAPTERS.fakeha = {
    async probe(host) {
      return { id: host.id, name: host.id, kind: 'fakeha', online: true, at: Date.now(), services: [svc('n8n', false), svc('caddy', true)], alerts: [], disks: [] };
    },
  };
  const host = { id: 'prodesk', kind: 'fakeha', ha: 'http://ha/status' };
  const p = new Poller({ hosts: [host], sustain: { ms: 0, checks: 1 } });
  p.fetchHa = async () => view();
  await p.probeOne(host);
  const h = p.snapshot().hosts[0];
  assert.equal(h.status, 'ok');
  assert.equal(h.ha.role, 'follower');
  assert.equal(h.services.find((s) => s.id === 'n8n').standby, true);

  p.fetchHa = async () => view({ role: 'leader', serving: true, primary: 'prodesk' });
  await p.probeOne(host);
  const h2 = p.snapshot().hosts[0];
  assert.deepEqual(h2.alerts.map((a) => a.kind).sort(), ['ha-failover', 'service-down']);
});

test('PSI parsing', () => {
  const t = 'some avg10=88.18 avg60=87.45 avg300=85.79 total=14933023458\nfull avg10=80.71 avg60=78.25 avg300=74.84 total=13579066362\n';
  assert.deepEqual(parsePressure(t), { some: { avg10: 88.18, avg60: 87.45, avg300: 85.79 }, full: { avg10: 80.71, avg60: 78.25, avg300: 74.84 } });
  assert.equal(parsePressure(''), null);
});

test('pressure alerts, held for a quarter of an hour', () => {
  const h = { name: 'pavilion', online: true, at: Date.now(), disks: [], services: [] };
  assert.deepEqual(deriveAlerts({ ...h, pressure: { io: 87, mem: 2 } }).map((a) => a.kind), ['io-pressure']);
  assert.deepEqual(deriveAlerts({ ...h, pressure: { io: 10, mem: 25 } }).map((a) => a.kind), ['mem-pressure']);
  assert.deepEqual(deriveAlerts({ ...h, pressure: null }), []);
  assert.equal(HYSTERESIS_BY_KIND['io-pressure'].ms, LIMITS.pressureHoldMs);
});
