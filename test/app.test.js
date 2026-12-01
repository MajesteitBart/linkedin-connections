// Tests for every route against a mock LinkedIn (OAuth, token revocation and Member Snapshot API).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import ExcelJS from 'exceljs';
import * as linkedin from '../src/linkedin.js';
import { createApp, loadConfig, openSession, openState, sealSession, sealState } from '../src/server.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLIENT_ID = 'client-123';
const CLIENT_SECRET = 'secret-456-' + crypto.randomBytes(6).toString('hex');
const PERMITTED_SERVICES = 'https://www.linkedin.com/mypreferences/d/data-sharing-for-permitted-services';
const DEFAULT_REPO = 'https://github.com/MajesteitBart/linkedin-connections';
const today = () => new Date().toISOString().slice(0, 10);

const FAKE_ROWS = [
  { 'First Name': 'Ada', 'Last Name': 'Lovelace', Company: 'Analytical Engines', Position: ' Analyst', 'Connected On': '28 Nov 2026', URL: 'https://www.linkedin.com/in/ada-example', 'Email Address': '' },
  { 'First Name': 'Alan', 'Last Name': 'Turing', Company: 'Bletchley', Position: 'Researcher', 'Connected On': '03 Oct 2009', URL: 'https://www.linkedin.com/in/alan-example', 'Email Address': 'alan@example.com' },
];
const MANY_ROWS = Array.from({ length: 12 }, (_, i) => ({
  'First Name': `First${i}`,
  'Last Name': `Last${i}`,
  Company: 'Example Corp',
  Position: 'Engineer',
  'Connected On': i === 2 ? 'sometime in 2020' : `${String(i + 1).padStart(2, '0')} Jan 2025`,
  URL: `https://www.linkedin.com/in/example-${i}`,
  'Email Address': '',
}));

// ---------------------------------------------------------------------------
// Mock LinkedIn. `mode` controls its answers; `requests` records what it received.
const mode = {};
const requests = [];
const issued = new Set();
const revoked = new Set();
function resetMode() {
  Object.assign(mode, { data: 'ready', tokenStatus: 200, expiresIn: 5184000, tokenValue: null, revoke: 'ok', holdToken: null });
  requests.length = 0;
}
resetMode();

let mock;
let mockBase;

function startMock() {
  mock = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://mock');
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(body === undefined ? '' : JSON.stringify(body));
    };
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const form = new URLSearchParams(raw);
    requests.push({ method: req.method, path: url.pathname, query: url.searchParams, headers: req.headers, form });

    if (req.method === 'POST' && url.pathname === '/oauth/v2/accessToken') {
      if (mode.holdToken) await mode.holdToken;
      if (mode.tokenStatus !== 200) return send(mode.tokenStatus, { error: 'invalid_request', error_description: 'authorization code not found' });
      const token = mode.tokenValue ?? `mock-token-${crypto.randomBytes(12).toString('hex')}`;
      issued.add(token);
      return send(200, { access_token: token, expires_in: mode.expiresIn, scope: 'r_dma_portability_3rd_party' });
    }
    if (req.method === 'POST' && url.pathname === '/oauth/v2/revoke') {
      if (mode.revoke === 'drop') return req.socket.destroy();
      if (mode.revoke === 'fail') return send(400, { error: 'invalid_request' });
      if (form.get('client_id') !== CLIENT_ID || form.get('client_secret') !== CLIENT_SECRET) return send(401, { error: 'invalid_client' });
      if (!issued.has(form.get('token'))) return send(400, { error: 'invalid_token' });
      revoked.add(form.get('token'));
      return send(200);
    }
    if (req.method === 'GET' && url.pathname === '/rest/memberSnapshotData') {
      if (mode.data === 'drop') return req.socket.destroy();
      const token = (req.headers.authorization || '').replace(/^Bearer /, '');
      if (!issued.has(token) || revoked.has(token) || mode.data === 'unauthorized') {
        return send(401, { message: 'Invalid access token', status: 401, serviceErrorCode: 65600, code: 'INVALID_ACCESS_TOKEN' });
      }
      if (mode.data === 'forbidden') return send(403, { message: 'Not enough permissions to access: memberSnapshotData', status: 403 });
      if (mode.data === 'server_error') return send(500, { message: 'Internal Server Error', status: 500 });
      if (req.headers['linkedin-version'] !== '202312') return send(426, { code: 'NONEXISTENT_VERSION' });
      if (url.searchParams.get('domain') !== 'CONNECTIONS') return send(400, { message: 'wrong domain' });
      const start = Number(url.searchParams.get('start') || 0);
      const noData = () => send(404, { message: 'No data found for this domain and memberId.', status: 404 });
      const page = (rows) => send(200, { paging: { start, count: 10, links: [] }, elements: [{ snapshotDomain: 'CONNECTIONS', snapshotData: rows }] });
      switch (mode.data) {
        case 'not_ready':
          return noData();
        case 'empty':
          return start === 0 ? page([]) : noData();
        case 'many':
          return start < 2 ? page(MANY_ROWS.slice(start * 6, start * 6 + 6)) : noData();
        case 'malformed':
          if (start === 1) {
            res.writeHead(200, { 'Content-Type': 'text/html' });
            return res.end('<html>gateway hiccup</html>');
          }
          return page([FAKE_ROWS[0]]);
        default:
          return start < FAKE_ROWS.length ? page([FAKE_ROWS[start]]) : noData();
      }
    }
    send(404, { message: 'mock: unknown route' });
  });
  return new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
}

// ---------------------------------------------------------------------------
// App helpers.
async function freePort() {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

function baseEnv(publicUrl) {
  return {
    LINKEDIN_CLIENT_ID: CLIENT_ID,
    LINKEDIN_CLIENT_SECRET: CLIENT_SECRET,
    PUBLIC_URL: publicUrl,
    LINKEDIN_AUTH_BASE: mockBase,
    LINKEDIN_API_BASE: mockBase,
  };
}

const apps = [];
async function startApp(env = {}, { now } = {}) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const config = loadConfig({ ...baseEnv(base), ...env });
  const logs = [];
  const app = createApp(config, { log: { info: (m) => logs.push(String(m)), error: (m) => logs.push(String(m)) }, ...(now ? { now } : {}) });
  await new Promise((resolve) => app.server.listen(port, '127.0.0.1', resolve));
  const a = {
    ...app,
    base,
    config,
    logs,
    async stop() {
      app.server.closeAllConnections();
      await new Promise((resolve) => app.server.close(resolve));
    },
  };
  apps.push(a);
  return a;
}

const setCookies = (res) => res.headers.getSetCookie();
function cookieValue(res, name) {
  const c = setCookies(res).find((v) => v.startsWith(`${name}=`));
  return c === undefined ? undefined : c.slice(name.length + 1, c.indexOf(';'));
}
const CLEAR_SESSION = 'lc_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax';
const clearState = (id) => `lc_state_${id}=; Path=/auth; Max-Age=0; HttpOnly; SameSite=Lax`;
const CLEAR_NOTICE = 'lc_notice=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax';

