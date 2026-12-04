// Browser UI for the Gate lite config editor. All config logic lives in
// gate-lite-config.js and gate-lite-chain.js; this file wires them to the DOM.
//
// The editor holds a *workspace*: one or more Gate proxies. Each proxy is
// either local (edited in the browser, exported as config.yml) or connected
// to a gate-lite-editor server that writes its config file. The user links a
// route's backend to another proxy in the workspace to describe a chain;
// those links are stored in the workspace only, never in config.yml.
import * as YAML from 'https://cdn.jsdelivr.net/npm/yaml@2.6.1/+esm';
import {
  cloneModel,
  createModel,
  createRoute,
  splitList,
  joinList,
  parseConfigYaml,
  renderConfigYaml,
  validateModel,
  diffModels,
  describeRoute,
  modelToInput,
  listenPortFromConfig,
  parseBackend,
  DEFAULT_MINECRAFT_PORT,
} from './gate-lite-config.js';
import {
  analyzeChain,
  downstreamFirst,
  linkedProxy,
  setLink,
  pruneLinks,
  targetKey,
  normalizeAddress,
  proxyAddresses,
  flattenChain,
} from './gate-lite-chain.js';

const WORKSPACE_KEY = 'gate-lite-editor:workspace:v2';
const LEGACY_KEY = 'gate-lite-editor:v1';
const AUTH_KEY = 'gate-lite-editor:auth';
const RECENT_KEY = 'gate-lite-editor:recent';
const SERVICE_NAME = 'gate-lite-editor';
const WORKSPACE_FORMAT = 'gate-lite-editor/workspace';

const $ = (sel) => document.querySelector(sel);
const els = {
  routes: $('#routes'),
  template: $('#route-template'),
  enabled: $('#lite-enabled'),
  acceptPp: $('#accept-pp'),
  trustedField: $('#trusted-field'),
  trusted: $('#trusted-proxies'),
  proxyName: $('#proxy-name'),
  proxyAddresses: $('#proxy-addresses'),
  localSource: $('#local-source'),
  serverSource: $('#server-source'),
  serverWhere: $('#server-where'),
  signIn: $('#btn-signin'),
  routesTitle: $('#routes-title'),
  outputTitle: $('#output-title'),
  yaml: $('#yaml-out'),
  issues: $('#issues'),
  baseNote: $('#base-note'),
  fileInput: $('#file-input'),
  workspaceInput: $('#workspace-input'),
  importDialog: $('#import-dialog'),
  importTarget: $('#import-target'),
  pasteText: $('#paste-text'),
  pasteError: $('#paste-error'),
  tabs: $('#proxy-tabs'),
  serverBanner: $('#server-banner'),
  serverStatus: $('#server-status'),
  reviewBtn: $('#btn-review'),
  chainPanel: $('#chain-panel'),
  chainSummary: $('#chain-summary'),
  chainIssues: $('#chain-issues'),
  chainTree: $('#chain-tree'),
  connectDialog: $('#connect-dialog'),
  connectTitle: $('#connect-title'),
  connectForm: $('#connect-form'),
  connectUrl: $('#connect-url'),
  connectUser: $('#connect-user'),
  connectPass: $('#connect-pass'),
  connectError: $('#connect-error'),
  connectSubmit: $('#connect-submit'),
  recentServers: $('#recent-servers'),
  reviewDialog: $('#review-dialog'),
  reviewTarget: $('#review-target'),
  reviewBody: $('#review-body'),
  reviewError: $('#review-error'),
  reviewApply: $('#review-apply'),
  flattenBtn: $('#btn-flatten'),
  flattenDialog: $('#flatten-dialog'),
  flattenFront: $('#flatten-front'),
  flattenRear: $('#flatten-rear'),
  flattenPreview: $('#flatten-preview'),
  flattenRemove: $('#flatten-remove'),
  flattenRemoveField: $('#flatten-remove-field'),
  flattenRemoveLabel: $('#flatten-remove-label'),
  flattenApply: $('#flatten-apply'),
};

// Workspace. Each proxy:
//   { id, name, addresses: string[], kind: 'local'|'server', pristine?,
//     model,                      // working copy; routes carry link `targets`
//     baseText, baseName,         // local only: imported file kept underneath
//     server?: { baseUrl, username, path, exists, revision, unsupported,
//                serverModel,     // what is on disk (null if unknown)
//                auth, status: 'ok'|'signed-out'|'offline', error } }
// `auth` and `status` are runtime only and never written to localStorage.
let proxies = [];
let activeId = null;
// Set when the page itself is served by a gate-lite-editor backend.
let sameOriginBase = null;

let renderedYaml = '';
let chain = null; // analyzeChain() result for the working models

const active = () => proxies.find((p) => p.id === activeId) ?? proxies[0];
const byId = (id) => proxies.find((p) => p.id === id) ?? null;
const proxyName = (p) => p?.name?.trim() || 'Unnamed proxy';
const isServer = (p) => p?.kind === 'server';
const serverHost = (p) => new URL(p.server.baseUrl).host;

