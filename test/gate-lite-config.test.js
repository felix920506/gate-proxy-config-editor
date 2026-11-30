// Run with: npm install && npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as YAML from 'yaml';
import {
  createModel,
  createRoute,
  splitList,
  parseConfigYaml,
  renderConfigYaml,
  validateModel,
  parseBackend,
  applyModelToConfig,
  modelFromConfig,
} from '../src/gate-lite-config.js';

const SAMPLE = `# Gate config
config:
  bind: 0.0.0.0:25565 # listen address
  lite:
    enabled: true
    routes:
      - host: abc.example.com
        backend: 10.0.0.3:25568
        proxyProtocol: true
      - host: ["*.example.com", example.com]
        backend: [10.0.0.1:25565, 10.0.0.2:25565]
        cachePingTTL: 60s
  servers:
    lobby: localhost:25566
`;

test('parses routes, scalars and lists', () => {
  const m = parseConfigYaml(SAMPLE, YAML);
  assert.equal(m.enabled, true);
  assert.equal(m.routes.length, 2);
  assert.deepEqual(m.routes[0], {
    hosts: ['abc.example.com'], backends: ['10.0.0.3:25568'], proxyProtocol: true, extra: {},
  });
  assert.deepEqual(m.routes[1].hosts, ['*.example.com', 'example.com']);
  assert.deepEqual(m.routes[1].extra, { cachePingTTL: '60s' });
});

test('round trip keeps other settings, comments and unknown route keys', () => {
  const m = parseConfigYaml(SAMPLE, YAML);
  m.routes[0].proxyProtocol = false;
  m.routes.push(createRoute({ host: 'new.example.com', backend: 'mc:25565' }));
  const out = renderConfigYaml(m, YAML, SAMPLE);
  assert.match(out, /# Gate config/);
  assert.match(out, /# listen address/);
  const obj = YAML.parse(out);
  assert.equal(obj.config.bind, '0.0.0.0:25565');
  assert.deepEqual(obj.config.servers, { lobby: 'localhost:25566' });
  assert.deepEqual(obj.config.lite.routes, [
    { host: 'abc.example.com', backend: '10.0.0.3:25568' },
    {
      host: ['*.example.com', 'example.com'],
      backend: ['10.0.0.1:25565', '10.0.0.2:25565'],
      cachePingTTL: '60s',
    },
    { host: 'new.example.com', backend: 'mc:25565' },
  ]);
  assert.match(out, /host: \[ "\*\.example\.com", example\.com \]|host: \[ '\*\.example\.com', example\.com \]/);
});

test('renders from scratch and from degenerate bases', () => {
  const m = createModel();
  m.routes.push(createRoute({ hosts: 'a.com, b.com', backends: ['1.2.3.4:25565'], proxyProtocol: true }));
  for (const base of ['', 'config:\n', 'config:\n  lite:\n', '# just a comment\n']) {
    const obj = YAML.parse(renderConfigYaml(m, YAML, base));
    assert.deepEqual(obj.config.lite, {
      enabled: true,
      routes: [{ host: ['a.com', 'b.com'], backend: '1.2.3.4:25565', proxyProtocol: true }],
    });
  }
});

test('rejects malformed configs', () => {
  assert.throws(() => parseConfigYaml('config: [1, 2', YAML));
  assert.throws(() => parseConfigYaml('config:\n  lite:\n    routes: nope\n', YAML));
  assert.throws(() => parseConfigYaml('- a\n- b\n', YAML));
});

test('missing lite section defaults to enabled', () => {
  assert.equal(modelFromConfig({ config: { bind: 'x' } }).enabled, true);
  assert.equal(modelFromConfig({ config: { lite: {} } }).enabled, false);
});

test('applyModelToConfig does not mutate the base', () => {
  const base = { config: { bind: 'x', lite: { enabled: false, routes: [] } } };
  const out = applyModelToConfig({ enabled: true, routes: [createRoute({ host: 'a', backend: 'b:1' })] }, base);
  assert.equal(base.config.lite.enabled, false);
  assert.deepEqual(out.config.lite.routes, [{ host: 'a', backend: 'b:1' }]);
});

test('splitList', () => {
  assert.deepEqual(splitList(' a.com,b.com  c.com ,'), ['a.com', 'b.com', 'c.com']);
  assert.deepEqual(splitList(undefined), []);
});

test('parseBackend', () => {
  assert.deepEqual(parseBackend('10.0.0.1:25566'), { host: '10.0.0.1', port: 25566, portSpecified: true });
  assert.deepEqual(parseBackend('mc.local'), { host: 'mc.local', port: 25565, portSpecified: false });
  assert.deepEqual(parseBackend('[::1]:25565'), { host: '::1', port: 25565, portSpecified: true });
  assert.ok(parseBackend('host:99999').error);
  assert.ok(parseBackend('300.1.1.1:25565').error);
  assert.ok(parseBackend('bad host:1').error);
});

test('validation', () => {
  const m = createModel();
  m.routes.push(
    createRoute({ host: 'a.com', backend: 'x:1' }),
    createRoute({ host: 'A.com', backend: 'y' }),
    createRoute({ host: 'http://b.com', backend: '' }),
  );
  const issues = validateModel(m);
  const at = (i, level) => issues.filter((x) => x.routeIndex === i && x.level === level);
  assert.equal(at(0, 'error').length + at(0, 'warning').length, 0);
  assert.equal(at(1, 'warning').length, 2); // duplicate host + missing port
  assert.equal(at(2, 'error').length, 2); // bad host + no backend
});