function post(a, pathname, headers = { Origin: a.config.publicOrigin }) {
  return fetch(`${a.base}${pathname}`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers }, body: '' });
}

async function beginSignIn(a) {
  const res = await post(a, '/start');
  assert.equal(res.status, 303);
  const location = new URL(res.headers.get('location'));
  const state = location.searchParams.get('state');
  const id = state.split('.')[0];
  const cookieName = `lc_state_${id}`;
  const sealed = cookieValue(res, cookieName);
  assert.ok(sealed, 'state cookie set');
  return { res, location, state, id, cookieName, cookie: `${cookieName}=${sealed}`, sealed };
}

function callback(a, params, cookie) {
  return fetch(`${a.base}/auth/linkedin/callback?${new URLSearchParams(params)}`, { redirect: 'manual', headers: cookie ? { Cookie: cookie } : {} });
}

async function signIn(a) {
  const { state, cookie } = await beginSignIn(a);
  const res = await callback(a, { code: 'auth-code', state }, cookie);
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/connections');
  const value = cookieValue(res, 'lc_session');
  assert.ok(value, 'session cookie set');
  const token = [...issued].at(-1);
  return { cookie: `lc_session=${value}`, value, token, res };
}

function get(a, pathname, cookie, headers = {}) {
  return fetch(`${a.base}${pathname}`, { redirect: 'manual', headers: { ...(cookie ? { Cookie: cookie } : {}), ...headers } });
}

// Node's fetch always sends Sec-Fetch-Mode: cors, so navigations use http.request.
function navigate(a, pathname, cookie) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${a.base}${pathname}`, { headers: { 'Sec-Fetch-Mode': 'navigate', ...(cookie ? { Cookie: cookie } : {}) } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

const snapshotRequests = () => requests.filter((r) => r.path === '/rest/memberSnapshotData');
const revokeRequests = () => requests.filter((r) => r.path === '/oauth/v2/revoke');
const tokenRequests = () => requests.filter((r) => r.path === '/oauth/v2/accessToken');

before(async () => {
  await startMock();
  mockBase = `http://127.0.0.1:${mock.address().port}`;
});

after(() => {
  mock.closeAllConnections();
  mock.close();
});

beforeEach(() => resetMode());

// Every test: no log line may contain an access token or the client secret.
afterEach(async () => {
  const stopped = apps.splice(0);
  await Promise.all(stopped.map((a) => a.stop()));
  const secrets = [...issued, CLIENT_SECRET];
  for (const line of stopped.flatMap((a) => a.logs)) {
    for (const secret of secrets) assert.ok(!line.includes(secret), `log line leaks a secret: ${line.slice(0, 40)}...`);
  }
});

// ---------------------------------------------------------------------------
describe('configuration', () => {
  const minimal = { LINKEDIN_CLIENT_ID: 'id', LINKEDIN_CLIENT_SECRET: 'secret', PUBLIC_URL: 'https://connections.example.com' };

  test('requires the LinkedIn client and the public URL', () => {
    assert.throws(() => loadConfig({}), /Missing environment variables: LINKEDIN_CLIENT_ID, LINKEDIN_CLIENT_SECRET, PUBLIC_URL/);
    assert.throws(() => loadConfig({ ...minimal, PUBLIC_URL: '' }), /PUBLIC_URL/);
  });

  test('uses defaults for everything optional', () => {
    const config = loadConfig(minimal);
    assert.equal(config.publicOrigin, 'https://connections.example.com');
    assert.equal(config.redirectUri, 'https://connections.example.com/auth/linkedin/callback');
    assert.equal(config.secureCookies, true);
    assert.equal(config.scope, 'r_dma_portability_3rd_party');
    assert.equal(config.host, '127.0.0.1');
    assert.equal(config.port, 8787);
    assert.equal(config.authBase, 'https://www.linkedin.com');
    assert.equal(config.apiBase, 'https://api.linkedin.com');
    assert.equal(config.repoUrl, DEFAULT_REPO);
    assert.equal(config.commitSha, null);
  });

  test('ignores variables from older deploys', () => {
    const config = loadConfig({
      ...minimal,
      ADMIN_PASSWORD: 'short',
      TOKEN_ENCRYPTION_KEY: 'not base64 at all',
      DATA_DIR: '/data',
      RECIPIENT_NAME: 'Bart',
      RETRY_INTERVAL_MINUTES: 'often',
    });
    assert.deepEqual(Object.keys(config).sort(), ['apiBase', 'authBase', 'clientId', 'clientSecret', 'commitSha', 'host', 'port', 'publicOrigin', 'redirectUri', 'repoUrl', 'scope', 'secureCookies']);
  });

  test('accepts only http and https URLs', () => {
    for (const bad of ['javascript:alert(1)', 'ftp://example.com/repo', 'not a url', 'data:text/html,hi']) {
      assert.throws(() => loadConfig({ ...minimal, REPO_URL: bad }), /REPO_URL must be an http or https URL/);
    }
    assert.throws(() => loadConfig({ ...minimal, PUBLIC_URL: 'ftp://example.com' }), /PUBLIC_URL must be an http or https URL/);
    assert.throws(() => loadConfig({ ...minimal, LINKEDIN_AUTH_BASE: 'file:///etc' }), /LINKEDIN_AUTH_BASE/);
    assert.equal(loadConfig({ ...minimal, REPO_URL: 'https://example.com/fork/' }).repoUrl, 'https://example.com/fork');
    assert.equal(loadConfig({ ...minimal, PUBLIC_URL: 'http://localhost:8787' }).secureCookies, false);
  });

  test('accepts a commit SHA only when it looks like one', () => {
    const sha = 'ABCDEF0123456789abcdef0123456789abcdef01';
    assert.equal(loadConfig({ ...minimal, SOURCE_COMMIT: sha }).commitSha, sha.toLowerCase());
    assert.equal(loadConfig({ ...minimal, COMMIT_SHA: 'abc1234' }).commitSha, 'abc1234');
    assert.equal(loadConfig({ ...minimal, SOURCE_COMMIT: 'HEAD', COMMIT_SHA: 'abc1234' }).commitSha, 'abc1234');
    for (const bad of ['HEAD', 'abc12', `${sha}0`, 'abc1234; rm -rf', 'ghijklm']) {
      assert.equal(loadConfig({ ...minimal, SOURCE_COMMIT: bad }).commitSha, null, bad);
    }
  });

  test('rejects an invalid port', () => {
    assert.throws(() => loadConfig({ ...minimal, PORT: 'eighty' }), /PORT/);
    assert.throws(() => loadConfig({ ...minimal, PORT: '70000' }), /PORT/);
    assert.equal(loadConfig({ ...minimal, PORT: '3000' }).port, 3000);
  });
});

