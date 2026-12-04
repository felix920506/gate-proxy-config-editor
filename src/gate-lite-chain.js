/**
 * gate-lite-chain.js — analysis of several Gate lite proxies chained
 * together (e.g. an edge Gate forwarding to regional Gates). Pure functions,
 * no DOM, no dependencies beyond gate-lite-config.js.
 *
 * A proxy is described as:
 *   { id: string, name: string, addresses: string[], listenPort?: number, model }
 * where `model` is a gate-lite-config model and `addresses` (optional) are
 * the addresses other proxies use to reach this Gate. An address without a
 * port means the proxy's `listenPort` (its config.bind port, default 25565);
 * an explicit port wins, for NAT, port forwarding and the like.
 *
 * Links are explicit: the user says which backend of a route leads into
 * which proxy. They are stored on the route as editor-only metadata,
 *   route.targets = { [normalizeAddress(backend)]: proxyId }
 * and never written to config.yml. Gate lite forwards the player's original
 * virtual host, so the target proxy routes the same host names again.
 *
 * `addresses` are only used for convenience and consistency checks: filling
 * in a backend when the user picks a proxy, checking that a linked backend
 * really is that proxy's address, checking the upstream against the
 * downstream's trusted proxies, and suggesting links the user may have missed.
 */
import {
  DEFAULT_MINECRAFT_PORT, DEFAULT_TRUSTED_PROXIES, cloneModel, createRoute, ipInCidr, parseBackend, parseIp,
} from './gate-lite-config.js';

/**
 * Canonical "host:port" form for comparing addresses, or null if invalid.
 * `defaultPort` applies when the address has no port.
 */
export function normalizeAddress(addr, defaultPort = DEFAULT_MINECRAFT_PORT) {
  const parsed = parseBackend(String(addr ?? '').trim());
  if (parsed.error) return null;
  const host = parsed.host.toLowerCase().replace(/\.$/, '');
  const port = parsed.portSpecified ? parsed.port : defaultPort;
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
}

/** A proxy's addresses as full host:port values (port defaults to its listen port). */
export function proxyAddresses(proxy) {
  const port = proxy.listenPort ?? DEFAULT_MINECRAFT_PORT;
  return [...new Set((proxy.addresses || []).map((a) => normalizeAddress(a, port)).filter(Boolean))];
}

/** Key under which a backend's link is stored in `route.targets`. */
export function targetKey(backend) {
  return normalizeAddress(backend) ?? String(backend ?? '').trim().toLowerCase();
}

/** Proxy id that `backend` of `route` is linked to, or null. */
export function linkedProxy(route, backend) {
  return route.targets?.[targetKey(backend)] ?? null;
}

/**
 * Link (or with proxyId = null, unlink) a backend of a route. Mutates the
 * route and also drops links for backends the route no longer has.
 */
export function setLink(route, backend, proxyId) {
  const targets = { ...(route.targets || {}) };
  const key = targetKey(backend);
  if (proxyId) targets[key] = proxyId;
  else delete targets[key];
  route.targets = targets;
  pruneLinks(route);
  return route;
}

/**
 * Remove links for backends that are no longer on the route, or (when
 * `proxyIds` is given) that point at proxies that no longer exist.
 */
