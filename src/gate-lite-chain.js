/**
 * gate-lite-chain.js — analysis of several Gate lite proxies chained
 * together (e.g. an edge Gate forwarding to regional Gates). Pure functions,
 * no DOM, no dependencies beyond gate-lite-config.js.
 *
 * A proxy is described as:
 *   { id: string, name: string, addresses: string[], model }
 * where `addresses` are the host:port values other proxies use to reach it
 * (e.g. "10.0.0.5:25565"), and `model` is a gate-lite-config model.
 *
 * A route on proxy A whose backend equals one of proxy B's addresses is a
 * link A → B. Gate lite forwards the player's original virtual host, so B
 * routes the same host names again.
 */
import { DEFAULT_TRUSTED_PROXIES, ipInCidr, parseBackend, parseIp } from './gate-lite-config.js';

/** Canonical "host:port" form for comparing addresses, or null if invalid. */
export function normalizeAddress(addr) {
  const parsed = parseBackend(String(addr ?? '').trim());
  if (parsed.error) return null;
  const host = parsed.host.toLowerCase().replace(/\.$/, '');
  return host.includes(':') ? `[${host}]:${parsed.port}` : `${host}:${parsed.port}`;
}

/** Gate-style host matching: case-insensitive, `*` = any run of characters, `?` = one character. */
export function hostMatches(pattern, host) {
  const re = String(pattern)
    .toLowerCase()
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${re}$`).test(String(host).toLowerCase().replace(/\.$/, ''));
}

/** Index of the first route of `model` that matches `host`, or -1. */
export function firstMatchingRoute(model, host) {
  return model.routes.findIndex((r) => r.hosts.some((p) => hostMatches(p, host)));
}

const isWildcard = (h) => /[*?]/.test(h);

/**
 * Analyse how proxies link to each other and find configuration problems.
 *
 * Returns {
 *   links:  [{ from, routeIndex, backend, to }],
 *   issues: [{ level: 'error'|'warning', code, proxyId, routeIndex|null,
 *              relatedProxyId|null, message }],
 *   tree:   [{ proxyId, routes: [RouteNode] }]   // entry proxies and the paths from them
 *   proxyForBackend(backend) -> proxyId | null
 * }
 * RouteNode = { proxyId, routeIndex, route,
 *               backends: [{ backend, proxyId?, cycle?, children?: RouteNode[] }] }
 *
 * `proxyId`/`routeIndex` on an issue point at the route where the problem
 * should be fixed or shown (usually the upstream route).
 */
export function analyzeChain(proxies) {
  const byId = new Map(proxies.map((p) => [p.id, p]));
  const nameOf = (id) => byId.get(id)?.name || id;
  const issues = [];
  const seen = new Set();
  const issue = (level, code, proxyId, routeIndex, relatedProxyId, message) => {
    const key = `${code}|${proxyId}|${routeIndex}|${message}`;
    if (seen.has(key)) return;
    seen.add(key);
    issues.push({ level, code, proxyId, routeIndex, relatedProxyId, message });
  };

  // Address -> proxy
  const addressIndex = new Map();
  for (const p of proxies) {
    for (const addr of p.addresses || []) {
      const key = normalizeAddress(addr);
      if (!key) continue;
      const other = addressIndex.get(key);
      if (other && other !== p.id) {
        issue('warning', 'duplicate_address', p.id, null, other,
          `Address ${addr} is also advertised by ${nameOf(other)}.`);
      } else {
        addressIndex.set(key, p.id);
      }
    }
  }
  const proxyForBackend = (backend) => addressIndex.get(normalizeAddress(backend)) ?? null;

  // Links
  const links = [];
  for (const p of proxies) {
    p.model.routes.forEach((route, routeIndex) => {
      for (const backend of route.backends) {
        const to = proxyForBackend(backend);
        if (to) links.push({ from: p.id, routeIndex, backend, to });
      }
    });
  }

  // Per-link checks
  for (const link of links) {
    const from = byId.get(link.from);
    const to = byId.get(link.to);
    const route = from.model.routes[link.routeIndex];
    const at = [link.from, link.routeIndex, link.to];

    if (link.from === link.to) {
      issue('error', 'self_loop', ...at, `Backend ${link.backend} is this proxy itself.`);
      continue;
    }
    if (!to.model.enabled) {
      issue('error', 'downstream_disabled', ...at,
        `Forwards to ${to.name}, but lite mode is disabled there.`);
    }

    if (route.proxyProtocol && !to.model.acceptProxyProtocol) {
      issue('error', 'proxy_protocol_not_accepted', ...at,
        `Sends PROXY protocol to ${to.name}, but ${to.name} does not accept it. `
        + `Turn on "Accept proxy protocol" on ${to.name}, or turn off proxy protocol on this route.`);
    } else if (!route.proxyProtocol && to.model.acceptProxyProtocol) {
      issue('warning', 'proxy_protocol_expected', ...at,
        `${to.name} accepts PROXY protocol, but this route does not send it. `
        + `${to.name} may reject these connections or see ${from.name}'s address instead of the player's.`);
    } else if (route.proxyProtocol && to.model.acceptProxyProtocol) {
      const trusted = to.model.trustedProxies?.length ? to.model.trustedProxies : DEFAULT_TRUSTED_PROXIES;
      const ips = (from.addresses || [])
        .map((a) => parseBackend(String(a).trim()))
        .filter((b) => !b.error && parseIp(b.host))
        .map((b) => b.host);
      if (ips.length && !ips.some((ip) => trusted.some((c) => ipInCidr(ip, c)))) {
        issue('warning', 'upstream_not_trusted', ...at,
          `${to.name} may reject PROXY headers from ${from.name}: its address (${ips.join(', ')}) `
          + `is not in ${to.name}'s trusted proxies${to.model.trustedProxies?.length ? '' : ' (Gate defaults: private networks)'}.`);
      }
    }

    // Every host forwarded to the next proxy must be routed there too.
    for (const host of route.hosts) {
      const full = to.model.routes.some((r) => r.hosts.some((p) => hostMatches(p, host)));
      if (full) continue;
      const partial = isWildcard(host)
        && to.model.routes.some((r) => r.hosts.some((p) => hostMatches(host, p)));
      if (partial) {
        issue('warning', 'host_partially_routed', ...at,
          `${to.name} routes only some hosts matching "${host}"; others will be disconnected there.`);
      } else {
        issue('error', 'host_not_routed', ...at,
          `${to.name} has no route for "${host}"; players arriving through this route will be disconnected.`);
      }
    }
  }

  // Routing loops: follow each host through first-matching routes.
  const followHost = (startId, host) => {
    const walk = (proxyId, path) => {
      const p = byId.get(proxyId);
      const idx = firstMatchingRoute(p.model, host);
      if (idx === -1) return;
      for (const backend of p.model.routes[idx].backends) {
        const next = proxyForBackend(backend);
        if (!next || next === proxyId) continue; // self loops reported above
        if (path.includes(next)) {
          const cycle = [...path.slice(path.indexOf(next)), next].map(nameOf).join(' → ');
          issue('error', 'routing_loop', proxyId, idx, next, `Routing loop for "${host}": ${cycle}.`);
          continue;
        }
        walk(next, [...path, next]);
      }
    };
    walk(startId, [startId]);
  };
  for (const p of proxies) {
    for (const route of p.model.routes) for (const host of route.hosts) followHost(p.id, host);
  }

  // Tree of traffic paths, starting at proxies nothing else forwards to.
  const targeted = new Set(links.filter((l) => l.from !== l.to).map((l) => l.to));
  let entries = proxies.filter((p) => !targeted.has(p.id));
  if (!entries.length) entries = proxies;
  const build = (proxyId, routeIndex, path) => {
    const p = byId.get(proxyId);
    const route = p.model.routes[routeIndex];
    return {
      proxyId,
      routeIndex,
      route,
      backends: route.backends.map((backend) => {
        const next = proxyForBackend(backend);
        if (!next) return { backend };
        if (path.includes(next)) return { backend, proxyId: next, cycle: true };
        const target = byId.get(next);
        const indexes = [...new Set(route.hosts
          .map((h) => firstMatchingRoute(target.model, h))
          .filter((i) => i !== -1))];
        return { backend, proxyId: next, children: indexes.map((i) => build(next, i, [...path, next])) };
      }),
    };
  };
  const tree = entries.map((p) => ({
    proxyId: p.id,
    routes: p.model.routes.map((_, i) => build(p.id, i, [p.id])),
  }));

  return { links, issues, tree, proxyForBackend };
}

/**
 * Order proxies so that every proxy comes before the proxies that forward
 * to it (downstream first). Useful for applying changes so new routes exist
 * before traffic is sent to them. Cycles are broken arbitrarily.
 */
export function downstreamFirst(proxyIds, links) {
  const ids = new Set(proxyIds);
  const deps = new Map([...ids].map((id) => [id, new Set()]));
  for (const l of links) {
    if (l.from !== l.to && ids.has(l.from) && ids.has(l.to)) deps.get(l.from).add(l.to);
  }
  const out = [];
  const state = new Map();
  const visit = (id) => {
    if (state.get(id) === 'done' || state.get(id) === 'active') return;
    state.set(id, 'active');
    for (const d of deps.get(id)) visit(d);
    state.set(id, 'done');
    out.push(id);
  };
  for (const id of proxyIds) visit(id);
  return out;
}
