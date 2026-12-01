// HTML pages, the stylesheet and the browser script. Every dynamic value in HTML goes through esc().

export const PERMITTED_SERVICES_URL = 'https://www.linkedin.com/mypreferences/d/data-sharing-for-permitted-services';

export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function footer({ repoUrl, commitSha }) {
  const commit = commitSha
    ? `<a href="${esc(`${repoUrl}/commit/${commitSha}`)}">Commit ${esc(commitSha.slice(0, 7))}</a>`
    : '';
  return `<footer class="site-footer">
	<a href="${esc(repoUrl)}">Open-source on GitHub</a>
	${commit}
</footer>`;
}

function layout(title, main, { repoUrl, commitSha, script = false }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="robots" content="noindex, nofollow">
<title>${esc(title)}</title>
<link rel="stylesheet" href="/style.css">
${script ? '<script src="/app.js" defer></script>' : ''}
</head>
<body>
${main}
${footer({ repoUrl, commitSha })}
</body>
</html>`;
}

const permittedServicesLink = (label, { newTab = false } = {}) =>
  `<a href="${PERMITTED_SERVICES_URL}"${newTab ? ' target="_blank" rel="noopener noreferrer"' : ''}>${label}</a>`;

// Fixed texts for the one-shot lc_notice cookie set by sign-out or session expiry.
const NOTICES = {
  revoked: 'You are signed out. Your session cookie is cleared and LinkedIn revoked the access token.',
  signed_out: `You are signed out and your session cookie is cleared. To also withdraw LinkedIn's permission, remove this app in ${permittedServicesLink("LinkedIn's Permitted Services settings")}.`,
  expired: 'Your session has ended. Continue with LinkedIn to sign in again. If you approved this app before, it takes one click.',
};

export function landingPage({ notice = null, repoUrl, commitSha }) {
  const noticeHtml = NOTICES[notice] ? `<p class="notice" role="status">${NOTICES[notice]}</p>` : '';
  return layout(
    'Export your LinkedIn connections',
    `<main class="card">
${noticeHtml}
<h1>Export your LinkedIn connections</h1>
<p class="lead">Sign in with LinkedIn and download your connections as an Excel file. Your data passes through this app without being stored.</p>

<form method="post" action="/start" class="start" data-busy-label="Redirecting to LinkedIn...">
	<button type="submit" class="button primary">Continue with LinkedIn</button>
</form>

<h2>How your data is handled</h2>
<ul class="facts">
	<li>Your LinkedIn access token is kept only in an encrypted browser-session cookie. Click Sign out and wait for the confirmation to clear it right away. Some browsers with session restore keep session cookies when reopened, and every app restart ends all sessions.</li>
	<li>This app has no database, no file storage and no admin panel. Your connections are fetched into memory when you ask for them and sent straight to you.</li>
	<li>LinkedIn's consent screen asks for broad access to your data, because its Digital Markets Act permission has no option for connections alone. This app only requests your connections.</li>
	<li>LinkedIn offers this only to members in the European Economic Area.</li>
	<li>You can remove this app at any time in ${permittedServicesLink("LinkedIn's Permitted Services settings")}.</li>
	<li>The code is open source, so you can <a href="${esc(repoUrl)}">check all of this on GitHub</a>.</li>
</ul>
</main>`,
    { repoUrl, commitSha, script: true },
  );
}

export function connectionsPage({ repoUrl, commitSha }) {
  return layout(
    'Your LinkedIn connections',
    `<main class="card">
<header class="page-header">
	<h1>Your LinkedIn connections</h1>
	<form method="post" action="/sign-out" data-busy-label="Signing out...">
		<button type="submit" class="button secondary">Sign out</button>
	</form>
</header>

<section id="status" class="status" aria-live="polite">
	<p class="state-line js-only"><span class="pulse" aria-hidden="true"></span>Checking LinkedIn for your connections...</p>
	<noscript><p>This page needs JavaScript to check LinkedIn. You can still <a href="/connections.xlsx">download the Excel file directly</a>.</p></noscript>
</section>

<div class="aftercare">
	<p><span data-active-only>Done exporting? Click Sign out above to clear your session cookie, or remove this app in </span><span data-ended-only hidden>You can check or remove this app in </span>${permittedServicesLink("LinkedIn's Permitted Services settings", { newTab: true })}.</p>
</div>
</main>`,
    { repoUrl, commitSha, script: true },
  );
}

