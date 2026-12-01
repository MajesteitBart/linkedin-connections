// Stateless web app: each member's LinkedIn access token lives only in an encrypted
// browser-session cookie. The cookie key lives only in this process's memory, so a
// restart ends every session. Nothing is written to disk.
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { authorizationUrl, exchangeCode, fetchConnections, LinkedInError, revokeToken } from './linkedin.js';
import { buildWorkbook, previewRow } from './xlsx.js';
import { APP_JS, STYLE_CSS, connectionsPage, landingPage, messagePage } from './views.js';

const STATE_TTL_MS = 30 * 60 * 1000; // LinkedIn authorization codes live 30 minutes.
const STATE_ID_PATTERN = /^([0-9a-f]{16})\.[A-Za-z0-9_-]+$/;
const NOTICE_TTL_MS = 60 * 1000;
const MAX_SESSION_COOKIE_BYTES = 3800; // Browsers drop cookies over about 4096 bytes, attributes included.
const PREVIEW_ROWS = 8;
const DEFAULT_REPO_URL = 'https://github.com/MajesteitBart/linkedin-connections';
const COMMIT_PATTERN = /^[0-9a-f]{7,40}$/i;
const NOTICES = new Set(['revoked', 'signed_out', 'expired']);
const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const UNAUTHORIZED_MESSAGE =
  "LinkedIn refused access to your connections. Sign in again. If this keeps happening, check that this app is still allowed in LinkedIn's Permitted Services settings.";
const ERROR_MESSAGE = 'Could not reach LinkedIn right now. Your session is still active. Try again in a moment.';
const NOT_READY_MESSAGE = 'LinkedIn is still preparing your data. Your session is still active. Try again in a few minutes.';

// Reads only the variables below. Other variables (for example from older deploys) are ignored.
export function loadConfig(env = process.env) {
  const required = ['LINKEDIN_CLIENT_ID', 'LINKEDIN_CLIENT_SECRET', 'PUBLIC_URL'];
  const missing = required.filter((k) => !env[k]);
  if (missing.length) throw new Error(`Missing environment variables: ${missing.join(', ')}`);
  const publicUrl = httpUrl('PUBLIC_URL', env.PUBLIC_URL);
  const port = Number(env.PORT || 8787);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('PORT must be a whole number from 0 to 65535');
  // An invalid commit value only hides the commit link; it never stops the app.
  const commit = [env.SOURCE_COMMIT, env.COMMIT_SHA].find((v) => COMMIT_PATTERN.test(v ?? ''));
  return {
    clientId: env.LINKEDIN_CLIENT_ID,
    clientSecret: env.LINKEDIN_CLIENT_SECRET,
    publicOrigin: publicUrl.origin,
    redirectUri: new URL('/auth/linkedin/callback', publicUrl.origin).toString(),
    secureCookies: publicUrl.protocol === 'https:',
    host: env.HOST || '127.0.0.1',
    port,
    scope: env.LINKEDIN_SCOPE || 'r_dma_portability_3rd_party',
    authBase: httpUrl('LINKEDIN_AUTH_BASE', env.LINKEDIN_AUTH_BASE || 'https://www.linkedin.com').origin,
    apiBase: httpUrl('LINKEDIN_API_BASE', env.LINKEDIN_API_BASE || 'https://api.linkedin.com').origin,
    repoUrl: httpUrl('REPO_URL', env.REPO_URL || DEFAULT_REPO_URL).href.replace(/\/+$/, ''),
    commitSha: commit ? commit.toLowerCase() : null,
  };
}

function httpUrl(name, value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an http or https URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`${name} must be an http or https URL`);
  return url;
}

// AES-256-GCM with a 12-byte IV. Output: base64url(iv).base64url(tag).base64url(ciphertext).
function sealJson(key, payload) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map((b) => b.toString('base64url')).join('.');
}

