/**
 * Console HA: which node serves the console, read from each node's ha-agent.
 *
 * The console stack runs on two nodes (pavilion preferred, prodesk standby) behind a tailnet VIP.
 * Each node's `ojee-ha-agent` serves its view as JSON on <tailnet-ip>:8399 (read only, tailnet
 * only). A host opts in with `"ha": "http://<ip>:8399/status"` in fleet.json, and the preferred
 * node also says `"haPreferred": true`.
 *
 * What this changes on the page:
 *   - the card says Serving / Standby / Not serving for the console;
 *   - on a standby node the singletons (n8n, aios, ...) are stopped on purpose: they are shown
 *     as standby, not as services that are down;
 *   - alerts: the agent not answering, the node's console stack unhealthy, the console failed
 *     over to the non-preferred node, and nobody holding the VIP at all.
 */

const TIMEOUT_MS = 4000;
/** A status file older than this means the agent's loop is stuck. */
const STALE_S = 90;

export async function fetchHa(url, now = Date.now()) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    const s = await res.json();
    const age = Number.isFinite(s.at) ? Math.max(0, Math.round(now / 1000 - s.at)) : null;
    return {
      ok: true,
      role: s.role || 'unknown',
      healthy: s.healthy === true,
      serving: s.primary === s.node,
      primary: s.primary || 'none',
      advertising: s.advertising === true,
      seeded: s.seeded === true,
      hold: s.hold === true,
      peerReachable: s.peer_reachable === true,
      stackOk: s.stack_ok === true,
      linkOk: s.link_ok === true,
      singletons: s.singletons || {},
      singletonContainers: s.singleton_containers || [],
      pinned: s.pinned_here || [],
      peer: s.peer || null,
      preferred: s.preferred || null,
      ageS: age,
      stale: age != null && age > STALE_S,
    };
  } catch (e) {
    return { ok: false, error: e.name === 'TimeoutError' || e.name === 'AbortError' ? 'timed out' : (e.message || String(e)) };
  }
}

/**
 * Mark a standby node's stopped singletons as standby (ok, not down). Only while the agent
 * says it is the follower: on the leader a stopped singleton is a real outage.
 */
export function markStandby(services, ha) {
  if (!ha?.ok || ha.role !== 'follower' || !Array.isArray(services)) return services;
  const names = new Set(ha.singletonContainers);
  return services.map((s) => (names.has(s.id) || names.has(s.name)
    ? { ...s, ok: true, standby: true, detail: `standby · runs on ${ha.primary !== 'none' ? ha.primary : 'the leader'}` }
    : s));
}

/** Alerts from one node's HA view. `host` is the fleet host config, `name` its display name. */
export function haAlerts(ha, host, name) {
  if (!host?.ha) return [];
  const out = [];
  if (!ha?.ok) {
    out.push({ kind: 'ha-agent', severity: 'warn', key: 'ha-agent', text: `Console HA agent is not answering on ${name}`, hint: ha?.error });
    return out;
  }
  if (ha.stale) {
    out.push({ kind: 'ha-agent', severity: 'warn', key: 'ha-agent', text: `Console HA agent on ${name} stopped updating`, hint: `last update ${ha.ageS} s ago` });
  }
  if (!ha.healthy) {
    const why = [!ha.stackOk && 'console stack not answering', !ha.linkOk && 'network link lossy'].filter(Boolean).join(', ');
    out.push({ kind: 'ha-unhealthy', severity: 'warn', key: 'ha-unhealthy', text: `${name} cannot serve the console`, hint: why || undefined });
  } else if (!ha.seeded) {
    out.push({ kind: 'ha-unhealthy', severity: 'warn', key: 'ha-unhealthy', text: `${name} has no synced state yet and cannot take over` });
  }
  if (ha.serving && ha.role === 'leader' && !host.haPreferred) {
    out.push({ kind: 'ha-failover', severity: 'warn', key: 'ha-failover', text: `The console failed over to ${name}`,
      hint: ha.peer ? `${ha.peer} takes it back after 10 healthy minutes` : undefined });
  }
  if (host.haPreferred && ha.primary === 'none') {
    out.push({ kind: 'ha-no-primary', severity: 'err', blocking: true, key: 'ha-no-primary', text: 'No node is serving the console', hint: 'neither node advertises the VIP' });
  }
  if (ha.hold) {
    out.push({ kind: 'ha-agent', severity: 'warn', key: 'ha-hold', text: `Console HA is on hold on ${name}`, hint: 'failover is frozen until the hold file is removed' });
  }
  return out;
}
