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

test('findUnsupportedFields', async () => {
  const { findUnsupportedFields } = await import('../src/gate-lite-config.js');
  assert.deepEqual(findUnsupportedFields(null), []);
  assert.deepEqual(findUnsupportedFields({ config: { lite: { enabled: true, routes: [{ host: 'a', backend: ['b'], proxyProtocol: false }] } } }), []);
  const paths = findUnsupportedFields({
    api: {},
    config: { bind: 'x', lite: { enabled: 'yes', routes: [{ host: 1, backend: 'b', fallback: {} }] } },
  }).map((u) => u.path);
  assert.deepEqual(paths, ['api', 'config.bind', 'config.lite.enabled', 'config.lite.routes[0].fallback', 'config.lite.routes[0].host']);
});

test('diffModels', async () => {
  const { diffModels } = await import('../src/gate-lite-config.js');
  const a = createModel();
  a.routes.push(
    createRoute({ host: 'a.com', backend: 'x:1' }),
    createRoute({ host: 'b.com', backend: 'y:1' }),
    createRoute({ host: 'c.com', backend: 'z:1' }),
  );
  const b = createModel();
  b.enabled = false;
  b.routes.push(
    createRoute({ host: 'b.com', backend: 'y:2', proxyProtocol: true }), // modified + moved
    createRoute({ host: 'a.com', backend: 'x:1' }), // moved
    createRoute({ host: 'd.com', backend: 'w:1' }), // in-place edit of c.com
    createRoute({ host: 'e.com', backend: 'v:1' }), // added
  );
  const types = diffModels(a, b).map((c) => c.type);
  assert.deepEqual(types, ['enabled', 'modified', 'modified', 'added', 'reordered']);
  const mod = diffModels(a, b).find((c) => c.type === 'modified');
  assert.deepEqual(mod.fields, ['backends', 'proxyProtocol']);
  assert.deepEqual(diffModels(a, a), []);
  const removed = createModel();
  removed.routes.push(a.routes[0]);
  assert.deepEqual(diffModels(a, removed).map((c) => c.type), ['removed', 'removed']);
});

test('diffLines', async () => {
  const { diffLines } = await import('../src/gate-lite-config.js');
  assert.deepEqual(diffLines('a\nb\nc\n', 'a\nc\nd\n'), [
    { op: ' ', line: 'a' }, { op: '-', line: 'b' }, { op: ' ', line: 'c' }, { op: '+', line: 'd' },
  ]);
});

test('modelFromInput', async () => {
  const { modelFromInput } = await import('../src/gate-lite-config.js');
  const m = modelFromInput({ routes: [{ host: 'a.com', backends: ['x:1', 'y:1'] }] });
  assert.deepEqual(m, {
    enabled: true,
    acceptProxyProtocol: false,
    trustedProxies: [],
    routes: [{ hosts: ['a.com'], backends: ['x:1', 'y:1'], proxyProtocol: false, extra: {}, targets: {} }],
  });
  assert.deepEqual(modelFromInput({ acceptProxyProtocol: true, trustedProxies: '10.0.0.0/8', routes: [] }).trustedProxies, ['10.0.0.0/8']);
  assert.throws(() => modelFromInput({ acceptProxyProtocol: 'yes', routes: [] }));
  assert.throws(() => modelFromInput({ routes: [{ host: 'a', hosts: ['b'] }] }), (e) => e.details.length === 1);
  assert.throws(() => modelFromInput({ routes: [], extra: 1 }));
  assert.throws(() => modelFromInput([]));
});

test('incoming proxy protocol settings round-trip', async () => {
  const { findUnsupportedFields, diffModels } = await import('../src/gate-lite-config.js');
  const text = 'config:\n  proxyProtocol: true\n  proxyProtocolTrustedProxies: [10.0.0.0/8, 203.0.113.7]\n  lite:\n    enabled: true\n    routes: []\n';
  const m = parseConfigYaml(text, YAML);
  assert.equal(m.acceptProxyProtocol, true);
  assert.deepEqual(m.trustedProxies, ['10.0.0.0/8', '203.0.113.7']);
  assert.deepEqual(findUnsupportedFields(YAML.parse(text)), []);
  assert.deepEqual(YAML.parse(renderConfigYaml(m, YAML)), YAML.parse(text));

  const off = { ...m, acceptProxyProtocol: false, trustedProxies: [] };
  const out = YAML.parse(renderConfigYaml(off, YAML, text));
  assert.equal('proxyProtocol' in out.config, false);
  assert.equal('proxyProtocolTrustedProxies' in out.config, false);
  assert.deepEqual(diffModels(m, off).map((c) => c.type), ['acceptProxyProtocol', 'trustedProxies']);

  assert.deepEqual(findUnsupportedFields({ config: { proxyProtocol: 'yes', proxyProtocolTrustedProxies: 'x' } }).map((u) => u.path),
    ['config.proxyProtocol', 'config.proxyProtocolTrustedProxies']);
  const bad = createModel();
  bad.trustedProxies = ['10.0.0.0/8', 'nope', '10.0.0.0/40'];
  assert.equal(validateModel(bad).filter((i) => i.field === 'trustedProxies').length, 2);
});

test('IP and CIDR helpers', async () => {
  const { parseIp, ipInCidr } = await import('../src/gate-lite-config.js');
  assert.equal(parseIp('::ffff:1.2.3.4').value, 0xffff01020304n);
  assert.equal(parseIp('1::2::3'), null);
  assert.equal(parseIp('256.0.0.1'), null);
  assert.ok(ipInCidr('172.20.1.1', '172.16.0.0/12'));
  assert.ok(!ipInCidr('172.32.0.1', '172.16.0.0/12'));
  assert.ok(ipInCidr('fd12::1', 'fc00::/7'));
  assert.ok(!ipInCidr('10.0.0.1', 'fc00::/7'));
});