function newId() {
  return globalThis.crypto?.randomUUID?.()
    ?? `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function nextProxyName() {
  const used = new Set(proxies.map((p) => proxyName(p).toLowerCase()));
  for (let n = proxies.length + 1; ; n += 1) if (!used.has(`proxy ${n}`)) return `Proxy ${n}`;
}

function localProxy({ name, model, baseText = '', baseName = '', addresses = [], pristine = false }) {
  return {
    id: newId(),
    name,
    addresses,
    kind: 'local',
    model: cloneModel(model ?? createModel()),
    baseText,
    baseName,
    pristine,
  };
}

function starterProxy() {
  const model = createModel();
  model.routes.push(createRoute({ host: 'play.example.com', backend: '10.0.0.2:25565' }));
  return localProxy({ name: 'Proxy 1', model, pristine: true });
}

// ---------------------------------------------------------------------------
// Persistence (per-browser; failures are non-fatal)
// ---------------------------------------------------------------------------

function storage(kind) {
  try {
    return kind === 'session' ? sessionStorage : localStorage;
  } catch {
    return null;
  }
}

function readJson(kind, key) {
  try {
    return JSON.parse(storage(kind)?.getItem(key) || 'null');
  } catch {
    return null;
  }
}

function writeJson(kind, key, value) {
  try {
    if (value == null) storage(kind)?.removeItem(key);
    else storage(kind)?.setItem(key, JSON.stringify(value));
  } catch {
    /* storage unavailable */
  }
}

const str = (v) => (typeof v === 'string' ? v : '');

function reviveProxy(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const p = {
    id: typeof raw.id === 'string' && raw.id ? raw.id : newId(),
    name: str(raw.name),
    addresses: splitList(raw.addresses),
    kind: raw.kind === 'server' ? 'server' : 'local',
    model: cloneModel(raw.model && typeof raw.model === 'object' ? raw.model : {}),
    baseText: str(raw.baseText),
    baseName: str(raw.baseName),
    pristine: raw.pristine === true,
  };
  if (p.kind === 'server') {
    const s = raw.server || {};
    if (typeof s.baseUrl !== 'string') return null;
    p.baseText = '';
    p.baseName = '';
    p.server = {
      baseUrl: s.baseUrl,
      username: str(s.username),
      path: str(s.path),
      exists: s.exists === true,
      revision: typeof s.revision === 'string' ? s.revision : null,
      unsupported: Array.isArray(s.unsupported) ? s.unsupported : [],
      serverModel: s.serverModel && typeof s.serverModel === 'object' ? cloneModel(s.serverModel) : null,
      text: str(s.text),
      auth: null,
      status: 'signed-out',
      error: '',
    };
  }
  return p;
}

function serializeProxy(p) {
  const out = {
    id: p.id,
    name: p.name,
    addresses: p.addresses,
    kind: p.kind,
    model: p.model,
  };
  if (p.kind === 'local') Object.assign(out, { baseText: p.baseText, baseName: p.baseName, pristine: p.pristine || undefined });
  if (p.server) {
    const { auth, status, error, ...server } = p.server; // never persist credentials
    out.server = server;
  }
  return out;
}

/** Proxies from a stored or imported workspace, with dangling links removed. */
function reviveWorkspace(data) {
  const list = Array.isArray(data?.proxies) ? data.proxies.map(reviveProxy).filter(Boolean) : [];
  const seen = new Set();
  for (const p of list) {
    if (seen.has(p.id)) p.id = newId();
    seen.add(p.id);
  }
  pruneAllLinks(list);
  return list;
}

function loadWorkspace() {
  const ws = readJson('local', WORKSPACE_KEY);
  const list = reviveWorkspace(ws);
  if (list.length) {
    return { list, activeId: list.some((p) => p.id === ws.activeId) ? ws.activeId : list[0].id };
  }
  // Single-config draft from before workspaces existed.
  const legacy = readJson('local', LEGACY_KEY);
  const first = legacy && Array.isArray(legacy.model?.routes)
    ? localProxy({ name: 'Proxy 1', model: legacy.model, baseText: str(legacy.baseText), baseName: str(legacy.baseName) })
    : starterProxy();
  return { list: [first], activeId: first.id };
}

function saveWorkspace() {
  writeJson('local', WORKSPACE_KEY, { activeId, proxies: proxies.map(serializeProxy) });
}

/** Credentials for this browser tab session only. */
function storeAuth(baseUrl, auth, username) {
  const all = readJson('session', AUTH_KEY) || {};
  if (auth) all[baseUrl] = { auth, username };
  else delete all[baseUrl];
  writeJson('session', AUTH_KEY, all);
}

function storedAuth(baseUrl) {
  const a = (readJson('session', AUTH_KEY) || {})[baseUrl];
  return typeof a?.auth === 'string' ? a : null;
}

/** Recently used servers (no credentials), for the connect form. */
function rememberServer(baseUrl, username) {
  const list = (readJson('local', RECENT_KEY) || []).filter((r) => r?.baseUrl !== baseUrl);
  writeJson('local', RECENT_KEY, [{ baseUrl, username }, ...list].slice(0, 10));
}

function recentServers() {
  const list = readJson('local', RECENT_KEY);
  return Array.isArray(list) ? list.filter((r) => typeof r?.baseUrl === 'string') : [];
}

// ---------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------

function pruneAllLinks(list = proxies) {
  const ids = new Set(list.map((p) => p.id));
  for (const p of list) for (const r of p.model.routes) pruneLinks(r, ids);
}

/** Copy links from an old model onto a freshly loaded one, by backend address. */
function carryLinks(oldModel, newModel) {
  const known = new Map();
  for (const r of oldModel?.routes || []) {
    for (const [key, id] of Object.entries(r.targets || {})) if (!known.has(key)) known.set(key, id);
  }
  for (const r of newModel.routes) {
    for (const b of r.backends) {
      const id = known.get(targetKey(b));
      if (id) setLink(r, b, id);
    }
  }
  return newModel;
}

// ---------------------------------------------------------------------------
// Small DOM helpers
// ---------------------------------------------------------------------------

function el(tag, className, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children.filter((c) => c != null && c !== false));
  return node;
}

function option(value, label, { selected = false, disabled = false } = {}) {
  const o = document.createElement('option');
  o.value = value;
  o.textContent = label;
  o.selected = selected;
  o.disabled = disabled;
  return o;
}

function issueItem({ level, message }) {
  return el('li', `issue ${level}`, message);
}

function proxyPill(p, { button = false } = {}) {
  const pill = el(button ? 'button' : 'span', 'proxy-pill', proxyName(p));
  if (button) {
    pill.type = 'button';
    pill.dataset.proxy = p.id;
    pill.title = `Switch to ${proxyName(p)}`;
  }
  return pill;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function renderAll() {
  renderProxyPanel();
  renderRoutes();
}

/** Proxy identity, where its config comes from, and the mode-specific buttons. */
function renderProxyPanel() {
  const p = active();
  const server = isServer(p);
  for (const node of document.querySelectorAll('.server-only')) node.hidden = !server;
  for (const node of document.querySelectorAll('.local-only')) node.hidden = server;
  els.outputTitle.textContent = server ? 'New config.yml' : 'config.yml';

  if (document.activeElement !== els.proxyName) els.proxyName.value = p.name;
  if (document.activeElement !== els.proxyAddresses) els.proxyAddresses.value = joinList(p.addresses);

  els.localSource.hidden = server;
  els.serverSource.hidden = !server;
  if (server) {
    const s = p.server;
    const state = s.status === 'ok'
      ? null
      : el('span', `badge ${s.status === 'offline' ? 'error' : 'dirty'}`, s.status === 'offline' ? 'unreachable' : 'signed out');
    els.serverWhere.replaceChildren(
      'Server ', el('code', null, serverHost(p)),
      s.path ? ' · ' : null, s.path ? el('code', null, s.path) : null,
      state ? ' ' : null, state,
    );
    els.signIn.hidden = s.status === 'ok';
  }

  const unsupported = server ? p.server.unsupported : [];
  els.serverBanner.hidden = unsupported.length === 0;
  if (unsupported.length) {
    const list = el('ul', null, ...unsupported.map(({ path, message }) => el('li', null, el('code', null, path), ` — ${message}`)));
    els.serverBanner.replaceChildren(
      el('strong', null, `${proxyName(p)}: the config file contains settings this editor does not support.`),
      list,
      el('p', null, 'Applying changes to this proxy is disabled. Edit ', el('code', null, p.server.path || 'the config file'),
        ' by hand so it only contains supported settings, then click Reload.'),
    );
  }
}

/** Full rebuild of the route editor for the active proxy (structural changes). */
function renderRoutes() {
  const p = active();
  const model = p.model;
  els.enabled.checked = model.enabled;
  els.acceptPp.checked = model.acceptProxyProtocol;
  if (document.activeElement !== els.trusted) els.trusted.value = joinList(model.trustedProxies);
  els.routesTitle.textContent = `Routes · ${proxyName(p)}`;

  els.routes.replaceChildren(
    ...model.routes.map((route, i) => {
      const node = els.template.content.firstElementChild.cloneNode(true);
      node.dataset.index = i;
      node.querySelector('.route-num').textContent = `Route ${i + 1}`;
      node.querySelector('[data-field="hosts"]').value = joinList(route.hosts);
      node.querySelector('[data-field="backends"]').value = joinList(route.backends);
      node.querySelector('[data-field="proxyProtocol"]').checked = route.proxyProtocol;
      node.querySelector('[data-act="up"]').disabled = i === 0;
      node.querySelector('[data-act="down"]').disabled = i === model.routes.length - 1;
      const extraKeys = Object.keys(route.extra);
      const extra = node.querySelector('.extra');
      if (extraKeys.length) {
        extra.hidden = false;
        if (isServer(p)) {
          extra.classList.add('unsupported');
          extra.textContent = `Unsupported: ${extraKeys.join(', ')}`;
          extra.title = 'Remove these settings from the config file by hand.';
        } else {
          extra.textContent = `Also keeps: ${extraKeys.join(', ')}`;
          extra.title = 'These route settings came from the imported file and are written back unchanged.';
        }
      }
      return node;
    }),
  );
  if (!model.routes.length) {
    els.routes.append(el('li', 'empty', 'No routes yet. Add one to map a domain to a backend server.'));
  }
  renderBaseNote();
  renderDerived();
}

function renderBaseNote() {
  const p = active();
  els.baseNote.hidden = !p.baseText;
  if (p.baseText) {
    els.baseNote.replaceChildren(
      `Editing on top of ${p.baseName || 'imported config'} — other settings are preserved. `,
      Object.assign(el('button', 'link', 'Discard base'), {
        type: 'button',
        onclick: () => {
          p.baseText = '';
          p.baseName = '';
          commit(true);
        },
      }),
    );
  }
}

/** Under the address field: what the address resolves to, and where the port comes from. */
function renderAddressHint(p, badAddress) {
  const { port, fromBind } = listenInfo(p);
  const source = fromBind ? `${port}, from config.bind` : `${port}, Gate's default`;
  const hint = $('#address-hint');
  if (badAddress) {
    hint.textContent = 'Use host or host:port, e.g. 10.0.0.5 or 10.0.0.5:25565.';
  } else if (!p.addresses.length) {
    hint.textContent = `Without a port, the listen port is used (${source}). `
      + 'Add :port if NAT, a firewall or port forwarding changes it.';
  } else {
    const defaulted = p.addresses.some((a) => !parseBackend(a.trim()).portSpecified);
    hint.textContent = `Reached at ${reachAt(p).join(', ')}${defaulted ? ` (listen port ${source})` : ''}.`;
  }
}

