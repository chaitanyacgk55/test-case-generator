// audit-proxy — a thin reverse proxy that runs as a SIDECAR in the Test Case
// Generator pod. Two jobs, both because the agent ships as a prebuilt bundle
// (tcgen.mjs) we cannot modify, so they have to happen at its HTTP boundary:
//
//   1. AUDIT LOGGING — one row per generation into the shared HANA table
//      AGENT_AUDIT_LOG (same table/manner as the SAP Code Reviewer). Best-effort,
//      after the response, never blocks a request.
//
//   2. MALWARE SCANNING — every uploaded file in an incoming generation request is
//      scanned by the SAP BTP Malware Scanning Service (ClamAV) BEFORE it reaches
//      the agent, exactly like the Code Reviewer scans before storing. Infected
//      uploads are rejected with HTTP 422 and never forwarded.
//
// GRACEFUL DEGRADATION: if malware creds are absent the proxy is a pure transparent
// stream (no buffering, no scanning) — identical to its audit-only behaviour. If
// HANA creds are absent, audit logging is skipped. Neither ever breaks serving.
//
// Boundary limits (unchanged): USER from the forwarded XSUAA JWT, AGENT_NAME/
// LLM_MODEL from env, TOKEN_CONSUMPTION=0 (tokens aren't exposed in the response).
//
// Config (env):
//   AUDIT_PORT, BACKEND_URL, AGENT_NAME, LLM_MODEL, AUDIT_PATHS,
//   AUDIT_JSONRPC_METHODS, AUDIT_SNIFF_RESPONSE, HANA_CREDENTIALS, HANA_TIMEOUT_MS
//   — audit config, as before.
//   MALWARE_SCAN_URL / MALWARE_USERNAME / MALWARE_PASSWORD  — scanner CF service key.
//     Absent -> scanning disabled (transparent passthrough).
//   MALWARE_SCAN_REQUIRED  "false" = fail-OPEN (forward with a warning header if the
//     scanner errors/unreachable). Default/anything else = fail-CLOSED (block, 503).
//   MALWARE_TIMEOUT_MS   per-file scan timeout (default 60000).
//   UPLOAD_MAX_BYTES     hard cap on a scanned request body (default 104857600 = 100MB);
//     larger -> 413 before buffering completes.

'use strict';
const http = require('http');
const { URL } = require('url');

let hdb = null;
try { hdb = require('hdb'); } catch { /* audit logging disabled if driver missing */ }

const PORT = Number(process.env.AUDIT_PORT || 8080);
const BACKEND = new URL(process.env.BACKEND_URL || 'http://127.0.0.1:8088');
const AGENT_NAME = process.env.AGENT_NAME || 'SAP Cloud ALM Test Case Generator';
const LLM_MODEL = process.env.LLM_MODEL || 'sap-ai-core';
const AUDIT_PATHS = (process.env.AUDIT_PATHS || '/a2a,/v1/messages')
  .split(',').map(s => s.trim()).filter(Boolean);
const JSONRPC_METHOD_HINTS = (process.env.AUDIT_JSONRPC_METHODS || 'send,stream,message')
  .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const SNIFF = String(process.env.AUDIT_SNIFF_RESPONSE || '').toLowerCase() === 'on';
const PEEK_LIMIT = 16 * 1024;
const RESP_SNIFF_LIMIT = 64 * 1024;
const UPLOAD_MAX_BYTES = Number(process.env.UPLOAD_MAX_BYTES || 100 * 1024 * 1024);
const FAIL_OPEN = String(process.env.MALWARE_SCAN_REQUIRED || '').toLowerCase() === 'false';
// The tester-release launcher forces the agent into AUTH_MODE=api-key (it appends a
// random `launcher:<key>` to AUTH_API_KEYS). Callers reach us via the approuter,
// which carries the XSUAA JWT — NOT the agent's X-API-Key — so every /a2a call would
// 401. We give the agent a FIXED key (AUTH_API_KEYS=...:<BACKEND_API_KEY>) and inject
// that key here, so requests are authorized without needing the launcher's #key.
const BACKEND_API_KEY = process.env.BACKEND_API_KEY || '';

const HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade']);

// ─── Malware Scanning Service client (ported from the Code Reviewer) ─────────
function malwareCfg() {
  return {
    url: (process.env.MALWARE_SCAN_URL || '').replace(/\/+$/, ''),
    user: process.env.MALWARE_USERNAME || '',
    pass: process.env.MALWARE_PASSWORD || '',
  };
}
function malwareEnabled() { const c = malwareCfg(); return Boolean(c.url && c.user && c.pass); }

