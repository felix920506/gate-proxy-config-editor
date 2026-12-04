/**
 * gate-lite-config.js — framework-free core logic for editing the `lite`
 * section of a Gate (minekube/gate) proxy config.
 *
 * No DOM access and no hard dependencies. The YAML helpers take the
 * `yaml` package (https://eemeli.org/yaml/) as an argument so the same module
 * runs in a browser (CDN import), Node, Deno, Bun, a CLI, an Electron app, etc.
 *
 * Gate lite config shape (relevant subset):
 *
 *   config:
 *     proxyProtocol: true                  # accept PROXY protocol from upstream proxies
 *     proxyProtocolTrustedProxies: [10.0.0.0/8]  # optional, which upstreams to trust
 *     lite:
 *       enabled: true
 *       routes:
 *         - host: abc.example.com          # string or list, wildcards allowed
 *           backend: 10.0.0.3:25568        # string or list
 *           proxyProtocol: true            # optional
 *
 * Model used by this module:
 *
 *   {
 *     enabled: boolean,              // config.lite.enabled
 *     acceptProxyProtocol: boolean,  // config.proxyProtocol (incoming connections)
 *     trustedProxies: string[],      // config.proxyProtocolTrustedProxies ([] = Gate default)
 *     routes: [{
 *       hosts: string[],
 *       backends: string[],
 *       proxyProtocol: boolean,
 *       extra: object,  // any other route keys (cachePingTTL, fallback, ...) kept as-is
 *       targets?: object // editor-only chain links, never written (see gate-lite-chain.js)
 *     }]
 *   }
 */

export const DEFAULT_MINECRAFT_PORT = 25565;

/**
 * Upstreams Gate trusts to send PROXY protocol headers when
 * `config.proxyProtocolTrustedProxies` is not set.
 */
export const DEFAULT_TRUSTED_PROXIES = Object.freeze([
  '127.0.0.0/8', '::1/128', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16',
  '169.254.0.0/16', 'fc00::/7', 'fe80::/10',
]);

/** Route keys this editor manages; everything else is preserved in `extra`. */
const MANAGED_ROUTE_KEYS = new Set(['host', 'backend', 'proxyProtocol']);

// ---------------------------------------------------------------------------
// Model construction
// ---------------------------------------------------------------------------

/** Create an empty editor model. */
export function createModel() {
  return { enabled: true, acceptProxyProtocol: false, trustedProxies: [], routes: [] };
}

/**
 * Deep-copy a model, filling in defaults for missing fields (e.g. models
 * saved by older versions or received from older servers).
 */
export function cloneModel(model = {}) {
  return {
    enabled: model.enabled !== false,
    acceptProxyProtocol: model.acceptProxyProtocol === true,
    trustedProxies: splitList(model.trustedProxies),
    routes: (model.routes || []).map(createRoute),
  };
}

/**
 * Create a route. Accepts either model-style (`hosts`, `backends`) or
 * Gate-style (`host`, `backend`) fields; values may be strings or arrays.
 */
export function createRoute(init = {}) {
  return {
    hosts: splitList(init.hosts ?? init.host),
    backends: splitList(init.backends ?? init.backend),
    proxyProtocol: Boolean(init.proxyProtocol),
    extra: isPlainObject(init.extra) ? clone(init.extra) : {},
    // Editor-only metadata, never written to config.yml: which backends lead
    // into another proxy of a chain ({ normalized backend: proxy id }).
    // See gate-lite-chain.js.
    targets: cleanTargets(init.targets),
  };
}

function cleanTargets(targets) {
  const out = {};
  if (!isPlainObject(targets)) return out;
  for (const [backend, id] of Object.entries(targets)) {
    if (typeof id === 'string' && id) out[backend] = id;
  }
  return out;
}

/**
 * Normalise a string ("a, b c") or array into a trimmed list of non-empty
 * strings. Useful for turning free-text input into hosts/backends.
 */
export function splitList(value) {
  if (value == null) return [];
  const items = Array.isArray(value) ? value : String(value).split(/[\s,]+/);
  return items.map((v) => String(v).trim()).filter(Boolean);
}

/** Inverse of splitList for display in a single text field. */
export function joinList(list) {
  return (list || []).join(', ');
}