// action: { href, label } for one primary link, or null for none.
export function messagePage({ title, message, action = { href: '/', label: 'Start again' }, repoUrl, commitSha }) {
  const actionHtml = action ? `<p class="actions"><a class="button primary" href="${esc(action.href)}">${esc(action.label)}</a></p>` : '';
  return layout(title, `<main class="card">
<h1>${esc(title)}</h1>
<p class="lead">${esc(message)}</p>
${actionHtml}
</main>`, { repoUrl, commitSha });
}

// Runs in the browser. Served as /app.js; kept as a real function so it is syntax checked.
function browserApp() {
  'use strict';

  // Shows content that only makes sense with scripts on, such as the loading line.
  document.documentElement.classList.add('js');

  // Submit buttons show a busy label and cannot be pressed twice.
  for (const form of document.querySelectorAll('form[data-busy-label]')) {
    const button = form.querySelector('button[type="submit"]');
    if (!button) continue;
    const label = button.textContent;
    form.addEventListener('submit', () => {
      button.disabled = true;
      button.textContent = form.dataset.busyLabel;
    });
    // The back button can restore this page from the browser cache with the busy label still on.
    window.addEventListener('pageshow', (event) => {
      if (!event.persisted) return;
      button.disabled = false;
      button.textContent = label;
    });
  }

  const region = document.getElementById('status');
  if (!region) return;

  const POLL_MS = 20000;
  let timer = 0;
  let checking = false;
  let checkWhenVisible = false;
  let waitingForSnapshot = false;
  let view = 'loading';

  function scheduleCheck() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (document.hidden) checkWhenVisible = true;
      else check();
    }, POLL_MS);
  }

  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value == null || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? '' : String(value));
    }
    for (const child of children) if (child != null && child !== false) node.append(child);
    return node;
  }

  const show = (name, ...nodes) => {
    view = name;
    region.replaceChildren(...nodes);
  };

  const timeText = (date) => date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

  // aria-live="off" keeps screen readers from announcing the clock every 20 seconds.
  const lastChecked = (date) =>
    el('p', { class: 'muted small checked', 'aria-live': 'off' }, 'Last checked at ', el('time', { datetime: date.toISOString(), text: timeText(date) }), '.');

  const checkButton = (label, primary = false) =>
    el('button', { type: 'button', class: `button ${primary ? 'primary' : 'secondary'}`, 'data-check': label, onclick: () => check(), text: label });

  function setChecking(on) {
    for (const button of region.querySelectorAll('button[data-check]')) {
      button.disabled = on;
      button.textContent = on ? 'Checking...' : button.dataset.check;
    }
  }

  async function check() {
    if (checking) return;
    checking = true;
    checkWhenVisible = false;
    clearTimeout(timer);
    setChecking(true);
    let body = null;
    try {
      const res = await fetch('/api/connections', { headers: { Accept: 'application/json' }, cache: 'no-store' });
      body = await res.json().catch(() => null);
    } catch {
      body = null;
    }
    checking = false;
    const now = new Date();
    const status = body && body.status;
    if (status === 'unauthenticated') {
      window.location.assign('/');
    } else if (status === 'ready') {
      waitingForSnapshot = false;
      renderReady(body, now);
    } else if (status === 'not_ready') {
      waitingForSnapshot = true;
      renderWaiting(now);
      scheduleCheck();
    } else if (status === 'unauthorized') {
      waitingForSnapshot = false;
      renderUnauthorized(body.message);
    } else {
      const msg = body && body.message ? body.message : 'Could not reach this app. Check your internet connection and try again.';
      renderError(msg, now, waitingForSnapshot);
      if (waitingForSnapshot) scheduleCheck();
    }
  }

  // Polling pauses while the tab is hidden and resumes when it is visible again.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && checkWhenVisible) check();
  });

  function renderWaiting(now) {
    const time = region.querySelector('.checked time');
    if (view === 'waiting' && time) {
      time.dateTime = now.toISOString();
      time.textContent = timeText(now);
      setChecking(false);
      return;
    }
    show(
      'waiting',
      el('p', { class: 'state-line' }, el('span', { class: 'pulse', 'aria-hidden': 'true' }), 'Waiting for LinkedIn'),
      el('p', { text: 'LinkedIn is preparing a copy of your data. The first time, this usually takes a few minutes. This page checks again every 20 seconds.' }),
      el('p', { text: 'You can also close your browser and come back later. Signing in again takes one click.' }),
      el('div', { class: 'actions' }, checkButton('Check now')),
      lastChecked(now),
    );
  }

  function renderReady(body, now) {
    const count = Number(body.count) || 0;
    const rows = Array.isArray(body.preview) ? body.preview : [];
    if (count === 0) {
      show(
        'empty',
        el('p', { class: 'count', text: 'No connections found' }),
        el('p', { text: 'LinkedIn returned an empty connections list for your account. If that looks wrong, refresh in a few minutes.' }),
        el('div', { class: 'actions' }, checkButton('Refresh')),
        lastChecked(now),
      );
      return;
    }
    const download = el('a', { class: 'button primary', href: '/connections.xlsx', onclick: downloadExcel, text: 'Download Excel (.xlsx)' });
    const columns = [
      ['firstName', 'First name'],
      ['lastName', 'Last name'],
      ['company', 'Company'],
      ['position', 'Position'],
      ['connectedOn', 'Connected on'],
    ];
    const table = el(
      'table',
      { class: 'preview' },
      el('thead', null, el('tr', null, ...columns.map(([, label]) => el('th', { scope: 'col', text: label })))),
      el('tbody', null, ...rows.map((row) => el('tr', null, ...columns.map(([key, label]) => el('td', { 'data-label': label, class: key === 'connectedOn' ? 'date' : null, text: String(row[key] ?? '') }))))),
    );
    const more = count > rows.length ? `Showing the first ${rows.length} of ${count.toLocaleString('en-US')}.` : 'Showing all of them.';
    show(
      'ready',
      el('p', { class: 'count', text: `${count.toLocaleString('en-US')} ${count === 1 ? 'connection' : 'connections'} ready` }),
      el('div', { class: 'actions' }, download, checkButton('Refresh')),
      el('p', { id: 'download-error', class: 'error-box', hidden: true }),
      el(
        'div',
        { class: 'preview-block', 'aria-live': 'off' },
        el('h2', { text: 'Preview' }),
        el('p', { class: 'muted small', text: `${more} The Excel file also has email addresses and profile links where LinkedIn includes them.` }),
        table,
      ),
      lastChecked(now),
    );
  }

  function renderError(message, now, autoRetry = false) {
    const retryNote = autoRetry ? el('p', { class: 'muted small', text: 'Checking again automatically every 20 seconds.' }) : null;
    show(
      'error',
      el('div', { class: 'error-box' }, el('p', { class: 'error-title', text: 'Could not load your connections' }), el('p', { text: message })),
      el('div', { class: 'actions' }, checkButton('Try again', true)),
      retryNote,
      lastChecked(now),
    );
  }

  function renderUnauthorized(message) {
    clearTimeout(timer);
    const signOutForm = document.querySelector('.page-header form');
    if (signOutForm) signOutForm.hidden = true;
    for (const node of document.querySelectorAll('[data-active-only]')) node.hidden = true;
    for (const node of document.querySelectorAll('[data-ended-only]')) node.hidden = false;
    show(
      'unauthorized',
      el(
        'div',
        { class: 'error-box' },
        el('p', { class: 'error-title', text: 'Your session has ended' }),
        el('p', { text: message || 'LinkedIn refused access to your connections. Sign in again.' }),
      ),
      el('div', { class: 'actions' }, el('a', { class: 'button primary', href: '/', text: 'Sign in again' })),
    );
  }

  // Downloads through fetch so a failure shows inline instead of on a separate page.
  async function downloadExcel(event) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    const link = event.currentTarget;
    if (link.getAttribute('aria-disabled') === 'true') return;
    const error = document.getElementById('download-error');
    error.hidden = true;
    error.textContent = '';
    const label = link.textContent;
    link.setAttribute('aria-disabled', 'true');
    link.textContent = 'Preparing Excel...';
    try {
      let res = null;
      try {
        res = await fetch(link.href, { cache: 'no-store' });
      } catch {
        throw new Error('The download failed. Check your internet connection and try again.');
      }
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        if (body && body.status === 'unauthenticated') {
          window.location.assign('/');
          return;
        }
        if (body && body.status === 'unauthorized') {
          renderUnauthorized(body.message);
          return;
        }
        throw new Error(body && body.message ? body.message : 'The download failed. Try again in a moment.');
      }
      const blob = await res.blob();
      const match = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') || '');
      const url = URL.createObjectURL(blob);
      const save = el('a', { href: url, download: match ? match[1] : 'LinkedIn connections.xlsx', hidden: true });
      document.body.append(save);
      save.click();
      save.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
    } finally {
      link.removeAttribute('aria-disabled');
      link.textContent = label;
    }
  }

  check();
}

