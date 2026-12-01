/**
 * Game servers on a teg host (disinteg): Minecraft (one modpack at a time), Terraria, Factorio.
 *
 * The teg dashboard API is the one door: it holds the shared game password and forwards to
 * mc-api (:5000) and terraria-api (:5006) on the box, so fleet never sees that secret.
 *
 *   GET  /api/games                       state, pack/world, uptime, RAM (Terraria, Factorio)
 *   GET  /api/games/terraria/status       players online, with names
 *   GET  /api/games/minecraft/packs       the packs /switch accepts
 *   GET  /api/services                    the Minecraft java process: RAM, uptime
 *   POST /api/games/<id>/control          {action, pack}
 *
 * Minecraft players come from a server-list ping straight to the server (host.games.minecraftPing,
 * "ip:port" on the tailnet); RCON and query are off there. Factorio has no player source (no RCON).
 *
 * Read at most once a minute: games change slowly and every read is a trip to Canada.
 */

import net from 'node:net';

const EVERY_MS = 60_000;
const cache = new Map();   // host id -> { at, v }

/** What each game accepts. Nothing else is forwarded. */
export const GAME_ACTIONS = {
  minecraft: ['switch', 'restart', 'stop'],
  terraria: ['start', 'stop', 'restart'],
  factorio: ['start', 'stop', 'restart'],
};

async function tegGet(host, pathname, timeoutMs = 10_000) {
  try {
    const r = await fetch(new URL(pathname, host.origin), {
      headers: host.token ? { authorization: `Bearer ${host.token}` } : {},
      signal: AbortSignal.timeout(timeoutMs),
    });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

const varint = (n) => {
  const b = [];
  do { let x = n & 0x7f; n >>>= 7; if (n) x |= 0x80; b.push(x); } while (n);
  return Buffer.from(b);
};
const packet = (id, body) => {
  const d = Buffer.concat([varint(id), body]);
  return Buffer.concat([varint(d.length), d]);
};

/** Minecraft server-list ping: { online, max, names } or null. */
export function mcPing(target, timeoutMs = 5000) {
  const [hostname, p] = String(target || '').split(':');
  const port = Number(p) || 25565;
  if (!hostname) return Promise.resolve(null);
  return new Promise((resolve) => {
    let buf = Buffer.alloc(0);
    let done = false;
    const finish = (v) => { if (!done) { done = true; sock.destroy(); resolve(v); } };
    const sock = net.connect(port, hostname, () => {
      const h = Buffer.from(hostname);
      sock.write(packet(0, Buffer.concat([varint(767), varint(h.length), h, Buffer.from([port >> 8, port & 255]), varint(1)])));
      sock.write(packet(0, Buffer.alloc(0)));
    });
    sock.setTimeout(timeoutMs, () => finish(null));
    sock.on('error', () => finish(null));
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      const i = buf.indexOf('{');
      const j = buf.lastIndexOf('}');
      if (i < 0 || j <= i) return;
      try {
        const o = JSON.parse(buf.subarray(i, j + 1).toString('utf8'));
        finish({ online: o.players?.online ?? 0, max: o.players?.max ?? null,
          names: (o.players?.sample || []).map((s) => s.name).filter(Boolean) });
      } catch { /* not all of it yet */ }
    });
  });
}

/** One shape per game for the UI. */
export async function readGames(host, { ping = mcPing, get = tegGet } = {}) {
  const [g, services, terraria, packs] = await Promise.all([
    get(host, '/api/games'),
    get(host, '/api/services'),
    get(host, '/api/games/terraria/status'),
    get(host, '/api/games/minecraft/packs'),
  ]);
  if (!g?.games) return null;
  const out = [];
  for (const x of g.games) {
    const game = {
      id: x.id, name: x.name, running: !!x.running, state: x.state || (x.running ? 'running' : 'offline'),
      reachable: x.reachable !== false, detail: x.detail || null, version: x.version || null,
      address: x.host ? `${x.host}${x.port ? `:${x.port}` : ''}` : null,
      uptime: Number.isFinite(x.uptime) ? x.uptime : null,
      memory: Number.isFinite(x.memory_mb) ? x.memory_mb * 1048576 : null,
      players: null, error: x.error || null,
      actions: GAME_ACTIONS[x.id] || [],
    };
    if (x.id === 'minecraft') {
      game.pack = x.pack_id || null;
      game.target = x.target || null;
      game.packs = (packs?.servers || []).map((p) => ({ id: p.id, name: p.name, version: p.version }));
      const proc = services?.minecraft;
      if (proc?.active) {
        game.memory = Number.isFinite(proc.memory) ? proc.memory : null;
        game.uptime = Number.isFinite(proc.uptime) ? proc.uptime : null;
      }
      if (game.running && host.games?.minecraftPing) game.players = await ping(host.games.minecraftPing);
    }
    if (x.id === 'terraria' && terraria && !terraria.error) {
      game.players = { online: terraria.players_online ?? (terraria.players || []).length,
        max: terraria.max_players ?? terraria.world?.maxplayers ?? null,
        names: (terraria.players || []).map((p) => p.name).filter(Boolean) };
    }
    // Factorio's process idles swapped out, so its RSS (a few MB) says nothing useful.
    if (x.id === 'factorio' && game.memory != null && game.memory < 64 * 1048576) game.memory = null;
    out.push(game);
  }
  return out;
}

/** The host's games, refreshed at most once a minute; the last good answer survives a miss. */
export async function gamesFor(host, now = Date.now()) {
  const c = cache.get(host.id);
  if (c && now - c.at < EVERY_MS) return c.v;
  const v = await readGames(host).catch(() => null);
  cache.set(host.id, { at: now, v: v || c?.v || null });
  return v || c?.v || null;
}

export const forget = (hostId) => cache.delete(hostId);

/** Forward one whitelisted action to the teg API. Throws with a message a person can read. */
export async function control(host, game, action, pack) {
  const allowed = GAME_ACTIONS[game];
  if (!allowed) throw Object.assign(new Error('unknown game'), { status: 404 });
  if (!allowed.includes(action)) throw Object.assign(new Error(`${game} does not ${action}`), { status: 400 });
  const body = { action };
  if (game === 'minecraft' && action === 'switch') {
    const known = (cache.get(host.id)?.v || []).find((g) => g.id === 'minecraft')?.packs || [];
    if (!known.some((p) => p.id === pack)) throw Object.assign(new Error('unknown pack'), { status: 400 });
    body.pack = pack;
  }
  const r = await fetch(new URL(`/api/games/${game}/control`, host.origin), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(host.token ? { authorization: `Bearer ${host.token}` } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(95_000),
  });
  const out = await r.json().catch(() => ({}));
  forget(host.id);
  if (!r.ok) throw Object.assign(new Error(out.error || out.message || `HTTP ${r.status}`), { status: r.status });
  return out;
}
