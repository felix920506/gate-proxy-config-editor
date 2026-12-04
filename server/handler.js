// HTTP API + static UI for the Gate lite config editor.
//
//   GET  /api/health          no auth   liveness / discovery
//   GET  /api/config          auth      proxy name/addresses, current file, model, revision,
//                                       unsupported fields
//   POST /api/config/preview  auth      dry run: change summary + diff for a proposed model
//   PUT  /api/config          auth      overwrite the file (needs current revision)
//
// The proposed model is the single source of truth for the written file; an
// apply is refused while the file on disk contains settings the editor does
// not support.
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import * as YAML from 'yaml';
import {
  SUPPORTED_FIELDS,
  createModel,
  diffLines,
  diffModels,
  findUnsupportedFields,
  modelFromConfig,
  modelFromInput,
  renderConfigYaml,
  validateModel,
} from '../src/gate-lite-config.js';

export const SERVICE_NAME = 'gate-lite-editor';
export const API_VERSION = 1;
const MAX_BODY_BYTES = 1024 * 1024;

class HttpError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** Parse and classify a config file's text. */
export function analyzeConfig(text) {
  let obj;
  try {
    const doc = YAML.parseDocument(text);
    if (doc.errors.length) throw doc.errors[0];
    obj = doc.toJS();
  } catch (err) {
    return {
      model: null,
      unsupported: [{ path: '(file)', message: `YAML syntax error: ${err.message}` }],
    };
  }
  const unsupported = findUnsupportedFields(obj);
  let model = null;
  try {
    model = modelFromConfig(obj);
  } catch {
    /* structure too broken to show; `unsupported` explains why */
  }
  return { model, unsupported };
}

/**
 * Create the request handler.
 * @param {object} opts
 * @param {import('./config-store.js').ConfigStore} opts.store
 * @param {{ username: string, password: string }} opts.credentials
 * @param {string[]} [opts.corsOrigins]  Allowed browser origins ('*' for any).
 * @param {string|null} [opts.staticRoot]  Directory holding index.html, src/, assets/ (null disables the UI).
 * @param {{ name?: string, addresses?: string[] }} [opts.proxy]  How other proxies reach this Gate.
 * @param {(msg: string) => void} [opts.log]
 */
export function createHandler({
  store, credentials, corsOrigins = [], staticRoot = null, proxy = {}, log = () => {},
}) {
  const proxyInfo = { name: proxy.name || '', addresses: [...(proxy.addresses || [])] };
  const limiter = createAuthLimiter();

  return async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (applyCors(req, res, corsOrigins) && req.method === 'OPTIONS') {
        res.writeHead(204).end();
        return;
      }

      if (url.pathname === '/api/health') {
        requireMethod(req, 'GET');
        return sendJson(res, 200, { ok: true, service: SERVICE_NAME, apiVersion: API_VERSION });
      }

      if (url.pathname.startsWith('/api/')) {
        authenticate(req, res, credentials, limiter);
        if (url.pathname === '/api/config') {
          if (req.method === 'GET') return await getConfig(res, store, proxyInfo);
          if (req.method === 'PUT') return await putConfig(req, res, store, log);
          throw new HttpError(405, 'method_not_allowed', 'Use GET or PUT');
        }
        if (url.pathname === '/api/config/preview') {
          requireMethod(req, 'POST');
          return await previewConfig(req, res, store);
        }
        throw new HttpError(404, 'not_found', 'Unknown API endpoint');
      }

      if (staticRoot && (req.method === 'GET' || req.method === 'HEAD')) {
        return await serveStatic(req, res, staticRoot, url.pathname);
      }
      throw new HttpError(404, 'not_found', 'Not found');
    } catch (err) {
      if (!(err instanceof HttpError)) {
        log(`error: ${err.stack || err}`);
        err = new HttpError(500, 'internal_error', 'Internal server error');
      }
      if (!res.headersSent) {
        sendJson(res, err.status, {
          error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) },
        });
      } else {
        res.end();
      }
    }
  };
}