/** Update everything derived from the models without touching inputs (keeps focus). */
function renderDerived() {
  const p = active();
  const model = p.model;
  els.trustedField.hidden = !model.acceptProxyProtocol && !model.trustedProxies.length;

  const badAddress = p.addresses.some((a) => !normalizeAddress(a));
  els.proxyAddresses.classList.toggle('invalid', badAddress);
  els.proxyAddresses.setAttribute('aria-invalid', badAddress);
  renderAddressHint(p, badAddress);

  try {
    renderedYaml = renderConfigYaml(model, YAML, p.baseText);
    els.yaml.textContent = renderedYaml;
  } catch (err) {
    renderedYaml = '';
    els.yaml.textContent = `# Could not render: ${err.message}`;
  }

  chain = analyzeChain(chainInput());
  const chainIssues = chain.issues.filter((i) => i.proxyId === p.id);

  const issues = validateModel(model);
  const general = [
    ...(badAddress ? [{ level: 'error', message: 'The proxy address must be host:port, e.g. 10.0.0.5:25565.' }] : []),
    ...issues.filter((i) => i.routeIndex === null),
    ...chainIssues.filter((i) => i.routeIndex === null),
  ];
  els.issues.replaceChildren(...general.map(issueItem));
  const errorCount = [...issues, ...chainIssues].filter((i) => i.level === 'error').length;
  if (errorCount) {
    els.issues.prepend(issueItem({
      level: 'error',
      message: `${errorCount} problem${errorCount > 1 ? 's' : ''} to fix before this config can be ${isServer(p) ? 'applied' : 'used'}.`,
    }));
  }
  const trustedErrors = issues.some((i) => i.field === 'trustedProxies');
  els.trusted.classList.toggle('invalid', trustedErrors);
  els.trusted.setAttribute('aria-invalid', trustedErrors);

  // Link selectors are rebuilt below; remember which one had focus.
  const ae = document.activeElement;
  const focus = ae?.matches?.('.route-links select') && els.routes.contains(ae)
    ? { index: ae.closest('.route').dataset.index, key: ae.dataset.linkBackend ?? 'add' }
    : null;

  for (const li of els.routes.querySelectorAll('.route')) {
    const idx = Number(li.dataset.index);
    const mine = issues.filter((i) => i.routeIndex === idx);
    const mineChain = chainIssues.filter((i) => i.routeIndex === idx);
    li.querySelector('.route-issues').replaceChildren(...[...mine, ...mineChain].map(issueItem));
    li.classList.toggle('has-error', mineChain.some((i) => i.level === 'error'));
    for (const field of ['hosts', 'backends']) {
      const input = li.querySelector(`[data-field="${field}"]`);
      const levels = mine.filter((i) => i.field === field).map((i) => i.level);
      input.classList.toggle('invalid', levels.includes('error'));
      input.classList.toggle('warn', !levels.includes('error') && levels.includes('warning'));
      input.setAttribute('aria-invalid', levels.includes('error'));
    }
    renderRouteLinks(li, model.routes[idx], idx);
  }

  if (focus) {
    const li = els.routes.querySelector(`.route[data-index="${focus.index}"]`);
    li?.querySelector(focus.key === 'add' ? '[data-add-link]' : `[data-link-backend="${focus.key}"]`)?.focus();
  }

  renderTabs();
  renderChainPanel();
  renderServerStatus();
}

/**
 * Under each route: one "backend → [where it leads]" selector per backend,
 * plus "Send to another proxy…" to add a backend pointing at a proxy.
 * Only shown when the workspace has other proxies to link to.
 */
function renderRouteLinks(li, route, routeIndex) {
  const box = li.querySelector('.route-links');
  const me = active();
  const others = proxies.filter((x) => x.id !== me.id);
  box.hidden = others.length === 0;
  if (!others.length) {
    box.replaceChildren();
    return;
  }

  const rows = route.backends.map((backend, j) => {
    const linked = linkedProxy(route, backend);
    const target = linked ? byId(linked) : null;
    const select = el('select', null,
      option('', 'Game server (end of chain)', { selected: !target }),
      ...others.map((o) => {
        const matches = reachAt(o).includes(normalizeAddress(backend));
        return option(o.id, `Proxy: ${proxyName(o)}${matches ? ' (its address)' : ''}`, { selected: target?.id === o.id });
      }));
    select.dataset.linkBackend = j;
    select.setAttribute('aria-label', `Where ${backend} leads`);
    return el('div', `link-row${target ? ' linked' : ''}`,
      el('code', null, backend), el('span', 'arrow', '→'), select,
      target ? proxyPill(target, { button: true }) : null);
  });

  const add = el('select', 'add-link',
    option('', '+ Send to another proxy…', { selected: true }),
    ...others.map((o) => {
      const [address] = reachAt(o);
      return option(o.id, address ? `${proxyName(o)} (${address})` : `${proxyName(o)} — set its address first`,
        { disabled: !address });
    }));
  add.dataset.addLink = '';
  add.setAttribute('aria-label', `Add a backend that leads to another proxy (route ${routeIndex + 1})`);

  box.replaceChildren(...rows, el('div', 'link-row add', add));
}

function commit(structural = false) {
  const p = active();
  if (p) p.pristine = false;
  saveWorkspace();
  if (structural) renderRoutes();
  else renderDerived();
}

/** { port, fromBind } for config text: the config.bind port, or Gate's default. */
const listenCache = new Map();
function listenInfoFromText(text) {
  if (!text) return { port: DEFAULT_MINECRAFT_PORT, fromBind: false };
  if (!listenCache.has(text)) {
    let info = { port: DEFAULT_MINECRAFT_PORT, fromBind: false };
    try {
      const obj = YAML.parse(text);
      if (obj?.config?.bind != null) info = { port: listenPortFromConfig(obj), fromBind: true };
    } catch {
      /* unreadable config: Gate's default */
    }
    if (listenCache.size > 50) listenCache.clear();
    listenCache.set(text, info);
  }
  return listenCache.get(text);
}

/** Port this proxy's Gate listens on (config.bind of its file, default 25565). */
function listenInfo(p) {
  return listenInfoFromText(isServer(p) ? p.server.text : p.baseText);
}

/** Full host:port values other proxies reach this one at. */
const reachAt = (p) => proxyAddresses({ addresses: p.addresses, listenPort: listenInfo(p).port });

function chainInput() {
  return proxies.map((p) => ({
    id: p.id, name: proxyName(p), addresses: p.addresses, listenPort: listenInfo(p).port, model: p.model,
  }));
}

function isDirty(p) {
  return isServer(p) && diffModels(p.server.serverModel ?? createModel(), p.model).length > 0;
}

function errorCountFor(p) {
  const own = validateModel(p.model).filter((i) => i.level === 'error').length;
  const linked = chain ? chain.issues.filter((i) => i.proxyId === p.id && i.level === 'error').length : 0;
  return own + linked;
}

function renderTabs() {
  const tabs = proxies.map((p) => {
    const errors = errorCountFor(p);
    const s = p.server;
    const main = el('button', 'tab-main',
      el('span', 'tab-name', proxyName(p)),
      el('span', 'tab-host', s ? serverHost(p) : 'local'),
      isDirty(p) ? el('span', 'badge dirty', 'edited') : null,
      s && s.status !== 'ok' ? el('span', 'badge blocked', s.status === 'offline' ? 'unreachable' : 'signed out') : null,
      s?.unsupported.length ? el('span', 'badge blocked', 'unsupported') : null,
      errors ? el('span', 'badge error', `${errors} error${errors > 1 ? 's' : ''}`) : null);
    main.type = 'button';
    main.dataset.select = p.id;
    main.setAttribute('aria-current', p.id === activeId ? 'page' : 'false');
    main.title = [
      s ? `${s.baseUrl}${s.path ? `\n${s.path}` : ''}` : 'Local config (in this browser)',
      reachAt(p).length ? `Reached at ${reachAt(p).join(', ')}` : null,
    ].filter(Boolean).join('\n');
    const close = el('button', 'tab-close', '×');
    close.type = 'button';
    close.dataset.close = p.id;
    close.title = `Remove ${proxyName(p)} from the workspace`;
    close.setAttribute('aria-label', close.title);
    return el('div', `tab${p.id === activeId ? ' active' : ''}`, main, close);
  });
  els.tabs.replaceChildren(el('div', 'tab-list', ...tabs));
}