describe('session encryption', () => {
  const key = crypto.randomBytes(32);

  test('seals as base64url iv.tag.data with a 12-byte IV and no readable token', () => {
    const sealed = sealSession(key, { t: 'secret-token-value', e: 1767225600000 });
    const parts = sealed.split('.');
    assert.equal(parts.length, 3);
    for (const p of parts) assert.match(p, /^[A-Za-z0-9_-]+$/);
    assert.equal(Buffer.from(parts[0], 'base64url').length, 12);
    assert.equal(Buffer.from(parts[1], 'base64url').length, 16);
    assert.ok(!sealed.includes('secret-token-value'));
    assert.ok(!Buffer.from(parts[2], 'base64url').toString('latin1').includes('secret-token-value'));
    assert.deepEqual(openSession(key, sealed), { t: 'secret-token-value', e: 1767225600000 });
    assert.notEqual(sealSession(key, { t: 'x', e: null }), sealSession(key, { t: 'x', e: null }), 'fresh IV every time');
  });

  test('refuses tampered, foreign and malformed values', () => {
    const sealed = sealSession(key, { t: 'token', e: null });
    const [iv, tag, data] = sealed.split('.');
    const flip = (s) => (s[0] === 'A' ? 'B' : 'A') + s.slice(1);
    assert.equal(openSession(key, [iv, tag, flip(data)].join('.')), null);
    assert.equal(openSession(key, [iv, flip(tag), data].join('.')), null);
    assert.equal(openSession(key, [flip(iv), tag, data].join('.')), null);
    assert.equal(openSession(crypto.randomBytes(32), sealed), null, 'another key');
    for (const bad of ['', 'abc', 'a.b', 'a.b.c', `${sealed}.x`, '%%%.%%%.%%%']) assert.equal(openSession(key, bad), null, bad);
    assert.equal(openSession(key, sealSession(key, { x: 1 })), null, 'missing token');
    assert.equal(openSession(key, sealSession(key, { t: '', e: null })), null, 'empty token');
    assert.equal(openSession(key, sealSession(key, { t: 'x', e: 'tomorrow' })), null, 'bad expiry');
  });

  test('state encryption validates format and rejects tampering', () => {
    const sealed = sealState(key, { s: 'state-value', e: 1767225600000 });
    assert.ok(!sealed.includes('state-value'));
    assert.deepEqual(openState(key, sealed), { s: 'state-value', e: 1767225600000 });
    assert.equal(openState(crypto.randomBytes(32), sealed), null, 'another key');
    assert.equal(openSession(key, sealed), null, 'state payload is not a valid session');
    assert.equal(openState(key, sealState(key, { s: '', e: 123 })), null, 'empty state');
    assert.equal(openState(key, sealState(key, { s: 'ok', e: null })), null, 'missing expiry');
  });
});