// ---------------------------------------------------------------------------
// Endpoints
// ---------------------------------------------------------------------------

async function getConfig(res, store, proxyInfo) {
  const current = await store.read();
  const { model, unsupported } = analyzeConfig(current.text);
  res.setHeader('ETag', `"${current.revision}"`);
  sendJson(res, 200, {
    proxy: proxyInfo,
    path: store.path,
    backupPath: store.backupPath,
    exists: current.exists,
    revision: current.revision,
    text: current.text,
    supported: unsupported.length === 0,
    supportedFields: SUPPORTED_FIELDS,
    unsupported,
    model,
    issues: model ? validateModel(model) : [],
  });
}

async function previewConfig(req, res, store) {
  const body = await readJson(req);
  const model = parseModel(body?.model);
  const current = await store.read();
  const { model: currentModel, unsupported } = analyzeConfig(current.text);
  const text = renderConfigYaml(model, YAML);
  const issues = validateModel(model);
  const expected = body.revision ?? null;
  const stale = expected != null && expected !== current.revision;
  const diff = diffLines(current.text, text);

  const blockers = [];
  if (stale) blockers.push({ code: 'revision_mismatch', message: 'The config file changed on disk since it was loaded.' });
  if (unsupported.length) {
    blockers.push({ code: 'unsupported_config', message: 'The config file contains unsupported settings.' });
  }
  if (issues.some((i) => i.level === 'error')) {
    blockers.push({ code: 'invalid_model', message: 'The new config has validation errors.' });
  }

  sendJson(res, 200, {
    path: store.path,
    backupPath: current.exists ? store.backupPath : null,
    exists: current.exists,
    revision: current.revision,
    stale,
    unsupported,
    issues,
    changes: currentModel ? diffModels(currentModel, model) : null,
    textChanged: text !== current.text,
    diff,
    text,
    blockers,
    canApply: blockers.length === 0 && text !== current.text,
  });
}

async function putConfig(req, res, store, log) {
  const body = await readJson(req);
  const model = parseModel(body?.model);
  const expected = parseIfMatch(req.headers['if-match']) ?? body.revision;
  if (typeof expected !== 'string' || !expected) {
    throw new HttpError(428, 'revision_required',
      'Send the revision you edited (from GET /api/config) as "revision" or an If-Match header.');
  }
  const issues = validateModel(model);
  const errors = issues.filter((i) => i.level === 'error');
  if (errors.length) throw new HttpError(422, 'invalid_model', 'The config has validation errors.', errors);

  const text = renderConfigYaml(model, YAML);
  const result = await store.update((current) => {
    if (current.revision !== expected) {
      throw new HttpError(409, 'revision_mismatch',
        'The config file changed on disk since it was loaded. Reload and try again.',
        { currentRevision: current.revision });
    }
    const { unsupported } = analyzeConfig(current.text);
    if (unsupported.length) {
      throw new HttpError(422, 'unsupported_config',
        'The config file contains settings this editor does not support. Edit the file by hand to remove them, then reload.',
        unsupported);
    }
    return text;
  });

  const { model: before } = analyzeConfig(result.previous.text);
  const changes = diffModels(before ?? createModel(), model);
  log(`config written: ${store.path} (${result.previous.revision} -> ${result.revision}, ${changes.length} change(s))`);
  res.setHeader('ETag', `"${result.revision}"`);
  sendJson(res, 200, {
    path: store.path,
    revision: result.revision,
    previousRevision: result.previous.revision,
    backupPath: result.previous.exists ? store.backupPath : null,
    changes,
    text,
    issues,
  });
}

function parseModel(input) {
  if (input === undefined) throw new HttpError(400, 'invalid_request', 'Request body must contain "model".');
  try {
    return modelFromInput(input);
  } catch (err) {
    throw new HttpError(400, 'invalid_request', err.message, err.details);
  }
}