function renderChainPanel() {
  const show = proxies.length > 1;
  els.chainPanel.hidden = !show;
  if (!show) return;
  els.flattenBtn.hidden = !chain.links.some((l) => l.from !== l.to);

  const errors = chain.issues.filter((i) => i.level === 'error').length;
  const warnings = chain.issues.length - errors;
  const n = chain.links.length;
  els.chainSummary.textContent = `${proxies.length} proxies · ${n} link${n === 1 ? '' : 's'}`
    + (errors ? ` · ${errors} error${errors > 1 ? 's' : ''}` : '')
    + (warnings ? ` · ${warnings} warning${warnings > 1 ? 's' : ''}` : '')
    + (n && !errors && !warnings ? ' · no problems found' : '');
  els.chainSummary.className = `chain-summary ${errors ? 'error' : warnings ? 'warning' : n ? 'ok' : ''}`;

  els.chainIssues.replaceChildren(
    ...(n ? [] : [issueItem({
      level: 'info',
      message: 'No links yet. Under a route, choose which proxy a backend leads to, or use "+ Send to another proxy…".',
    })]),
    ...chain.issues.map((i) => {
      const where = el('button', 'link', `${proxyName(byId(i.proxyId))}${i.routeIndex == null ? '' : ` · route ${i.routeIndex + 1}`}`);
      where.type = 'button';
      where.dataset.proxy = i.proxyId;
      if (i.routeIndex != null) where.dataset.route = i.routeIndex;
      return el('li', `issue ${i.level}`, where, `: ${i.message}`);
    }),
  );

  const errorAt = new Set(chain.issues.filter((i) => i.level === 'error').map((i) => `${i.proxyId}|${i.routeIndex}`));
  const routeNode = (node) => {
    const p = byId(node.proxyId);
    const line = el('button', `tree-route${errorAt.has(`${node.proxyId}|${node.routeIndex}`) ? ' error' : ''}`,
      el('span', 'tree-index', `#${node.routeIndex + 1}`),
      el('span', 'tree-hosts', node.route.hosts.join(', ') || '(no host)'),
      node.route.proxyProtocol ? el('span', 'badge pp', 'PROXY') : null);
    line.type = 'button';
    line.dataset.proxy = p.id;
    line.dataset.route = node.routeIndex;
    line.title = `Edit ${proxyName(p)} route ${node.routeIndex + 1}`;
    const hops = el('ul', 'tree-hops', ...node.backends.map((b) => {
      if (!b.proxyId) return el('li', 'hop', '→ ', el('code', null, b.backend));
      return el('li', 'hop', '→ ', proxyPill(byId(b.proxyId), { button: true }), ' ', el('code', 'muted', b.backend),
        b.cycle ? el('span', 'badge error', 'loop') : null,
        b.children?.length
          ? el('ul', 'tree-routes', ...b.children.map((c) => el('li', null, routeNode(c))))
          : b.cycle ? null : el('span', 'badge error', 'no matching route'));
    }));
    return el('div', 'tree-node', line, hops);
  };
  els.chainTree.replaceChildren(...chain.tree.map((entry) => el('div', 'tree-entry',
    el('div', 'tree-entry-head', proxyPill(byId(entry.proxyId), { button: true }), el('span', 'muted', 'entry')),
    entry.routes.length
      ? el('ul', 'tree-routes', ...entry.routes.map((node) => el('li', null, routeNode(node))))
      : el('p', 'hint', 'No routes.'))));
}

function renderServerStatus() {
  const servers = proxies.filter(isServer);
  const dirtyCount = servers.filter(isDirty).length;
  els.reviewBtn.textContent = dirtyCount > 1 ? `Review & apply ${dirtyCount} proxies…` : 'Review & apply…';

  const p = active();
  if (!isServer(p)) return;
  const s = p.server;
  const blocked = s.unsupported.length > 0;
  const dirty = isDirty(p);
  els.serverStatus.className = `status server-only ${blocked || s.status !== 'ok' ? 'blocked' : dirty ? 'dirty' : 'clean'}`;
  let text;
  if (s.status === 'offline') text = `Could not reach the server${s.error ? `: ${s.error}` : ''}. Your edits are kept in this browser.`;
  else if (s.status !== 'ok') text = 'Not signed in. Your edits are kept in this browser; sign in to reload or apply.';
  else if (blocked) text = 'Apply disabled for this proxy: its config file has unsupported settings.';
  else if (dirty) text = 'Unapplied changes. The preview below is exactly what will be written.';
  else text = s.exists ? 'In sync with the file on the server.' : 'The config file does not exist yet.';
  if (dirtyCount > (dirty ? 1 : 0)) text += ` ${dirtyCount} server${dirtyCount === 1 ? ' has' : 's have'} unapplied changes in total.`;
  els.serverStatus.textContent = text;
  els.reviewBtn.disabled = servers.filter(isDirty).some((x) => x.server.unsupported.length) || (!dirtyCount && blocked);
}

function selectProxy(id, routeIndex = null) {
  if (!byId(id)) return;
  activeId = id;
  saveWorkspace();
  renderAll();
  if (routeIndex != null) {
    const li = els.routes.children[routeIndex];
    li?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    li?.querySelector('[data-field="hosts"]')?.focus({ preventScroll: true });
  }
}

function addProxy(p) {
  proxies.push(p);
  activeId = p.id;
  saveWorkspace();
  renderAll();
}

function removeProxy(id) {
  proxies = proxies.filter((p) => p.id !== id);
  pruneAllLinks();
  if (!proxies.length) proxies.push(localProxy({ name: 'Proxy 1' }));
  if (!byId(activeId)) activeId = proxies[0].id;
  saveWorkspace();
  renderAll();
}

// ---------------------------------------------------------------------------
// Server API
// ---------------------------------------------------------------------------