describe('pages and headers', () => {
  test('landing page explains the data handling and has one sign-in button', async () => {
    const a = await startApp();
    const res = await get(a, '/');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
    const body = await res.text();
    assert.match(body, /<h1>Export your LinkedIn connections<\/h1>/);
    assert.match(body, /<form method="post" action="\/start" class="start" data-busy-label="Redirecting to LinkedIn...">/);
    assert.match(body, /<button type="submit" class="button primary">Continue with LinkedIn<\/button>/);
    assert.equal((body.match(/button primary/g) || []).length, 1, 'one primary action');
    assert.doesNotMatch(body, /<input/, 'no name field');
    assert.match(body, /How your data is handled/);
    assert.match(body, /encrypted browser-session cookie/);
    assert.match(body, /no database, no file storage and no admin panel/);
    assert.match(body, /This app only requests your connections/);
    assert.match(body, /European Economic Area/);
    assert.ok(body.includes(`href="${PERMITTED_SERVICES}"`));
    assert.ok(body.includes(`href="${DEFAULT_REPO}"`));
    assert.match(body, /<script src="\/app.js" defer><\/script>/);
    assert.doesNotMatch(body, /class="notice"/);
  });

  test('every response carries the security headers', async () => {
    const a = await startApp();
    const expectedCsp = `default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self'; form-action 'self' ${mockBase}; frame-ancestors 'none'; base-uri 'none'`;
    const { cookie } = await signIn(a);
    const responses = [
      await get(a, '/'),
      await get(a, '/style.css'),
      await get(a, '/app.js'),
      await get(a, '/healthz'),
      await get(a, '/admin'),
      await get(a, '/connections', cookie),
      await get(a, '/api/connections', cookie),
      await get(a, '/connections.xlsx', cookie),
      await post(a, '/start', { Origin: 'https://evil.example' }),
    ];
    for (const res of responses) {
      assert.equal(res.headers.get('content-security-policy'), expectedCsp, res.url);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('referrer-policy'), 'same-origin');
      assert.equal(res.headers.get('x-frame-options'), 'DENY');
      await res.arrayBuffer();
    }
  });

  test('dynamic responses are no-store and static assets are no-cache with an ETag', async () => {
    const a = await startApp();
    const { cookie } = await signIn(a);
    for (const [pathname, c] of [['/', null], ['/healthz', null], ['/connections', cookie], ['/api/connections', cookie], ['/connections.xlsx', cookie], ['/nope', null]]) {
      const res = await get(a, pathname, c);
      assert.equal(res.headers.get('cache-control'), 'no-store', pathname);
      await res.arrayBuffer();
    }
    const css = await get(a, '/style.css');
    assert.equal(css.status, 200);
    assert.equal(css.headers.get('content-type'), 'text/css; charset=utf-8');
    assert.equal(css.headers.get('cache-control'), 'no-cache');
    assert.match(await css.text(), /prefers-color-scheme: dark/);
    const js = await get(a, '/app.js');
    assert.equal(js.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.equal(js.headers.get('cache-control'), 'no-cache');
    const source = await js.text();
    assert.doesNotThrow(() => new Function(source), 'app.js parses');
    const again = await get(a, '/app.js', null, { 'If-None-Match': js.headers.get('etag') });
    assert.equal(again.status, 304);
    const health = await get(a, '/healthz');
    assert.equal(health.status, 200);
    assert.equal(await health.text(), 'ok');
  });

  test('notices come only from a one-shot signed cookie and never from the query string', async () => {
    const a = await startApp();
    for (const q of ['revoked', 'signed_out', 'expired', encodeURIComponent('<script>alert(1)</script>'), '']) {
      const body = await (await get(a, `/?notice=${q}`)).text();
      assert.doesNotMatch(body, /class="notice"/, q);
      assert.doesNotMatch(body, /alert\(1\)/);
    }

    // Revoked notice from POST /sign-out is shown once and cleared immediately.
    const first = await signIn(a);
    const out1 = await post(a, '/sign-out', { Origin: a.base, Cookie: first.cookie });
    const notice1 = cookieValue(out1, 'lc_notice');
    assert.ok(notice1);
    const page1 = await get(a, '/', `lc_notice=${notice1}`);
    assert.deepEqual(setCookies(page1), [CLEAR_NOTICE]);
    assert.match(await page1.text(), /<p class="notice" role="status">You are signed out. Your session cookie is cleared and LinkedIn revoked the access token.<\/p>/);

    // Failed revocation produces the signed_out notice with Permitted Services link.
    const second = await signIn(a);
    mode.revoke = 'fail';
    const out2 = await post(a, '/sign-out', { Origin: a.base, Cookie: second.cookie });
    const notice2 = cookieValue(out2, 'lc_notice');
    const page2 = await get(a, '/', `lc_notice=${notice2}`);
    const body2 = await page2.text();
    assert.match(body2, /You are signed out and your session cookie is cleared/);
    assert.ok(body2.includes(`<a href="${PERMITTED_SERVICES}">`));

    // Stale session redirect sets expired notice; forged/tampered notice cookie is ignored and cleared.
    const stale = await get(a, '/connections', 'lc_session=stale');
    const notice3 = cookieValue(stale, 'lc_notice');
    const page3 = await get(a, '/', `lc_notice=${notice3}`);
    assert.match(await page3.text(), /Your session has ended/);

    const forged = await get(a, '/', 'lc_notice=forged');
    assert.deepEqual(setCookies(forged), [CLEAR_NOTICE]);
    assert.doesNotMatch(await forged.text(), /class="notice"/);
  });

  test('admin pages and unknown paths are 404', async () => {
    const a = await startApp();
    for (const [method, pathname] of [
      ['GET', '/admin'],
      ['GET', '/admin/all.xlsx'],
      ['POST', '/admin/members/00000000-0000-0000-0000-000000000000/delete'],
      ['GET', '/done'],
      ['GET', '/start'],
      ['GET', '/sign-out'],
      ['POST', '/connections'],
      ['GET', '/nope'],
    ]) {
      const res = await fetch(`${a.base}${pathname}`, { method, redirect: 'manual', headers: { Origin: a.base } });
      assert.equal(res.status, 404, `${method} ${pathname}`);
      assert.match(await res.text(), /Page not found/);
    }
  });

  test('the footer links to the repository and, when known, the exact commit', async () => {
    const plain = await startApp();
    const body = await (await get(plain, '/')).text();
    assert.ok(body.includes(`<a href="${DEFAULT_REPO}">Open-source on GitHub</a>`));
    assert.doesNotMatch(body, /Commit /);

    const sha = '0123456789abcdef0123456789abcdef01234567';
    const pinned = await startApp({ SOURCE_COMMIT: sha, REPO_URL: 'https://github.com/example/fork/' });
    const { cookie } = await signIn(pinned);
    for (const page of [await get(pinned, '/'), await get(pinned, '/connections', cookie), await get(pinned, '/missing')]) {
      const html = await page.text();
      assert.ok(html.includes('<a href="https://github.com/example/fork">Open-source on GitHub</a>'));
      assert.ok(html.includes(`<a href="https://github.com/example/fork/commit/${sha}">Commit 0123456</a>`));
    }
  });

  test('pages, styles, scripts and docs use no em dashes or curly quotes', async () => {
    const a = await startApp({ SOURCE_COMMIT: 'abcdef1' });
    const { cookie } = await signIn(a);
    const { state, cookie: stateCookie } = await beginSignIn(a);
    const texts = [
      await (await get(a, '/')).text(),
      await (await get(a, '/?notice=revoked')).text(),
      await (await get(a, '/?notice=signed_out')).text(),
      await (await get(a, '/?notice=expired')).text(),
      await (await get(a, '/connections', cookie)).text(),
      await (await get(a, '/style.css')).text(),
      await (await get(a, '/app.js')).text(),
      await (await get(a, '/missing')).text(),
      await (await callback(a, { error: 'user_cancelled_authorize', state }, stateCookie)).text(),
      await (await callback(a, { code: 'x', state: 'forged' }, 'lc_state=forged')).text(),
      fs.readFileSync(path.join(root, 'README.md'), 'utf8'),
      ...fs.readdirSync(path.join(root, 'src')).map((f) => fs.readFileSync(path.join(root, 'src', f), 'utf8')),
    ];
    for (const text of texts) {
      assert.doesNotMatch(text, /[–—]/, 'no en or em dashes');
      assert.doesNotMatch(text, /[‘’“”]/, 'straight quotes only');
    }
  });
});

