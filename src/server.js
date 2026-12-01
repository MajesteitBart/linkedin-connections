import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { authorizationUrl, exchangeCode, fetchConnections, introspectToken, LinkedInError, memberAuthorization } from './linkedin.js';
import { createStore } from './store.js';
import { buildWorkbook } from './xlsx.js';
import { ADMIN_JS, STYLE_CSS, adminPage, donePage, landingPage, messagePage } from './views.js';

const STATE_TTL_MS = 30 * 60 * 1000; // LinkedIn authorization codes live 30 minutes.
const MAX_PENDING_STATES = 1000;

export function loadConfig(env = process.env) {
  const required = ['LINKEDIN_CLIENT_ID', 'LINKEDIN_CLIENT_SECRET', 'PUBLIC_URL', 'ADMIN_PASSWORD', 'TOKEN_ENCRYPTION_KEY'];
  const missing = required.filter((k) => !env[k]);
  if (missing.length) throw new Error(`Missing environment variables: ${missing.join(', ')}`);
  if (env.ADMIN_PASSWORD.length < 16) throw new Error('ADMIN_PASSWORD must be at least 16 characters');
  const encryptionKey = Buffer.from(env.TOKEN_ENCRYPTION_KEY, 'base64');
  if (encryptionKey.length !== 32) throw new Error('TOKEN_ENCRYPTION_KEY must be 32 bytes, base64 encoded');
  const publicUrl = new URL(env.PUBLIC_URL);
  return {
    clientId: env.LINKEDIN_CLIENT_ID,
    clientSecret: env.LINKEDIN_CLIENT_SECRET,
    publicOrigin: publicUrl.origin,
    redirectUri: new URL('/auth/linkedin/callback', publicUrl.origin).toString(),
    secureCookies: publicUrl.protocol === 'https:',
    adminPassword: env.ADMIN_PASSWORD,
    encryptionKey,
    dataDir: path.resolve(env.DATA_DIR || './data'),
    host: env.HOST || '127.0.0.1',
    port: Number(env.PORT || 8787),
    recipient: env.RECIPIENT_NAME || 'Bart',
    scope: env.LINKEDIN_SCOPE || 'r_dma_portability_3rd_party',
    authBase: env.LINKEDIN_AUTH_BASE || 'https://www.linkedin.com',
    apiBase: env.LINKEDIN_API_BASE || 'https://api.linkedin.com',
    retryMinutes: Number(env.RETRY_INTERVAL_MINUTES || 30),
  };
}