async function scanBuffer(buffer) {
  const c = malwareCfg();
  if (!malwareEnabled()) return { ok: false, error: 'malware-not-configured' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Number(process.env.MALWARE_TIMEOUT_MS || 60000));
  try {
    const res = await fetch(c.url + '/scan', {
      method: 'POST',
      headers: {
        'Authorization': 'Basic ' + Buffer.from(`${c.user}:${c.pass}`).toString('base64'),
        'Content-Type': 'application/octet-stream',
      },
      body: buffer,
      signal: controller.signal,
    });
    clearTimeout(timer);
    const text = await res.text();
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try { const j = JSON.parse(text); if (j.message) msg += ` — ${j.message}`; } catch { if (text) msg += ` — ${text.slice(0, 200)}`; }
      return { ok: false, error: msg, status: res.status };
    }
    let data; try { data = JSON.parse(text); } catch (e) { return { ok: false, error: 'bad response JSON: ' + e.message }; }
    return { ok: true, malwareDetected: Boolean(data.malwareDetected), finding: data.finding || null,
      encryptedContentDetected: Boolean(data.encryptedContentDetected), scanSize: data.scanSize, sha256: data.SHA256 };
  } catch (e) {
    clearTimeout(timer);
    return { ok: false, error: e.name === 'AbortError' ? 'timeout' : e.message };
  }
}

// Recursively collect uploaded file contents from a parsed A2A request body. File
// bytes travel base64 under one of these keys (A2A v1 proto-JSON OR legacy v0.3):
//   "fileWithBytes" / "file_with_bytes" (string)   or   file:{ "bytes": "<b64>", ... }
const FILE_BYTE_KEYS = new Set(['bytes', 'fileWithBytes', 'file_with_bytes']);
function collectFiles(node, out, depth) {
  if (depth > 12 || out.length > 256 || node == null) return;
  if (Array.isArray(node)) { for (const v of node) collectFiles(v, out, depth + 1); return; }
  if (typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (FILE_BYTE_KEYS.has(k) && typeof v === 'string' && v.length > 0) {
        try { const buf = Buffer.from(v, 'base64'); if (buf.length) out.push({ name: node.name || node.filename || 'upload', buf }); } catch { /* ignore */ }
      } else {
        collectFiles(v, out, depth + 1);
      }
    }
  }
}

// ─── HANA audit logging (unchanged) ─────────────────────────────────────────
function loadCreds() { const raw = process.env.HANA_CREDENTIALS; if (!raw) return null; try { return JSON.parse(raw); } catch { return null; } }
function hanaEnabled() { return Boolean(hdb && loadCreds()); }
function clientOptions(c) {
  const o = { host: c.host, port: Number(c.port), user: c.user, password: c.password, encrypt: true, sslValidateCertificate: process.env.HANA_SSL_VALIDATE !== 'false' };
  if (c.certificate) o.ca = c.certificate; return o;
}
function tsStr(v) { const d = v ? new Date(v) : new Date(); if (isNaN(d.getTime())) return null; const p = (n, w) => String(n).padStart(w || 2, '0');
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) + ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ':' + p(d.getUTCSeconds()) + '.' + p(d.getUTCMilliseconds(), 3); }
const str = (v, max) => v == null ? null : (String(v).length > max ? String(v).slice(0, max) : String(v));
const int = (v) => { const n = Number(v); return Number.isFinite(n) ? Math.trunc(n) : 0; };
const AGENT_COLS = ['USER', 'AGENT_NAME', 'LLM_MODEL', 'TOKEN_CONSUMPTION', 'TIMESTAMP', 'MESSAGE'];
function logAgentAudit(rec) {
  const creds = loadCreds();
  if (!hdb || !creds) return Promise.resolve({ ok: false, skipped: 'hana-not-configured' });
  const table = creds.schema ? `"${creds.schema}"."AGENT_AUDIT_LOG"` : `"AGENT_AUDIT_LOG"`;
  const sql = `INSERT INTO ${table} (${AGENT_COLS.map(c => `"${c}"`).join(',')}) VALUES (${AGENT_COLS.map(() => '?').join(',')})`;
  const params = [str(rec.user, 256), str(rec.agentName, 128), str(rec.llmModel, 64), int(rec.tokens), tsStr(rec.timestamp), str(rec.message, 200)];
  return new Promise((resolve) => {
    let client, settled = false;
    const done = (r) => { if (settled) return; settled = true; try { client && client.end(); } catch {} resolve(r); };
    try { client = hdb.createClient(clientOptions(creds)); } catch (e) { return done({ ok: false, error: 'createClient ' + e.message }); }
    const timer = setTimeout(() => done({ ok: false, error: 'timeout' }), Number(process.env.HANA_TIMEOUT_MS || 8000));
    client.on('error', (e) => { clearTimeout(timer); done({ ok: false, error: 'client ' + e.message }); });
    client.connect((err) => {
      if (err) { clearTimeout(timer); return done({ ok: false, error: 'connect ' + err.message }); }
      client.prepare(sql, (e1, stmt) => {
        if (e1) { clearTimeout(timer); return done({ ok: false, error: 'prepare ' + e1.message }); }
        stmt.exec(params, (e2) => { clearTimeout(timer); done(e2 ? { ok: false, error: 'exec ' + e2.message } : { ok: true }); });
      });
    });
  });
}
function audit(req, rec) {
  if (!hanaEnabled()) return;
  logAgentAudit(rec)
    .then(r => console.log(`[audit] ${r.ok ? 'row written' : 'skipped: ' + (r.skipped || r.error)} — ${rec.user} ${rec.message}`))
    .catch(e => console.warn('[audit] unexpected:', e.message));
}