export const APP_JS = `(${browserApp.toString()})();\n`;

export const STYLE_CSS = `:root {
  --bg: #f5f5f2;
  --surface: #ffffff;
  --text: #1b1b19;
  --muted: #5c5c57;
  --border: #dddcd6;
  --link: #0a66c2;
  --primary: #0a66c2;
  --primary-hover: #004182;
  --on-primary: #ffffff;
  --secondary-bg: #e8f1fb;
  --secondary-hover: #d3e5f8;
  --secondary-text: #0a56a3;
  --danger: #b3261e;
  --error-bg: #fdecea;
  --notice-bg: #e8f1fb;
  --focus: #0a66c2;
  color-scheme: light;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #141413;
    --surface: #1e1e1c;
    --text: #ecebe6;
    --muted: #a8a79f;
    --border: #3a3936;
    --link: #78b8f8;
    --primary: #78b8f8;
    --primary-hover: #a3cefb;
    --on-primary: #0a1a2b;
    --secondary-bg: #1f3247;
    --secondary-hover: #29425d;
    --secondary-text: #a9d0fa;
    --danger: #f4aca6;
    --error-bg: #3a1f1d;
    --notice-bg: #1d2e40;
    --focus: #78b8f8;
    color-scheme: dark;
  }
}
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; text-size-adjust: 100%; }
body {
  margin: 0;
  padding: 56px 16px 32px;
  background: var(--bg);
  color: var(--text);
  font: 16px/1.55 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}
.card {
  max-width: 640px;
  margin: 0 auto;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 14px;
  padding: 36px 40px;
}
h1 { font-size: 1.75rem; line-height: 1.2; letter-spacing: -0.01em; margin: 0 0 12px; }
h2 { font-size: 1rem; line-height: 1.3; margin: 32px 0 8px; }
p, ul { margin: 0 0 12px; }
ul { padding-left: 20px; }
li { margin-bottom: 8px; }
li:last-child { margin-bottom: 0; }
a { color: var(--link); text-underline-offset: 2px; }
:focus-visible { outline: 3px solid var(--focus); outline-offset: 2px; }
.lead { font-size: 1.0625rem; }
.muted { color: var(--muted); }
.small { font-size: 0.875rem; }
.notice { background: var(--notice-bg); border-radius: 10px; padding: 12px 16px; margin-bottom: 24px; }
.button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 44px;
  padding: 10px 22px;
  font: inherit;
  font-weight: 600;
  line-height: 1.2;
  text-align: center;
  text-decoration: none;
  border: 0;
  border-radius: 999px;
  cursor: pointer;
  transition: background-color 120ms ease;
}
.button.primary { background: var(--primary); color: var(--on-primary); }
.button.primary:hover { background: var(--primary-hover); }
.button.secondary { background: var(--secondary-bg); color: var(--secondary-text); }
.button.secondary:hover { background: var(--secondary-hover); }
.button:disabled, .button[aria-disabled="true"] { opacity: 0.7; cursor: progress; }
.start { margin: 24px 0 8px; }
.start .button { min-width: 260px; }
.page-header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px 16px; margin-bottom: 24px; }
.page-header h1 { margin: 0; }
.page-header form { margin: 0; }
.status { min-height: 96px; }
html:not(.js) .js-only { display: none; }
.state-line { display: flex; align-items: center; gap: 10px; font-weight: 600; font-size: 1.0625rem; }
.pulse { flex: none; width: 10px; height: 10px; border-radius: 50%; background: var(--primary); animation: pulse 1.6s ease-in-out infinite; }
@keyframes pulse { 0%, 100% { opacity: 0.35; transform: scale(0.8); } 50% { opacity: 1; transform: scale(1); } }
.count { font-size: 1.375rem; font-weight: 650; line-height: 1.3; margin-bottom: 4px; }
.actions { display: flex; flex-wrap: wrap; gap: 12px; margin: 16px 0; }
.error-box { background: var(--error-bg); border-radius: 10px; padding: 14px 16px; margin-bottom: 4px; }
.error-box p:last-child { margin-bottom: 0; }
.error-title { color: var(--danger); font-weight: 650; margin-bottom: 4px; }
.error-box[hidden] { display: none; }
.preview-block h2 { margin-top: 24px; }
table.preview { width: 100%; border-collapse: collapse; font-size: 0.9rem; margin-bottom: 12px; }
.preview th, .preview td { text-align: left; vertical-align: top; padding: 8px 12px 8px 0; border-bottom: 1px solid var(--border); overflow-wrap: break-word; }
.preview th { color: var(--muted); font-size: 0.8rem; font-weight: 600; }
.preview td.date { white-space: nowrap; font-variant-numeric: tabular-nums; }
.checked { margin: 0; }
.aftercare { margin-top: 28px; padding-top: 20px; border-top: 1px solid var(--border); color: var(--muted); font-size: 0.9rem; }
.aftercare p { margin: 0; }
.site-footer { max-width: 640px; margin: 20px auto 0; display: flex; flex-wrap: wrap; justify-content: center; gap: 4px 24px; font-size: 0.875rem; }
.site-footer a { color: var(--muted); }
@media (prefers-reduced-motion: reduce) {
  .pulse { animation: none; opacity: 0.8; }
  .button { transition: none; }
}
@media (max-width: 600px) {
  body { padding: 16px; }
  .card { padding: 24px 20px; border-radius: 12px; }
  h1 { font-size: 1.5rem; }
  .start .button, .actions .button { width: 100%; min-width: 0; }
  table.preview { font-size: 1rem; }
  .preview thead { display: none; }
  table.preview, .preview tbody, .preview tr, .preview td { display: block; width: 100%; }
  .preview tr { padding: 10px 0; border-bottom: 1px solid var(--border); }
  .preview td { display: grid; grid-template-columns: 7rem minmax(0, 1fr); gap: 8px; padding: 2px 0; border: 0; overflow-wrap: anywhere; }
  .preview td::before { content: attr(data-label); color: var(--muted); font-size: 0.8rem; padding-top: 2px; }
  .preview td:empty { display: none; }
  .preview td.date { white-space: normal; }
  .site-footer a { display: inline-flex; align-items: center; min-height: 44px; }
}
`;
