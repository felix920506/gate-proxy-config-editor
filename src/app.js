// Browser UI for the Gate lite config editor. All config logic lives in
// gate-lite-config.js; this file only wires it to the DOM.
import * as YAML from 'https://cdn.jsdelivr.net/npm/yaml@2.6.1/+esm';
import {
  createModel,
  createRoute,
  splitList,
  joinList,
  parseConfigYaml,
  renderConfigYaml,
  validateModel,
} from './gate-lite-config.js';

const STORAGE_KEY = 'gate-lite-editor:v1';

const $ = (sel) => document.querySelector(sel);
const els = {
  routes: $('#routes'),
  template: $('#route-template'),
  enabled: $('#lite-enabled'),
  yaml: $('#yaml-out'),
  issues: $('#issues'),
  baseNote: $('#base-note'),
  fileInput: $('#file-input'),
  pasteDialog: $('#paste-dialog'),
  pasteText: $('#paste-text'),
  pasteError: $('#paste-error'),
};

// State: the editor model plus the original file text (if one was imported),
// so unrelated settings and comments survive the round trip.
let state = loadState() ?? starterState();
let renderedYaml = '';

function starterState() {
  const model = createModel();
  model.routes.push(createRoute({ host: 'play.example.com', backend: '10.0.0.2:25565' }));
  return { model, baseText: '', baseName: '' };
}

// ---------------------------------------------------------------------------
// Persistence (per-browser draft; failures are non-fatal)
// ---------------------------------------------------------------------------

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw);
    if (!s || !Array.isArray(s.model?.routes)) return null;
    return {
      model: { enabled: s.model.enabled !== false, routes: s.model.routes.map(createRoute) },
      baseText: typeof s.baseText === 'string' ? s.baseText : '',
      baseName: typeof s.baseName === 'string' ? s.baseName : '',
    };
  } catch {
    return null;
  }
}

function saveState() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    /* storage unavailable */
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** Full rebuild of the routes list (structural changes only). */
function renderRoutes() {
  els.enabled.checked = state.model.enabled;
  els.routes.replaceChildren(
    ...state.model.routes.map((route, i) => {
      const node = els.template.content.firstElementChild.cloneNode(true);
      node.dataset.index = i;
      node.querySelector('.route-num').textContent = `Route ${i + 1}`;
      node.querySelector('[data-field="hosts"]').value = joinList(route.hosts);
      node.querySelector('[data-field="backends"]').value = joinList(route.backends);
      node.querySelector('[data-field="proxyProtocol"]').checked = route.proxyProtocol;
      node.querySelector('[data-act="up"]').disabled = i === 0;
      node.querySelector('[data-act="down"]').disabled = i === state.model.routes.length - 1;
      const extraKeys = Object.keys(route.extra);
      const extra = node.querySelector('.extra');
      if (extraKeys.length) {
        extra.hidden = false;
        extra.textContent = `Also keeps: ${extraKeys.join(', ')}`;
        extra.title = 'These route settings came from the imported file and are written back unchanged.';
      }
      return node;
    }),
  );
  if (!state.model.routes.length) {
    const empty = document.createElement('li');
    empty.className = 'empty';
    empty.textContent = 'No routes yet. Add one to map a domain to a backend server.';
    els.routes.append(empty);
  }
  renderBaseNote();
  renderDerived();
}

function renderBaseNote() {
  els.baseNote.hidden = !state.baseText;
  if (state.baseText) {
    els.baseNote.replaceChildren(
      `Editing on top of ${state.baseName || 'imported config'} — other settings are preserved. `,
      Object.assign(document.createElement('button'), {
        type: 'button',
        className: 'link',
        textContent: 'Discard base',
        onclick: () => {
          state.baseText = '';
          state.baseName = '';
          commit(true);
        },
      }),
    );
  }
}

/** Update YAML output and validation without touching inputs (keeps focus). */
function renderDerived() {
  try {
    renderedYaml = renderConfigYaml(state.model, YAML, state.baseText);
    els.yaml.textContent = renderedYaml;
  } catch (err) {
    renderedYaml = '';
    els.yaml.textContent = `# Could not render: ${err.message}`;
  }

  const issues = validateModel(state.model);
  els.issues.replaceChildren(
    ...issues.filter((i) => i.routeIndex === null).map(issueItem),
  );
  const errorCount = issues.filter((i) => i.level === 'error').length;
  if (errorCount) {
    els.issues.prepend(issueItem({
      level: 'error',
      message: `${errorCount} problem${errorCount > 1 ? 's' : ''} to fix before Gate will accept this config.`,
    }));
  }

  for (const li of els.routes.querySelectorAll('.route')) {
    const idx = Number(li.dataset.index);
    const mine = issues.filter((i) => i.routeIndex === idx);
    li.querySelector('.route-issues').replaceChildren(...mine.map(issueItem));
    for (const field of ['hosts', 'backends']) {
      const input = li.querySelector(`[data-field="${field}"]`);
      const levels = mine.filter((i) => i.field === field).map((i) => i.level);
      input.classList.toggle('invalid', levels.includes('error'));
      input.classList.toggle('warn', !levels.includes('error') && levels.includes('warning'));
      input.setAttribute('aria-invalid', levels.includes('error'));
    }
  }
}

function issueItem({ level, message }) {
  const li = document.createElement('li');
  li.className = `issue ${level}`;
  li.textContent = message;
  return li;
}

function commit(structural = false) {
  saveState();
  if (structural) renderRoutes();
  else renderDerived();
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

function importText(text, name) {
  const model = parseConfigYaml(text, YAML); // throws on invalid input
  state = { model, baseText: text, baseName: name };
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
  if (state.model.routes.length && !confirm('Start a new config? Current routes will be cleared.')) return;
  state = { model: createModel(), baseText: '', baseName: '' };
  commit(true);
});

// ---------------------------------------------------------------------------
// Editing
// ---------------------------------------------------------------------------

els.enabled.addEventListener('change', () => {
  state.model.enabled = els.enabled.checked;
  commit();
});

$('#btn-add').addEventListener('click', () => {
  state.model.routes.push(createRoute());
  commit(true);
  els.routes.querySelector('.route:last-of-type [data-field="hosts"]')?.focus();
});

els.routes.addEventListener('input', (e) => {
  const li = e.target.closest('.route');
  const field = e.target.dataset.field;
  if (!li || !field) return;
  const route = state.model.routes[Number(li.dataset.index)];
  if (field === 'proxyProtocol') route.proxyProtocol = e.target.checked;
  else route[field] = splitList(e.target.value);
  commit();
});

els.routes.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const i = Number(btn.closest('.route').dataset.index);
  const routes = state.model.routes;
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
  let el = $('#toast');
  if (!el) {
    el = Object.assign(document.createElement('div'), { id: 'toast', role: 'status' });
    document.body.append(el);
  }
  el.textContent = message;
  el.className = isError ? 'show error' : 'show';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.className = ''), 3000);
}

renderRoutes();
