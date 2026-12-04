import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createModel, createRoute, cloneModel, modelToInput, renderConfigYaml, diffModels } from '../src/gate-lite-config.js';
import * as YAML from 'yaml';
import {
  analyzeChain, downstreamFirst, hostMatches, normalizeAddress, firstMatchingRoute,
  linkedProxy, setLink, pruneLinks,
} from '../src/gate-lite-chain.js';

/** Route spec: { host, backend, proxyProtocol, to: { [backend]: proxyId } } */
function proxy(id, addresses, routes, opts = {}) {
  const model = {
    ...createModel(),
    ...opts,
    routes: routes.map(({ to, ...r }) => {
      const route = createRoute(r);
      for (const [backend, target] of Object.entries(to || {})) setLink(route, backend, target);
      return route;
    }),
  };
  return { id, name: id, addresses, model };
}

const codes = (r, level) => r.issues.filter((i) => !level || i.level === level).map((i) => i.code).sort();

test('hostMatches / normalizeAddress', () => {
  assert.ok(hostMatches('*.example.com', 'a.example.com'));
  assert.ok(hostMatches('*.example.com', 'A.B.Example.com'));
  assert.ok(!hostMatches('*.example.com', 'example.com'));
  assert.ok(hostMatches('play?.example.com', 'play1.example.com'));
  assert.ok(hostMatches('*', 'anything'));
  assert.ok(hostMatches('*.example.com', '*.example.com')); // pattern covers same pattern
  assert.equal(normalizeAddress('Gate-EU.internal'), 'gate-eu.internal:25565');
  assert.equal(normalizeAddress('[::1]:25566'), '[::1]:25566');
  assert.equal(normalizeAddress('bad host'), null);
  assert.equal(firstMatchingRoute({ routes: [createRoute({ host: '*', backend: 'x' })] }, 'a'), 0);
});

test('links are explicit and stored on the route, not in config.yml', () => {
  const route = createRoute({ host: 'a.com', backend: ['10.0.0.5', 'other:1'] });
  setLink(route, '10.0.0.5', 'eu');
  assert.equal(linkedProxy(route, '10.0.0.5:25565'), 'eu'); // default port normalized
  assert.equal(linkedProxy(route, 'other:1'), null);

  // Survives cloning (workspace save/load), stays out of the file and the API, and is not a "change".
  const model = { ...createModel(), routes: [route] };
  const copy = cloneModel(JSON.parse(JSON.stringify(model)));
  assert.equal(linkedProxy(copy.routes[0], '10.0.0.5'), 'eu');
  assert.doesNotMatch(renderConfigYaml(copy, YAML), /targets|eu/);
  assert.deepEqual(Object.keys(modelToInput(copy).routes[0]).sort(), ['backends', 'hosts', 'proxyProtocol']);
  assert.deepEqual(diffModels({ ...createModel(), routes: [createRoute({ host: 'a.com', backend: ['10.0.0.5', 'other:1'] })] }, copy), []);

  // Pruning: removed backends and removed proxies.
  route.backends = ['other:1'];
  pruneLinks(route);
  assert.deepEqual(route.targets, {});
  setLink(route, 'other:1', 'gone');
  pruneLinks(route, new Set(['eu']));
  assert.deepEqual(route.targets, {});

  // A backend equal to another proxy's address is NOT a link by itself.
  const edge = proxy('edge', [], [{ host: 'a.com', backend: '10.0.0.5:25565' }]);
  const eu = proxy('eu', ['10.0.0.5:25565'], [{ host: 'z.com', backend: 'x:1' }]);
  const r = analyzeChain([edge, eu]);
  assert.deepEqual(r.links, []);
  assert.deepEqual(codes(r), ['unlinked_proxy_address']);
  assert.equal(r.proxyForAddress('10.0.0.5'), 'eu');
});

test('healthy two-level chain', () => {
  const edge = proxy('edge', ['203.0.113.10:25565'], [
    { host: ['play.example.com', '*.mini.example.com'], backend: 'gate-eu:25565', proxyProtocol: true, to: { 'gate-eu:25565': 'eu' } },
    { host: 'direct.example.com', backend: '10.0.9.9:25565' },
  ]);
  // No addresses listed for eu: linking works without them.
  const eu = proxy('eu', [], [
    { host: 'play.example.com', backend: '10.0.1.2:25565' },
    { host: '*.example.com', backend: '10.0.1.3:25565' },
  ], { acceptProxyProtocol: true, trustedProxies: ['203.0.113.0/24'] });
  const r = analyzeChain([edge, eu]);
  assert.deepEqual(r.issues, []);
  assert.deepEqual(r.links, [{ from: 'edge', routeIndex: 0, backend: 'gate-eu:25565', to: 'eu' }]);
  // Tree starts at edge; route 0 continues into eu's routes 0 and 1.
  assert.deepEqual(r.tree.map((t) => t.proxyId), ['edge']);
  const hop = r.tree[0].routes[0].backends[0];
  assert.equal(hop.proxyId, 'eu');
  assert.deepEqual(hop.children.map((c) => c.routeIndex), [0, 1]);
  assert.deepEqual(r.tree[0].routes[1].backends, [{ backend: '10.0.9.9:25565' }]);
});