describe('POST /start', () => {
  test('redirects to LinkedIn with the configured scope and an encrypted per-attempt state cookie', async () => {
    const a = await startApp();
    const { res, location, state, id, sealed } = await beginSignIn(a);
    assert.equal(location.origin + location.pathname, `${mockBase}/oauth/v2/authorization`);
    assert.equal(location.searchParams.get('response_type'), 'code');
    assert.equal(location.searchParams.get('client_id'), CLIENT_ID);
    assert.equal(location.searchParams.get('redirect_uri'), `${a.base}/auth/linkedin/callback`);
    assert.equal(location.searchParams.get('scope'), 'r_dma_portability_3rd_party');
    assert.match(state, /^[0-9a-f]{16}\.[A-Za-z0-9_-]{32,}$/);
    assert.ok(!sealed.includes(state), 'state cookie is encrypted');
    assert.match(setCookies(res)[0], new RegExp(`^lc_state_${id}=[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+; Path=/auth; Max-Age=1800; HttpOnly; SameSite=Lax$`));

    const selfServe = await startApp({ LINKEDIN_SCOPE: 'r_dma_portability_self_serve' });
    assert.equal((await beginSignIn(selfServe)).location.searchParams.get('scope'), 'r_dma_portability_self_serve');
  });

  test('refuses requests that do not come from this site', async () => {
    const a = await startApp();
    for (const headers of [
      { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' },
      {},
      { Origin: 'null', 'Sec-Fetch-Site': 'cross-site' },
      { 'Sec-Fetch-Site': 'same-site' },
    ]) {
      const res = await post(a, '/start', headers);
      assert.equal(res.status, 403, JSON.stringify(headers));
      assert.deepEqual(setCookies(res), []);
      assert.equal(res.headers.get('location'), null);
      assert.match(await res.text(), /Start from the home page/);
    }
    // Some browsers send `Origin: null`; Sec-Fetch-Site still identifies same-origin posts.
    assert.equal((await post(a, '/start', { Origin: 'null', 'Sec-Fetch-Site': 'same-origin' })).status, 303);
    assert.equal((await post(a, '/start', { 'Sec-Fetch-Site': 'same-origin' })).status, 303);
  });

  test('keeps no server-side state so many /start requests never lock out sign-ins', async () => {
    const a = await startApp();
    assert.equal('pendingStates' in a, false);
    for (let i = 0; i < 50; i++) {
      assert.equal((await post(a, '/start')).status, 303);
    }
  });
});

describe('GET /auth/linkedin/callback', () => {
  test('signs in and sets an encrypted browser-session cookie', async () => {
    const a = await startApp();
    const { state, id, cookie } = await beginSignIn(a);
    const res = await callback(a, { code: 'auth-code', state }, cookie);
    assert.equal(res.status, 303);
    assert.equal(res.headers.get('location'), '/connections');
    const [clearedState, session] = setCookies(res);
    assert.equal(clearedState, clearState(id));
    assert.match(session, /^lc_session=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+; Path=\/; HttpOnly; SameSite=Lax$/);
    assert.doesNotMatch(session, /Max-Age|Expires|Secure/i);

    const token = [...issued].at(-1);
    assert.ok(!session.includes(token));
    assert.ok(!session.includes(Buffer.from(token).toString('base64url').slice(0, 16)));

    const [exchange] = tokenRequests();
    assert.equal(exchange.form.get('grant_type'), 'authorization_code');
    assert.equal(exchange.form.get('code'), 'auth-code');
    assert.equal(exchange.form.get('client_id'), CLIENT_ID);
    assert.equal(exchange.form.get('client_secret'), CLIENT_SECRET);
    assert.equal(exchange.form.get('redirect_uri'), `${a.base}/auth/linkedin/callback`);
    assert.deepEqual(a.logs, ['sign-in completed (scope: r_dma_portability_3rd_party)']);
  });

  test('marks cookies Secure when the public URL is https', async () => {
    const a = await startApp({ PUBLIC_URL: 'https://connections.example.com' });
    const start = await post(a, '/start', { Origin: 'https://connections.example.com' });
    assert.equal(start.status, 303);
    const state = new URL(start.headers.get('location')).searchParams.get('state');
    const id = state.split('.')[0];
    const stateCookie = cookieValue(start, `lc_state_${id}`);
    assert.equal(new URL(start.headers.get('location')).searchParams.get('redirect_uri'), 'https://connections.example.com/auth/linkedin/callback');
    assert.match(setCookies(start)[0], /; HttpOnly; SameSite=Lax; Secure$/);
    const res = await callback(a, { code: 'auth-code', state }, `lc_state_${id}=${stateCookie}`);
    for (const c of setCookies(res)) assert.match(c, /; HttpOnly; SameSite=Lax; Secure$/);
    const signOut = await post(a, '/sign-out', { Origin: 'https://connections.example.com', Cookie: `lc_session=${cookieValue(res, 'lc_session')}` });
    const [cleared, notice] = setCookies(signOut);
    assert.equal(cleared, `${CLEAR_SESSION}; Secure`);
    assert.match(notice, /^lc_notice=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+; Path=\/; Max-Age=60; HttpOnly; SameSite=Lax; Secure$/);
  });

  test('rejects missing, mismatched, forged, foreign-key and expired states and isolates concurrent sign-ins', async () => {
    let clock = 1_764_590_400_000;
    const a = await startApp({}, { now: () => clock });
    const other = await startApp();
    const { state, id, cookieName, cookie } = await beginSignIn(a);
    const foreign = await beginSignIn(other);

    // Invalid or foreign cookies for a well-formed attempt id are cleared.
    for (const [params, c, expectedId] of [
      [{ code: 'x', state }, `${cookieName}=someone-else`, id],
      [{ code: 'x', state: foreign.state }, foreign.cookie, foreign.id],
    ]) {
      const res = await callback(a, params, c);
      assert.equal(res.status, 400);
      assert.deepEqual(setCookies(res), [clearState(expectedId)]);
      assert.match(await res.text(), /This sign-in expired/);
    }

    // Malformed state or missing cookie sends no Set-Cookie.
    for (const [params, c] of [
      [{ code: 'x', state }, null],
      [{ code: 'x', state: 'forged' }, 'lc_state=forged'],
      [{ code: 'x' }, cookie],
    ]) {
      const res = await callback(a, params, c);
      assert.equal(res.status, 400);
      assert.deepEqual(setCookies(res), []);
      assert.match(await res.text(), /This sign-in expired/);
    }

    // A stale callback with another state leaves the active cookie intact.
    const older = await callback(a, { code: 'x', state: `${id}.wrong-suffix` }, cookie);
    assert.equal(older.status, 400);
    assert.deepEqual(setCookies(older), []);
    assert.equal(tokenRequests().length, 0);

    // Concurrent response ordering: hold first callback at token exchange, start second sign-in,
    // let first fail and verify its Set-Cookie only clears its own attempt cookie so the second succeeds.
    let release;
    mode.holdToken = new Promise((r) => (release = r));
    mode.tokenStatus = 400;
    const firstPending = callback(a, { code: 'slow-code', state }, cookie);
    await new Promise((r) => setTimeout(r, 20));
    const second = await beginSignIn(a);
    release();
    mode.holdToken = null;
    const firstRes = await firstPending;
    assert.equal(firstRes.status, 502);
    assert.deepEqual(setCookies(firstRes), [clearState(id)], 'only clears first attempt cookie');

    mode.tokenStatus = 200;
    const secondRes = await callback(a, { code: 'auth-code', state: second.state }, second.cookie);
    assert.equal(secondRes.status, 303);
    assert.equal(setCookies(secondRes)[0], clearState(second.id));

    // Expired state cookie is rejected and cleared.
    const third = await beginSignIn(a);
    clock += 31 * 60 * 1000;
    const expired = await callback(a, { code: 'x', state: third.state }, third.cookie);
    assert.equal(expired.status, 400, 'expired');
    assert.deepEqual(setCookies(expired), [clearState(third.id)]);
  });

  test('a cancelled consent is a friendly page without a session', async () => {
    const a = await startApp();
    const { state, id, cookie } = await beginSignIn(a);
    const res = await callback(a, { error: 'user_cancelled_authorize', error_description: 'cancelled', state }, cookie);
    assert.equal(res.status, 200);
    assert.deepEqual(setCookies(res), [clearState(id)]);
    const body = await res.text();
    assert.match(body, /Sign-in cancelled/);
    assert.match(body, /href="\/">Start again/);
    assert.equal(tokenRequests().length, 0);
  });

  test('other LinkedIn errors show only a safe error code', async () => {
    const a = await startApp();
    let { state, cookie } = await beginSignIn(a);
    let res = await callback(a, { error: 'access_denied', state }, cookie);
    assert.equal(res.status, 400);
    assert.match(await res.text(), /LinkedIn returned the error &quot;access_denied&quot;/);

    ({ state, cookie } = await beginSignIn(a));
    res = await callback(a, { error: '<img src=x onerror=alert(1)>', state }, cookie);
    assert.equal(res.status, 400);
    const body = await res.text();
    assert.match(body, /unknown_error/);
    assert.doesNotMatch(body, /onerror/);
  });

  test('a missing code or a failed token exchange creates no session', async () => {
    const a = await startApp();
    let { state, cookie } = await beginSignIn(a);
    let res = await callback(a, { state }, cookie);
    assert.equal(res.status, 400);
    assert.equal(cookieValue(res, 'lc_session'), undefined);

    mode.tokenStatus = 400;
    ({ state, cookie } = await beginSignIn(a));
    res = await callback(a, { code: 'bad', state }, cookie);
    assert.equal(res.status, 502);
    assert.equal(cookieValue(res, 'lc_session'), undefined);
    assert.match(await res.text(), /LinkedIn sign-in failed/);
    assert.ok(a.logs.includes('token exchange failed: token_exchange_failed (400)'));
    assert.ok(!a.logs.some((l) => l.includes('authorization code not found')), 'provider error text is never logged');
  });

  test('a token too large for a cookie is revoked and reported clearly', async () => {
    const a = await startApp();
    mode.tokenValue = `huge-${'x'.repeat(4000)}`;
    const { state, cookie } = await beginSignIn(a);
    const res = await callback(a, { code: 'auth-code', state }, cookie);
    assert.equal(res.status, 502);
    assert.equal(cookieValue(res, 'lc_session'), undefined);
    assert.match(await res.text(), /too large to keep in a browser cookie/);
    assert.equal(revokeRequests().length, 1);
    assert.equal(revokeRequests()[0].form.get('token'), mode.tokenValue);
    assert.ok(a.logs.some((l) => /over the 3800 byte limit; token discarded/.test(l)));

    // A long token that still fits works.
    mode.tokenValue = `long-${'y'.repeat(2000)}`;
    const ok = await signIn(a);
    assert.ok(Buffer.byteLength(setCookies(ok.res)[1]) <= 3800);
    assert.equal((await get(a, '/api/connections', ok.cookie)).status, 200);
  });
});

describe('session lifecycle', () => {
  test('/ sends signed-in members to /connections and clears broken cookies', async () => {
    const a = await startApp();
    const { cookie } = await signIn(a);
    const home = await get(a, '/', cookie);
    assert.equal(home.status, 303);
    assert.equal(home.headers.get('location'), '/connections');

    const broken = await get(a, '/', 'lc_session=garbage');
    assert.equal(broken.status, 200);
    assert.deepEqual(setCookies(broken), [CLEAR_SESSION]);
    assert.deepEqual(setCookies(await get(a, '/')), []);
  });

  test('/connections needs a working session', async () => {
    const a = await startApp();
    const none = await get(a, '/connections');
    assert.equal(none.status, 303);
    assert.equal(none.headers.get('location'), '/');
    assert.deepEqual(setCookies(none), []);

    const broken = await get(a, '/connections', 'lc_session=a.b.c');
    assert.equal(broken.status, 303);
    assert.equal(broken.headers.get('location'), '/');
    assert.equal(setCookies(broken)[0], CLEAR_SESSION);
    assert.ok(cookieValue(broken, 'lc_notice'));

    const { cookie } = await signIn(a);
    const page = await get(a, '/connections', cookie);
    assert.equal(page.status, 200);
    const body = await page.text();
    assert.match(body, /<h1>Your LinkedIn connections<\/h1>/);
    assert.match(body, /<form method="post" action="\/sign-out" data-busy-label="Signing out...">\s*<button type="submit" class="button secondary">Sign out<\/button>/);
    assert.match(body, /<section id="status" class="status" aria-live="polite">/);
    assert.match(body, /Checking LinkedIn for your connections\.\.\./);
    assert.match(body, /<noscript>.*<a href="\/connections.xlsx">/s);
    assert.ok(body.includes(`<a href="${PERMITTED_SERVICES}" target="_blank" rel="noopener noreferrer">`));
    assert.match(body, /Done exporting\? Click Sign out above/);
  });

  test('an expired LinkedIn token ends the session', async () => {
    const a = await startApp();
    mode.expiresIn = 0;
    const { cookie } = await signIn(a);
    const page = await get(a, '/connections', cookie);
    assert.equal(page.status, 303);
    assert.equal(page.headers.get('location'), '/');
    assert.equal(setCookies(page)[0], CLEAR_SESSION);
    assert.ok(cookieValue(page, 'lc_notice'));
    const api = await get(a, '/api/connections', cookie);
    assert.equal(api.status, 401);
    assert.deepEqual(await api.json(), { status: 'unauthenticated' });
    assert.equal(snapshotRequests().length, 0);
  });

  test('a restart makes every existing session cookie unreadable', async () => {
    const first = await startApp();
    const { cookie } = await signIn(first);
    assert.equal((await get(first, '/connections', cookie)).status, 200);
    await first.stop();

    const second = await startApp();
    const page = await get(second, '/connections', cookie);
    assert.equal(page.status, 303);
    assert.equal(page.headers.get('location'), '/');
    assert.equal(setCookies(page)[0], CLEAR_SESSION);
    assert.ok(cookieValue(page, 'lc_notice'));
    assert.equal((await get(second, '/api/connections', cookie)).status, 401);
    assert.equal(snapshotRequests().length, 0);
  });
});

describe('GET /api/connections', () => {
  test('needs a session', async () => {
    const a = await startApp();
    const none = await get(a, '/api/connections');
    assert.equal(none.status, 401);
    assert.equal(none.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.deepEqual(await none.json(), { status: 'unauthenticated' });
    assert.deepEqual(setCookies(none), []);
    const stale = await get(a, '/api/connections', 'lc_session=stale');
    assert.equal(stale.status, 401);
    assert.equal(setCookies(stale)[0], CLEAR_SESSION);
    assert.ok(cookieValue(stale, 'lc_notice'));
  });

  test('reports not_ready while LinkedIn prepares the snapshot', async () => {
    const a = await startApp();
    const { cookie } = await signIn(a);
    mode.data = 'not_ready';
    const res = await get(a, '/api/connections', cookie);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'not_ready' });
  });

  test('reads every page and previews only safe fields', async () => {
    const a = await startApp();
    const { cookie, token } = await signIn(a);
    const res = await get(a, '/api/connections', cookie);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      status: 'ready',
      count: 2,
      preview: [
        { firstName: 'Ada', lastName: 'Lovelace', company: 'Analytical Engines', position: 'Analyst', connectedOn: '2026-11-28' },
        { firstName: 'Alan', lastName: 'Turing', company: 'Bletchley', position: 'Researcher', connectedOn: '2009-10-03' },
      ],
    });
    const pages = snapshotRequests();
    assert.deepEqual(pages.map((r) => r.query.get('start')), ['0', '1', '2']);
    for (const r of pages) {
      assert.equal(r.headers.authorization, `Bearer ${token}`);
      assert.equal(r.headers['linkedin-version'], '202312');
      assert.equal(r.headers['x-restli-protocol-version'], '2.0.0');
      assert.equal(r.query.get('q'), 'criteria');
      assert.equal(r.query.get('domain'), 'CONNECTIONS');
    }
  });

  test('previews at most 8 rows and keeps unparseable dates as text', async () => {
    const a = await startApp();
    const { cookie } = await signIn(a);
    mode.data = 'many';
    const body = await (await get(a, '/api/connections', cookie)).json();
    assert.equal(body.count, 12);
    assert.equal(body.preview.length, 8);
    assert.deepEqual(body.preview.map((r) => r.firstName), MANY_ROWS.slice(0, 8).map((r) => r['First Name']));
    assert.equal(body.preview[0].connectedOn, '2025-01-01');
    assert.equal(body.preview[2].connectedOn, 'sometime in 2020');
  });

  test('reports an empty list honestly', async () => {
    const a = await startApp();
    const { cookie } = await signIn(a);
    mode.data = 'empty';
    assert.deepEqual(await (await get(a, '/api/connections', cookie)).json(), { status: 'ready', count: 0, preview: [] });
  });

  for (const data of ['unauthorized', 'forbidden']) {
    test(`ends the session when LinkedIn refuses access (${data})`, async () => {
      const a = await startApp();
      const { cookie } = await signIn(a);
      mode.data = data;
      const res = await get(a, '/api/connections', cookie);
      assert.equal(res.status, 401);
      assert.deepEqual(setCookies(res), [CLEAR_SESSION]);
      const body = await res.json();
      assert.equal(body.status, 'unauthorized');
      assert.match(body.message, /^LinkedIn refused access/);
      assert.ok(a.logs.includes(`fetching connections failed: snapshot_failed (${data === 'forbidden' ? 403 : 401})`));
      assert.ok(!a.logs.some((l) => /Invalid access token|Not enough permissions/.test(l)), 'provider error text is never logged');
    });
  }

  for (const data of ['server_error', 'malformed', 'drop']) {
    test(`keeps the session when LinkedIn fails (${data})`, async () => {
      const a = await startApp();
      const { cookie } = await signIn(a);
      mode.data = data;
      const res = await get(a, '/api/connections', cookie);
      assert.equal(res.status, 502);
      assert.deepEqual(setCookies(res), []);
      assert.deepEqual(await res.json(), { status: 'error', message: 'Could not reach LinkedIn right now. Your session is still active. Try again in a moment.' });
      mode.data = 'ready';
      assert.equal((await get(a, '/api/connections', cookie)).status, 200, 'session still works');
    });
  }
});

