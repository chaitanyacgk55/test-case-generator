// audit-proxy — a thin, transparent reverse proxy that runs as a SIDECAR in the
// Test Case Generator pod and writes ONE audit row per generation into the shared
// HANA HDI table AGENT_AUDIT_LOG, the same table/manner the SAP Code Reviewer uses.
//
// WHY A PROXY: the agent ships as a prebuilt bundle (tcgen.mjs) we cannot modify,
// so logging has to happen at its HTTP boundary. This proxy is deliberately tiny:
//   - it STREAMS requests/responses through untouched (SSE, uploads, downloads),
//   - audit logging is strictly best-effort and runs AFTER the response, in a
//     try/catch, so it can never delay, alter, or break a request.
//
// WHAT IT CAN AND CANNOT CAPTURE (honest limits of the boundary):
//   USER              <- decoded from the forwarded XSUAA JWT (approuter sets it)
//   AGENT_NAME        <- env AGENT_NAME (constant for this deployment)
//   LLM_MODEL         <- env LLM_MODEL  (constant — this deployment calls one AI
//                        Core deployment; the bundle does not return the model id)
//   TOKEN_CONSUMPTION <- 0. The bundle emits token usage only as OpenTelemetry span
//                        attributes, never in the HTTP response, so exact tokens are
//                        NOT observable here. Getting real tokens needs a source-level
//                        hook inside the agent (see DEPLOY.md). Logged as 0.
//   TIMESTAMP         <- now (UTC)
//   MESSAGE           <- "<method> <path> -> <status>" (+ sniffed status/count if on)
//
// Config (env):
//   AUDIT_PORT          listen port (default 8080)
//   BACKEND_URL         where the agent listens (default http://127.0.0.1:8088)
//   AGENT_NAME          default "SAP Cloud ALM Test Case Generator"
//   LLM_MODEL           default "sap-ai-core/<deployment>"
//   AUDIT_PATHS         comma list of path prefixes that count as a generation
//                       (default "/a2a,/v1/messages")
//   AUDIT_JSONRPC_METHODS  substrings a JSON-RPC method must contain to be logged
//                       on /a2a/jsonrpc (default "send,stream,message")
//   AUDIT_SNIFF_RESPONSE  "on" to peek JSON responses for status/testcase count in
//                       MESSAGE (default off — pure passthrough, safest)
//   HANA_CREDENTIALS    HDI binding credentials JSON (secretKey: credentials)
//   HANA_TIMEOUT_MS, HANA_SSL_VALIDATE  as in the Code Reviewer's hana-logger

'use strict';
const http = require('http');
const { URL } = require('url');

let hdb = null;
try { hdb = require('hdb'); } catch { /* logging disabled if driver missing */ }

const PORT = Number(process.env.AUDIT_PORT || 8080);
const BACKEND = new URL(process.env.BACKEND_URL || 'http://127.0.0.1:8088');
const AGENT_NAME = process.env.AGENT_NAME || 'SAP Cloud ALM Test Case Generator';
const LLM_MODEL = process.env.LLM_MODEL || 'sap-ai-core';
const AUDIT_PATHS = (process.env.AUDIT_PATHS || '/a2a,/v1/messages')
  .split(',').map(s => s.trim()).filter(Boolean);
const JSONRPC_METHOD_HINTS = (process.env.AUDIT_JSONRPC_METHODS || 'send,stream,message')
  .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const SNIFF = String(process.env.AUDIT_SNIFF_RESPONSE || '').toLowerCase() === 'on';
const PEEK_LIMIT = 16 * 1024;   // bytes of request head kept to read the JSON-RPC method
const RESP_SNIFF_LIMIT = 64 * 1024;

// Hop-by-hop headers must not be forwarded.
const HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade']);

// ─── HANA logging (mirrors scripts/hana-logger.js from the Code Reviewer) ────
function loadCreds() {
  const raw = process.env.HANA_CREDENTIALS;
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}
function hanaEnabled() { return Boolean(hdb && loadCreds()); }
function clientOptions(c) {
  const o = { host: c.host, port: Number(c.port), user: c.user, password: c.password,
    encrypt: true, sslValidateCertificate: process.env.HANA_SSL_VALIDATE !== 'false' };
  if (c.certificate) o.ca = c.certificate;
  return o;
}
function tsStr(v) {
  const d = v ? new Date(v) : new Date();
  if (isNaN(d.getTime())) return null;
  const p = (n, w) => String(n).padStart(w || 2, '0');
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) + ' ' +
    p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ':' + p(d.getUTCSeconds()) + '.' + p(d.getUTCMilliseconds(), 3);
}
const str = (v, max) => v == null ? null : (String(v).length > max ? String(v).slice(0, max) : String(v));
const int = (v) => { const n = Number(v); return Number.isFinite(n) ? Math.trunc(n) : 0; };