// ---------------------------------------------------------------------------
// Plain object <-> model
// ---------------------------------------------------------------------------

/** Convert one Gate route object into a model route. */
export function routeFromConfig(obj) {
  if (!isPlainObject(obj)) throw new Error('Each route must be a mapping');
  const extra = {};
  for (const [key, val] of Object.entries(obj)) {
    if (!MANAGED_ROUTE_KEYS.has(key)) extra[key] = clone(val);
  }
  return {
    hosts: splitList(obj.host),
    backends: splitList(obj.backend),
    proxyProtocol: obj.proxyProtocol === true,
    extra,
  };
}

/**
 * Convert a model route into a Gate route object. Single values are written
 * as scalars, multiple values as lists. `proxyProtocol` is only written when
 * enabled (Gate defaults it to false).
 */
export function routeToConfig(route) {
  const out = {
    host: unwrapSingle(route.hosts),
    backend: unwrapSingle(route.backends),
  };
  if (route.proxyProtocol) out.proxyProtocol = true;
  return Object.assign(out, clone(route.extra || {}));
}

/** Read the editor model out of a full Gate config object (`{config: {lite: ...}}`). */
export function modelFromConfig(configObj) {
  if (configObj == null) return createModel();
  if (!isPlainObject(configObj)) throw new Error('Config root must be a mapping');
  const root = configObj.config ?? {};
  if (!isPlainObject(root)) throw new Error('`config` must be a mapping');
  const lite = root.lite ?? {};
  if (!isPlainObject(lite)) throw new Error('`config.lite` must be a mapping');
  const routes = lite.routes ?? [];
  if (!Array.isArray(routes)) throw new Error('`config.lite.routes` must be a list');
  return {
    // A config with no lite section is treated as "about to enable lite".
    enabled: root.lite == null ? true : lite.enabled === true,
    acceptProxyProtocol: root.proxyProtocol === true,
    trustedProxies: splitList(root.proxyProtocolTrustedProxies),
    routes: routes.map(routeFromConfig),
  };
}

/**
 * Return a copy of `baseConfig` (may be null) with the lite section replaced
 * by the model. All unrelated settings are kept.
 */
export function applyModelToConfig(model, baseConfig = null) {
  const out = isPlainObject(baseConfig) ? clone(baseConfig) : {};
  if (!isPlainObject(out.config)) out.config = {};
  if (model.acceptProxyProtocol) out.config.proxyProtocol = true;
  else delete out.config.proxyProtocol;
  if (model.trustedProxies?.length) out.config.proxyProtocolTrustedProxies = [...model.trustedProxies];
  else delete out.config.proxyProtocolTrustedProxies;
  if (!isPlainObject(out.config.lite)) out.config.lite = {};
  out.config.lite.enabled = Boolean(model.enabled);
  out.config.lite.routes = model.routes.map(routeToConfig);
  return out;
}

// ---------------------------------------------------------------------------
// Strict mode: detect settings this editor cannot represent
// ---------------------------------------------------------------------------

/**
 * Every config path the editor fully understands. A config containing
 * anything else cannot be regenerated from the model without losing data.
 */
export const SUPPORTED_FIELDS = Object.freeze([
  'config.proxyProtocol',
  'config.proxyProtocolTrustedProxies',
  'config.lite.enabled',
  'config.lite.routes[].host',
  'config.lite.routes[].backend',
  'config.lite.routes[].proxyProtocol',
]);

/**
 * List settings in a Gate config object that the editor does not support
 * (unknown keys or unexpected value types). An empty list means the file
 * can be safely regenerated from the model.
 * Returns [{ path: 'config.bind', message: '...' }].
 */