class ApiError extends Error {
  constructor(message, { status, code, details } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** `conn` is { baseUrl, auth } (a proxy's `server` object works). */
async function api(conn, method, path, body) {
  if (!conn.auth) throw new ApiError('Not signed in.', { status: 401 });
  const headers = { 'X-Requested-With': 'fetch', Authorization: conn.auth };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let res;
  try {
    res = await fetch(new URL(path, conn.baseUrl), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'omit',
      cache: 'no-store',
    });
  } catch {
    throw new ApiError(
      `Could not reach ${conn.baseUrl}. Check the URL, that the server allows this page's origin with `
        + '--cors-origin, and that it uses HTTPS if this page does.',
    );
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* non-JSON response */
  }
  if (!res.ok) {
    const e = data?.error;
    const message = res.status === 401 ? 'Wrong username or password.' : e?.message || `HTTP ${res.status}`;
    throw new ApiError(message, { status: res.status, code: e?.code, details: e?.details });
  }
  return data;
}

function basicAuth(user, pass) {
  const bytes = new TextEncoder().encode(`${user}:${pass}`);
  return `Basic ${btoa(String.fromCharCode(...bytes))}`;
}

function normalizeBaseUrl(input) {
  let text = input.trim();
  if (!/^https?:\/\//i.test(text)) text = `http://${text}`;
  const url = new URL(text);
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  url.search = '';
  url.hash = '';
  return url.href;
}

/** Take the server's view of the file. With `replaceModel`, also reset the working copy to it. */
function applySnapshot(p, snap, { replaceModel }) {
  Object.assign(p.server, {
    path: snap.path,
    exists: snap.exists,
    revision: snap.revision,
    unsupported: snap.unsupported || [],
    serverModel: snap.model ? cloneModel(snap.model) : null,
    text: typeof snap.text === 'string' ? snap.text : '',
  });
  if (replaceModel) p.model = carryLinks(p.model, cloneModel(p.server.serverModel ?? createModel()));
}

/**
 * A server proxy we already know about answered again (startup or sign-in).
 * Unapplied edits are kept together with the revision they were based on,
 * so a file changed in the meantime is still caught at review time.
 */
function syncSnapshot(p, snap) {
  if (!isDirty(p)) {
    applySnapshot(p, snap, { replaceModel: true });
  } else if (snap.revision === p.server.revision) {
    applySnapshot(p, snap, { replaceModel: false });
  } else {
    Object.assign(p.server, { path: snap.path, unsupported: snap.unsupported || [] });
    toast(`${proxyName(p)}: the config file changed on the server after you started editing. `
      + 'Reload to start from the new file.', true);
  }
}

/** Connect to a server: adds a proxy, or signs in to one already in the workspace. */
async function connectServer(baseUrl, auth, username) {
  const snap = await api({ baseUrl, auth }, 'GET', 'api/config');
  let p = proxies.find((x) => x.server?.baseUrl === baseUrl);
  if (p) {
    Object.assign(p.server, { auth, username, status: 'ok', error: '' });
    syncSnapshot(p, snap);
    activeId = p.id;
  } else {
    p = {
      id: newId(),
      name: snap.proxy?.name || new URL(baseUrl).host,
      addresses: Array.isArray(snap.proxy?.addresses) ? [...snap.proxy.addresses] : [],
      kind: 'server',
      model: createModel(),
      baseText: '',
      baseName: '',
      server: { baseUrl, username, auth, status: 'ok', error: '' },
    };
    applySnapshot(p, snap, { replaceModel: true });
    // A server replaces the untouched example proxy a first-time visitor starts with.
    if (proxies.length === 1 && proxies[0].pristine) proxies = [];
    proxies.push(p);
    activeId = p.id;
  }
  storeAuth(baseUrl, auth, username);
  rememberServer(baseUrl, username);
  saveWorkspace();
  renderAll();
  return p;
}

async function reloadFromServer() {
  const p = active();
  if (!isServer(p)) return;
  if (p.server.status !== 'ok') {
    openConnectDialog(p);
    return;
  }
  if (isDirty(p) && !confirm(`Discard your unapplied changes to ${proxyName(p)} and reload its config?`)) return;
  try {
    applySnapshot(p, await api(p.server, 'GET', 'api/config'), { replaceModel: true });
    saveWorkspace();
    renderAll();
    toast(`Reloaded ${proxyName(p)}`);
  } catch (err) {
    handleApiError(err, p);
  }
}

function handleApiError(err, p) {
  if (err.status === 401) {
    Object.assign(p.server, { auth: null, status: 'signed-out' });
    storeAuth(p.server.baseUrl, null);
    renderAll();
    toast(`${proxyName(p)}: please sign in again.`, true);
    openConnectDialog(p);
  } else {
    toast(`${proxyName(p)}: ${err.message}`, true);
  }
}

// ---------------------------------------------------------------------------
// Connect dialog
// ---------------------------------------------------------------------------

let reauthTarget = null;

function openConnectDialog(p = null) {
  reauthTarget = p;
  els.connectError.hidden = true;
  els.connectTitle.textContent = p ? `Sign in to ${proxyName(p)}` : 'Connect to server';
  els.connectUrl.readOnly = Boolean(p);
  els.recentServers.replaceChildren(...recentServers().map((r) => option(r.baseUrl, r.baseUrl)));
  if (p) {
    els.connectUrl.value = p.server.baseUrl;
    els.connectUser.value = p.server.username || els.connectUser.value;
  } else {
    const unconnected = (url) => url && !proxies.some((x) => x.server?.baseUrl === url);
    els.connectUrl.value = unconnected(sameOriginBase) ? sameOriginBase : '';
  }
  els.connectPass.value = '';
  if (!els.connectDialog.open) els.connectDialog.showModal();
  (els.connectUrl.value ? (els.connectUser.value ? els.connectPass : els.connectUser) : els.connectUrl).focus();
}

els.connectUrl.addEventListener('change', () => {
  const match = recentServers().find((r) => {
    try {
      return r.baseUrl === normalizeBaseUrl(els.connectUrl.value);
    } catch {
      return false;
    }
  });
  if (match?.username && !els.connectUser.value) els.connectUser.value = match.username;
});

$('#btn-connect').addEventListener('click', () => openConnectDialog());
els.signIn.addEventListener('click', () => openConnectDialog(active()));
$('#connect-cancel').addEventListener('click', () => els.connectDialog.close());

els.connectForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  els.connectError.hidden = true;
  let baseUrl;
  try {
    baseUrl = normalizeBaseUrl(els.connectUrl.value);
  } catch {
    els.connectError.textContent = 'Enter a valid server URL.';
    els.connectError.hidden = false;
    return;
  }
  const existing = proxies.find((x) => x.server?.baseUrl === baseUrl);
  if (!reauthTarget && existing?.server.status === 'ok') {
    els.connectError.textContent = `This server is already in the workspace as ${proxyName(existing)}.`;
    els.connectError.hidden = false;
    return;
  }
  els.connectSubmit.disabled = true;
  try {
    const user = els.connectUser.value;
    const p = await connectServer(baseUrl, basicAuth(user, els.connectPass.value), user);
    els.connectPass.value = '';
    els.connectDialog.close();
    toast(existing ? `Signed in to ${proxyName(p)}` : `Connected to ${proxyName(p)}`);
  } catch (err) {
    els.connectError.textContent = err.message;
    els.connectError.hidden = false;
  } finally {
    els.connectSubmit.disabled = false;
  }
});

// ---------------------------------------------------------------------------
// Review & apply (all edited server proxies at once)
// ---------------------------------------------------------------------------

let pendingReview = null;

async function openReview() {
  let targets = proxies.filter(isDirty);
  if (!targets.length && isServer(active())) targets = [active()];
  if (!targets.length) return;
  const signedOut = targets.find((p) => p.server.status !== 'ok');
  if (signedOut) {
    toast(`Sign in to ${proxyName(signedOut)} first.`, true);
    selectProxy(signedOut.id);
    openConnectDialog(signedOut);
    return;
  }
  els.reviewBtn.disabled = true;
  try {
    const currentChain = analyzeChain(chainInput());
    const order = downstreamFirst(targets.map((p) => p.id), currentChain.links).map(byId);
    const items = await Promise.all(order.map(async (p) => {
      const model = modelToInput(p.model);
      try {
        const preview = await api(p.server, 'POST', 'api/config/preview', { model, revision: p.server.revision });
        return { proxy: p, model, revision: p.server.revision, preview };
      } catch (err) {
        err.proxy = p;
        throw err;
      }
    }));
    const ids = new Set(order.map((p) => p.id));
    const relevant = currentChain.issues.filter((i) => ids.has(i.proxyId) || ids.has(i.relatedProxyId));
    pendingReview = { items };
    renderReview(items, relevant);
    els.reviewError.hidden = true;
    els.reviewDialog.showModal();
  } catch (err) {
    handleApiError(err, err.proxy ?? active());
  } finally {
    renderServerStatus();
  }
}

function renderChange(change) {
  const onOff = (v) => (v ? 'on' : 'off');
  switch (change.type) {
    case 'enabled':
      return el('li', 'change modified', el('span', 'tag', 'Lite mode'),
        `${change.from ? 'enabled' : 'disabled'} → ${change.to ? 'enabled' : 'disabled'}`);
    case 'acceptProxyProtocol':
      return el('li', 'change modified', el('span', 'tag', 'Accept proxy protocol from upstream'),
        `${onOff(change.from)} → ${onOff(change.to)}`);
    case 'trustedProxies':
      return el('li', 'change modified', el('span', 'tag', 'Trusted upstream proxies'),
        el('span', 'route-summary', el('del', null, joinList(change.from) || '(Gate default)'), ' → ',
          el('ins', null, joinList(change.to) || '(Gate default)')));
    case 'added':
      return el('li', 'change added', el('span', 'tag', `Add route ${change.index + 1}`), el('span', 'route-summary', describeRoute(change.route)));
    case 'removed':
      return el('li', 'change removed', el('span', 'tag', `Remove route ${change.index + 1}`), el('span', 'route-summary', describeRoute(change.route)));
    case 'reordered':
      return el('li', 'change modified', el('span', 'tag', 'Reorder'),
        'Route order changes (the first matching route wins).');
    case 'modified': {
      const rows = el('dl', 'field-changes');
      const fmt = (r, f) => (f === 'proxyProtocol' ? onOff(r.proxyProtocol) : joinList(r[f]) || '(none)');
      const labels = { hosts: 'Domains', backends: 'Backends', proxyProtocol: 'Proxy protocol' };
      for (const f of change.fields.filter((x) => labels[x])) {
        rows.append(
          el('dt', null, labels[f]),
          el('dd', null, el('del', null, fmt(change.before, f)), ' → ', el('ins', null, fmt(change.after, f))),
        );
      }
      const moved = change.fromIndex !== change.index ? ` (was route ${change.fromIndex + 1})` : '';
      return el('li', 'change modified', el('span', 'tag', `Change route ${change.index + 1}${moved}`), rows);
    }
    default:
      return el('li', 'change', JSON.stringify(change));
  }
}

function renderProxyReview({ proxy: p, preview }) {
  const section = el('section', 'review-proxy');
  section.append(el('h3', 'review-proxy-head', proxyPill(p), ' ', el('span', 'muted', serverHost(p))));
  section.append(el('p', 'hint',
    preview.exists ? 'Overwrites ' : 'Creates ',
    el('code', null, preview.path),
    preview.backupPath ? '. The current file is saved as ' : '.',
    preview.backupPath ? el('code', null, preview.backupPath) : null,
    preview.backupPath ? '.' : null));

  const blockers = el('ul', 'issues');
  for (const b of preview.blockers) {
    if (b.code === 'revision_mismatch') {
      blockers.append(issueItem({ level: 'error', message: `${b.message} Close this, click Reload on ${proxyName(p)}, and make your changes again.` }));
    } else if (b.code === 'unsupported_config') {
      blockers.append(issueItem({ level: 'error', message: b.message }));
      for (const u of preview.unsupported) blockers.append(issueItem({ level: 'error', message: `${u.path}: ${u.message}` }));
    } else if (b.code === 'invalid_model') {
      for (const i of preview.issues.filter((x) => x.level === 'error')) {
        blockers.append(issueItem({ level: 'error', message: (i.routeIndex == null ? '' : `Route ${i.routeIndex + 1}: `) + i.message }));
      }
    } else {
      blockers.append(issueItem({ level: 'error', message: b.message }));
    }
  }
  if (blockers.children.length) section.append(el('h4', null, 'Cannot apply'), blockers);

  const warnings = preview.issues.filter((i) => i.level === 'warning');
  if (warnings.length) {
    section.append(el('h4', null, 'Warnings'), el('ul', 'issues', ...warnings.map((i) => issueItem({
      level: 'warning',
      message: (i.routeIndex == null ? '' : `Route ${i.routeIndex + 1}: `) + i.message,
    }))));
  }

  section.append(el('h4', null, 'Changes'));
  if (preview.changes === null) {
    section.append(el('p', 'hint', 'The current file could not be read as a lite config, so no summary is available. See the full diff below.'));
  } else if (preview.changes.length) {
    section.append(el('ul', 'changes', ...preview.changes.map(renderChange)));
  } else if (preview.textChanged) {
    section.append(el('p', 'hint', 'No setting changes. Only formatting or comments in the file will change (see diff).'));
  } else {
    section.append(el('p', 'hint', 'Nothing to apply: the file already matches.'));
  }

  const added = preview.diff.filter((d) => d.op === '+').length;
  const removed = preview.diff.filter((d) => d.op === '-').length;
  const pre = el('pre', 'diff', ...preview.diff.map((d) => el('span', `line ${{ '+': 'add', '-': 'del', ' ': 'ctx' }[d.op]}`, `${d.op} ${d.line}`)));
  const details = el('details', 'diff-wrap', el('summary', null, `Full file diff (+${added} −${removed})`), pre);
  details.open = preview.diff.length <= 60;
  section.append(details);
  return section;
}

function renderReview(items, chainIssues) {
  const multi = items.length > 1;
  els.reviewTarget.replaceChildren(multi
    ? `${items.length} config files will be overwritten, one after another, in this order (downstream proxies first): `
      + `${items.map((i) => proxyName(i.proxy)).join(' → ')}.`
    : `${proxyName(items[0].proxy)} will be updated.`);

  const body = [];
  const chainErrors = chainIssues.filter((i) => i.level === 'error');
  const chainWarnings = chainIssues.filter((i) => i.level === 'warning');
  if (chainIssues.length) {
    const describe = (i) => `${proxyName(byId(i.proxyId))}${i.routeIndex == null ? '' : ` route ${i.routeIndex + 1}`}: ${i.message}`;
    body.push(el('section', 'review-proxy',
      el('h3', null, 'Proxy chain'),
      chainErrors.length ? el('h4', null, 'Cannot apply') : null,
      chainErrors.length ? el('ul', 'issues', ...chainErrors.map((i) => issueItem({ level: 'error', message: describe(i) }))) : null,
      chainWarnings.length ? el('h4', null, 'Warnings') : null,
      chainWarnings.length ? el('ul', 'issues', ...chainWarnings.map((i) => issueItem({ level: 'warning', message: describe(i) }))) : null));
  }
  body.push(...items.map(renderProxyReview));
  els.reviewBody.replaceChildren(...body);

  els.reviewApply.textContent = multi ? `Overwrite ${items.length} config files` : 'Overwrite config file';
  els.reviewApply.disabled = chainErrors.length > 0 || !items.every((i) => i.preview.canApply);
}

async function applyReview() {
  if (!pendingReview) return;
  els.reviewApply.disabled = true;
  els.reviewError.hidden = true;
  const written = [];
  let failure = null;
  for (const item of pendingReview.items) {
    const p = item.proxy;
    try {
      const res = await api(p.server, 'PUT', 'api/config', { model: item.model, revision: item.revision });
      Object.assign(p.server, {
        revision: res.revision,
        exists: true,
        unsupported: [],
        serverModel: cloneModel(item.model),
      });
      written.push(p);
    } catch (err) {
      failure = { proxy: p, err };
      break;
    }
  }
  const attempted = new Set([...written, failure?.proxy]);
  const skipped = pendingReview.items.map((i) => i.proxy).filter((p) => !attempted.has(p));
  pendingReview = null;
  saveWorkspace();
  renderAll();

  if (!failure) {
    els.reviewDialog.close();
    toast(written.length > 1 ? `Wrote ${written.length} config files` : `Config written to ${written[0].server.path}`);
    return;
  }
  const { proxy: p, err } = failure;
  const details = Array.isArray(err.details)
    ? ` ${err.details.map((d) => (typeof d === 'string' ? d : d.path ? `${d.path}: ${d.message}` : d.message)).join('; ')}`
    : '';
  const done = written.length ? `Written: ${written.map(proxyName).join(', ')}. ` : 'Nothing was written. ';
  els.reviewError.textContent = `${done}Failed on ${proxyName(p)}: ${err.message}${details}`
    + (skipped.length ? ` Not attempted: ${skipped.map(proxyName).join(', ')}.` : '')
    + ' Fix the problem and review again.';
  els.reviewError.hidden = false;
  if (err.status === 401) handleApiError(err, p);
}

// ---------------------------------------------------------------------------
// Flatten two chained proxies into the front one
// ---------------------------------------------------------------------------

let flattenState = null;

const chainLinks = () => analyzeChain(chainInput()).links.filter((l) => l.from !== l.to);

function openFlattenDialog() {
  const links = chainLinks();
  const fronts = [...new Set(links.map((l) => l.from))];
  if (!fronts.length) return;
  const front = fronts.includes(activeId) ? activeId : fronts[0];
  els.flattenFront.replaceChildren(...fronts.map((id) => option(id, proxyName(byId(id)), { selected: id === front })));
  fillFlattenRear();
  els.flattenRemove.checked = false;
  renderFlattenPreview();
  els.flattenDialog.showModal();
}

function fillFlattenRear() {
  const front = els.flattenFront.value;
  const previous = els.flattenRear.value;
  const rears = [...new Set(chainLinks().filter((l) => l.from === front).map((l) => l.to))];
  els.flattenRear.replaceChildren(...rears.map((id) => option(id, proxyName(byId(id)))));
  if (rears.includes(previous)) els.flattenRear.value = previous;
}

function routeLine(route, index, className = null) {
  const targets = [...new Set(route.backends.map((b) => linkedProxy(route, b)).filter((id) => byId(id)))];
  return el('li', className,
    el('span', 'tree-index', `#${index + 1}`),
    describeRoute(route),
    targets.length ? el('span', 'muted', ` (leads into ${targets.map((id) => proxyName(byId(id))).join(', ')})`) : null);
}

function renderFlattenPreview() {
  const front = byId(els.flattenFront.value);
  const rear = byId(els.flattenRear.value);
  if (!front || !rear) return;
  const input = chainInput();
  const result = flattenChain(input.find((x) => x.id === front.id), input.find((x) => x.id === rear.id));
  flattenState = { frontId: front.id, rearId: rear.id, result };

  // Which routes go and which come in.
  const replaced = new Set(result.replaced.map((r) => r.routeIndex));
  const addedIndexes = new Set();
  let k = 0;
  front.model.routes.forEach((_, i) => {
    const entry = result.replaced.find((r) => r.routeIndex === i);
    if (!entry) {
      k += 1;
      return;
    }
    for (let j = 0; j < entry.newRoutes; j += 1) addedIndexes.add(k + j);
    k += entry.newRoutes;
  });

  const level = (n) => (n.level === 'error' ? 'error' : n.level === 'warning' ? 'warning' : 'info');
  const body = [];
  if (result.notes.length) {
    body.push(el('ul', 'issues', ...result.notes.map((n) => issueItem({
      level: level(n),
      message: n.routeIndex == null || /^Route \d/.test(n.message) ? n.message : `Route ${n.routeIndex + 1}: ${n.message}`,
    }))));
  }
  if (result.canFlatten) {
    body.push(
      el('h4', null, `${proxyName(front)} now`),
      el('ol', 'flatten-routes', ...front.model.routes.map((r, i) => routeLine(r, i, replaced.has(i) ? 'removed' : null))),
      el('h4', null, `${proxyName(front)} after flattening`),
      el('ol', 'flatten-routes', ...result.model.routes.map((r, i) => routeLine(r, i, addedIndexes.has(i) ? 'added' : null))),
    );
    if (isServer(front)) {
      body.push(el('p', 'hint', `${proxyName(front)} is managed by a server: its file is only written after you click Review & apply.`));
    }
  }
  els.flattenPreview.replaceChildren(...body);

  // The rear proxy can only go if nothing else still sends players to it.
  const after = analyzeChain(input.map((x) => (x.id === front.id ? { ...x, model: result.model } : x)));
  const stillUsed = [...new Set(after.links.filter((l) => l.to === rear.id && l.from !== rear.id).map((l) => proxyName(byId(l.from))))];
  els.flattenRemoveField.hidden = !result.canFlatten;
  els.flattenRemove.disabled = stillUsed.length > 0;
  if (stillUsed.length) els.flattenRemove.checked = false;
  els.flattenRemoveLabel.textContent = stillUsed.length
    ? `Keep ${proxyName(rear)} in the workspace (still used by ${stillUsed.join(', ')})`
    : `Also remove ${proxyName(rear)} from the workspace${isServer(rear) ? ' (its file on the server is not changed)' : ''}`;
  els.flattenApply.disabled = !result.canFlatten;
}

function applyFlatten() {
  if (!flattenState?.result.canFlatten) return;
  const { frontId, rearId, result } = flattenState;
  const front = byId(frontId);
  const rear = byId(rearId);
  front.model = result.model;
  front.pristine = false;
  const removeRear = els.flattenRemove.checked && !els.flattenRemove.disabled;
  if (removeRear) {
    proxies = proxies.filter((p) => p.id !== rearId);
    pruneAllLinks();
  }
  activeId = frontId;
  els.flattenDialog.close();
  saveWorkspace();
  renderAll();
  toast(`Merged ${proxyName(rear)} into ${proxyName(front)}${removeRear ? ` and removed ${proxyName(rear)}` : ''}.`
    + (isServer(front) ? ' Review & apply to write it.' : ''));
}

els.flattenBtn.addEventListener('click', openFlattenDialog);
els.flattenFront.addEventListener('change', () => {
  fillFlattenRear();
  renderFlattenPreview();
});
els.flattenRear.addEventListener('change', renderFlattenPreview);
els.flattenApply.addEventListener('click', applyFlatten);
$('#flatten-cancel').addEventListener('click', () => els.flattenDialog.close());

els.reviewBtn.addEventListener('click', openReview);
$('#review-cancel').addEventListener('click', () => els.reviewDialog.close());
els.reviewApply.addEventListener('click', applyReview);
$('#btn-reload').addEventListener('click', reloadFromServer);

// Tabs, proxy pills, chain issues and tree entries all navigate between proxies.
document.addEventListener('click', (e) => {
  const close = e.target.closest('[data-close]');
  if (close) {
    const p = byId(close.dataset.close);
    if (!p) return;
    const linkedFrom = proxies.filter((x) => x !== p && x.model.routes.some((r) => Object.values(r.targets || {}).includes(p.id)));
    const lines = [`Remove ${proxyName(p)} from the workspace?`];
    if (isServer(p)) lines.push(isDirty(p) ? 'Its unapplied changes are discarded. The file on the server is not changed.' : 'The file on the server is not changed.');
    else if (p.model.routes.length) lines.push('Its routes are deleted from this browser. Download its config.yml first if you need it.');
    if (linkedFrom.length) lines.push(`Links to it from ${linkedFrom.map(proxyName).join(', ')} are removed.`);
    if (confirm(lines.join('\n\n'))) removeProxy(p.id);
    return;
  }
  const target = e.target.closest('[data-select], [data-proxy]');
  if (!target) return;
  const id = target.dataset.select ?? target.dataset.proxy;
  const route = target.dataset.route != null ? Number(target.dataset.route) : null;
  selectProxy(id, route);
});

// ---------------------------------------------------------------------------
// Workspace actions
// ---------------------------------------------------------------------------

$('#btn-add-local').addEventListener('click', () => {
  addProxy(localProxy({ name: nextProxyName() }));
  els.proxyName.focus();
  els.proxyName.select();
});

$('#btn-export-workspace').addEventListener('click', () => {
  const data = { format: WORKSPACE_FORMAT, version: 1, activeId, proxies: proxies.map(serializeProxy) };
  download(`${JSON.stringify(data, null, 2)}\n`, 'gate-workspace.json', 'application/json');
});

els.workspaceInput.addEventListener('change', async () => {
  const file = els.workspaceInput.files[0];
  els.workspaceInput.value = '';
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (data?.format !== WORKSPACE_FORMAT) throw new Error('not a workspace file saved by this editor');
    const list = reviveWorkspace(data);
    if (!list.length) throw new Error('the workspace has no proxies');
    if (!confirm(`Replace the current workspace (${proxies.length} prox${proxies.length === 1 ? 'y' : 'ies'}) with ${file.name} (${list.length})?`)) return;
    proxies = list;
    activeId = list.some((p) => p.id === data.activeId) ? data.activeId : list[0].id;
    saveWorkspace();
    renderAll();
    await reconnectServers();
    toast(`Loaded ${file.name}`);
  } catch (err) {
    toast(`Could not load ${file.name}: ${err.message}`, true);
  }
});

