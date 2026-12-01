// End-to-end tests against a mock LinkedIn (OAuth + Member Snapshot API).
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import ExcelJS from 'exceljs';
import { createApp, loadConfig } from '../src/server.js';

const ADMIN_PASSWORD = 'correct-horse-battery-staple';
const FAKE_ROWS = [
  { 'First Name': 'Ada', 'Last Name': 'Lovelace', Company: 'Analytical Engines', Position: ' Analyst', 'Connected On': '28 Nov 2026', URL: 'https://www.linkedin.com/in/ada-example', 'Email Address': '' },
  { 'First Name': 'Alan', 'Last Name': 'Turing', Company: 'Bletchley', Position: 'Researcher', 'Connected On': '03 Oct 2009', URL: 'https://www.linkedin.com/in/alan-example', 'Email Address': 'alan@example.com' },
];

// Mock LinkedIn. `mode.data` controls the snapshot response.
const mode = { data: 'ready', tokenStatus: 200, revoked: false, hold: null, lastTokenRequest: null };
const ISSUED_TOKEN = 'mock-access-token-' + crypto.randomBytes(8).toString('hex');
let mock;
let mockBase;

function startMock() {
  mock = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://mock');
    const json = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'POST' && url.pathname === '/oauth/v2/accessToken') {
      let body = '';
      for await (const c of req) body += c;
      mode.lastTokenRequest = new URLSearchParams(body);
      if (mode.tokenStatus !== 200) return json(mode.tokenStatus, { error: 'invalid_request', error_description: 'authorization code not found' });
      return json(200, { access_token: ISSUED_TOKEN, expires_in: 5184000, scope: 'r_dma_portability_3rd_party' });
    }
    if (req.method === 'POST' && url.pathname === '/oauth/v2/introspectToken') {
      let body = '';
      for await (const c of req) body += c;
      const form = new URLSearchParams(body);
      if (form.get('client_secret') !== 'secret-456') return json(401, { error: 'invalid_client' });
      const known = form.get('token') === ISSUED_TOKEN;
      return json(200, { active: known && !mode.revoked, status: mode.revoked ? 'revoked' : 'active', scope: 'r_dma_portability_3rd_party', auth_type: '3L', authorized_at: 1764590400, expires_at: 1769774400 });
    }
    if (req.method === 'GET' && url.pathname === '/rest/memberAuthorizations') {
      if (req.headers.authorization !== `Bearer ${ISSUED_TOKEN}`) return json(401, { message: 'Invalid access token' });
      return json(200, { elements: [{ memberComplianceAuthorizationKey: { developerApplication: 'urn:li:developerApplication:1', member: 'urn:li:person:x' }, regulatedAt: 1764590400000, memberComplianceScopes: ['DMA'] }] });
    }
    if (req.method === 'GET' && url.pathname === '/rest/memberSnapshotData') {
      if (mode.hold) await mode.hold;
      if (mode.revoked || req.headers.authorization !== `Bearer ${ISSUED_TOKEN}`) return json(401, { message: 'Invalid access token', status: 401, serviceErrorCode: 65600, code: 'INVALID_ACCESS_TOKEN' });
      if (req.headers['linkedin-version'] !== '202312') return json(426, { code: 'NONEXISTENT_VERSION' });
      assert.equal(url.searchParams.get('domain'), 'CONNECTIONS');
      const start = Number(url.searchParams.get('start') || 0);
      if (mode.data === 'not_ready' || start > 1) return json(404, { message: 'No data found for this domain and memberId.', status: 404 });
      if (mode.data === 'malformed' && start === 1) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end('<html>gateway hiccup</html>');
      }
      // Two pages to exercise pagination.
      return json(200, { paging: { start, count: 10, links: [], total: 1 }, elements: [{ snapshotDomain: 'CONNECTIONS', snapshotData: [FAKE_ROWS[start]] }] });
    }
    json(404, { message: 'mock: unknown route' });
  });
  return new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
}

let app;
let base;
let dataDir;
const logs = [];

