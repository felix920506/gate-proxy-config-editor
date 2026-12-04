import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createModel, createRoute } from '../src/gate-lite-config.js';
import {
  analyzeChain, downstreamFirst, hostMatches, normalizeAddress, firstMatchingRoute,
} from '../src/gate-lite-chain.js';

function proxy(id, addresses, routes, opts = {}) {
  const model = { ...createModel(), ...opts, routes: routes.map(createRoute) };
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

test('healthy two-level chain', () => {
  const edge = proxy('edge', ['203.0.113.10:25565'], [
    { host: ['play.example.com', '*.mini.example.com'], backend: '10.0.0.5:25565', proxyProtocol: true },
    { host: 'direct.example.com', backend: '10.0.9.9:25565' },
  ]);
  const eu = proxy('eu', ['10.0.0.5:25565'], [
    { host: 'play.example.com', backend: '10.0.1.2:25565' },
    { host: '*.example.com', backend: '10.0.1.3:25565' },
  ], { acceptProxyProtocol: true, trustedProxies: ['203.0.113.0/24'] });
  const r = analyzeChain([edge, eu]);
  assert.deepEqual(r.issues, []);
  assert.deepEqual(r.links, [{ from: 'edge', routeIndex: 0, backend: '10.0.0.5:25565', to: 'eu' }]);
  assert.equal(r.proxyForBackend('10.0.0.5'), 'eu');
  // Tree starts at edge; route 0 continues into eu's routes 0 and 1.
  assert.deepEqual(r.tree.map((t) => t.proxyId), ['edge']);
  const hop = r.tree[0].routes[0].backends[0];
  assert.equal(hop.proxyId, 'eu');
  assert.deepEqual(hop.children.map((c) => c.routeIndex), [0, 1]);
  assert.deepEqual(r.tree[0].routes[1].backends, [{ backend: '10.0.9.9:25565' }]);
});

test('proxy protocol mismatches, trust and missing hosts', () => {
  const edge = proxy('edge', ['203.0.113.10:25565'], [
    { host: 'a.example.com', backend: 'eu:25565', proxyProtocol: true },
    { host: 'b.example.com', backend: 'us:25565' },
    { host: '*.c.example.com', backend: 'us:25565' },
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
});

test('loops, self links, disabled downstream, duplicate addresses', () => {
  const a = proxy('a', ['a:25565'], [{ host: 'x.com', backend: 'b:25565' }]);
  const b = proxy('b', ['b:25565'], [{ host: '*', backend: 'a:25565' }]);
  const r = analyzeChain([a, b]);
  assert.ok(r.issues.some((i) => i.code === 'routing_loop' && /a → b → a|b → a → b/.test(i.message)));
  assert.equal(r.tree.length, 2); // no entry proxy: everything is shown

  const self = proxy('s', ['s:25565'], [{ host: 'x.com', backend: 's:25565' }]);
  assert.deepEqual(codes(analyzeChain([self])), ['self_loop']);

  const off = proxy('off', ['off:25565'], [{ host: 'x.com', backend: 'y:1' }], { enabled: false });
  const up = proxy('up', [], [{ host: 'x.com', backend: 'off:25565' }]);
  assert.deepEqual(codes(analyzeChain([up, off])), ['downstream_disabled']);

  const dup = analyzeChain([proxy('p', ['h:1'], []), proxy('q', ['h:1'], [])]);
  assert.deepEqual(codes(dup), ['duplicate_address']);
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