export function pruneLinks(route, proxyIds = null) {
  if (!route.targets) return route;
  const keys = new Set(route.backends.map(targetKey));
  for (const [key, id] of Object.entries(route.targets)) {
    if (!keys.has(key) || (proxyIds && !proxyIds.has(id))) delete route.targets[key];
  }
  return route;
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
 *   proxyForAddress(backend) -> proxyId | null   // whose listed address this is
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

  // Listed address -> proxy (for suggestions and consistency checks only).
  const addressIndex = new Map();
  for (const p of proxies) {
    for (const key of proxyAddresses(p)) if (!addressIndex.has(key)) addressIndex.set(key, p.id);
  }
  const proxyForAddress = (backend) => addressIndex.get(normalizeAddress(backend)) ?? null;
  const targetOf = (route, backend) => {
    const id = linkedProxy(route, backend);
    return id && byId.has(id) ? id : null;
  };

  // Links, plus backends that look like a proxy but are not linked.
  const links = [];
  for (const p of proxies) {
    p.model.routes.forEach((route, routeIndex) => {
      for (const backend of route.backends) {
        const to = targetOf(route, backend);
        if (to) {
          links.push({ from: p.id, routeIndex, backend, to });
          continue;
        }
        const looksLike = proxyForAddress(backend);
        if (looksLike && looksLike !== p.id) {
          issue('warning', 'unlinked_proxy_address', p.id, routeIndex, looksLike,
            `Backend ${backend} is ${nameOf(looksLike)}'s address, but it is not linked to ${nameOf(looksLike)}. `
            + 'Link it to check this route against that proxy.');
        }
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
      issue('error', 'self_loop', ...at, `Backend ${link.backend} is linked to this proxy itself.`);
      continue;
    }
    const known = proxyAddresses(to);
    if (known.length && !known.includes(normalizeAddress(link.backend))) {
      issue('warning', 'address_mismatch', ...at,
        `Backend ${link.backend} is linked to ${to.name}, but ${to.name} is reached at `
        + `${known.join(', ')}. Check the backend or ${to.name}'s address.`);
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
      const route = p.model.routes[idx];
      for (const backend of route.backends) {
        const next = targetOf(route, backend);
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
        const next = targetOf(route, backend);
        if (!next) return { backend };
        if (path.includes(next)) return { backend, proxyId: next, cycle: true };
        const target = byId.get(next);
        // Where each forwarded host lands. A wildcard host that no single
        // route covers lands on every route matching part of it.
        const indexes = [...new Set(route.hosts.flatMap((h) => {
          const i = firstMatchingRoute(target.model, h);
          if (i !== -1) return [i];
          if (!isWildcard(h)) return [];
          return target.model.routes
            .map((r, k) => (r.hosts.some((p) => hostMatches(h, p)) ? k : -1))
            .filter((k) => k !== -1);
        }))];
        return { backend, proxyId: next, children: indexes.map((i) => build(next, i, [...path, next])) };
      }),
    };
  };
  const tree = entries.map((p) => ({
    proxyId: p.id,
    routes: p.model.routes.map((_, i) => build(p.id, i, [p.id])),
  }));

  return { links, issues, tree, proxyForAddress };
}

/**
 * Hosts of a front route that reach rear route `rearHosts`, in rear order.
 * A rear pattern inside a front host (front `*`, rear `play.a.com`) keeps
 * the rear pattern; a front host inside a rear pattern (front `play.a.com`,
 * rear `*.a.com`) keeps the front host. Hosts already taken by an earlier
 * rear route are skipped, as Gate would never reach the later one for them.
 */
function hostsThrough(frontHosts, rearHosts, taken) {
  const out = [];
  const add = (h) => {
    const key = h.toLowerCase();
    if (taken.has(key)) return;
    taken.add(key);
    out.push(h);
  };
  for (const p of rearHosts) {
    if (frontHosts.some((h) => hostMatches(h, p))) add(p);
    else for (const h of frontHosts) if (hostMatches(p, h)) add(h);
  }
  return out;
}

/**
 * Flatten a two-proxy chain: merge the rear proxy's routes into the front
 * proxy, replacing each front route that forwards to the rear proxy.
 *
 * `front` and `rear` are proxies as for analyzeChain ({ id, name, model }).
 * The front model is not modified. Returns
 *   { model,       // the new front model
 *     replaced: [{ routeIndex, newRoutes: number }],  // front routes that were replaced
 *     notes: [{ level: 'error'|'warning'|'info', routeIndex|null, message }],
 *     canFlatten: boolean }
 *
 * For each replaced front route, the rear routes are copied in rear order,
 * narrowed to the hosts the front route forwards. They keep the rear route's
 * backends, proxy protocol setting, links and other settings, so any further
 * chain behind the rear proxy is kept. The front route's own proxy protocol
 * setting (front → rear) no longer applies.
 */
export function flattenChain(front, rear) {
  const notes = [];
  const note = (level, routeIndex, message) => notes.push({ level, routeIndex, message });
  const model = cloneModel(front.model);
  const fail = (message) => {
    note('error', null, message);
    return { model: cloneModel(front.model), replaced: [], notes, canFlatten: false };
  };
  if (front.id === rear.id) return fail('Choose two different proxies.');
  if (!rear.model.enabled) return fail(`Lite mode is disabled on ${rear.name}, so it routes nothing that could be merged.`);
  const loopsBack = rear.model.routes.some((r) => r.backends.some((b) => linkedProxy(r, b) === front.id));
  if (loopsBack) return fail(`${rear.name} has routes that lead back into ${front.name}; flattening would make a loop.`);

  const linksToRear = (r) => r.backends.filter((b) => linkedProxy(r, b) === rear.id);
  const routes = [];
  const replaced = [];
  const backendsUsed = new Set();
  front.model.routes.forEach((route, i) => {
    const toRear = linksToRear(route);
    if (!toRear.length) {
      routes.push(route);
      return;
    }
    if (toRear.length !== route.backends.length) {
      note('warning', i, `Route ${i + 1} also sends players to backends outside ${rear.name} `
        + `(${route.backends.filter((b) => !toRear.includes(b)).join(', ')}), so it can't be flattened and is left unchanged.`);
      routes.push(route);
      return;
    }

    const taken = new Set();
    const merged = [];
    for (const r of rear.model.routes) {
      const hosts = hostsThrough(route.hosts, r.hosts, taken);
      if (!hosts.length) continue;
      const clash = Object.keys(route.extra).filter((k) => k in r.extra && JSON.stringify(route.extra[k]) !== JSON.stringify(r.extra[k]));
      if (clash.length) {
        note('info', i, `Route ${i + 1}: ${clash.join(', ')} taken from ${rear.name}'s route for ${hosts.join(', ')}.`);
      }
      merged.push(createRoute({
        hosts,
        backends: r.backends,
        proxyProtocol: r.proxyProtocol,
        extra: { ...route.extra, ...r.extra },
        targets: r.targets,
      }));
      for (const b of r.backends) if (!linkedProxy(r, b)) backendsUsed.add(b);
    }

    for (const h of route.hosts) {
      if (rear.model.routes.some((r) => r.hosts.some((p) => hostMatches(p, h)))) continue;
      const partial = isWildcard(h) && rear.model.routes.some((r) => r.hosts.some((p) => hostMatches(h, p)));
      note('warning', i, partial
        ? `Hosts matching "${h}" that ${rear.name} doesn't route will now fall through to ${front.name}'s later routes (if any) instead of being disconnected by ${rear.name}.`
        : `${rear.name} has no route for "${h}", so it is dropped. Players for it will now fall through to ${front.name}'s later routes (if any) instead of being disconnected by ${rear.name}.`);
    }
    if (!merged.length) note('warning', i, `Route ${i + 1} is removed: none of its hosts are routed by ${rear.name}.`);
    replaced.push({ routeIndex: i, newRoutes: merged.length });
    routes.push(...merged);
  });

  if (!replaced.length) return fail(`No route of ${front.name} is linked to ${rear.name} on all of its backends.`);
  if (backendsUsed.size) {
    note('info', null, `${front.name} will connect to ${[...backendsUsed].join(', ')} directly. `
      + `Make sure it can reach them (they may be on ${rear.name}'s private network).`);
  }
  model.routes = routes.map((r) => createRoute(r));
  return { model, replaced, notes, canFlatten: true };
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
