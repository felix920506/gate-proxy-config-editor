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
 *     enabled: boolean,
 *     routes: [{
 *       hosts: string[],
 *       backends: string[],
 *       proxyProtocol: boolean,
 *       extra: object   // any other route keys (cachePingTTL, fallback, ...) kept as-is
 *     }]
 *   }
 */

export const DEFAULT_MINECRAFT_PORT = 25565;

/** Route keys this editor manages; everything else is preserved in `extra`. */
const MANAGED_ROUTE_KEYS = new Set(['host', 'backend', 'proxyProtocol']);

// ---------------------------------------------------------------------------
// Model construction
// ---------------------------------------------------------------------------

/** Create an empty editor model. */
export function createModel() {
  return { enabled: true, routes: [] };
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
  };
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
  if (!isPlainObject(out.config.lite)) out.config.lite = {};
  out.config.lite.enabled = Boolean(model.enabled);
  out.config.lite.routes = model.routes.map(routeToConfig);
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
 * Validate a model. Returns a list of issues:
 *   { level: 'error' | 'warning', routeIndex: number | null,
 *     field: 'hosts' | 'backends' | null, message: string }
 */
export function validateModel(model) {
  const issues = [];
  const push = (level, routeIndex, field, message) =>
    issues.push({ level, routeIndex, field, message });

  if (!model.enabled) push('warning', null, null, 'Lite mode is disabled; routes will be ignored by Gate.');
  if (model.routes.length === 0) push('warning', null, null, 'No routes defined.');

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
 * file) is given, only `config.lite.enabled` and `config.lite.routes` are
 * replaced; every other setting and its comments are kept.
 */
export function renderConfigYaml(model, YAML, baseText = '') {
  const doc = baseText && baseText.trim() ? parseDoc(baseText, YAML) : new YAML.Document({});
  if (!YAML.isMap(doc.contents)) doc.contents = doc.createNode({});

  ensureMap(doc, ['config'], YAML);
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

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function clone(v) {
  return v === undefined ? v : JSON.parse(JSON.stringify(v));
}