describe('GET /connections.xlsx', () => {
  test('builds the Excel file in memory from a fresh fetch', async () => {
    const a = await startApp();
    const { cookie } = await signIn(a);
    const res = await get(a, '/connections.xlsx', cookie);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    assert.equal(res.headers.get('content-disposition'), `attachment; filename="LinkedIn connections - ${today()}.xlsx"`);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const buffer = Buffer.from(await res.arrayBuffer());
    assert.equal(Number(res.headers.get('content-length')), buffer.length);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buffer);
    const ws = wb.getWorksheet('Connections');
    assert.deepEqual(ws.getRow(1).values.slice(1), ['First Name', 'Last Name', 'Company', 'Position', 'Connected On', 'Email Address', 'URL']);
    assert.equal(ws.rowCount, 3);
    assert.equal(ws.getRow(2).getCell(4).value, 'Analyst', 'position is trimmed');
    assert.deepEqual(ws.getRow(2).getCell(5).value, new Date(Date.UTC(2026, 10, 28)));
    assert.equal(ws.getRow(2).getCell(7).value.hyperlink, 'https://www.linkedin.com/in/ada-example');
    assert.equal(ws.getRow(3).getCell(6).value, 'alan@example.com');
    assert.equal(snapshotRequests().length, 3);
  });

  test('answers JSON to scripts and redirects navigations when signed out', async () => {
    const a = await startApp();
    const json = await get(a, '/connections.xlsx');
    assert.equal(json.status, 401);
    assert.deepEqual(await json.json(), { status: 'unauthenticated' });
    const nav = await navigate(a, '/connections.xlsx');
    assert.equal(nav.status, 303);
    assert.equal(nav.headers.location, '/');
    assert.equal(nav.headers['set-cookie'], undefined, 'first-time visitor gets no false expired notice');
    const stale = await navigate(a, '/connections.xlsx', 'lc_session=stale');
    assert.equal(stale.status, 303);
    assert.equal(stale.headers.location, '/');
    assert.equal(stale.headers['set-cookie'][0], CLEAR_SESSION);
    assert.ok(stale.headers['set-cookie'][1].startsWith('lc_notice='));
  });

  test('says 409 while LinkedIn is not ready', async () => {
    const a = await startApp();
    const { cookie } = await signIn(a);
    mode.data = 'not_ready';
    const json = await get(a, '/connections.xlsx', cookie);
    assert.equal(json.status, 409);
    assert.deepEqual(await json.json(), { status: 'not_ready', message: 'LinkedIn is still preparing your data. Your session is still active. Try again in a few minutes.' });
    const nav = await navigate(a, '/connections.xlsx', cookie);
    assert.equal(nav.status, 409);
    assert.match(nav.headers['content-type'], /text\/html/);
    assert.match(nav.body, /LinkedIn is still preparing your data/);
    assert.match(nav.body, /href="\/connections">Back to your connections/);
  });

  test('ends the session when LinkedIn refuses access', async () => {
    const a = await startApp();
    const { cookie } = await signIn(a);
    mode.data = 'unauthorized';
    const json = await get(a, '/connections.xlsx', cookie);
    assert.equal(json.status, 401);
    assert.deepEqual(setCookies(json), [CLEAR_SESSION]);
    assert.equal((await json.json()).status, 'unauthorized');
    const nav = await navigate(a, '/connections.xlsx', cookie);
    assert.equal(nav.status, 401);
    assert.deepEqual(nav.headers['set-cookie'], [CLEAR_SESSION]);
    assert.match(nav.body, /LinkedIn refused access/);
    assert.match(nav.body, /href="\/">Sign in again/);
  });

  test('keeps the session when LinkedIn fails', async () => {
    const a = await startApp();
    const { cookie } = await signIn(a);
    mode.data = 'server_error';
    const json = await get(a, '/connections.xlsx', cookie);
    assert.equal(json.status, 502);
    assert.deepEqual(setCookies(json), []);
    assert.equal((await json.json()).status, 'error');
    const nav = await navigate(a, '/connections.xlsx', cookie);
    assert.equal(nav.status, 502);
    assert.match(nav.body, /Could not reach LinkedIn/);
  });
});