function openJson(key, value) {
  try {
    const parts = String(value).split('.');
    if (parts.length !== 3) return null;
    const [iv, tag, data] = parts.map((p) => Buffer.from(p, 'base64url'));
    if (iv.length !== 12 || tag.length !== 16) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    decipher.setAuthTag(tag);
    return JSON.parse(Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8'));
  } catch {
    return null;
  }
}

export function sealSession(key, session) {
  return sealJson(key, session);
}

// Returns { t, e } or null when the value is malformed, tampered with or sealed with another key.
export function openSession(key, value) {
  const session = openJson(key, value);
  if (typeof session?.t !== 'string' || !session.t) return null;
  if (session.e !== null && !Number.isFinite(session.e)) return null;
  return { t: session.t, e: session.e };
}

export function sealState(key, payload) {
  return sealJson(key, payload);
}

// Returns { s, e } or null when malformed, tampered with or sealed with another key.
export function openState(key, value) {
  const state = openJson(key, value);
  if (typeof state?.s !== 'string' || !state.s) return null;
  if (!Number.isFinite(state.e)) return null;
  return { s: state.s, e: state.e };
}

function safeEqual(a, b) {
  const ab = Buffer.from(String(a), 'utf8');
  const bb = Buffer.from(String(b), 'utf8');
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

export function createApp(config, { log = console, now = Date.now } = {}) {
  // Generated on every start and never written anywhere. Separate keys keep cookie types distinct.
  const sessionKey = crypto.randomBytes(32);
  const stateKey = crypto.randomBytes(32);
  const noticeKey = crypto.randomBytes(32);
  const authOrigin = new URL(config.authBase).origin;
  const site = { repoUrl: config.repoUrl, commitSha: config.commitSha };

  const securityHeaders = {
    'Content-Security-Policy': `default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self'; form-action 'self' ${authOrigin}; frame-ancestors 'none'; base-uri 'none'`,
    'X-Content-Type-Options': 'nosniff',
    // "no-referrer" would make browsers send `Origin: null` on form posts, which weakens isSameOrigin.
    'Referrer-Policy': 'same-origin',
    'X-Frame-Options': 'DENY',
  };

  const assets = {
    '/style.css': { body: STYLE_CSS, type: 'text/css; charset=utf-8' },
    '/app.js': { body: APP_JS, type: 'text/javascript; charset=utf-8' },
  };
  for (const asset of Object.values(assets)) {
    asset.etag = `"${crypto.createHash('sha256').update(asset.body).digest('base64url').slice(0, 22)}"`;
  }

  function send(res, status, body, headers = {}) {
    res.writeHead(status, { ...securityHeaders, 'Cache-Control': 'no-store', ...headers });
    res.end(body);
  }
  const html = (res, status, body, headers = {}) => send(res, status, body, { 'Content-Type': 'text/html; charset=utf-8', ...headers });
  const json = (res, status, body, headers = {}) => send(res, status, JSON.stringify(body), { 'Content-Type': 'application/json; charset=utf-8', ...headers });
  const redirect = (res, location, headers = {}) => send(res, 303, '', { Location: location, ...headers });
  const message = (res, status, { title, message: text, action }, headers = {}) =>
    html(res, status, messagePage({ title, message: text, action, ...site }), headers);

  const cookieFlags = `; HttpOnly; SameSite=Lax${config.secureCookies ? '; Secure' : ''}`;
  const stateCookie = (id, value, maxAge) => `lc_state_${id}=${value}; Path=/auth; Max-Age=${maxAge}${cookieFlags}`;
  // No Max-Age or Expires: browsers treat this as a session cookie.
  const sessionCookie = (value) => `lc_session=${value}; Path=/${cookieFlags}`;
  const clearSessionCookie = `lc_session=; Path=/; Max-Age=0${cookieFlags}`;
  const noticeCookie = (name) => `lc_notice=${sealJson(noticeKey, { n: name, e: now() + NOTICE_TTL_MS })}; Path=/; Max-Age=${NOTICE_TTL_MS / 1000}${cookieFlags}`;
  const clearNoticeCookie = `lc_notice=; Path=/; Max-Age=0${cookieFlags}`;

  function readNotice(req) {
    const raw = parseCookies(req.headers.cookie).lc_notice;
    if (!raw) return { notice: null, hadCookie: false };
    const opened = openJson(noticeKey, raw);
    const valid = opened && Number.isFinite(opened.e) && opened.e > now() && NOTICES.has(opened.n);
    return { notice: valid ? opened.n : null, hadCookie: true };
  }

  // stale is true when the browser sent a session cookie that no longer works.
  function readSession(req) {
    const raw = parseCookies(req.headers.cookie).lc_session;
    if (!raw) return { session: null, stale: false };
    const session = openSession(sessionKey, raw);
    if (!session || (session.e !== null && session.e <= now())) return { session: null, stale: true };
    return { session, stale: false };
  }

  // CSRF guard for form posts. Browsers set both headers and pages cannot forge them.
  function isSameOrigin(req) {
    const origin = req.headers.origin;
    if (origin && origin !== 'null') return origin === config.publicOrigin;
    return req.headers['sec-fetch-site'] === 'same-origin';
  }

  // Returns { status: 'ready', rows }, { status: 'not_ready' }, { status: 'unauthorized' } or { status: 'error' }.
  async function loadConnections(session) {
    try {
      const result = await fetchConnections({ apiBase: config.apiBase, accessToken: session.t });
      return result.status === 'not_ready' ? { status: 'not_ready' } : { status: 'ready', rows: result.rows };
    } catch (err) {
      log.error(`fetching connections failed: ${describeError(err)}`);
      const status = err instanceof LinkedInError ? err.status : 0;
      return { status: status === 401 || status === 403 ? 'unauthorized' : 'error' };
    }
  }

  async function handle(req, res) {
    const url = new URL(req.url, config.publicOrigin);
    const route = `${req.method} ${url.pathname}`;
    switch (route) {
      case 'GET /':
        return home(req, res);
      case 'GET /style.css':
      case 'GET /app.js':
        return asset(req, res, assets[url.pathname]);
      case 'GET /healthz':
        return send(res, 200, 'ok', { 'Content-Type': 'text/plain; charset=utf-8' });
      case 'POST /start':
        return start(req, res);
      case 'GET /auth/linkedin/callback':
        return callback(req, res, url);
      case 'GET /connections':
        return connections(req, res);
      case 'GET /api/connections':
        return apiConnections(req, res);
      case 'GET /connections.xlsx':
        return xlsx(req, res);
      case 'POST /sign-out':
        return signOut(req, res);
      default:
        return message(res, 404, { title: 'Page not found', message: 'This page does not exist.', action: { href: '/', label: 'Go to the home page' } });
    }
  }

  function home(req, res) {
    const { session, stale } = readSession(req);
    if (session) return redirect(res, '/connections');
    const { notice, hadCookie } = readNotice(req);
    const cookies = [];
    if (stale) cookies.push(clearSessionCookie);
    if (hadCookie) cookies.push(clearNoticeCookie);
    return html(res, 200, landingPage({ notice, ...site }), cookies.length ? { 'Set-Cookie': cookies } : {});
  }

  function asset(req, res, { body, type, etag }) {
    const headers = { 'Content-Type': type, 'Cache-Control': 'no-cache', ETag: etag };
    if (req.headers['if-none-match'] === etag) return send(res, 304, '', headers);
    return send(res, 200, body, headers);
  }

  function start(req, res) {
    req.resume();
    // Without this, another site could start a sign-in for a member who already
    // consented, because LinkedIn then skips the consent screen.
    if (!isSameOrigin(req)) {
      return message(res, 403, { title: 'Start from the home page', message: 'Sign-in only starts from this app\'s own page. Open it and try again.' });
    }
    const id = crypto.randomBytes(8).toString('hex');
    const state = `${id}.${crypto.randomBytes(24).toString('base64url')}`;
    const sealed = sealState(stateKey, { s: state, e: now() + STATE_TTL_MS });
    const location = authorizationUrl({ authBase: config.authBase, clientId: config.clientId, redirectUri: config.redirectUri, scope: config.scope, state });
    return redirect(res, location, { 'Set-Cookie': stateCookie(id, sealed, STATE_TTL_MS / 1000) });
  }

  async function callback(req, res, url) {
    const state = url.searchParams.get('state') || '';
    const match = STATE_ID_PATTERN.exec(state);
    const id = match ? match[1] : null;
    const cookies = parseCookies(req.headers.cookie);
    const rawStateCookie = id ? cookies[`lc_state_${id}`] || '' : '';
    const opened = rawStateCookie ? openState(stateKey, rawStateCookie) : null;
    const clearState = id ? { 'Set-Cookie': stateCookie(id, '', 0) } : {};
    const stateActive = Boolean(opened && opened.e > now());
    if (!id || !stateActive || !safeEqual(opened.s, state)) {
      // Each sign-in attempt has its own cookie name, so clearing an expired one never affects another attempt.
      const headers = id && rawStateCookie && !stateActive ? clearState : {};
      return message(res, 400, { title: 'This sign-in expired', message: 'A sign-in must finish within 30 minutes in the same browser. Start again from the home page.' }, headers);
    }

    const error = url.searchParams.get('error');
    if (error) {
      if (error === 'user_cancelled_login' || error === 'user_cancelled_authorize') {
        return message(res, 200, { title: 'Sign-in cancelled', message: 'You stopped on LinkedIn before giving permission, so this app has no access to your data.', action: { href: '/', label: 'Start again' } }, clearState);
      }
      // Only show error codes that look like LinkedIn's own, never arbitrary text.
      const code = /^[a-z0-9_]{1,64}$/i.test(error) ? error : 'unknown_error';
      return message(res, 400, { title: 'LinkedIn sign-in failed', message: `LinkedIn returned the error "${code}". Try again in a moment.` }, clearState);
    }

    const code = url.searchParams.get('code');
    if (!code) return message(res, 400, { title: 'LinkedIn sign-in failed', message: 'LinkedIn did not send a sign-in code. Try again.' }, clearState);

    let token;
    try {
      token = await exchangeCode({ authBase: config.authBase, clientId: config.clientId, clientSecret: config.clientSecret, redirectUri: config.redirectUri, code });
    } catch (err) {
      log.error(`token exchange failed: ${describeError(err)}`);
      return message(res, 502, { title: 'LinkedIn sign-in failed', message: 'LinkedIn did not complete the sign-in. Try again in a moment.' }, clearState);
    }

    const sealed = sealSession(sessionKey, { t: token.accessToken, e: token.expiresAt ? Date.parse(token.expiresAt) : null });
    if (Buffer.byteLength(sessionCookie(sealed)) > MAX_SESSION_COOKIE_BYTES) {
      log.error(`session cookie would be ${Buffer.byteLength(sessionCookie(sealed))} bytes, over the ${MAX_SESSION_COOKIE_BYTES} byte limit; token discarded`);
      await revokeToken({ authBase: config.authBase, clientId: config.clientId, clientSecret: config.clientSecret, token: token.accessToken });
      return message(res, 502, {
        title: 'Sign-in could not be completed',
        message: 'LinkedIn returned an access token that is too large to keep in a browser cookie, so this app discarded it. Try again later.',
      }, clearState);
    }
    log.info(`sign-in completed (scope: ${token.scope || 'none reported'})`);
    return redirect(res, '/connections', { 'Set-Cookie': [clearState['Set-Cookie'], sessionCookie(sealed)] });
  }

  function connections(req, res) {
    const { session, stale } = readSession(req);
    if (!session) return redirect(res, '/', stale ? { 'Set-Cookie': [clearSessionCookie, noticeCookie('expired')] } : {});
    return html(res, 200, connectionsPage(site));
  }

  async function apiConnections(req, res) {
    const { session, stale } = readSession(req);
    if (!session) {
      return json(res, 401, { status: 'unauthenticated' }, stale ? { 'Set-Cookie': [clearSessionCookie, noticeCookie('expired')] } : {});
    }
    const result = await loadConnections(session);
    switch (result.status) {
      case 'ready':
        return json(res, 200, { status: 'ready', count: result.rows.length, preview: result.rows.slice(0, PREVIEW_ROWS).map(previewRow) });
      case 'not_ready':
        return json(res, 200, { status: 'not_ready' });
      case 'unauthorized':
        return json(res, 401, { status: 'unauthorized', message: UNAUTHORIZED_MESSAGE }, { 'Set-Cookie': clearSessionCookie });
      default:
        return json(res, 502, { status: 'error', message: ERROR_MESSAGE });
    }
  }

  async function xlsx(req, res) {
    // Link clicks and typed URLs are navigations; the page script uses fetch.
    const navigate = req.headers['sec-fetch-mode'] === 'navigate';
    const { session, stale } = readSession(req);
    if (!session) {
      const headers = stale ? { 'Set-Cookie': [clearSessionCookie, noticeCookie('expired')] } : {};
      return navigate ? redirect(res, '/', headers) : json(res, 401, { status: 'unauthenticated' }, headers);
    }
    const result = await loadConnections(session);
    if (result.status === 'ready') {
      const buffer = await buildWorkbook(result.rows);
      return send(res, 200, buffer, {
        'Content-Type': XLSX_TYPE,
        'Content-Disposition': `attachment; filename="LinkedIn connections - ${today()}.xlsx"`,
        'Content-Length': buffer.length,
      });
    }
    const problem = {
      not_ready: { code: 409, title: 'LinkedIn is still preparing your data', message: NOT_READY_MESSAGE, action: { href: '/connections', label: 'Back to your connections' } },
      unauthorized: { code: 401, title: 'Your session has ended', message: UNAUTHORIZED_MESSAGE, action: { href: '/', label: 'Sign in again' }, headers: { 'Set-Cookie': clearSessionCookie } },
      error: { code: 502, title: 'Could not reach LinkedIn', message: ERROR_MESSAGE, action: { href: '/connections', label: 'Back to your connections' } },
    }[result.status];
    if (navigate) return message(res, problem.code, problem, problem.headers);
    return json(res, problem.code, { status: result.status, message: problem.message }, problem.headers);
  }

  async function signOut(req, res) {
    req.resume();
    if (!isSameOrigin(req)) {
      return message(res, 403, { title: 'Sign out from this app', message: 'Sign-out only works from this app\'s own pages. Open it and try again.' });
    }
    const { session } = readSession(req);
    let revoked = false;
    if (session) {
      const result = await revokeToken({ authBase: config.authBase, clientId: config.clientId, clientSecret: config.clientSecret, token: session.t });
      revoked = result.ok;
      if (!result.ok) log.error(`token revocation failed (status ${result.status})`);
    }
    return redirect(res, '/', { 'Set-Cookie': [clearSessionCookie, noticeCookie(revoked ? 'revoked' : 'signed_out')] });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      log.error(`request failed: ${describeError(err)}`);
      if (!res.headersSent) message(res, 500, { title: 'Something went wrong', message: 'Try again in a moment.' });
      else res.end();
    });
  });

  return { server };
}

// Logs only app-defined error codes and numeric statuses, never provider response text or request data.
function describeError(err) {
  if (err instanceof LinkedInError) return `${err.code} (${err.status})`;
  const cause = err?.cause?.code ? ` (${err.cause.code})` : '';
  return `${err?.name || 'Error'}${cause}`;
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

// Run directly: node src/server.js
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const config = loadConfig();
  const { server } = createApp(config);
  server.listen(config.port, config.host, () => {
    console.info(`Listening on http://${config.host}:${config.port}, public URL ${config.publicOrigin}`);
    console.info(`LinkedIn redirect URL to register: ${config.redirectUri}`);
  });
  const shutdown = () => {
    server.close(() => process.exit(0));
    server.closeIdleConnections();
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