export function findUnsupportedFields(configObj) {
  const out = [];
  const add = (path, message) => out.push({ path, message });
  const extraKeys = (obj, allowed, prefix, message) => {
    for (const key of Object.keys(obj)) {
      if (!allowed.includes(key)) add(prefix ? `${prefix}.${key}` : key, message);
    }
  };

  if (configObj == null) return out;
  if (!isPlainObject(configObj)) return [{ path: '(root)', message: 'Config root must be a mapping' }];
  extraKeys(configObj, ['config'], '', 'Unsupported top-level key');

  const root = configObj.config;
  if (root == null) return out;
  if (!isPlainObject(root)) return [...out, { path: 'config', message: 'Must be a mapping' }];
  extraKeys(root, ['lite', 'proxyProtocol', 'proxyProtocolTrustedProxies'], 'config', 'Unsupported setting');
  if ('proxyProtocol' in root && typeof root.proxyProtocol !== 'boolean') {
    add('config.proxyProtocol', 'Must be true or false');
  }
  if ('proxyProtocolTrustedProxies' in root && root.proxyProtocolTrustedProxies != null
    && !(Array.isArray(root.proxyProtocolTrustedProxies)
      && root.proxyProtocolTrustedProxies.every((x) => typeof x === 'string'))) {
    add('config.proxyProtocolTrustedProxies', 'Must be a list of IPs or CIDR ranges');
  }

  const lite = root.lite;
  if (lite == null) return out;
  if (!isPlainObject(lite)) return [...out, { path: 'config.lite', message: 'Must be a mapping' }];
  extraKeys(lite, ['enabled', 'routes'], 'config.lite', 'Unsupported lite setting');
  if ('enabled' in lite && typeof lite.enabled !== 'boolean') {
    add('config.lite.enabled', 'Must be true or false');
  }

  const routes = lite.routes;
  if (routes == null) return out;
  if (!Array.isArray(routes)) return [...out, { path: 'config.lite.routes', message: 'Must be a list' }];
  routes.forEach((route, i) => {
    const p = `config.lite.routes[${i}]`;
    if (!isPlainObject(route)) return add(p, 'Route must be a mapping');
    extraKeys(route, [...MANAGED_ROUTE_KEYS], p, 'Unsupported route setting');
    for (const key of ['host', 'backend']) {
      if (!isStringOrStringList(route[key])) add(`${p}.${key}`, 'Must be a string or a list of strings');
    }
    if ('proxyProtocol' in route && typeof route.proxyProtocol !== 'boolean') {
      add(`${p}.proxyProtocol`, 'Must be true or false');
    }
  });
  return out;
}

/**
 * Normalise a model received from an untrusted source (e.g. an HTTP API).
 * Accepts `{ enabled?, acceptProxyProtocol?, trustedProxies?,
 *            routes: [{ host|hosts, backend|backends, proxyProtocol? }] }`
 * and rejects anything else so that no input is silently dropped.
 * Throws an Error with a `details` string array on invalid input.
 */
export function modelFromInput(input) {
  const errors = [];
  const fail = () => Object.assign(new Error('Invalid model'), { details: errors });
  if (!isPlainObject(input)) {
    errors.push('Model must be an object');
    throw fail();
  }
  const modelKeys = ['enabled', 'acceptProxyProtocol', 'trustedProxies', 'routes'];
  for (const key of Object.keys(input)) {
    if (!modelKeys.includes(key)) errors.push(`Unknown field "${key}"`);
  }
  for (const key of ['enabled', 'acceptProxyProtocol']) {
    if (key in input && typeof input[key] !== 'boolean') errors.push(`"${key}" must be a boolean`);
  }
  if (input.trustedProxies != null && !isStringOrStringList(input.trustedProxies)) {
    errors.push('"trustedProxies" must be a string or list of strings');
  }
  if (!Array.isArray(input.routes)) errors.push('"routes" must be a list');

  const routeKeys = ['host', 'hosts', 'backend', 'backends', 'proxyProtocol'];
  (Array.isArray(input.routes) ? input.routes : []).forEach((r, i) => {
    if (!isPlainObject(r)) return errors.push(`routes[${i}] must be an object`);
    for (const key of Object.keys(r)) {
      if (!routeKeys.includes(key)) errors.push(`routes[${i}]: unknown field "${key}"`);
    }
    for (const [a, b] of [['host', 'hosts'], ['backend', 'backends']]) {
      if (a in r && b in r) errors.push(`routes[${i}]: use either "${a}" or "${b}", not both`);
      const v = r[a] ?? r[b];
      if (v != null && !isStringOrStringList(v)) errors.push(`routes[${i}].${b} must be a string or list of strings`);
    }
    if ('proxyProtocol' in r && typeof r.proxyProtocol !== 'boolean') {
      errors.push(`routes[${i}].proxyProtocol must be a boolean`);
    }
  });
  if (errors.length) throw fail();

  return {
    enabled: input.enabled ?? true,
    acceptProxyProtocol: input.acceptProxyProtocol ?? false,
    trustedProxies: splitList(input.trustedProxies),
    routes: input.routes.map((r) => createRoute({
      hosts: r.hosts ?? r.host,
      backends: r.backends ?? r.backend,
      proxyProtocol: r.proxyProtocol,
    })),
  };
}

