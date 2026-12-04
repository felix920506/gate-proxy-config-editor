// Browser UI for the Gate lite config editor. All config logic lives in
// gate-lite-config.js and gate-lite-chain.js; this file wires them to the
// DOM and, in server mode, to one or more gate-lite-editor HTTP APIs.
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
} from './gate-lite-config.js';
import { analyzeChain, downstreamFirst } from './gate-lite-chain.js';

const STORAGE_KEY = 'gate-lite-editor:v1';
const SESSION_KEY = 'gate-lite-editor:servers';
const RECENT_KEY = 'gate-lite-editor:recent';
const SERVICE_NAME = 'gate-lite-editor';

const $ = (sel) => document.querySelector(sel);
const els = {
  routes: $('#routes'),
  template: $('#route-template'),
  enabled: $('#lite-enabled'),
  acceptPp: $('#accept-pp'),
  trustedField: $('#trusted-field'),
  trusted: $('#trusted-proxies'),
  routesTitle: $('#routes-title'),
  yaml: $('#yaml-out'),
  issues: $('#issues'),
  baseNote: $('#base-note'),
  fileInput: $('#file-input'),
  pasteDialog: $('#paste-dialog'),
  pasteText: $('#paste-text'),
  pasteError: $('#paste-error'),
  localActions: $('#local-actions'),
  serverActions: $('#server-actions'),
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
};

// Local mode: a draft in localStorage, optionally layered over an imported
// file so unrelated settings survive the round trip.
const local = loadState() ?? starterState();

// Server mode: one entry per connected gate-lite-editor server.
//   { id (= baseUrl), baseUrl, auth, username, name, addresses, path, exists,
//     revision, unsupported, serverModel, state: { model, baseText, baseName } }
// `serverModel` is what is on disk; `state.model` is the working copy that
// becomes the new file.
let proxies = [];
let activeId = null;
// Set when the page itself is served by a gate-lite-editor backend.
let sameOriginBase = null;

let renderedYaml = '';
let chain = null; // analyzeChain() result for the working models

const active = () => proxies.find((p) => p.id === activeId) ?? null;
const serverMode = () => proxies.length > 0;
const state = () => active()?.state ?? local;
const proxyName = (p) => p.name || new URL(p.baseUrl).host;