export function createApp(config, { log = console } = {}) {
  const store = createStore({ dataDir: config.dataDir, encryptionKey: config.encryptionKey });
  const pendingStates = new Map(); // state -> { name, createdAt }
  const busy = new Set();
  const adminPasswordHash = sha256(config.adminPassword);
  const authOrigin = new URL(config.authBase).origin;

  // Fetches connections for one member and records the outcome.
  // Returns { member, outcome } with outcome 'fetched', 'not_ready', 'error', 'busy' or 'missing'.
  async function collect(id) {
    if (busy.has(id)) return { member: store.get(id), outcome: 'busy' };
    busy.add(id);
    try {
      const member = store.get(id);
      if (!member) return { member: null, outcome: 'missing' };
      const now = new Date().toISOString();
      if (member.tokenExpiresAt && Date.parse(member.tokenExpiresAt) < Date.now()) {
        return { member: store.update(id, { status: 'error', lastCheckedAt: now, lastError: 'Token expired. Ask for a new sign-in.' }), outcome: 'error' };
      }
      try {
        const result = await fetchConnections({ apiBase: config.apiBase, accessToken: store.tokenFor(id) });
        // The admin may have deleted this member while LinkedIn was answering.
        if (!store.get(id)) return { member: null, outcome: 'missing' };
        if (result.status === 'not_ready') {
          const updated = store.update(id, { status: member.connectionCount == null ? 'waiting' : member.status, lastCheckedAt: now, lastError: null });
          return { member: updated, outcome: 'not_ready' };
        }
        store.saveConnections(id, result.rows);
        const updated = store.update(id, { status: 'ready', connectionCount: result.rows.length, fetchedAt: now, lastCheckedAt: now, lastError: null });
        return { member: updated, outcome: 'fetched' };
      } catch (err) {
        log.error(`collect ${id} failed: ${err instanceof LinkedInError ? err.message : err?.name}`);
        if (!store.get(id)) return { member: null, outcome: 'missing' };
        const status = err instanceof LinkedInError ? err.status : 0;
        if (status === 401 || status === 403) {
          await logTokenCheck(id);
          if (!store.get(id)) return { member: null, outcome: 'missing' };
          const reason = err.detail || 'no reason given';
          const updated = store.update(id, { status: 'error', lastCheckedAt: now, lastError: `LinkedIn refused access (${status}): ${reason}` });
          return { member: updated, outcome: 'error' };
        }
        const waiting = member.connectionCount == null;
        const updated = store.update(id, {
          status: waiting ? 'waiting' : member.status,
          lastCheckedAt: now,
          lastError: waiting ? 'Fetching failed, will retry.' : 'Fetching failed. The previous list is kept.',
        });
        return { member: updated, outcome: 'error' };
      }
    } finally {
      busy.delete(id);
    }
  }

  // Logs what LinkedIn says about a refused token (scope, status, dates). Never logs the token.
  async function logTokenCheck(id) {
    try {
      const info = await introspectToken({ authBase: config.authBase, clientId: config.clientId, clientSecret: config.clientSecret, token: store.tokenFor(id) });
      log.error(`token check ${id}: ${JSON.stringify(info)}`);
    } catch (err) {
      log.error(`token check ${id} failed: ${err instanceof LinkedInError ? err.message : err?.name}`);
    }
    try {
      const consent = await memberAuthorization({ apiBase: config.apiBase, accessToken: store.tokenFor(id) });
      log.error(`consent check ${id}: ${JSON.stringify(consent)}`);
    } catch (err) {
      log.error(`consent check ${id} failed: ${err instanceof LinkedInError ? err.message : err?.name}`);
    }
  }

  const inflight = new Set();
  function track(promise) {
    const tracked = promise
      .catch((err) => log.error(`background collect failed: ${err?.name}`))
      .finally(() => inflight.delete(tracked));
    inflight.add(tracked);
  }
  // Resolves when background fetches have finished. Used by tests and shutdown.
  const idle = () => Promise.all([...inflight]);

  async function retryWaiting() {
    for (const m of store.list()) {
      if (m.status === 'waiting') await collect(m.id);
    }
  }

  function prunePendingStates() {
    const cutoff = Date.now() - STATE_TTL_MS;
    for (const [state, entry] of pendingStates) if (entry.createdAt < cutoff) pendingStates.delete(state);
  }

  function isAdmin(req) {
    const header = req.headers.authorization || '';
    if (!header.startsWith('Basic ')) return false;
    const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
    const password = decoded.slice(decoded.indexOf(':') + 1);
    return crypto.timingSafeEqual(sha256(password), adminPasswordHash);
  }

  // CSRF guard for admin form posts. Browsers set both headers and pages cannot forge them.
  function isSameOrigin(req) {
    const origin = req.headers.origin;
    if (origin && origin !== 'null') return origin === config.publicOrigin;
    return req.headers['sec-fetch-site'] === 'same-origin';
  }

  const securityHeaders = {
    'Content-Security-Policy': `default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self'; form-action 'self' ${authOrigin}; frame-ancestors 'none'; base-uri 'none'`,
    'X-Content-Type-Options': 'nosniff',
    // "no-referrer" would make browsers send `Origin: null` on form posts, which breaks isSameOrigin.
    'Referrer-Policy': 'same-origin',
    'X-Frame-Options': 'DENY',
  };

  function send(res, status, body, headers = {}) {
    res.writeHead(status, { ...securityHeaders, 'Cache-Control': 'no-store', ...headers });
    res.end(body);
  }
  const html = (res, status, body, headers = {}) => send(res, status, body, { 'Content-Type': 'text/html; charset=utf-8', ...headers });
  const redirect = (res, location, headers = {}) => send(res, 303, '', { Location: location, ...headers });

  function cookie(name, value, { path: cookiePath, maxAge }) {
    return `${name}=${value}; Path=${cookiePath}; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${config.secureCookies ? '; Secure' : ''}`;
  }

  async function handle(req, res) {
    const url = new URL(req.url, config.publicOrigin);
    const route = `${req.method} ${url.pathname}`;

    if (route === 'GET /') return html(res, 200, landingPage({ recipient: config.recipient }));
    if (route === 'GET /style.css') return send(res, 200, STYLE_CSS, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
    if (route === 'GET /admin.js') return send(res, 200, ADMIN_JS, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
    if (route === 'GET /healthz') return send(res, 200, 'ok', { 'Content-Type': 'text/plain' });

    if (route === 'POST /start') {
      // Without this, another site could start a sign-in for a colleague who already
      // consented (LinkedIn then skips the consent screen) under a name it chooses.
      if (!isSameOrigin(req)) {
        return html(res, 403, messagePage({ title: 'Start from the sign-in page', message: 'Open the sign-in page and try again.' }));
      }
      const form = await readForm(req);
      const name = cleanName(form.get('name'));
      if (!name) {
        return html(res, 400, landingPage({ recipient: config.recipient, error: 'Enter your name.', name: form.get('name') ?? '' }));
      }
      prunePendingStates();
      if (pendingStates.size >= MAX_PENDING_STATES) {
        return html(res, 503, messagePage({ title: 'Too busy', message: 'Too many sign-ins are in progress. Try again in a few minutes.' }));
      }
      const state = crypto.randomBytes(32).toString('base64url');
      pendingStates.set(state, { name, createdAt: Date.now() });
      const location = authorizationUrl({ authBase: config.authBase, clientId: config.clientId, redirectUri: config.redirectUri, scope: config.scope, state });
      return redirect(res, location, { 'Set-Cookie': cookie('lc_state', state, { path: '/auth', maxAge: STATE_TTL_MS / 1000 }) });
    }

    if (route === 'GET /auth/linkedin/callback') {
      const state = url.searchParams.get('state') || '';
      const cookieState = parseCookies(req.headers.cookie).lc_state || '';
      const pending = pendingStates.get(state);
      const clearState = cookie('lc_state', '', { path: '/auth', maxAge: 0 });
      if (!state || state !== cookieState || !pending || pending.createdAt < Date.now() - STATE_TTL_MS) {
        return html(res, 400, messagePage({ title: 'This sign-in expired', message: 'A sign-in works once, within 30 minutes of starting it.' }), { 'Set-Cookie': clearState });
      }
      pendingStates.delete(state);

      const error = url.searchParams.get('error');
      if (error) {
        const cancelled = error === 'user_cancelled_login' || error === 'user_cancelled_authorize';
        return html(
          res,
          cancelled ? 200 : 400,
          messagePage(
            cancelled
              ? { title: 'Nothing was shared', message: 'You stopped before giving permission on LinkedIn.' }
              : { title: 'LinkedIn sign-in failed', message: `LinkedIn returned an error: ${error}. Try again, and let ${config.recipient} know if it keeps failing.` },
          ),
          { 'Set-Cookie': clearState },
        );
      }

      const code = url.searchParams.get('code');
      if (!code) return html(res, 400, messagePage({ title: 'LinkedIn sign-in failed', message: 'LinkedIn did not send a sign-in code.' }), { 'Set-Cookie': clearState });

      let token;
      try {
        token = await exchangeCode({ authBase: config.authBase, clientId: config.clientId, clientSecret: config.clientSecret, redirectUri: config.redirectUri, code });
      } catch (err) {
        log.error(`token exchange failed: ${err instanceof LinkedInError ? err.message : err?.name}`);
        return html(res, 502, messagePage({ title: 'LinkedIn sign-in failed', message: `LinkedIn did not complete the sign-in. Try again, and let ${config.recipient} know if it keeps failing.` }), {
          'Set-Cookie': clearState,
        });
      }

      const member = store.add({ name: pending.name, accessToken: token.accessToken, expiresAt: token.expiresAt, scope: token.scope });
      log.info(`member ${member.id} shared access (scope: ${token.scope || 'none reported'})`);
      // Fetch in the background so the colleague sees the thanks page right away.
      track(collect(member.id));
      const flash = Buffer.from(JSON.stringify({ name: pending.name })).toString('base64url');
      return redirect(res, '/done', { 'Set-Cookie': [clearState, cookie('lc_done', flash, { path: '/done', maxAge: 600 })] });
    }

    if (route === 'GET /done') {
      let flash = null;
      try {
        flash = JSON.parse(Buffer.from(parseCookies(req.headers.cookie).lc_done || '', 'base64url').toString('utf8'));
      } catch {
        flash = null;
      }
      if (!flash) return redirect(res, '/');
      return html(res, 200, donePage({ recipient: config.recipient, name: String(flash.name ?? '') }));
    }

    if (url.pathname === '/admin' || url.pathname.startsWith('/admin/')) {
      if (!isAdmin(req)) {
        return send(res, 401, 'Sign in required', { 'WWW-Authenticate': 'Basic realm="Shared connections", charset="UTF-8"', 'Content-Type': 'text/plain' });
      }
      if (req.method === 'POST' && !isSameOrigin(req)) {
        return send(res, 403, 'Forbidden', { 'Content-Type': 'text/plain' });
      }
      return handleAdmin(req, res, url);
    }

    return html(res, 404, messagePage({ title: 'Page not found', message: 'This page does not exist.' }));
  }

  async function handleAdmin(req, res, url) {
    if (req.method === 'GET' && url.pathname === '/admin') {
      return html(res, 200, adminPage({ startUrl: `${config.publicOrigin}/`, members: store.list(), notice: url.searchParams.get('notice') }));
    }
    if (req.method === 'GET' && url.pathname === '/admin/all.xlsx') {
      const sets = store.list().filter((m) => m.connectionCount != null).map((m) => ({ sharedBy: m.name, rows: store.loadConnections(m.id) }));
      return sendXlsx(res, await buildWorkbook(sets, { withSharedBy: true }), `LinkedIn connections - all - ${today()}.xlsx`);
    }
    const match = /^\/admin\/members\/([0-9a-f-]{36})(\.xlsx|\/fetch|\/delete)$/.exec(url.pathname);
    const member = match ? store.get(match[1]) : null;
    if (!member) return html(res, 404, messagePage({ title: 'Not found', message: 'No colleague with this id.', retry: false }));
    const [, id, action] = match;

    if (req.method === 'GET' && action === '.xlsx') {
      return sendXlsx(res, await buildWorkbook([{ sharedBy: member.name, rows: store.loadConnections(id) }]), `LinkedIn connections - ${member.name} - ${today()}.xlsx`);
    }
    if (req.method === 'POST' && action === '/fetch') {
      const { member: updated, outcome } = await collect(id);
      const notices = {
        fetched: () => `Fetched ${updated.connectionCount} connections for ${updated.name}.`,
        not_ready: () =>
          updated.connectionCount == null
            ? `LinkedIn has no data for ${updated.name} yet.`
            : `LinkedIn returned no data for ${updated.name}. The previous list is kept.`,
        error: () => `${updated.name}: ${updated.lastError}`,
        busy: () => `A fetch for ${member.name} is already running.`,
        missing: () => `${member.name} was deleted.`,
      };
      return redirect(res, `/admin?notice=${encodeURIComponent(notices[outcome]())}`);
    }
    if (req.method === 'POST' && action === '/delete') {
      store.remove(id);
      return redirect(res, `/admin?notice=${encodeURIComponent(`Deleted ${member.name}'s token and connections.`)}`);
    }
    return send(res, 405, 'Method not allowed', { 'Content-Type': 'text/plain' });
  }

  function sendXlsx(res, buffer, filename) {
    const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
    send(res, 200, buffer, {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
    });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      log.error(`request failed: ${err?.name}: ${err?.message}`);
      if (!res.headersSent) html(res, 500, messagePage({ title: 'Something went wrong', message: 'Try again in a moment.' }));
      else res.end();
    });
  });

  return { server, store, collect, retryWaiting, idle };
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest();
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function cleanName(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
}

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

async function readForm(req, limit = 10_000) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > limit) throw new Error('form too large');
  }
  return new URLSearchParams(body);
}

// Run directly: node src/server.js
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const config = loadConfig();
  const app = createApp(config);
  app.server.listen(config.port, config.host, () => {
    console.info(`Listening on http://${config.host}:${config.port}, public URL ${config.publicOrigin}`);
    console.info(`LinkedIn redirect URL to register: ${config.redirectUri}`);
  });
  if (config.retryMinutes > 0) {
    setInterval(() => app.retryWaiting().catch((err) => console.error(`retry failed: ${err?.name}`)), config.retryMinutes * 60_000).unref();
  }
}
