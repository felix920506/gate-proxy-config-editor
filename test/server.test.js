import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, writeFile, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigStore } from '../server/config-store.js';
import { createHandler } from '../server/handler.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AUTH = `Basic ${Buffer.from('admin:s3cret').toString('base64')}`;
let dir;
let cfg;
let server;
let base;

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'gate-editor-'));
  cfg = path.join(dir, 'config.yml');
  const store = new ConfigStore(cfg);
  const handler = createHandler({
    store,
    credentials: { username: 'admin', password: 's3cret' },
    corsOrigins: ['https://ui.example'],
    staticRoot: ROOT,
    proxy: { name: 'edge-eu', addresses: ['10.0.0.5:25565'] },
  });
  server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.close();
  await rm(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  await rm(cfg, { force: true });
  await rm(`${cfg}.bak`, { force: true });
});

const call = (method, p, body, headers = {}) => fetch(base + p, {
  method,
  headers: { Authorization: AUTH, ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
  body: body ? JSON.stringify(body) : undefined,
});

const MODEL = {
  enabled: true,
  routes: [
    { host: 'play.example.com', backend: '10.0.0.2:25565', proxyProtocol: true },
    { hosts: ['a.example.com', '*.b.example.com'], backends: ['10.0.0.3:25565'] },
  ],
};

test('health is public, API requires auth', async () => {
  const h = await fetch(`${base}/api/health`);
  assert.equal(h.status, 200);
  assert.equal((await h.json()).service, 'gate-lite-editor');

  const noAuth = await fetch(`${base}/api/config`);
  assert.equal(noAuth.status, 401);
  assert.match(noAuth.headers.get('www-authenticate'), /^Basic/);

  const browser = await fetch(`${base}/api/config`, { headers: { 'X-Requested-With': 'fetch' } });
  assert.equal(browser.status, 401);
  assert.equal(browser.headers.get('www-authenticate'), null);

  const wrong = await call('GET', '/api/config', null, {
    Authorization: `Basic ${Buffer.from('admin:nope').toString('base64')}`,
  });
  assert.equal(wrong.status, 401);
});

test('missing file: create it via PUT with the "absent" revision', async () => {
  const get = await (await call('GET', '/api/config')).json();
  assert.equal(get.exists, false);
  assert.equal(get.revision, 'absent');
  assert.deepEqual(get.proxy, { name: 'edge-eu', addresses: ['10.0.0.5:25565'] });
  assert.equal(get.supported, true);

  const put = await call('PUT', '/api/config', { model: MODEL, revision: get.revision });
  assert.equal(put.status, 200, await put.clone().text());
  const res = await put.json();
  assert.equal(res.changes.filter((c) => c.type === 'added').length, 2);

  const text = await readFile(cfg, 'utf8');
  assert.equal(text, res.text);
  assert.match(text, /proxyProtocol: true/);
  const again = await (await call('GET', '/api/config')).json();
  assert.equal(again.revision, res.revision);
  assert.deepEqual(again.model.routes[1].hosts, ['a.example.com', '*.b.example.com']);
});

test('PUT overwrites the whole file from the model and keeps a backup', async () => {
  const original = '# my comment\nconfig:\n  lite:\n    enabled: true\n    routes:\n      - host: old.example.com\n        backend: 1.1.1.1:25565\n';
  await writeFile(cfg, original);
  const get = await (await call('GET', '/api/config')).json();
  assert.equal(get.supported, true);

  const preview = await (await call('POST', '/api/config/preview', { model: MODEL, revision: get.revision })).json();
  assert.equal(preview.canApply, true);
  assert.deepEqual(preview.blockers, []);
  assert.ok(preview.diff.some((d) => d.op === '-' && d.line === '# my comment'));
  assert.equal(await readFile(cfg, 'utf8'), original, 'preview must not write');

  const put = await call('PUT', '/api/config', { model: MODEL }, { 'If-Match': `"${get.revision}"` });
  assert.equal(put.status, 200);
  assert.equal(await readFile(`${cfg}.bak`, 'utf8'), original);
  const written = await readFile(cfg, 'utf8');
  assert.doesNotMatch(written, /my comment|old\.example/);
});

test('apply is refused while the file has unsupported settings', async () => {
  const original = 'config:\n  bind: 0.0.0.0:25565\n  lite:\n    enabled: true\n    routes:\n      - host: a.com\n        backend: x:1\n        cachePingTTL: 60s\n';
  await writeFile(cfg, original);
  const get = await (await call('GET', '/api/config')).json();
  assert.equal(get.supported, false);
  assert.deepEqual(get.unsupported.map((u) => u.path), ['config.bind', 'config.lite.routes[0].cachePingTTL']);

  const preview = await (await call('POST', '/api/config/preview', { model: MODEL, revision: get.revision })).json();
  assert.equal(preview.canApply, false);
  assert.deepEqual(preview.blockers.map((b) => b.code), ['unsupported_config']);

  const put = await call('PUT', '/api/config', { model: MODEL, revision: get.revision });
  assert.equal(put.status, 422);
  assert.equal((await put.json()).error.code, 'unsupported_config');
  assert.equal(await readFile(cfg, 'utf8'), original);
});

test('YAML syntax errors count as unsupported', async () => {
  await writeFile(cfg, 'config: [oops\n');
  const get = await (await call('GET', '/api/config')).json();
  assert.equal(get.supported, false);
  assert.equal(get.model, null);
});

test('stale revision -> 409, missing revision -> 428', async () => {
  await writeFile(cfg, 'config:\n  lite:\n    enabled: true\n    routes: []\n');
  const get = await (await call('GET', '/api/config')).json();
  await writeFile(cfg, 'config:\n  lite:\n    enabled: false\n    routes: []\n'); // changed behind our back

  const preview = await (await call('POST', '/api/config/preview', { model: MODEL, revision: get.revision })).json();
  assert.equal(preview.stale, true);
  assert.equal(preview.canApply, false);

  const stale = await call('PUT', '/api/config', { model: MODEL, revision: get.revision });
  assert.equal(stale.status, 409);
  assert.equal((await call('PUT', '/api/config', { model: MODEL })).status, 428);
});

test('invalid models are rejected', async () => {
  const get = await (await call('GET', '/api/config')).json();
  const bad = await call('PUT', '/api/config', { model: { routes: [{ host: 'a.com', backend: 'x:1', cachePingTTL: '1s' }] }, revision: get.revision });
  assert.equal(bad.status, 400);
  assert.deepEqual((await bad.json()).error.details, ['routes[0]: unknown field "cachePingTTL"']);

  const invalid = await call('PUT', '/api/config', { model: { routes: [{ host: 'a.com', backend: 'x:99999' }] }, revision: get.revision });
  assert.equal(invalid.status, 422);
  assert.equal((await invalid.json()).error.code, 'invalid_model');

  const notJson = await fetch(`${base}/api/config`, { method: 'PUT', headers: { Authorization: AUTH, 'Content-Type': 'application/json' }, body: '{' });
  assert.equal(notJson.status, 400);
});

test('writes through a symlink instead of replacing it', async () => {
  const real = path.join(dir, 'real.yml');
  await writeFile(real, 'config:\n  lite:\n    enabled: true\n    routes: []\n');
  await symlink(real, cfg);
  const get = await (await call('GET', '/api/config')).json();
  const put = await call('PUT', '/api/config', { model: MODEL, revision: get.revision });
  assert.equal(put.status, 200);
  assert.match(await readFile(real, 'utf8'), /play\.example\.com/);
  await rm(real);
});

test('CORS preflight for allowed origins only', async () => {
  const ok = await fetch(`${base}/api/config`, { method: 'OPTIONS', headers: { Origin: 'https://ui.example' } });
  assert.equal(ok.status, 204);
  assert.equal(ok.headers.get('access-control-allow-origin'), 'https://ui.example');
  const other = await fetch(`${base}/api/health`, { headers: { Origin: 'https://evil.example' } });
  assert.equal(other.headers.get('access-control-allow-origin'), null);
});

test('static UI serves only allowlisted files', async () => {
  assert.equal((await fetch(`${base}/`)).status, 200);
  assert.equal((await fetch(`${base}/src/gate-lite-config.js`)).status, 200);
  for (const p of ['/package.json', '/server/handler.js', '/src/../package.json', '/.git/config', '/%2e%2e/etc/passwd']) {
    assert.equal((await fetch(base + p)).status, 404, p);
  }
});