function starterState() {
  const model = createModel();
  model.routes.push(createRoute({ host: 'play.example.com', backend: '10.0.0.2:25565' }));
  return { model, baseText: '', baseName: '' };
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

function loadState() {
  const s = readJson('local', STORAGE_KEY);
  if (!s || !Array.isArray(s.model?.routes)) return null;
  return {
    model: cloneModel(s.model),
    baseText: typeof s.baseText === 'string' ? s.baseText : '',
    baseName: typeof s.baseName === 'string' ? s.baseName : '',
  };
}

function saveState() {
  if (!serverMode()) writeJson('local', STORAGE_KEY, local);
}

/** Connections for this tab session (with credentials). */
function saveSession() {
  writeJson('session', SESSION_KEY, proxies.length
    ? proxies.map(({ baseUrl, auth, username }) => ({ baseUrl, auth, username }))
    : null);
}

function loadSession() {
  const list = readJson('session', SESSION_KEY);
  return Array.isArray(list)
    ? list.filter((s) => typeof s?.baseUrl === 'string' && typeof s?.auth === 'string')
    : [];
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
// Small DOM helpers
// ---------------------------------------------------------------------------

function el(tag, className, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children.filter((c) => c != null && c !== false));
  return node;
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

/** Full rebuild of the editor for the active document (structural changes). */
function renderRoutes() {
  const s = state();
  const model = s.model;
  els.enabled.checked = model.enabled;
  els.acceptPp.checked = model.acceptProxyProtocol;
  if (document.activeElement !== els.trusted) els.trusted.value = joinList(model.trustedProxies);
  els.routesTitle.textContent = serverMode() ? `Routes · ${proxyName(active())}` : 'Routes';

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
        if (serverMode()) {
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
  const s = state();
  els.baseNote.hidden = !s.baseText;
  if (s.baseText) {
    els.baseNote.replaceChildren(
      `Editing on top of ${s.baseName || 'imported config'} — other settings are preserved. `,
      Object.assign(el('button', 'link', 'Discard base'), {
        type: 'button',
        onclick: () => {
          s.baseText = '';
          s.baseName = '';
          commit(true);
        },
      }),
    );
  }
}

/** Update everything derived from the models without touching inputs (keeps focus). */
function renderDerived() {
  const s = state();
  const model = s.model;
  els.trustedField.hidden = !model.acceptProxyProtocol && !model.trustedProxies.length;

  try {
    renderedYaml = renderConfigYaml(model, YAML, s.baseText);
    els.yaml.textContent = renderedYaml;
  } catch (err) {
    renderedYaml = '';
    els.yaml.textContent = `# Could not render: ${err.message}`;
  }

  chain = serverMode() ? analyzeChain(chainInput()) : null;
  const chainIssues = chain ? chain.issues.filter((i) => i.proxyId === activeId) : [];

  const issues = validateModel(model);
  const general = [
    ...issues.filter((i) => i.routeIndex === null),
    ...chainIssues.filter((i) => i.routeIndex === null),
  ];
  els.issues.replaceChildren(...general.map(issueItem));
  const errorCount = [...issues, ...chainIssues].filter((i) => i.level === 'error').length;
  if (errorCount) {
    els.issues.prepend(issueItem({
      level: 'error',
      message: `${errorCount} problem${errorCount > 1 ? 's' : ''} to fix before this config can be applied.`,
    }));
  }
  const trustedErrors = issues.some((i) => i.field === 'trustedProxies');
  els.trusted.classList.toggle('invalid', trustedErrors);
  els.trusted.setAttribute('aria-invalid', trustedErrors);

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
    renderRouteLinks(li, model.routes[idx]);
  }

  renderTabs();
  renderChainPanel();
  renderServerStatus();
}

/** "→ eu-gate" chips under a route whose backend is another connected proxy. */
function renderRouteLinks(li, route) {
  const box = li.querySelector('.route-links');
  const targets = chain
    ? [...new Set(route.backends.map((b) => chain.proxyForBackend(b)).filter(Boolean))]
    : [];
  box.hidden = targets.length === 0;
  box.replaceChildren(...(targets.length
    ? ['Continues in ', ...targets.flatMap((id, k) => {
      const p = proxies.find((x) => x.id === id);
      return [k ? ', ' : null, p ? proxyPill(p, { button: true }) : id];
    })]
    : []));
}

function commit(structural = false) {
  saveState();
  if (structural) renderRoutes();
  else renderDerived();
}

// ---------------------------------------------------------------------------
// Server mode rendering
// ---------------------------------------------------------------------------

function chainInput() {
  return proxies.map((p) => ({ id: p.id, name: proxyName(p), addresses: p.addresses, model: p.state.model }));
}

function isDirty(p) {
  return diffModels(p.serverModel ?? createModel(), p.state.model).length > 0;
}

function errorCountFor(p) {
  const own = validateModel(p.state.model).filter((i) => i.level === 'error').length;
  const linked = chain ? chain.issues.filter((i) => i.proxyId === p.id && i.level === 'error').length : 0;
  return own + linked;
}

function renderMode() {
  const on = serverMode();
  els.localActions.hidden = on;
  els.serverActions.hidden = !on;
  els.tabs.hidden = !on;
  for (const node of document.querySelectorAll('.server-only')) node.hidden = !on;
  for (const node of document.querySelectorAll('.local-only')) node.hidden = on;
  $('#output-title').textContent = on ? 'New config.yml' : 'config.yml';

  const p = active();
  const unsupported = p ? p.unsupported : [];
  els.serverBanner.hidden = unsupported.length === 0;
  if (unsupported.length) {
    const list = el('ul', null, ...unsupported.map(({ path, message }) => el('li', null, el('code', null, path), ` — ${message}`)));
    els.serverBanner.replaceChildren(
      el('strong', null, `${proxyName(p)}: the config file contains settings this editor does not support.`),
      list,
      el('p', null, 'Applying changes to this proxy is disabled. Edit ', el('code', null, p.path),
        ' by hand so it only contains supported settings, then click Reload.'),
    );
  }
}

function renderTabs() {
  if (!serverMode()) return;
  els.tabs.replaceChildren(
    el('div', 'tab-list', ...proxies.map((p) => {
      const errors = errorCountFor(p);
      const main = el('button', 'tab-main',
        el('span', 'tab-name', proxyName(p)),
        el('span', 'tab-host', new URL(p.baseUrl).host),
        isDirty(p) ? el('span', 'badge dirty', 'edited') : null,
        p.unsupported.length ? el('span', 'badge blocked', 'unsupported') : null,
        errors ? el('span', 'badge error', `${errors} error${errors > 1 ? 's' : ''}`) : null);
      main.type = 'button';
      main.dataset.select = p.id;
      main.setAttribute('aria-current', p.id === activeId ? 'page' : 'false');
      main.title = `${p.baseUrl}\n${p.path}${p.addresses.length ? `\nReachable at ${p.addresses.join(', ')}` : ''}`;
      const close = el('button', 'tab-close', '×');
      close.type = 'button';
      close.dataset.close = p.id;
      close.setAttribute('aria-label', `Disconnect ${proxyName(p)}`);
      return el('div', `tab${p.id === activeId ? ' active' : ''}`, main, close);
    })),
  );
}

function renderChainPanel() {
  const show = proxies.length > 1;
  els.chainPanel.hidden = !show;
  if (!show) return;

  const byId = new Map(proxies.map((p) => [p.id, p]));
  const errors = chain.issues.filter((i) => i.level === 'error').length;
  const warnings = chain.issues.length - errors;
  els.chainSummary.textContent = `${proxies.length} proxies · ${chain.links.length} link${chain.links.length === 1 ? '' : 's'}`
    + (errors ? ` · ${errors} error${errors > 1 ? 's' : ''}` : '')
    + (warnings ? ` · ${warnings} warning${warnings > 1 ? 's' : ''}` : '')
    + (!errors && !warnings ? ' · no problems found' : '');
  els.chainSummary.className = `chain-summary ${errors ? 'error' : warnings ? 'warning' : 'ok'}`;

  const notes = proxies
    .filter((p) => !p.addresses.length)
    .map((p) => ({
      level: 'warning',
      message: `${proxyName(p)} has no advertised address, so other proxies can't be linked to it. `
        + 'Start its server with --address host:port.',
    }));
  els.chainIssues.replaceChildren(
    ...chain.issues.map((i) => {
      const p = byId.get(i.proxyId);
      const where = el('button', 'link', `${proxyName(p)}${i.routeIndex == null ? '' : ` · route ${i.routeIndex + 1}`}`);
      where.type = 'button';
      where.dataset.proxy = i.proxyId;
      if (i.routeIndex != null) where.dataset.route = i.routeIndex;
      return el('li', `issue ${i.level}`, where, `: ${i.message}`);
    }),
    ...notes.map(issueItem),
  );

  const errorAt = new Set(chain.issues.filter((i) => i.level === 'error').map((i) => `${i.proxyId}|${i.routeIndex}`));
  const routeNode = (node) => {
    const p = byId.get(node.proxyId);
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
      const target = byId.get(b.proxyId);
      return el('li', 'hop', '→ ', proxyPill(target, { button: true }), ' ', el('code', 'muted', b.backend),
        b.cycle ? el('span', 'badge error', 'loop') : null,
        b.children?.length
          ? el('ul', 'tree-routes', ...b.children.map((c) => el('li', null, routeNode(c))))
          : b.cycle ? null : el('span', 'badge error', 'no matching route'));
    }));
    return el('div', 'tree-node', line, hops);
  };
  els.chainTree.replaceChildren(...chain.tree.map((entry) => el('div', 'tree-entry',
    el('div', 'tree-entry-head', proxyPill(byId.get(entry.proxyId), { button: true }), el('span', 'muted', 'entry')),
    entry.routes.length
      ? el('ul', 'tree-routes', ...entry.routes.map((n) => el('li', null, routeNode(n))))
      : el('p', 'hint', 'No routes.'))));
}