// ─── Helpers ─────────────────────────────────────────────────────────────────
function userFromJwt(auth) {
  try {
    if (!auth) return null;
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    const tok = (m ? m[1] : auth).split('.');
    if (tok.length < 2) return null;
    const payload = JSON.parse(Buffer.from(tok[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    return payload.email || payload.user_name || payload.given_name || payload.sub || null;
  } catch { return null; }
}
function pathMatches(p) { return AUDIT_PATHS.some(x => p === x || p.startsWith(x)); }
function jsonrpcMethodWanted(head) {
  const m = /"method"\s*:\s*"([^"]+)"/.exec(head);
  if (!m) return true;
  const method = m[1].toLowerCase();
  return JSONRPC_METHOD_HINTS.some(h => method.includes(h));
}
function fwdHeaders(req) {
  const h = {};
  for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k.toLowerCase())) h[k] = v;
  h['x-forwarded-host'] = h['x-forwarded-host'] || req.headers.host;
  // Inject the agent's fixed API key (overriding any key the browser may carry), so
  // requests arriving with only the XSUAA JWT are authorized by the agent.
  if (BACKEND_API_KEY) {
    for (const k of Object.keys(h)) if (k.toLowerCase() === 'x-api-key') delete h[k];
    h['x-api-key'] = BACKEND_API_KEY;
  }
  return h;
}

// ─── Server ──────────────────────────────────────────────────────────────────
const server = http.createServer((req, res) => {
  const urlPath = req.url.split('?')[0];
  const candidate = req.method === 'POST' && pathMatches(urlPath);
  // Scan uploads only on candidate POSTs, and only when the scanner is configured.
  if (candidate && malwareEnabled()) return handleScanned(req, res, urlPath);
  return handleStream(req, res, urlPath, candidate);
});

// Buffer the request, scan any uploaded files, then forward (or reject with 422).
function handleScanned(req, res, urlPath) {
  const started = Date.now();
  const chunks = []; let size = 0; let aborted = false;
  req.on('data', (c) => {
    if (aborted) return;
    size += c.length;
    if (size > UPLOAD_MAX_BYTES) {
      aborted = true;
      res.writeHead(413, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'payload too large', limit: UPLOAD_MAX_BYTES }));
      try { req.destroy(); } catch {}
      return;
    }
    chunks.push(c);
  });
  req.on('error', () => { try { res.destroy(); } catch {} });
  req.on('end', async () => {
    if (aborted) return;
    const body = Buffer.concat(chunks);
    // Extract files (best-effort; unparseable bodies carry no file to the agent).
    let files = [];
    try { collectFiles(JSON.parse(body.toString('utf8')), files, 0); } catch { files = []; }

    const user = userFromJwt(req.headers['authorization']) || 'anonymous';
    if (files.length) {
      for (const f of files) {
        const r = await scanBuffer(f.buf);
        if (r.ok && r.malwareDetected) {
          res.writeHead(422, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'malware detected', file: f.name, finding: r.finding || 'infected' }));
          audit(req, { user, agentName: AGENT_NAME, llmModel: LLM_MODEL, tokens: 0, timestamp: new Date(),
            message: `REJECTED malware file=${f.name} finding=${r.finding || '?'} ${req.method} ${urlPath}` });
          return;
        }
        if (!r.ok) {
          console.warn(`[malware] scan error for ${f.name}: ${r.error}`);
          if (!FAIL_OPEN) {
            res.writeHead(503, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'malware scan unavailable', detail: r.error }));
            audit(req, { user, agentName: AGENT_NAME, llmModel: LLM_MODEL, tokens: 0, timestamp: new Date(),
              message: `BLOCKED scan-unavailable (${r.error}) ${req.method} ${urlPath}` });
            return;
          }
          // fail-open: log the warning (above) and continue to forward the upload.
        }
      }
    }
    forwardBuffered(req, res, body, urlPath, started, files.length);
  });
}