// ---------------------------------------------------------------------------
// Import a config.yml, as a new local proxy or into the selected local proxy
// ---------------------------------------------------------------------------

/** Proxy name for an imported file: its base name, unless that says nothing. */
function nameFromFile(fileName) {
  const base = String(fileName || '').replace(/\.(ya?ml|json)$/i, '').trim();
  return base && !/^(config|pasted config)$/i.test(base) ? base : nextProxyName();
}

/**
 * Open the import dialog. `intoActive` preselects "replace the selected
 * proxy" (only offered for local proxies; server files are edited in place).
 */
function openImportDialog({ intoActive = false } = {}) {
  const p = active();
  const canReplace = !isServer(p);
  const emptyActive = canReplace && (p.pristine || !p.model.routes.length);
  els.importTarget.replaceChildren(
    option('new', 'A new proxy'),
    ...(canReplace ? [option('active', `${proxyName(p)} (replaces its routes)`)] : []),
  );
  els.importTarget.value = canReplace && (intoActive || emptyActive) ? 'active' : 'new';
  els.pasteError.hidden = true;
  els.pasteText.value = '';
  els.importDialog.showModal();
}

function importText(text, fileName) {
  const model = parseConfigYaml(text, YAML); // throws on invalid input
  if (els.importTarget.value === 'active' && !isServer(active())) {
    const p = active();
    // The untouched example proxy takes the file's name, if it has a useful one.
    if (p.pristine && nameFromFile(fileName) !== nextProxyName()) p.name = nameFromFile(fileName);
    Object.assign(p, { model: carryLinks(p.model, model), baseText: text, baseName: fileName });
    commit(true);
    return p;
  }
  const p = localProxy({ name: nameFromFile(fileName), model, baseText: text, baseName: fileName });
  // Replace the untouched example proxy a first-time visitor starts with.
  if (proxies.length === 1 && proxies[0].pristine) proxies = [];
  addProxy(p);
  return p;
}