async function startApp() {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-test-'));
  const config = loadConfig({
    LINKEDIN_CLIENT_ID: 'client-123',
    LINKEDIN_CLIENT_SECRET: 'secret-456',
    PUBLIC_URL: 'http://127.0.0.1:1', // replaced below once the port is known
    ADMIN_PASSWORD,
    TOKEN_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
    DATA_DIR: dataDir,
    LINKEDIN_AUTH_BASE: mockBase,
    LINKEDIN_API_BASE: mockBase,
    RECIPIENT_NAME: 'Bart',
  });
  logs.length = 0;
  app = createApp(config, { log: { info: (m) => logs.push(m), error: (m) => logs.push(m) } });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${app.server.address().port}`;
  config.publicOrigin = base;
  config.redirectUri = `${base}/auth/linkedin/callback`;
}

const adminAuth = { Authorization: 'Basic ' + Buffer.from(`admin:${ADMIN_PASSWORD}`).toString('base64') };

async function startFlow(name) {
  const res = await fetch(`${base}/start`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base },
    body: new URLSearchParams({ name }),
  });
  assert.equal(res.status, 303);
  const location = new URL(res.headers.get('location'));
  const setCookie = res.headers.get('set-cookie');
  const state = /lc_state=([^;]+)/.exec(setCookie)[1];
  return { location, state, cookie: `lc_state=${state}` };
}

async function callback(params, cookie) {
  return fetch(`${base}/auth/linkedin/callback?${new URLSearchParams(params)}`, { redirect: 'manual', headers: cookie ? { Cookie: cookie } : {} });
}

async function signIn(name) {
  const { state, cookie } = await startFlow(name);
  const res = await callback({ code: 'auth-code', state }, cookie);
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/done');
  const done = /lc_done=([^;]+)/.exec(res.headers.get('set-cookie'))[1];
  const page = await fetch(`${base}/done`, { headers: { Cookie: `lc_done=${done}` } });
  const text = await page.text();
  await app.idle(); // the connections fetch runs in the background
  return text;
}

before(async () => {
  await startMock();
  mockBase = `http://127.0.0.1:${mock.address().port}`;
});

after(() => {
  mock.closeAllConnections();
  mock.close();
});

