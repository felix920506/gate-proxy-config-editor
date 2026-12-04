#!/usr/bin/env node
// gate-lite-editor server: run next to Gate, edit its config file over HTTP.
import http from 'node:http';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { ConfigStore } from './config-store.js';
import { analyzeConfig, createHandler } from './handler.js';
import { parseBackend } from '../src/gate-lite-config.js';

const HELP = `Usage: gate-lite-editor [options]

Serves the editor UI and a JSON API that rewrites a Gate config file.

Options:
  -c, --config <path>       Gate config file to manage   (env GATE_EDITOR_CONFIG, default ./config.yml)
  -l, --listen <addr>       host:port to listen on        (env GATE_EDITOR_LISTEN, default 127.0.0.1:8080)
  -n, --name <name>         Display name for this Gate in the editor (env GATE_EDITOR_NAME, default hostname)
  -a, --address <host[:port]> Address other proxies use to reach this Gate, e.g. 10.0.0.5.
                            Without a port, the editor uses Gate's listen port (config.bind).
                            Lets the editor detect chained proxies. (repeatable; env
                            GATE_EDITOR_ADDRESSES, comma separated)
      --cors-origin <url>   Allow a browser origin to call the API, e.g. https://you.github.io
                            (repeatable; env GATE_EDITOR_CORS_ORIGINS, comma separated)
      --tls-cert <path>     Serve HTTPS with this certificate (env GATE_EDITOR_TLS_CERT)
      --tls-key <path>      ...and this private key          (env GATE_EDITOR_TLS_KEY)
      --no-ui               Serve the API only
      --no-backup           Do not keep <config>.bak before overwriting
  -h, --help                Show this help

Credentials (required, environment only):
  GATE_EDITOR_USER          Basic auth username (default "admin")
  GATE_EDITOR_PASSWORD      Basic auth password
`;

function fail(message) {
  console.error(`gate-lite-editor: ${message}`);
  process.exit(1);
}

function parseListen(value) {
  const m = /^(?:\[?([^\]]*?)\]?:)?(\d+)$/.exec(value.trim());
  if (!m) fail(`invalid --listen "${value}" (expected host or host:port)`);
  return { host: m[1] || '0.0.0.0', port: Number(m[2]) };
}

const { values: args } = parseArgs({
  options: {
    config: { type: 'string', short: 'c' },
    listen: { type: 'string', short: 'l' },
    name: { type: 'string', short: 'n' },
    address: { type: 'string', short: 'a', multiple: true },
    'cors-origin': { type: 'string', multiple: true },
    'tls-cert': { type: 'string' },
    'tls-key': { type: 'string' },
    'no-ui': { type: 'boolean' },
    'no-backup': { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
});
if (args.help) {
  process.stdout.write(HELP);
  process.exit(0);
}

const env = process.env;
const configPath = args.config ?? env.GATE_EDITOR_CONFIG ?? 'config.yml';
const listen = parseListen(args.listen ?? env.GATE_EDITOR_LISTEN ?? '127.0.0.1:8080');
const corsOrigins = (args['cors-origin'] ?? (env.GATE_EDITOR_CORS_ORIGINS || '').split(','))
  .map((o) => o.trim().replace(/\/+$/, ''))
  .filter(Boolean);
const proxy = {
  name: args.name ?? env.GATE_EDITOR_NAME ?? os.hostname(),
  addresses: (args.address ?? (env.GATE_EDITOR_ADDRESSES || '').split(','))
    .map((a) => a.trim())
    .filter(Boolean),
};
const badAddress = proxy.addresses.find((a) => parseBackend(a).error);
if (badAddress) fail(`invalid --address "${badAddress}" (expected host or host:port)`);
const tlsCert = args['tls-cert'] ?? env.GATE_EDITOR_TLS_CERT;
const tlsKey = args['tls-key'] ?? env.GATE_EDITOR_TLS_KEY;
const credentials = { username: env.GATE_EDITOR_USER || 'admin', password: env.GATE_EDITOR_PASSWORD || '' };

if (!credentials.password) fail('set GATE_EDITOR_PASSWORD to enable the server');
if (credentials.username.includes(':')) fail('GATE_EDITOR_USER must not contain ":"');
if (Boolean(tlsCert) !== Boolean(tlsKey)) fail('--tls-cert and --tls-key must be used together');

const store = new ConfigStore(configPath, { backup: !args['no-backup'] });
const staticRoot = args['no-ui'] ? null : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const log = (msg) => console.log(`[${new Date().toISOString()}] ${msg}`);

const handler = createHandler({ store, credentials, corsOrigins, staticRoot, proxy, log });
const server = tlsCert
  ? https.createServer({ cert: readFileSync(tlsCert), key: readFileSync(tlsKey) }, handler)
  : http.createServer(handler);

server.listen(listen.port, listen.host, async () => {
  const scheme = tlsCert ? 'https' : 'http';
  const shownHost = listen.host.includes(':') ? `[${listen.host}]` : listen.host;
  log(`listening on ${scheme}://${shownHost}:${listen.port}${staticRoot ? '' : ' (API only)'}`);
  log(`managing ${store.path} as "${proxy.name}"${proxy.addresses.length ? ` (reachable at ${proxy.addresses.join(', ')})` : ''}`);
  if (corsOrigins.length) log(`CORS origins: ${corsOrigins.join(', ')}`);
  const loopback = ['127.0.0.1', '::1', 'localhost'].includes(listen.host);
  if (!tlsCert && !loopback) {
    log('WARNING: serving Basic auth over plain HTTP on a public interface; passwords are sent in cleartext. '
      + 'Use --tls-cert/--tls-key or put this behind an HTTPS reverse proxy.');
  }
  try {
    const current = await store.read();
    if (!current.exists) log('config file does not exist yet; it will be created on first apply');
    else {
      const { unsupported } = analyzeConfig(current.text);
      if (unsupported.length) {
        log(`config contains unsupported settings; applying is disabled until they are removed: ${
          unsupported.map((u) => u.path).join(', ')}`);
      }
    }
  } catch (err) {
    log(`WARNING: cannot read config: ${err.message}`);
  }
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => server.close(() => process.exit(0)));
}