test('proxy protocol mismatches, trust, missing hosts and address mismatch', () => {
  const edge = proxy('edge', ['203.0.113.10:25565'], [
    { host: 'a.example.com', backend: 'eu:25565', proxyProtocol: true, to: { 'eu:25565': 'eu' } },
    { host: 'b.example.com', backend: 'us:25565', to: { 'us:25565': 'us' } },
    { host: '*.c.example.com', backend: 'us:25565', to: { 'us:25565': 'us' } },
  ]);
  const eu = proxy('eu', ['eu:25565'], [{ host: 'z.example.com', backend: 'x:1' }]);
  const us = proxy('us', ['us:25565'], [
    { host: 'b.example.com', backend: 'x:1' },
    { host: 'one.c.example.com', backend: 'x:1' },
  ], { acceptProxyProtocol: true });
  const r = analyzeChain([edge, eu, us]);
  assert.deepEqual(codes(r, 'error'), ['host_not_routed', 'proxy_protocol_not_accepted']);
  assert.deepEqual(codes(r, 'warning'), ['host_partially_routed', 'proxy_protocol_expected', 'proxy_protocol_expected']);
  const notAccepted = r.issues.find((i) => i.code === 'proxy_protocol_not_accepted');
  assert.equal(notAccepted.proxyId, 'edge');
  assert.equal(notAccepted.routeIndex, 0);
  assert.equal(notAccepted.relatedProxyId, 'eu');

  // Public upstream address is not in Gate's default trusted ranges.
  const eu2 = proxy('eu', ['eu:25565'], [{ host: 'a.example.com', backend: 'x:1' }], { acceptProxyProtocol: true });
  assert.deepEqual(codes(analyzeChain([edge, eu2])).filter((c) => c === 'upstream_not_trusted'), ['upstream_not_trusted']);

  // Linked backend that isn't the target's listed address.
  const eu3 = proxy('eu', ['10.0.0.5:25565'], [{ host: 'a.example.com', backend: 'x:1' }], { acceptProxyProtocol: true });
  assert.ok(codes(analyzeChain([edge, eu3])).includes('address_mismatch'));
});

test('loops, self links, disabled downstream, links to missing proxies', () => {
  const a = proxy('a', [], [{ host: 'x.com', backend: 'b:25565', to: { 'b:25565': 'b' } }]);
  const b = proxy('b', [], [{ host: '*', backend: 'a:25565', to: { 'a:25565': 'a' } }]);
  const r = analyzeChain([a, b]);
  assert.ok(r.issues.some((i) => i.code === 'routing_loop' && /a → b → a|b → a → b/.test(i.message)));
  assert.equal(r.tree.length, 2); // no entry proxy: everything is shown

  const self = proxy('s', [], [{ host: 'x.com', backend: 's:25565', to: { 's:25565': 's' } }]);
  assert.deepEqual(codes(analyzeChain([self])), ['self_loop']);

  const off = proxy('off', [], [{ host: 'x.com', backend: 'y:1' }], { enabled: false });
  const up = proxy('up', [], [{ host: 'x.com', backend: 'off:25565', to: { 'off:25565': 'off' } }]);
  assert.deepEqual(codes(analyzeChain([up, off])), ['downstream_disabled']);

  // Link to a proxy that is not in the workspace is ignored.
  assert.deepEqual(analyzeChain([up]).links, []);
});

test('proxy addresses without a port use the listen port', async () => {
  const { listenPortFromConfig } = await import('../src/gate-lite-config.js');
  assert.equal(listenPortFromConfig({ config: { bind: '0.0.0.0:35565' } }), 35565);
  assert.equal(listenPortFromConfig({ config: { bind: '[::]:25577' } }), 25577);
  assert.equal(listenPortFromConfig({ config: { bind: 'nonsense' } }), 25565);
  assert.equal(listenPortFromConfig({ config: {} }), 25565);
  assert.equal(normalizeAddress('100.80.183.86', 35565), '100.80.183.86:35565');
  assert.equal(normalizeAddress('100.80.183.86:4000', 35565), '100.80.183.86:4000', 'explicit port wins (NAT)');

  // The case from the screenshot: address without a port, Gate bound to 35565.
  const p1 = { ...proxy('p1', ['100.80.183.86'], [{ host: 'a.example.com', backend: 'x:1' }]), listenPort: 35565 };
  const p2 = proxy('p2', [], [{ host: '*', backend: '100.80.183.86:35565', to: { '100.80.183.86:35565': 'p1' } }]);
  const r = analyzeChain([p2, p1]);
  assert.ok(!codes(r).includes('address_mismatch'), JSON.stringify(r.issues));
  assert.equal(r.proxyForAddress('100.80.183.86:35565'), 'p1');
  // Port forwarding: listed with an explicit public port, the bind port is ignored.
  const fwd = { ...p1, addresses: ['100.80.183.86:4000'] };
  assert.ok(codes(analyzeChain([p2, fwd])).includes('address_mismatch'));

  // A "*" route only partly covered downstream: the tree shows where those hosts land.
  assert.deepEqual(codes(r), ['host_partially_routed']);
  const hop = r.tree[0].routes[0].backends[0];
  assert.deepEqual(hop.children.map((c) => c.routeIndex), [0]);
});

test('downstreamFirst orders targets before their upstreams', () => {
  const links = [
    { from: 'edge', to: 'eu' }, { from: 'eu', to: 'db' }, { from: 'edge', to: 'us' },
  ];
  const order = downstreamFirst(['edge', 'us', 'eu', 'db'], links);
  assert.ok(order.indexOf('db') < order.indexOf('eu'));
  assert.ok(order.indexOf('eu') < order.indexOf('edge'));
  assert.ok(order.indexOf('us') < order.indexOf('edge'));
  assert.deepEqual(downstreamFirst(['a', 'b'], [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }]).length, 2);
});