describe('linkedin-connections', () => {
  beforeEach(async () => {
    mode.data = 'ready';
    mode.tokenStatus = 200;
    await startApp();
  });

  afterEach(async () => {
    await app.idle();
    app.server.closeAllConnections();
    await new Promise((resolve) => app.server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  test('landing page has the name form and security headers', async () => {
    const res = await fetch(base);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-security-policy'), /default-src 'none'/);
    const body = await res.text();
    assert.match(body, /Share your LinkedIn connections with Bart/);
    assert.match(body, /name="name"/);
  });

  test('empty name shows an error and does not redirect', async () => {
    const res = await fetch(`${base}/start`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base }, body: 'name=%20%20' });
    assert.equal(res.status, 400);
    assert.match(await res.text(), /Enter your name/);
  });

  test('another site cannot start a sign-in', async () => {
    const res = await fetch(`${base}/start`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' },
      body: 'name=Mallory',
    });
    assert.equal(res.status, 403);
    assert.equal(res.headers.get('set-cookie'), null);
    assert.equal(res.headers.get('location'), null);
  });

  test('start redirects to LinkedIn with the 3rd party scope and a state cookie', async () => {
    const { location, state } = await startFlow('Grace Hopper');
    assert.equal(location.origin + location.pathname, `${mockBase}/oauth/v2/authorization`);
    assert.equal(location.searchParams.get('client_id'), 'client-123');
    assert.equal(location.searchParams.get('scope'), 'r_dma_portability_3rd_party');
    assert.equal(location.searchParams.get('redirect_uri'), `${base}/auth/linkedin/callback`);
    assert.equal(location.searchParams.get('state'), state);
    assert.ok(state.length >= 40);
  });

  test('callback rejects a state that does not match the cookie', async () => {
    const { state } = await startFlow('Grace Hopper');
    const res = await callback({ code: 'x', state }, 'lc_state=someone-else');
    assert.equal(res.status, 400);
    assert.match(await res.text(), /This sign-in expired/);
    assert.equal(mode.lastTokenRequest?.get('code') === 'x', false);
  });

  test('callback shows a friendly page when the member cancels', async () => {
    const { state, cookie } = await startFlow('Grace Hopper');
    const res = await callback({ error: 'user_cancelled_authorize', error_description: 'cancelled', state }, cookie);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /Nothing was shared/);
    assert.equal(app.store.list().length, 0);
  });

  test('the thanks page appears before LinkedIn finishes sending connections', async () => {
    // Hold the snapshot response until the test releases it.
    let release;
    mode.hold = new Promise((resolve) => (release = resolve));
    try {
      const { state, cookie } = await startFlow('Grace Hopper');
      const res = await callback({ code: 'auth-code', state }, cookie);
      assert.equal(res.status, 303);
      assert.equal(app.store.list()[0].status, 'waiting');
    } finally {
      release();
      mode.hold = null;
    }
    await app.idle();
    assert.equal(app.store.list()[0].status, 'ready');
  });

  test('a state can only be used once', async () => {
    const { state, cookie } = await startFlow('Grace Hopper');
    assert.equal((await callback({ code: 'auth-code', state }, cookie)).status, 303);
    assert.equal((await callback({ code: 'auth-code', state }, cookie)).status, 400);
  });

  test('full flow stores an encrypted token and all connection pages', async () => {
    const page = await signIn('Grace Hopper');
    assert.match(page, /Thanks, Grace Hopper/);
    assert.match(page, /You gave Bart access to your LinkedIn connections list/);

    assert.equal(mode.lastTokenRequest.get('client_secret'), 'secret-456');
    assert.equal(mode.lastTokenRequest.get('redirect_uri'), `${base}/auth/linkedin/callback`);

    const raw = fs.readFileSync(path.join(dataDir, 'members.json'), 'utf8');
    assert.equal(raw.includes(ISSUED_TOKEN), false, 'token must not be stored in plain text');
    const [member] = app.store.list();
    assert.equal(member.status, 'ready');
    assert.equal(member.connectionCount, 2);
    assert.equal(member.token, undefined);
    assert.equal(app.store.tokenFor(member.id), ISSUED_TOKEN);
  });

  test('member waits when LinkedIn has no data yet, and a later fetch completes it', async () => {
    mode.data = 'not_ready';
    await signIn('Grace Hopper');
    const [member] = app.store.list();
    assert.equal(member.status, 'waiting');

    mode.data = 'ready';
    await app.retryWaiting();
    const updated = app.store.get(member.id);
    assert.equal(updated.status, 'ready');
    assert.equal(updated.connectionCount, 2);
  });

  test('failed token exchange stores nothing', async () => {
    mode.tokenStatus = 400;
    const { state, cookie } = await startFlow('Grace Hopper');
    const res = await callback({ code: 'bad', state }, cookie);
    assert.equal(res.status, 502);
    assert.match(await res.text(), /LinkedIn sign-in failed/);
    assert.equal(app.store.list().length, 0);
  });

  test('admin requires the password', async () => {
    assert.equal((await fetch(`${base}/admin`)).status, 401);
    const wrong = { Authorization: 'Basic ' + Buffer.from('admin:wrong-password-here').toString('base64') };
    assert.equal((await fetch(`${base}/admin`, { headers: wrong })).status, 401);
    assert.equal((await fetch(`${base}/admin/all.xlsx`)).status, 401);
    const ok = await fetch(`${base}/admin`, { headers: adminAuth });
    assert.equal(ok.status, 200);
    assert.match(await ok.text(), /Nobody has shared their connections yet/);
  });

  test('admin lists members and serves Excel downloads', async () => {
    await signIn('Grace Hopper');
    await signIn('Katherine <Johnson>');
    const page = await (await fetch(`${base}/admin`, { headers: adminAuth })).text();
    assert.match(page, /Grace Hopper/);
    assert.match(page, /Katherine &lt;Johnson&gt;/);
    assert.equal(page.includes('<Johnson>'), false);

    const [grace] = app.store.list();
    const single = await fetch(`${base}/admin/members/${grace.id}.xlsx`, { headers: adminAuth });
    assert.equal(single.status, 200);
    assert.match(single.headers.get('content-disposition'), /Grace Hopper/);
    const wb1 = new ExcelJS.Workbook();
    await wb1.xlsx.load(Buffer.from(await single.arrayBuffer()));
    const ws1 = wb1.getWorksheet('Connections');
    assert.equal(ws1.rowCount, 3);
    assert.equal(ws1.getRow(2).getCell(4).value, 'Analyst', 'position is trimmed');
    assert.ok(ws1.getRow(2).getCell(5).value instanceof Date);
    assert.equal(ws1.getRow(2).getCell(7).value.hyperlink, 'https://www.linkedin.com/in/ada-example');

    const all = await fetch(`${base}/admin/all.xlsx`, { headers: adminAuth });
    const wb2 = new ExcelJS.Workbook();
    await wb2.xlsx.load(Buffer.from(await all.arrayBuffer()));
    const ws2 = wb2.getWorksheet('Connections');
    assert.equal(ws2.rowCount, 5);
    assert.equal(ws2.getRow(1).getCell(1).value, 'Shared by');
    assert.equal(ws2.getRow(4).getCell(1).value, 'Katherine <Johnson>');
  });

  test('admin POST actions require same-origin requests', async () => {
    await signIn('Grace Hopper');
    const [member] = app.store.list();
    const crossSite = await fetch(`${base}/admin/members/${member.id}/delete`, { method: 'POST', redirect: 'manual', headers: { ...adminAuth, Origin: 'https://evil.example' } });
    assert.equal(crossSite.status, 403);
    const noOrigin = await fetch(`${base}/admin/members/${member.id}/delete`, { method: 'POST', redirect: 'manual', headers: adminAuth });
    assert.equal(noOrigin.status, 403);
    const nullCrossSite = await fetch(`${base}/admin/members/${member.id}/delete`, {
      method: 'POST',
      redirect: 'manual',
      headers: { ...adminAuth, Origin: 'null', 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(nullCrossSite.status, 403);
    assert.equal(app.store.list().length, 1);

    // Browsers send `Origin: null` under some referrer policies; Sec-Fetch-Site still identifies same-origin posts.
    const nullSameOrigin = await fetch(`${base}/admin/members/${member.id}/fetch`, {
      method: 'POST',
      redirect: 'manual',
      headers: { ...adminAuth, Origin: 'null', 'Sec-Fetch-Site': 'same-origin' },
    });
    assert.equal(nullSameOrigin.status, 303);
  });

  test('pages use a referrer policy that keeps the Origin header on form posts', async () => {
    const res = await fetch(base);
    assert.equal(res.headers.get('referrer-policy'), 'same-origin');
  });

  test('admin can fetch again and delete a member', async () => {
    mode.data = 'not_ready';
    await signIn('Grace Hopper');
    const [member] = app.store.list();
    mode.data = 'ready';
    const fetched = await fetch(`${base}/admin/members/${member.id}/fetch`, { method: 'POST', redirect: 'manual', headers: { ...adminAuth, Origin: base } });
    assert.equal(fetched.status, 303);
    assert.match(decodeURIComponent(fetched.headers.get('location')), /Fetched 2 connections for Grace Hopper/);
    assert.ok(fs.existsSync(path.join(dataDir, 'connections', `${member.id}.json`)));

    const deleted = await fetch(`${base}/admin/members/${member.id}/delete`, { method: 'POST', redirect: 'manual', headers: { ...adminAuth, Origin: base } });
    assert.equal(deleted.status, 303);
    assert.equal(app.store.list().length, 0);
    assert.equal(fs.existsSync(path.join(dataDir, 'connections', `${member.id}.json`)), false);
  });

  test('deleting a colleague during a fetch keeps their data deleted', async () => {
    let release;
    mode.hold = new Promise((resolve) => (release = resolve));
    try {
      const { state, cookie } = await startFlow('Grace Hopper');
      assert.equal((await callback({ code: 'auth-code', state }, cookie)).status, 303);
      const [member] = app.store.list();
      const deleted = await fetch(`${base}/admin/members/${member.id}/delete`, { method: 'POST', redirect: 'manual', headers: { ...adminAuth, Origin: base } });
      assert.equal(deleted.status, 303);
      release();
      await app.idle();
      assert.equal(app.store.list().length, 0);
      assert.equal(fs.existsSync(path.join(dataDir, 'connections', `${member.id}.json`)), false);
    } finally {
      release();
      mode.hold = null;
    }
  });

  test('a malformed page keeps the previous complete list', async () => {
    await signIn('Grace Hopper');
    const [member] = app.store.list();
    assert.equal(app.store.loadConnections(member.id).length, 2);

    mode.data = 'malformed';
    const { member: updated, outcome } = await app.collect(member.id);
    assert.equal(outcome, 'error');
    assert.equal(updated.status, 'ready');
    assert.equal(updated.connectionCount, 2);
    assert.match(updated.lastError, /previous list is kept/);
    assert.equal(app.store.loadConnections(member.id).length, 2);
  });

  test('a malformed page never marks a new colleague as ready', async () => {
    mode.data = 'malformed';
    await signIn('Grace Hopper');
    const [member] = app.store.list();
    assert.equal(member.status, 'waiting');
    assert.equal(member.connectionCount, null);
    assert.equal(fs.existsSync(path.join(dataDir, 'connections', `${member.id}.json`)), false);
  });

  test('fetch again says so when LinkedIn returns no data and the old list is kept', async () => {
    await signIn('Grace Hopper');
    const [member] = app.store.list();
    mode.data = 'not_ready';
    const res = await fetch(`${base}/admin/members/${member.id}/fetch`, { method: 'POST', redirect: 'manual', headers: { ...adminAuth, Origin: base } });
    const notice = decodeURIComponent(res.headers.get('location'));
    assert.match(notice, /LinkedIn returned no data for Grace Hopper\. The previous list is kept\./);
    assert.doesNotMatch(notice, /Fetched/);
    assert.equal(app.store.loadConnections(member.id).length, 2);
  });

  test('a refused token shows LinkedIn\'s reason, logs a token check and keeps the data', async () => {
    await signIn('Grace Hopper');
    const [member] = app.store.list();
    mode.revoked = true;
    try {
      const { member: updated, outcome } = await app.collect(member.id);
      assert.equal(outcome, 'error');
      assert.equal(updated.status, 'error');
      assert.equal(updated.lastError, 'LinkedIn refused access (401): Invalid access token / INVALID_ACCESS_TOKEN / 65600');
      assert.equal(updated.connectionCount, 2);
      assert.equal(app.store.loadConnections(member.id).length, 2);
      const check = logs.find((l) => l.startsWith(`token check ${member.id}:`));
      assert.ok(check, 'token check logged');
      const info = JSON.parse(check.slice(check.indexOf(':') + 1));
      assert.deepEqual(info, { active: false, status: 'revoked', scope: 'r_dma_portability_3rd_party', authType: '3L', authorizedAt: '2025-12-01T12:00:00.000Z', expiresAt: '2026-01-30T12:00:00.000Z' });
      assert.ok(logs.includes(`consent check ${member.id}: {"registered":true,"scopes":["DMA"],"regulatedAt":"2025-12-01T12:00:00.000Z"}`));
      assert.ok(!logs.some((l) => l.includes(ISSUED_TOKEN)), 'token never logged');
      assert.ok(logs.some((l) => l === `member ${member.id} shared access (scope: r_dma_portability_3rd_party)`));
    } finally {
      mode.revoked = false;
    }
  });
});