const AGENT_COLS = ['USER', 'AGENT_NAME', 'LLM_MODEL', 'TOKEN_CONSUMPTION', 'TIMESTAMP', 'MESSAGE'];
function logAgentAudit(rec) {
  const creds = loadCreds();
  if (!hdb || !creds) return Promise.resolve({ ok: false, skipped: 'hana-not-configured' });
  const table = creds.schema ? `"${creds.schema}"."AGENT_AUDIT_LOG"` : `"AGENT_AUDIT_LOG"`;
  const sql = `INSERT INTO ${table} (${AGENT_COLS.map(c => `"${c}"`).join(',')}) VALUES (${AGENT_COLS.map(() => '?').join(',')})`;
  const params = [str(rec.user, 256), str(rec.agentName, 128), str(rec.llmModel, 64),
    int(rec.tokens), tsStr(rec.timestamp), str(rec.message, 200)];
  return new Promise((resolve) => {
    let client, settled = false;
    const done = (r) => { if (settled) return; settled = true; try { client && client.end(); } catch {} resolve(r); };
    try { client = hdb.createClient(clientOptions(creds)); }
    catch (e) { return done({ ok: false, error: 'createClient ' + e.message }); }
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
function pathMatches(pathname) { return AUDIT_PATHS.some(p => pathname === p || pathname.startsWith(p)); }
function jsonrpcMethodWanted(head) {
  // On /a2a/jsonrpc, only log send/stream methods (skip tasks/get polling, etc.).
  const m = /"method"\s*:\s*"([^"]+)"/.exec(head);
  if (!m) return true;                     // method not found in head -> don't filter it out
  const method = m[1].toLowerCase();
  return JSONRPC_METHOD_HINTS.some(h => method.includes(h));
}

// ─── Proxy server ────────────────────────────────────────────────────────────
const server = http.createServer((req, res) => {
  const started = Date.now();
  const urlPath = req.url.split('?')[0];
  const candidate = req.method === 'POST' && pathMatches(urlPath);

  // Forward headers minus hop-by-hop.
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k.toLowerCase())) headers[k] = v;
  headers['x-forwarded-host'] = headers['x-forwarded-host'] || req.headers.host;

  const options = { protocol: BACKEND.protocol, hostname: BACKEND.hostname,
    port: BACKEND.port, method: req.method, path: req.url, headers };

  const head = []; let headLen = 0; // small request head kept only for the JSON-RPC method
  const proxyReq = http.request(options, (proxyRes) => {
    const resHeaders = {};
    for (const [k, v] of Object.entries(proxyRes.headers)) if (!HOP.has(k.toLowerCase())) resHeaders[k] = v;
    res.writeHead(proxyRes.statusCode, resHeaders);

    let sniff = []; let sniffLen = 0;
    const doSniff = SNIFF && candidate && /json/i.test(proxyRes.headers['content-type'] || '');
    proxyRes.on('data', (chunk) => {
      res.write(chunk);                                   // stream through untouched
      if (doSniff && sniffLen < RESP_SNIFF_LIMIT) { sniff.push(chunk); sniffLen += chunk.length; }
    });
    proxyRes.on('end', () => {
      res.end();
      if (!candidate) return;
      try {
        const headStr = Buffer.concat(head).toString('utf8');
        if (urlPath.startsWith('/a2a/jsonrpc') && !jsonrpcMethodWanted(headStr)) return; // skip polls
        let extra = '';
        if (doSniff) {
          const body = Buffer.concat(sniff).toString('utf8');
          const st = /"status"\s*:\s*"([^"]+)"/.exec(body);
          const dl = /"delivered"\s*:\s*(\d+)/.exec(body);
          if (st) extra += ` status=${st[1]}`;
          if (dl) extra += ` testCases=${dl[1]}`;
        }
        const msg = `${req.method} ${urlPath} -> ${proxyRes.statusCode}${extra} (${Date.now() - started}ms)`;
        audit(req, proxyRes.statusCode, msg);
      } catch { /* never let auditing affect the response */ }
    });
  });

  proxyReq.on('error', (e) => {
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
    res.end('audit-proxy: backend unavailable: ' + e.message);
  });

  // Relay the request body while capturing a bounded head for the method decision.
  req.on('data', (chunk) => {
    proxyReq.write(chunk);
    if (candidate && headLen < PEEK_LIMIT) { head.push(chunk); headLen += chunk.length; }
  });
  req.on('end', () => proxyReq.end());
  req.on('error', () => { try { proxyReq.destroy(); } catch {} });
});

function audit(req, status, message) {
  if (!hanaEnabled()) return;
  const rec = {
    user: userFromJwt(req.headers['authorization']) || 'anonymous',
    agentName: AGENT_NAME,
    llmModel: LLM_MODEL,
    tokens: 0,                       // not observable at the boundary (see header note)
    timestamp: new Date(),
    message,
  };
  logAgentAudit(rec)
    .then(r => console.log(`[audit] ${r.ok ? 'row written' : 'skipped: ' + (r.skipped || r.error)} — ${rec.user} ${message}`))
    .catch(e => console.warn('[audit] unexpected:', e.message));
}

server.on('listening', () => {
  console.log(`[audit-proxy] listening on :${PORT} -> ${BACKEND.href}  (hana=${hanaEnabled() ? 'on' : 'off'}, sniff=${SNIFF ? 'on' : 'off'})`);
});
server.listen(PORT, '0.0.0.0');