/** Model -> plain JSON suitable for an API payload (drops `extra`). */
export function modelToInput(model) {
  return {
    enabled: Boolean(model.enabled),
    acceptProxyProtocol: Boolean(model.acceptProxyProtocol),
    trustedProxies: [...(model.trustedProxies || [])],
    routes: model.routes.map((r) => ({
      hosts: [...r.hosts],
      backends: [...r.backends],
      proxyProtocol: Boolean(r.proxyProtocol),
    })),
  };
}

// ---------------------------------------------------------------------------
// Change summaries (for confirmation screens, audit logs, ...)
// ---------------------------------------------------------------------------

/** One-line human description of a route. */
export function describeRoute(route) {
  const hosts = route.hosts.length ? route.hosts.join(', ') : '(no host)';
  const backends = route.backends.length ? route.backends.join(', ') : '(no backend)';
  return `${hosts} → ${backends}${route.proxyProtocol ? ' [proxy protocol]' : ''}`;
}

/**
 * Summarise semantic differences between two models. Routes are paired up
 * by identical content first, then by sharing a host; unmatched routes are
 * reported as added/removed. Returns a list of:
 *   { type: 'enabled',   from, to }
 *   { type: 'acceptProxyProtocol', from, to }
 *   { type: 'trustedProxies', from: string[], to: string[] }
 *   { type: 'added',     index, route }
 *   { type: 'removed',   index, route }
 *   { type: 'modified',  index, fromIndex, before, after,
 *                        fields: ('hosts'|'backends'|'proxyProtocol'|'extra')[] }
 *   { type: 'reordered', order: number[] }  // old index for each kept route, in new order
 * `index` is the route's position in `after` (or in `before` for removals).
 */
export function diffModels(before, after) {
  const changes = [];
  if (Boolean(before.enabled) !== Boolean(after.enabled)) {
    changes.push({ type: 'enabled', from: Boolean(before.enabled), to: Boolean(after.enabled) });
  }
  if (Boolean(before.acceptProxyProtocol) !== Boolean(after.acceptProxyProtocol)) {
    changes.push({
      type: 'acceptProxyProtocol',
      from: Boolean(before.acceptProxyProtocol),
      to: Boolean(after.acceptProxyProtocol),
    });
  }
  if (!listEqual(before.trustedProxies || [], after.trustedProxies || [])) {
    changes.push({ type: 'trustedProxies', from: [...(before.trustedProxies || [])], to: [...(after.trustedProxies || [])] });
  }

  const oldRoutes = before.routes;
  const newRoutes = after.routes;
  const pairOf = new Array(newRoutes.length).fill(-1); // new index -> old index
  const taken = new Set();
  const claim = (i, predicate) => {
    // Prefer the same position, then the first candidate.
    const order = [i, ...oldRoutes.keys()];
    const j = order.find((k) => k < oldRoutes.length && !taken.has(k) && predicate(oldRoutes[k]));
    if (j !== undefined) {
      pairOf[i] = j;
      taken.add(j);
    }
  };

  newRoutes.forEach((r, i) => claim(i, (o) => routesEqual(o, r)));
  newRoutes.forEach((r, i) => {
    if (pairOf[i] !== -1) return;
    const hosts = new Set(r.hosts.map((h) => h.toLowerCase()));
    claim(i, (o) => o.hosts.some((h) => hosts.has(h.toLowerCase())));
  });
  // Leftovers at the same position are treated as in-place edits rather than
  // as a removal plus an addition.
  newRoutes.forEach((r, i) => {
    if (pairOf[i] === -1 && i < oldRoutes.length && !taken.has(i)) {
      pairOf[i] = i;
      taken.add(i);
    }
  });

  oldRoutes.forEach((route, j) => {
    if (!taken.has(j)) changes.push({ type: 'removed', index: j, route });
  });
  newRoutes.forEach((route, i) => {
    const j = pairOf[i];
    if (j === -1) return changes.push({ type: 'added', index: i, route });
    const old = oldRoutes[j];
    const fields = [];
    if (!listEqual(old.hosts, route.hosts)) fields.push('hosts');
    if (!listEqual(old.backends, route.backends)) fields.push('backends');
    if (Boolean(old.proxyProtocol) !== Boolean(route.proxyProtocol)) fields.push('proxyProtocol');
    if (JSON.stringify(old.extra || {}) !== JSON.stringify(route.extra || {})) fields.push('extra');
    if (fields.length) changes.push({ type: 'modified', index: i, fromIndex: j, before: old, after: route, fields });
  });

  const kept = pairOf.filter((j) => j !== -1);
  if (kept.some((j, k) => k > 0 && j < kept[k - 1])) changes.push({ type: 'reordered', order: kept });
  return changes;
}