function forwardBuffered(req, res, body, urlPath, started, nFiles) {
  const headers = fwdHeaders(req);
  headers['content-length'] = Buffer.byteLength(body);
  const options = { protocol: BACKEND.protocol, hostname: BACKEND.hostname, port: BACKEND.port, method: req.method, path: req.url, headers };
  const proxyReq = http.request(options, (proxyRes) => {
    const rh = {}; for (const [k, v] of Object.entries(proxyRes.headers)) if (!HOP.has(k.toLowerCase())) rh[k] = v;
    res.writeHead(proxyRes.statusCode, rh);
    proxyRes.pipe(res);
    proxyRes.on('end', () => {
      try {
        if (urlPath.startsWith('/a2a/jsonrpc') && !jsonrpcMethodWanted(body.toString('utf8').slice(0, PEEK_LIMIT))) return;
        const user = userFromJwt(req.headers['authorization']) || 'anonymous';
        const scanNote = nFiles ? ` scanned=${nFiles}` : '';
        audit(req, { user, agentName: AGENT_NAME, llmModel: LLM_MODEL, tokens: 0, timestamp: new Date(),
          message: `${req.method} ${urlPath} -> ${proxyRes.statusCode}${scanNote} (${Date.now() - started}ms)` });
      } catch { /* never let auditing affect the response */ }
    });
  });
  proxyReq.on('error', (e) => { if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' }); res.end('audit-proxy: backend unavailable: ' + e.message); });
  proxyReq.end(body);
}

// Transparent streaming passthrough (SSE, uploads when scanning is off, downloads,
// everything else) with best-effort audit logging on candidate POSTs.
function handleStream(req, res, urlPath, candidate) {
  const started = Date.now();
  const headers = fwdHeaders(req);
  const options = { protocol: BACKEND.protocol, hostname: BACKEND.hostname, port: BACKEND.port, method: req.method, path: req.url, headers };
  const head = []; let headLen = 0;
  const proxyReq = http.request(options, (proxyRes) => {
    const rh = {}; for (const [k, v] of Object.entries(proxyRes.headers)) if (!HOP.has(k.toLowerCase())) rh[k] = v;
    res.writeHead(proxyRes.statusCode, rh);
    let sniff = []; let sniffLen = 0;
    const doSniff = SNIFF && candidate && /json/i.test(proxyRes.headers['content-type'] || '');
    proxyRes.on('data', (chunk) => { res.write(chunk); if (doSniff && sniffLen < RESP_SNIFF_LIMIT) { sniff.push(chunk); sniffLen += chunk.length; } });
    proxyRes.on('end', () => {
      res.end();
      if (!candidate) return;
      try {
        const headStr = Buffer.concat(head).toString('utf8');
        if (urlPath.startsWith('/a2a/jsonrpc') && !jsonrpcMethodWanted(headStr)) return;
        let extra = '';
        if (doSniff) { const b = Buffer.concat(sniff).toString('utf8'); const st = /"status"\s*:\s*"([^"]+)"/.exec(b); const dl = /"delivered"\s*:\s*(\d+)/.exec(b); if (st) extra += ` status=${st[1]}`; if (dl) extra += ` testCases=${dl[1]}`; }
        const user = userFromJwt(req.headers['authorization']) || 'anonymous';
        audit(req, { user, agentName: AGENT_NAME, llmModel: LLM_MODEL, tokens: 0, timestamp: new Date(),
          message: `${req.method} ${urlPath} -> ${proxyRes.statusCode}${extra} (${Date.now() - started}ms)` });
      } catch { /* ignore */ }
    });
  });
  proxyReq.on('error', (e) => { if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' }); res.end('audit-proxy: backend unavailable: ' + e.message); });
  req.on('data', (chunk) => { proxyReq.write(chunk); if (candidate && headLen < PEEK_LIMIT) { head.push(chunk); headLen += chunk.length; } });
  req.on('end', () => proxyReq.end());
  req.on('error', () => { try { proxyReq.destroy(); } catch {} });
}

server.on('listening', () => {
  console.log(`[audit-proxy] listening on :${PORT} -> ${BACKEND.href}  (hana=${hanaEnabled() ? 'on' : 'off'}, malware=${malwareEnabled() ? (FAIL_OPEN ? 'on/fail-open' : 'on/fail-closed') : 'off'}, apikey-inject=${BACKEND_API_KEY ? 'on' : 'off'}, sniff=${SNIFF ? 'on' : 'off'})`);
});
server.listen(PORT, '0.0.0.0');