describe('POST /sign-out', () => {
  test('revokes the token, clears the cookie and says so', async () => {
    const a = await startApp();
    const { cookie, token } = await signIn(a);
    const res = await post(a, '/sign-out', { Origin: a.base, Cookie: cookie });
    assert.equal(res.status, 303);
    assert.equal(res.headers.get('location'), '/');
    assert.equal(setCookies(res)[0], CLEAR_SESSION);
    const notice = cookieValue(res, 'lc_notice');
    assert.ok(notice);
    assert.match(await (await get(a, '/', `lc_notice=${notice}`)).text(), /LinkedIn revoked the access token/);
    const [revoke] = revokeRequests();
    assert.equal(revoke.form.get('token'), token);
    assert.equal(revoke.form.get('client_id'), CLIENT_ID);
    assert.equal(revoke.form.get('client_secret'), CLIENT_SECRET);
    assert.match(revoke.headers['content-type'], /^application\/x-www-form-urlencoded/);
    // A copied cookie is useless afterwards because LinkedIn no longer accepts the token.
    const replay = await get(a, '/api/connections', cookie);
    assert.equal(replay.status, 401);
    assert.equal((await replay.json()).status, 'unauthorized');
  });

  for (const failure of ['fail', 'drop']) {
    test(`still signs out when revocation fails (${failure})`, async () => {
      const a = await startApp();
      const { cookie } = await signIn(a);
      mode.revoke = failure;
      const res = await post(a, '/sign-out', { Origin: a.base, Cookie: cookie });
      assert.equal(res.status, 303);
      assert.equal(res.headers.get('location'), '/');
      assert.equal(setCookies(res)[0], CLEAR_SESSION);
      const notice = cookieValue(res, 'lc_notice');
      assert.match(await (await get(a, '/', `lc_notice=${notice}`)).text(), /You are signed out and your session cookie is cleared/);
      assert.ok(a.logs.includes(`token revocation failed (status ${failure === 'fail' ? 400 : 0})`));
    });
  }

  test('signs out without calling LinkedIn when there is no working session', async () => {
    const a = await startApp();
    for (const cookie of [null, 'lc_session=stale']) {
      const res = await post(a, '/sign-out', { Origin: a.base, ...(cookie ? { Cookie: cookie } : {}) });
      assert.equal(res.status, 303);
      assert.equal(res.headers.get('location'), '/');
      assert.equal(setCookies(res)[0], CLEAR_SESSION);
      assert.ok(cookieValue(res, 'lc_notice'));
    }
    assert.equal(revokeRequests().length, 0);
  });

  test('refuses requests that do not come from this site', async () => {
    const a = await startApp();
    const { cookie } = await signIn(a);
    for (const headers of [{ Origin: 'https://evil.example' }, {}, { Origin: 'null', 'Sec-Fetch-Site': 'cross-site' }]) {
      const res = await post(a, '/sign-out', { ...headers, Cookie: cookie });
      assert.equal(res.status, 403);
      assert.deepEqual(setCookies(res), []);
      assert.match(await res.text(), /Sign out from this app/);
    }
    assert.equal(revokeRequests().length, 0);
    assert.equal((await get(a, '/connections', cookie)).status, 200, 'session untouched');
    const sameOrigin = await post(a, '/sign-out', { Origin: 'null', 'Sec-Fetch-Site': 'same-origin', Cookie: cookie });
    assert.equal(sameOrigin.headers.get('location'), '/');
    assert.ok(cookieValue(sameOrigin, 'lc_notice'));
  });
});