/**
 * Minimal line diff (LCS). Returns [{ op: ' ' | '-' | '+', line }].
 */
export function diffLines(a, b) {
  const A = splitLines(a);
  const B = splitLines(b);
  const n = A.length;
  const m = B.length;
  const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i][j] = A[i] === B[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const out = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) {
      out.push({ op: ' ', line: A[i++] });
      j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      out.push({ op: '-', line: A[i++] });
    } else {
      out.push({ op: '+', line: B[j++] });
    }
  }
  while (i < n) out.push({ op: '-', line: A[i++] });
  while (j < m) out.push({ op: '+', line: B[j++] });
  return out;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

// Hostname pattern as matched by Gate lite: letters, digits, '-', '_', '.',
// plus '*' / '?' wildcards (e.g. "*.example.com").
const HOST_PATTERN = /^[a-z0-9_*?-]+(\.[a-z0-9_*?-]+)*\.?$/i;
const HOSTNAME = /^[a-z0-9_-]+(\.[a-z0-9_-]+)*\.?$/i;
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** Validate a host pattern. Returns an error message or null. */
export function validateHost(host) {
  if (!host) return 'Host is empty';
  if (/[:/\s]/.test(host)) return `"${host}" must be a bare domain (no port, scheme or path)`;
  if (!HOST_PATTERN.test(host)) return `"${host}" is not a valid domain pattern`;
  return null;
}

/**
 * Parse a backend address into `{ host, port, portSpecified }`, or return
 * `{ error }`. Supports "host", "host:port", "[ipv6]:port" and bare IPv6.
 */
export function parseBackend(addr) {
  if (!addr) return { error: 'Backend is empty' };
  let host;
  let portStr = null;
  const v6 = /^\[([0-9a-f:.]+)\](?::(\d*))?$/i.exec(addr);
  if (v6) {
    host = v6[1];
    portStr = v6[2] ?? null;
  } else if ((addr.match(/:/g) || []).length > 1) {
    if (!/^[0-9a-f:.]+$/i.test(addr)) return { error: `"${addr}" is not a valid address` };
    host = addr; // bare IPv6 without port
  } else {
    const i = addr.indexOf(':');
    host = i === -1 ? addr : addr.slice(0, i);
    portStr = i === -1 ? null : addr.slice(i + 1);
  }
  if (!v6 && !host.includes(':')) {
    const ip = IPV4.exec(host);
    if (ip ? ip.slice(1).some((n) => Number(n) > 255) : !HOSTNAME.test(host)) {
      return { error: `"${host}" is not a valid hostname or IP` };
    }
  }
  if (portStr !== null) {
    const port = Number(portStr);
    if (!/^\d+$/.test(portStr) || port < 1 || port > 65535) {
      return { error: `"${addr}" has an invalid port (1-65535)` };
    }
    return { host, port, portSpecified: true };
  }
  return { host, port: DEFAULT_MINECRAFT_PORT, portSpecified: false };
}

/**
 * Parse an IPv4/IPv6 address into { version: 4 | 6, value: BigInt }, or null.
 */
