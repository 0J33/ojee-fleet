import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { readGames, mcPing, control, gamesFor, GAME_ACTIONS } from '../src/games.js';

const host = { id: 'disinteg', kind: 'teg', origin: 'https://teg.example', token: 't', games: { minecraftPing: '127.0.0.1:1' } };

const TEG = {
  '/api/games': { games: [
    { id: 'minecraft', name: 'Minecraft', state: 'running', running: true, detail: 'Cube Warper', version: 'v1.14', pack_id: 'cubewarper', host: 'mc.ojee.net', port: 25565, reachable: true },
    { id: 'terraria', name: 'Terraria', state: 'running', running: true, reachable: true, detail: 'Calamity', uptime: 100, memory_mb: 749 },
    { id: 'factorio', name: 'Factorio', state: 'running', running: true, reachable: true, uptime: 50, memory_mb: 8 },
  ] },
  '/api/services': { minecraft: { active: true, memory: 5e9, uptime: 3600 } },
  '/api/games/terraria/status': { players_online: 1, max_players: 8, players: [{ name: 'teg' }] },
  '/api/games/minecraft/packs': { servers: [{ id: 'atm', name: 'All The Mods 10', version: 'v1.4' }, { id: 'cubewarper', name: 'Cube Warper', version: 'v1.14' }] },
};

test('readGames merges teg, services, players and packs', async () => {
  const games = await readGames(host, { get: async (_h, p) => TEG[p] ?? null, ping: async () => ({ online: 2, max: 20, names: ['a', 'b'] }) });
  const mc = games.find((g) => g.id === 'minecraft');
  assert.equal(mc.pack, 'cubewarper');
  assert.equal(mc.memory, 5e9);
  assert.equal(mc.uptime, 3600);
  assert.deepEqual(mc.players, { online: 2, max: 20, names: ['a', 'b'] });
  assert.equal(mc.packs.length, 2);
  assert.deepEqual(mc.actions, GAME_ACTIONS.minecraft);
  const tr = games.find((g) => g.id === 'terraria');
  assert.deepEqual(tr.players, { online: 1, max: 8, names: ['teg'] });
  assert.equal(tr.memory, 749 * 1048576);
  // Factorio idles swapped out: a few MB of RSS is not shown as its memory
  assert.equal(games.find((g) => g.id === 'factorio').memory, null);
});

test('readGames is null when teg does not answer', async () => {
  assert.equal(await readGames(host, { get: async () => null, ping: async () => null }), null);
});

test('mcPing reads a server-list status response', async () => {
  const srv = net.createServer((s) => {
    s.once('data', () => {
      const json = Buffer.from(JSON.stringify({ players: { online: 3, max: 20, sample: [{ name: 'x' }] } }));
      s.write(Buffer.concat([Buffer.from([0x00, 0x00]), json]));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const v = await mcPing(`127.0.0.1:${srv.address().port}`, 2000);
  srv.close();
  assert.deepEqual(v, { online: 3, max: 20, names: ['x'] });
});

test('mcPing gives null when nothing listens', async () => {
  assert.equal(await mcPing('127.0.0.1:1', 1000), null);
});

test('control forwards only whitelisted actions and known packs', async () => {
  await assert.rejects(control(host, 'doom', 'start'), /unknown game/);
  await assert.rejects(control(host, 'terraria', 'switch'), /does not switch/);
  await assert.rejects(control(host, 'minecraft', 'start'), /does not start/);
  // packs come from the last read; an unknown pack never reaches the box
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    const p = new URL(url).pathname;
    if (!opts.method) return { ok: true, json: async () => TEG[p] ?? {} };
    calls.push({ p, body: JSON.parse(opts.body), auth: opts.headers.authorization });
    return { ok: true, status: 200, json: async () => ({ message: 'switching' }) };
  };
  try {
    await gamesFor({ ...host, games: {} }, 1);    // fills the pack list (no ping)
    await assert.rejects(control(host, 'minecraft', 'switch', 'nope'), /unknown pack/);
    const out = await control(host, 'minecraft', 'switch', 'atm');
    assert.equal(out.message, 'switching');
    assert.deepEqual(calls, [{ p: '/api/games/minecraft/control', body: { action: 'switch', pack: 'atm' }, auth: 'Bearer t' }]);
  } finally {
    globalThis.fetch = realFetch;
  }
});