describe('LinkedIn client', () => {
  test('exposes only what the app uses', () => {
    assert.deepEqual(Object.keys(linkedin).sort(), ['LINKEDIN_VERSION', 'LinkedInError', 'authorizationUrl', 'exchangeCode', 'fetchConnections', 'revokeToken']);
    assert.equal(linkedin.LINKEDIN_VERSION, '202312');
  });

  test('revokeToken never throws', async () => {
    const closed = `http://127.0.0.1:${await freePort()}`;
    assert.deepEqual(await linkedin.revokeToken({ authBase: closed, clientId: 'a', clientSecret: 'b', token: 'c' }), { ok: false, status: 0 });
    mode.revoke = 'fail';
    assert.deepEqual(await linkedin.revokeToken({ authBase: mockBase, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, token: 'c' }), { ok: false, status: 400 });
  });
});

describe('zero disk writes', () => {
  test('src never imports the file system', () => {
    for (const file of fs.readdirSync(path.join(root, 'src'))) {
      const source = fs.readFileSync(path.join(root, 'src', file), 'utf8');
      assert.doesNotMatch(source, /from ['"](node:)?fs(\/promises)?['"]|require\(['"](node:)?fs/, file);
      assert.doesNotMatch(source, /writeFile|createWriteStream|mkdir|appendFile/, file);
    }
    assert.ok(!fs.existsSync(path.join(root, 'src', 'store.js')));
  });

  const flags = process.allowedNodeEnvironmentFlags;
  const canSandbox = flags.has('--permission') && flags.has('--allow-net');
  test('the real server completes every journey with file writes denied', { skip: !canSandbox && 'needs Node with --permission and --allow-net' }, async () => {
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const output = [];
    const child = spawn(process.execPath, ['--permission', `--allow-fs-read=${root}`, '--allow-net', 'src/server.js'], {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        ...baseEnv(base),
        PORT: String(port),
        ADMIN_PASSWORD: 'legacy-value-is-ignored',
        DATA_DIR: path.join(root, 'should-never-exist'),
      },
    });
    child.stdout.on('data', (d) => output.push(String(d)));
    child.stderr.on('data', (d) => output.push(String(d)));
    try {
      let up = false;
      for (let i = 0; i < 100 && !up; i++) {
        up = await fetch(`${base}/healthz`).then((r) => r.ok, () => false);
        if (!up) await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(up, `server started: ${output.join('')}`);
      const a = { base, config: { publicOrigin: base } };
      const { cookie } = await signIn(a);
      assert.equal((await get(a, '/connections', cookie)).status, 200);
      assert.equal((await (await get(a, '/api/connections', cookie)).json()).count, 2);
      const xlsx = await get(a, '/connections.xlsx', cookie);
      assert.equal(xlsx.status, 200);
      assert.ok((await xlsx.arrayBuffer()).byteLength > 5000);
      const signOutRes = await post(a, '/sign-out', { Origin: base, Cookie: cookie });
      assert.equal(signOutRes.headers.get('location'), '/');
      assert.ok(cookieValue(signOutRes, 'lc_notice'));
    } finally {
      child.kill();
      await new Promise((r) => (child.exitCode !== null ? r() : child.once('exit', r)));
    }
    const log = output.join('');
    assert.doesNotMatch(log, /ERR_ACCESS_DENIED/);
    for (const token of issued) assert.ok(!log.includes(token), 'token never logged');
    assert.ok(!fs.existsSync(path.join(root, 'should-never-exist')));
  });
});