/**
 * Port Gate listens on according to `config.bind` (e.g. "0.0.0.0:25577"),
 * or Gate's default 25565 when it is not set or not understood.
 */
export function listenPortFromConfig(configObj) {
  const bind = configObj?.config?.bind;
  const m = typeof bind === 'string' ? /:(\d+)$/.exec(bind.trim()) : null;
  const port = m ? Number(m[1]) : NaN;
  return port >= 1 && port <= 65535 ? port : DEFAULT_MINECRAFT_PORT;
}

export function parseIp(text) {
  const s = String(text).trim().replace(/^\[|\]$/g, '');
  const v4 = IPV4.exec(s);
  if (v4) {
    const parts = v4.slice(1).map(Number);
    if (parts.some((n) => n > 255)) return null;
    return { version: 4, value: parts.reduce((acc, n) => (acc << 8n) + BigInt(n), 0n) };
  }
  if (!s.includes(':') || !/^[0-9a-f:.]+$/i.test(s)) return null;
  // An IPv4 tail ("::ffff:1.2.3.4") becomes the last two 16-bit groups.
  let groupsText = s;
  const tailGroups = [];
  const lastColon = s.lastIndexOf(':');
  if (s.slice(lastColon + 1).includes('.')) {
    const v4 = parseIp(s.slice(lastColon + 1));
    if (!v4 || v4.version !== 4) return null;
    tailGroups.push((v4.value >> 16n).toString(16), (v4.value & 0xffffn).toString(16));
    groupsText = s[lastColon - 1] === ':' ? s.slice(0, lastColon + 1) : s.slice(0, lastColon);
  }
  const halves = groupsText.split('::');
  if (halves.length > 2) return null;
  const split = (h) => (h ? h.split(':') : []);
  const left = split(halves[0]);
  const right = halves.length === 2 ? split(halves[1]) : [];
  (halves.length === 2 ? right : left).push(...tailGroups);
  const used = left.length + right.length;
  if (halves.length === 1 ? used !== 8 : used > 7) return null;
  const groups = [...left, ...Array(8 - used).fill('0'), ...right];
  if (groups.some((g) => !/^[0-9a-f]{1,4}$/i.test(g))) return null;
  return { version: 6, value: groups.reduce((acc, g) => (acc << 16n) + BigInt(parseInt(g, 16)), 0n) };
}

/** Parse "10.0.0.0/8", "fc00::/7" or a bare IP into { version, value, bits }, or null. */
export function parseCidr(text) {
  const [addr, bitsText, ...rest] = String(text).trim().split('/');
  if (rest.length) return null;
  const ip = parseIp(addr);
  if (!ip) return null;
  const max = ip.version === 4 ? 32 : 128;
  const bits = bitsText === undefined ? max : Number(bitsText);
  if (!/^\d+$/.test(bitsText ?? String(max)) || bits > max) return null;
  return { ...ip, bits };
}

/** Does `ip` (string or parsed) fall inside `cidr` (string or parsed)? */
export function ipInCidr(ip, cidr) {
  const a = typeof ip === 'string' ? parseIp(ip) : ip;
  const c = typeof cidr === 'string' ? parseCidr(cidr) : cidr;
  if (!a || !c || a.version !== c.version) return false;
  const max = a.version === 4 ? 32n : 128n;
  const shift = max - BigInt(c.bits);
  return (a.value >> shift) === (c.value >> shift);
}

/**
 * Validate a model. Returns a list of issues:
 *   { level: 'error' | 'warning', routeIndex: number | null,
 *     field: 'hosts' | 'backends' | 'trustedProxies' | null, message: string }
 */