$('#btn-import').addEventListener('click', () => openImportDialog());
$('#btn-import-here').addEventListener('click', () => openImportDialog({ intoActive: true }));

els.fileInput.addEventListener('change', async () => {
  const file = els.fileInput.files[0];
  els.fileInput.value = '';
  if (!file) return;
  try {
    const p = importText(await file.text(), file.name);
    els.importDialog.close();
    toast(`Loaded ${file.name} into ${proxyName(p)}`);
  } catch (err) {
    els.pasteError.textContent = `Could not load ${file.name}: ${err.message}`;
    els.pasteError.hidden = false;
  }
});

$('#paste-load').addEventListener('click', () => {
  if (!els.pasteText.value.trim()) {
    els.pasteError.textContent = 'Paste a config first, or choose a file.';
    els.pasteError.hidden = false;
    return;
  }
  try {
    const p = importText(els.pasteText.value, 'pasted config');
    els.importDialog.close();
    toast(`Config loaded into ${proxyName(p)}`);
  } catch (err) {
    els.pasteError.textContent = err.message;
    els.pasteError.hidden = false;
  }
});

$('#btn-new').addEventListener('click', () => {
  const p = active();
  if (p.model.routes.length && !confirm(`Clear all routes of ${proxyName(p)}?`)) return;
  Object.assign(p, { model: createModel(), baseText: '', baseName: '' });
  commit(true);
});