function parseIfMatch(header) {
  if (!header) return null;
  return header.trim().replace(/^W\//, '').replace(/^"(.*)"$/, '$1');
}

// ---------------------------------------------------------------------------
// Auth (HTTP Basic) with a simple per-client failure limit
// ---------------------------------------------------------------------------

function authenticate(req, res, credentials, limiter) {
  const client = req.socket.remoteAddress || 'unknown';
  if (limiter.isBlocked(client)) {
    throw new HttpError(429, 'too_many_attempts', 'Too many failed logins. Try again later.');
  }
  const m = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(req.headers.authorization || '');
  let ok = false;
  if (m) {
    const decoded = Buffer.from(m[1], 'base64').toString('utf8');
    const sep = decoded.indexOf(':');
    if (sep !== -1) {
      const userOk = safeEqual(decoded.slice(0, sep), credentials.username);
      const passOk = safeEqual(decoded.slice(sep + 1), credentials.password);
      ok = userOk && passOk;
    }
  }
  if (ok) return;
  if (m) limiter.fail(client);
  // Browser apps send X-Requested-With and show their own login form; only
  // challenge other clients, to avoid the browser's native password popup.
  if (!req.headers['x-requested-with']) {
    res.setHeader('WWW-Authenticate', 'Basic realm="gate-lite-editor", charset="UTF-8"');
  }
  throw new HttpError(401, 'unauthorized', 'Authentication required.');
}

function safeEqual(a, b) {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

function createAuthLimiter({ maxFailures = 10, windowMs = 5 * 60 * 1000 } = {}) {
  const failures = new Map(); // client -> timestamps
  const recent = (client) => {
    const now = Date.now();
    const list = (failures.get(client) || []).filter((t) => now - t < windowMs);
    if (list.length) failures.set(client, list);
    else failures.delete(client);
    return list;
  };
  return {
    isBlocked: (client) => recent(client).length >= maxFailures,
    fail: (client) => failures.set(client, [...recent(client), Date.now()]),
  };
}

// ---------------------------------------------------------------------------
// CORS
// ---------------------------------------------------------------------------

/** Returns true when the request came from an allowed cross-origin page. */
function applyCors(req, res, allowed) {
  const origin = req.headers.origin;
  if (!origin || !(allowed.includes('*') || allowed.includes(origin))) return false;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, If-Match, X-Requested-With');
  res.setHeader('Access-Control-Expose-Headers', 'ETag');
  res.setHeader('Access-Control-Max-Age', '600');
  return true;
}

// ---------------------------------------------------------------------------
// Static UI (only index.html, src/* and assets/* are ever served)
// ---------------------------------------------------------------------------

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

async function serveStatic(req, res, root, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
  const allowed = rel === 'index.html' || /^(src|assets)\/[A-Za-z0-9_.-]+$/.test(rel);
  const type = CONTENT_TYPES[path.extname(rel)];
  if (!allowed || !type || rel.includes('..')) throw new HttpError(404, 'not_found', 'Not found');

  let data;
  try {
    data = await readFile(path.join(root, rel));
  } catch {
    throw new HttpError(404, 'not_found', 'Not found');
  }
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': data.length,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy':
      "default-src 'self'; script-src 'self' https://cdn.jsdelivr.net; img-src 'self' data:; "
      + "style-src 'self'; connect-src 'self' https: http:; frame-ancestors 'none'; base-uri 'none'",
  });
  res.end(req.method === 'HEAD' ? undefined : data);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function requireMethod(req, method) {
  if (req.method !== method) throw new HttpError(405, 'method_not_allowed', `Use ${method}`);
}

async function readJson(req) {
  const type = req.headers['content-type'] || '';
  if (!/^application\/json\b/i.test(type)) {
    throw new HttpError(415, 'unsupported_media_type', 'Send a JSON body with Content-Type: application/json.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'payload_too_large', 'Request body too large.');
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new Error('not an object');
    return body;
  } catch {
    throw new HttpError(400, 'invalid_request', 'Request body must be a JSON object.');
  }
}

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(data);
}