export function validateModel(model) {
  const issues = [];
  const push = (level, routeIndex, field, message) =>
    issues.push({ level, routeIndex, field, message });

  if (!model.enabled) push('warning', null, null, 'Lite mode is disabled; routes will be ignored by Gate.');
  if (model.routes.length === 0) push('warning', null, null, 'No routes defined.');
  for (const entry of model.trustedProxies || []) {
    if (!parseCidr(entry)) push('error', null, 'trustedProxies', `"${entry}" is not a valid IP or CIDR range`);
  }

  const seenHosts = new Map();
  model.routes.forEach((route, i) => {
    if (route.hosts.length === 0) push('error', i, 'hosts', 'At least one host is required.');
    if (route.backends.length === 0) push('error', i, 'backends', 'At least one backend is required.');

    for (const host of route.hosts) {
      const err = validateHost(host);
      if (err) push('error', i, 'hosts', err);
      const key = host.toLowerCase();
      if (seenHosts.has(key)) {
        push('warning', i, 'hosts',
          `"${host}" is already used by route ${seenHosts.get(key) + 1}; the first matching route wins.`);
      } else {
        seenHosts.set(key, i);
      }
    }

    for (const backend of route.backends) {
      const parsed = parseBackend(backend);
      if (parsed.error) push('error', i, 'backends', parsed.error);
      else if (!parsed.portSpecified) {
        push('warning', i, 'backends', `"${backend}" has no port; ${DEFAULT_MINECRAFT_PORT} is assumed.`);
      }
    }
  });
  return issues;
}

/** True if the model has no error-level issues. */
export function isValid(model) {
  return !validateModel(model).some((i) => i.level === 'error');
}

// ---------------------------------------------------------------------------
// YAML I/O (pass in the `yaml` package: `import * as YAML from 'yaml'`)
// ---------------------------------------------------------------------------

/** Parse Gate config YAML text into an editor model. Throws on syntax errors. */
export function parseConfigYaml(text, YAML) {
  const doc = parseDoc(text, YAML);
  return modelFromConfig(doc.toJS());
}

/**
 * Render the model as Gate config YAML. If `baseText` (an existing config
 * file) is given, only the fields in SUPPORTED_FIELDS are replaced; every
 * other setting and its comments are kept.
 */
export function renderConfigYaml(model, YAML, baseText = '') {
  const doc = baseText && baseText.trim() ? parseDoc(baseText, YAML) : new YAML.Document({});
  if (!YAML.isMap(doc.contents)) doc.contents = doc.createNode({});

  ensureMap(doc, ['config'], YAML);
  if (model.acceptProxyProtocol) doc.setIn(['config', 'proxyProtocol'], true);
  else doc.deleteIn(['config', 'proxyProtocol']);
  if (model.trustedProxies?.length) {
    const list = doc.createNode([...model.trustedProxies]);
    list.flow = true;
    doc.setIn(['config', 'proxyProtocolTrustedProxies'], list);
  } else {
    doc.deleteIn(['config', 'proxyProtocolTrustedProxies']);
  }
  ensureMap(doc, ['config', 'lite'], YAML);
  doc.setIn(['config', 'lite', 'enabled'], Boolean(model.enabled));

  const routes = doc.createNode(model.routes.map(routeToConfig));
  // Write multi-value host/backend lists inline: host: [a.com, b.com]
  for (const route of routes.items) {
    for (const pair of route.items) {
      const key = YAML.isScalar(pair.key) ? pair.key.value : pair.key;
      if ((key === 'host' || key === 'backend') && YAML.isSeq(pair.value)) pair.value.flow = true;
    }
  }
  doc.setIn(['config', 'lite', 'routes'], routes);
  return doc.toString({ lineWidth: 0 });
}

function parseDoc(text, YAML) {
  const doc = YAML.parseDocument(text ?? '');
  if (doc.errors.length) throw new Error(doc.errors[0].message);
  return doc;
}

function ensureMap(doc, path, YAML) {
  if (!YAML.isMap(doc.getIn(path, true))) doc.setIn(path, doc.createNode({}));
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function unwrapSingle(list) {
  const l = list || [];
  return l.length === 1 ? l[0] : [...l];
}

function isStringOrStringList(v) {
  return typeof v === 'string' || (Array.isArray(v) && v.every((x) => typeof x === 'string'));
}

function routesEqual(a, b) {
  return listEqual(a.hosts, b.hosts)
    && listEqual(a.backends, b.backends)
    && Boolean(a.proxyProtocol) === Boolean(b.proxyProtocol)
    && JSON.stringify(a.extra || {}) === JSON.stringify(b.extra || {});
}

function listEqual(a, b) {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function splitLines(text) {
  if (!text) return [];
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function clone(v) {
  return v === undefined ? v : JSON.parse(JSON.stringify(v));
}