// ---------------------------------------------------------------------------
// Editing
// ---------------------------------------------------------------------------

els.proxyName.addEventListener('input', () => {
  active().name = els.proxyName.value;
  els.routesTitle.textContent = `Routes · ${proxyName(active())}`;
  commit();
});

els.proxyAddresses.addEventListener('input', () => {
  active().addresses = splitList(els.proxyAddresses.value);
  commit();
});

els.enabled.addEventListener('change', () => {
  active().model.enabled = els.enabled.checked;
  commit();
});

els.acceptPp.addEventListener('change', () => {
  active().model.acceptProxyProtocol = els.acceptPp.checked;
  commit();
});

els.trusted.addEventListener('input', () => {
  active().model.trustedProxies = splitList(els.trusted.value);
  commit();
});

$('#btn-add').addEventListener('click', () => {
  active().model.routes.push(createRoute());
  commit(true);
  els.routes.querySelector('.route:last-of-type [data-field="hosts"]')?.focus();
});

els.routes.addEventListener('input', (e) => {
  const li = e.target.closest('.route');
  const field = e.target.dataset.field;
  if (!li || !field) return;
  const route = active().model.routes[Number(li.dataset.index)];
  if (field === 'proxyProtocol') {
    route.proxyProtocol = e.target.checked;
  } else if (field === 'backends') {
    const before = route.backends;
    const after = splitList(e.target.value);
    // Editing a backend in place (same count) keeps its link.
    if (before.length === after.length) {
      const targets = {};
      before.forEach((b, i) => {
        const id = linkedProxy(route, b);
        if (id) targets[targetKey(after[i])] = id;
      });
      route.targets = targets;
    }
    route.backends = after;
    pruneLinks(route);
  } else {
    route[field] = splitList(e.target.value);
  }
  commit();
});

els.routes.addEventListener('change', (e) => {
  const li = e.target.closest('.route');
  if (!li || e.target.tagName !== 'SELECT') return;
  const route = active().model.routes[Number(li.dataset.index)];
  if (e.target.dataset.linkBackend != null) {
    const backend = route.backends[Number(e.target.dataset.linkBackend)];
    setLink(route, backend, e.target.value || null);
    commit();
  } else if (e.target.dataset.addLink != null && e.target.value) {
    const target = byId(e.target.value);
    const [address] = target ? reachAt(target) : [];
    if (!address) return;
    if (!route.backends.some((b) => targetKey(b) === targetKey(address))) route.backends.push(address);
    const existing = route.backends.find((b) => targetKey(b) === targetKey(address));
    setLink(route, existing, target.id);
    commit(true);
  }
});

els.routes.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const i = Number(btn.closest('.route').dataset.index);
  const routes = active().model.routes;
  const act = btn.dataset.act;
  if (act === 'remove') routes.splice(i, 1);
  if (act === 'up' && i > 0) [routes[i - 1], routes[i]] = [routes[i], routes[i - 1]];
  if (act === 'down' && i < routes.length - 1) [routes[i + 1], routes[i]] = [routes[i], routes[i + 1]];
  commit(true);
  const target = act === 'up' ? i - 1 : act === 'down' ? i + 1 : null;
  if (target !== null) els.routes.children[target]?.querySelector(`[data-act="${act}"]:not(:disabled)`)?.focus();
});

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

function download(text, filename, type) {
  const blob = new Blob([text], { type });
  const a = Object.assign(document.createElement('a'), {
    href: URL.createObjectURL(blob),
    download: filename,
  });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function slug(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'proxy';
}

$('#btn-copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(renderedYaml);
    toast('Copied to clipboard');
  } catch {
    toast('Clipboard unavailable — select the text and copy manually', true);
  }
});

$('#btn-download').addEventListener('click', () => {
  const p = active();
  download(renderedYaml, proxies.length > 1 ? `${slug(proxyName(p))}.config.yml` : 'config.yml', 'text/yaml');
});

// ---------------------------------------------------------------------------

let toastTimer;
function toast(message, isError = false) {
  let node = $('#toast');
  if (!node) {
    node = Object.assign(document.createElement('div'), { id: 'toast', role: 'status' });
    document.body.append(node);
  }
  node.textContent = message;
  node.className = isError ? 'show error' : 'show';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (node.className = ''), isError ? 6000 : 3000);
}

/** Is this page served by a gate-lite-editor backend? */
async function detectSameOriginBackend() {
  if (!/^https?:$/.test(location.protocol)) return null;
  const base = new URL('.', location.href).href;
  try {
    const res = await fetch(new URL('api/health', base), { cache: 'no-store' });
    if (!res.ok) return null;
    const info = await res.json();
    return info?.service === SERVICE_NAME ? base : null;
  } catch {
    return null;
  }
}

/** Sign back in to servers we have credentials for in this tab session. */
async function reconnectServers() {
  const servers = proxies.filter(isServer);
  await Promise.allSettled(servers.map(async (p) => {
    const saved = storedAuth(p.server.baseUrl);
    if (!saved) return;
    p.server.auth = saved.auth;
    try {
      syncSnapshot(p, await api(p.server, 'GET', 'api/config'));
      Object.assign(p.server, { status: 'ok', error: '' });
    } catch (err) {
      p.server.auth = err.status === 401 ? null : p.server.auth;
      Object.assign(p.server, { status: err.status ? 'signed-out' : 'offline', error: err.status ? '' : err.message });
    }
  }));
  saveWorkspace();
  renderAll();
}

async function init() {
  const ws = loadWorkspace();
  proxies = ws.list;
  activeId = ws.activeId;
  renderAll();
  sameOriginBase = await detectSameOriginBackend();
  await reconnectServers();
  if (sameOriginBase && !proxies.some((p) => p.server?.baseUrl === sameOriginBase)) openConnectDialog();
}

init();