function renderServerStatus() {
  const p = active();
  if (!p) return;
  const dirtyCount = proxies.filter(isDirty).length;
  const blocked = p.unsupported.length > 0;
  const dirty = isDirty(p);
  els.serverStatus.className = `status server-only ${blocked ? 'blocked' : dirty ? 'dirty' : 'clean'}`;
  let text = blocked
    ? 'Apply disabled for this proxy: its config file has unsupported settings.'
    : dirty
      ? 'Unsaved changes. The preview below is exactly what will be written.'
      : p.exists ? 'In sync with the file on the server.' : 'The config file does not exist yet.';
  if (dirtyCount > (dirty ? 1 : 0)) text += ` ${dirtyCount} prox${dirtyCount === 1 ? 'y has' : 'ies have'} unsaved changes in total.`;
  els.serverStatus.textContent = text;
  els.reviewBtn.textContent = dirtyCount > 1 ? `Review & apply ${dirtyCount} proxies…` : 'Review & apply…';
  els.reviewBtn.disabled = proxies.filter(isDirty).some((x) => x.unsupported.length) || (!dirtyCount && blocked);
}

function selectProxy(id, routeIndex = null) {
  if (!proxies.some((p) => p.id === id)) return;
  activeId = id;
  renderMode();
  renderRoutes();
  if (routeIndex != null) {
    const li = els.routes.children[routeIndex];
    li?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    li?.querySelector('[data-field="hosts"]')?.focus({ preventScroll: true });
  }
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

async function api(conn, method, path, body) {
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

function snapshotFields(snap) {
  return {
    name: snap.proxy?.name || '',
    addresses: Array.isArray(snap.proxy?.addresses) ? snap.proxy.addresses : [],
    path: snap.path,
    exists: snap.exists,
    revision: snap.revision,
    unsupported: snap.unsupported || [],
    serverModel: snap.model ? cloneModel(snap.model) : null,
  };
}

/** Connect (or re-authenticate) to a server. Returns the proxy entry. */
async function connect(baseUrl, auth, username) {
  const conn = { baseUrl, auth };
  const snap = await api(conn, 'GET', 'api/config');
  const existing = proxies.find((p) => p.id === baseUrl);
  if (existing) {
    // Re-authenticating: keep the edits in progress *and* the revision they
    // were based on, so a file changed in the meantime is still detected.
    Object.assign(existing, { auth, username });
  } else {
    const fields = snapshotFields(snap);
    proxies.push({
      id: baseUrl,
      baseUrl,
      auth,
      username,
      ...fields,
      state: { model: cloneModel(fields.serverModel ?? createModel()), baseText: '', baseName: '' },
    });
    activeId = baseUrl;
  }
  saveSession();
  rememberServer(baseUrl, username);
  renderMode();
  renderRoutes();
  return proxies.find((p) => p.id === baseUrl);
}

function disconnect(id) {
  proxies = proxies.filter((p) => p.id !== id);
  if (activeId === id) activeId = proxies[0]?.id ?? null;
  saveSession();
  renderMode();
  renderRoutes();
}

async function reloadFromServer() {
  const p = active();
  if (isDirty(p) && !confirm(`Discard your unsaved changes to ${proxyName(p)} and reload its config?`)) return;
  try {
    const fields = snapshotFields(await api(p, 'GET', 'api/config'));
    Object.assign(p, fields);
    p.state = { model: cloneModel(fields.serverModel ?? createModel()), baseText: '', baseName: '' };
    renderMode();
    renderRoutes();
    toast(`Reloaded ${proxyName(p)}`);
  } catch (err) {
    handleApiError(err, p);
  }
}

function handleApiError(err, p) {
  if (err.status === 401) {
    toast(`${proxyName(p)}: session expired. Please sign in again.`, true);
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
  els.connectTitle.textContent = p ? `Sign in to ${proxyName(p)}` : serverMode() ? 'Add proxy' : 'Connect to server';
  els.connectUrl.readOnly = Boolean(p);
  const recent = recentServers();
  els.recentServers.replaceChildren(...recent.map((r) => Object.assign(document.createElement('option'), { value: r.baseUrl })));
  if (p) {
    els.connectUrl.value = p.baseUrl;
    els.connectUser.value = p.username || els.connectUser.value;
  } else {
    const unconnected = (url) => url && !proxies.some((x) => x.id === url);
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
$('#btn-add-proxy').addEventListener('click', () => openConnectDialog());
$('#connect-cancel').addEventListener('click', () => els.connectDialog.close());
$('#btn-disconnect').addEventListener('click', () => {
  if (proxies.some(isDirty) && !confirm('Disconnect from all proxies and discard unsaved changes?')) return;
  proxies = [];
  activeId = null;
  saveSession();
  renderMode();
  renderRoutes();
});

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
  if (!reauthTarget && proxies.some((p) => p.id === baseUrl)) {
    els.connectError.textContent = 'Already connected to this server.';
    els.connectError.hidden = false;
    return;
  }
  els.connectSubmit.disabled = true;
  try {
    const user = els.connectUser.value;
    const p = await connect(baseUrl, basicAuth(user, els.connectPass.value), user);
    els.connectPass.value = '';
    els.connectDialog.close();
    toast(reauthTarget ? `Signed in to ${proxyName(p)}` : `Connected to ${proxyName(p)}`);
  } catch (err) {
    els.connectError.textContent = err.message;
    els.connectError.hidden = false;
  } finally {
    els.connectSubmit.disabled = false;
  }
});

// ---------------------------------------------------------------------------
// Review & apply (all edited proxies at once)
// ---------------------------------------------------------------------------

let pendingReview = null;

async function openReview() {
  let targets = proxies.filter(isDirty);
  if (!targets.length) targets = [active()];
  els.reviewBtn.disabled = true;
  try {
    const currentChain = analyzeChain(chainInput());
    const order = downstreamFirst(targets.map((p) => p.id), currentChain.links)
      .map((id) => targets.find((p) => p.id === id));
    const items = await Promise.all(order.map(async (p) => {
      const model = modelToInput(p.state.model);
      try {
        const preview = await api(p, 'POST', 'api/config/preview', { model, revision: p.revision });
        return { proxy: p, model, revision: p.revision, preview };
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
  section.append(el('h3', 'review-proxy-head', proxyPill(p), ' ', el('span', 'muted', new URL(p.baseUrl).host)));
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
    const byId = new Map(proxies.map((p) => [p.id, p]));
    const describe = (i) => `${proxyName(byId.get(i.proxyId))}${i.routeIndex == null ? '' : ` route ${i.routeIndex + 1}`}: ${i.message}`;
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
      const res = await api(p, 'PUT', 'api/config', { model: item.model, revision: item.revision });
      Object.assign(p, {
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
  pendingReview = null;
  renderMode();
  renderDerived();

  if (!failure) {
    els.reviewDialog.close();
    toast(written.length > 1 ? `Wrote ${written.length} config files` : `Config written to ${written[0].path}`);
    return;
  }
  const { proxy: p, err } = failure;
  const details = Array.isArray(err.details)
    ? ` ${err.details.map((d) => (typeof d === 'string' ? d : d.path ? `${d.path}: ${d.message}` : d.message)).join('; ')}`
    : '';
  const done = written.length ? `Written: ${written.map(proxyName).join(', ')}. ` : 'Nothing was written. ';
  const skipped = proxies.filter((x) => isDirty(x) && x !== p);
  els.reviewError.textContent = `${done}Failed on ${proxyName(p)}: ${err.message}${details}`
    + (skipped.length ? ` Not attempted: ${skipped.map(proxyName).join(', ')}.` : '')
    + ' Fix the problem and review again.';
  els.reviewError.hidden = false;
  if (err.status === 401) openConnectDialog(p);
}

els.reviewBtn.addEventListener('click', openReview);
$('#review-cancel').addEventListener('click', () => els.reviewDialog.close());
els.reviewApply.addEventListener('click', applyReview);
$('#btn-reload').addEventListener('click', reloadFromServer);

window.addEventListener('beforeunload', (e) => {
  if (proxies.some(isDirty)) e.preventDefault();
});

// Tabs, proxy pills and chain-tree entries all navigate between proxies.
document.addEventListener('click', (e) => {
  const close = e.target.closest('[data-close]');
  if (close) {
    const p = proxies.find((x) => x.id === close.dataset.close);
    if (p && (!isDirty(p) || confirm(`Disconnect ${proxyName(p)} and discard its unsaved changes?`))) disconnect(p.id);
    return;
  }
  const target = e.target.closest('[data-select], [data-proxy]');
  if (!target) return;
  const id = target.dataset.select ?? target.dataset.proxy;
  const route = target.dataset.route != null ? Number(target.dataset.route) : null;
  selectProxy(id, route);
});

// ---------------------------------------------------------------------------
// Import (local mode)
// ---------------------------------------------------------------------------

function importText(text, name) {
  const model = parseConfigYaml(text, YAML); // throws on invalid input
  Object.assign(local, { model, baseText: text, baseName: name });
  commit(true);
}

els.fileInput.addEventListener('change', async () => {
  const file = els.fileInput.files[0];
  els.fileInput.value = '';
  if (!file) return;
  try {
    importText(await file.text(), file.name);
    toast(`Loaded ${file.name}`);
  } catch (err) {
    toast(`Could not load ${file.name}: ${err.message}`, true);
  }
});

$('#btn-paste').addEventListener('click', () => {
  els.pasteError.hidden = true;
  els.pasteText.value = '';
  els.pasteDialog.showModal();
});

$('#paste-load').addEventListener('click', () => {
  try {
    importText(els.pasteText.value, 'pasted config');
    els.pasteDialog.close();
    toast('Config loaded');
  } catch (err) {
    els.pasteError.textContent = err.message;
    els.pasteError.hidden = false;
  }
});

$('#btn-new').addEventListener('click', () => {
  if (local.model.routes.length && !confirm('Start a new config? Current routes will be cleared.')) return;
  Object.assign(local, { model: createModel(), baseText: '', baseName: '' });
  commit(true);
});

// ---------------------------------------------------------------------------
// Editing
// ---------------------------------------------------------------------------

els.enabled.addEventListener('change', () => {
  state().model.enabled = els.enabled.checked;
  commit();
});

els.acceptPp.addEventListener('change', () => {
  state().model.acceptProxyProtocol = els.acceptPp.checked;
  commit();
});

els.trusted.addEventListener('input', () => {
  state().model.trustedProxies = splitList(els.trusted.value);
  commit();
});

$('#btn-add').addEventListener('click', () => {
  state().model.routes.push(createRoute());
  commit(true);
  els.routes.querySelector('.route:last-of-type [data-field="hosts"]')?.focus();
});

els.routes.addEventListener('input', (e) => {
  const li = e.target.closest('.route');
  const field = e.target.dataset.field;
  if (!li || !field) return;
  const route = state().model.routes[Number(li.dataset.index)];
  if (field === 'proxyProtocol') route.proxyProtocol = e.target.checked;
  else route[field] = splitList(e.target.value);
  commit();
});

els.routes.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const i = Number(btn.closest('.route').dataset.index);
  const routes = state().model.routes;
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

$('#btn-copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(renderedYaml);
    toast('Copied to clipboard');
  } catch {
    toast('Clipboard unavailable — select the text and copy manually', true);
  }
});

$('#btn-download').addEventListener('click', () => {
  const blob = new Blob([renderedYaml], { type: 'text/yaml' });
  const a = Object.assign(document.createElement('a'), {
    href: URL.createObjectURL(blob),
    download: 'config.yml',
  });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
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

async function init() {
  renderMode();
  renderRoutes();
  sameOriginBase = await detectSameOriginBackend();
  const saved = loadSession();
  const results = await Promise.allSettled(saved.map((s) => connect(s.baseUrl, s.auth, s.username)));
  const failed = results.filter((r) => r.status === 'rejected');
  if (failed.length) {
    saveSession();
    toast(`Could not reconnect to ${failed.length} server${failed.length > 1 ? 's' : ''}: ${failed[0].reason.message}`, true);
  }
  if (saved[0] && proxies.some((p) => p.id === saved[0].baseUrl)) selectProxy(saved[0].baseUrl);
  if (!serverMode() && sameOriginBase) openConnectDialog();
}

init();
