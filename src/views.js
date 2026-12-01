// HTML pages. Every dynamic value goes through esc().

export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function layout(title, body, { script } = {}) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${esc(title)}</title>
<link rel="stylesheet" href="/style.css">
${script ? `<script src="${script}" defer></script>` : ''}
</head>
<body>
${body}
</body>
</html>`;
}

function card(inner) {
  return `<main class="card">${inner}</main>`;
}

export function landingPage({ recipient, error, name = '' }) {
  return layout(
    `Share your LinkedIn connections with ${recipient}`,
    card(`
<h1>Share your LinkedIn connections with ${esc(recipient)}</h1>
<p class="lead">Sign in with LinkedIn to give ${esc(recipient)} a copy of your connections list.</p>

<h2>What ${esc(recipient)} receives</h2>
<p>For each of your connections: their name, company, position, the date you connected and a link to their profile. Their email address is included only when that connection allows LinkedIn to export it.</p>

<h2>Good to know</h2>
<ul>
	<li>LinkedIn's consent screen asks for access to your LinkedIn data in general, because LinkedIn has no permission for connections alone. This page only downloads your connections list.</li>
	<li>LinkedIn offers this only to members in the European Economic Area.</li>
	<li>You can withdraw access in your LinkedIn data privacy settings at any time, and ask ${esc(recipient)} to delete the copy.</li>
</ul>

<form method="post" action="/start" class="start">
	<label for="name">Your name</label>
	<p class="hint" id="name-hint">So ${esc(recipient)} knows whose list this is.</p>
	${error ? `<p class="error" id="name-error" role="alert">${esc(error)}</p>` : ''}
	<input id="name" name="name" type="text" autocomplete="name" maxlength="100" required value="${esc(name)}"
		aria-describedby="name-hint${error ? ' name-error' : ''}"${error ? ' aria-invalid="true"' : ''}>
	<button type="submit">Continue with LinkedIn</button>
</form>
`),
  );
}

export function donePage({ recipient, name }) {
  const greeting = name ? `Thanks, ${esc(name)}` : 'Thanks';
  return layout(
    greeting,
    card(`<h1>${greeting}</h1>
<p class="lead">You gave ${esc(recipient)} access to your LinkedIn connections list. There is nothing else you need to do.</p>
<p class="muted">You can close this page.</p>`),
  );
}

export function messagePage({ title, message, retry = true }) {
  return layout(
    title,
    card(`<h1>${esc(title)}</h1><p class="lead">${esc(message)}</p>${retry ? '<p><a class="button" href="/">Start again</a></p>' : ''}`),
  );
}

const STATUS_LABELS = { ready: 'Ready', waiting: 'Waiting for LinkedIn', error: 'Needs new sign-in' };

function fmtDate(iso) {
  return iso ? new Date(iso).toISOString().slice(0, 10) : '';
}

function fmtDateTime(iso) {
  return iso ? new Date(iso).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : '';
}

export function adminPage({ startUrl, members, notice }) {
  const ready = members.filter((m) => m.connectionCount != null);
  const rows = members
    .map(
      (m) => `
<tr>
	<td data-label="Name">${esc(m.name)}</td>
	<td data-label="Shared on" class="nowrap">${esc(fmtDate(m.sharedAt))}</td>
	<td data-label="Status"><span class="status status-${esc(m.status)}">${esc(STATUS_LABELS[m.status] ?? m.status)}</span>${
        m.lastError ? `<br><span class="muted small">${esc(m.lastError)}</span>` : ''
      }</td>
	<td data-label="Connections" class="num">${m.connectionCount == null ? '<span class="muted">Not yet</span>' : esc(m.connectionCount.toLocaleString('en-US'))}</td>
	<td data-label="Last checked" class="nowrap">${esc(fmtDateTime(m.lastCheckedAt))}</td>
	<td data-label="Token expires" class="nowrap">${esc(fmtDate(m.tokenExpiresAt))}</td>
	<td><div class="actions">
		${m.connectionCount != null ? `<a class="button secondary small" href="/admin/members/${esc(m.id)}.xlsx">Download</a>` : ''}
		<form method="post" action="/admin/members/${esc(m.id)}/fetch" data-busy-label="Fetching…"><button class="secondary small" type="submit">Fetch again</button></form>
		<form method="post" action="/admin/members/${esc(m.id)}/delete" data-confirm="Delete ${esc(m.name)}'s token and connections? This cannot be undone."><button class="danger small" type="submit">Delete</button></form>
	</div></td>
</tr>`,
    )
    .join('');

  const total = ready.reduce((sum, m) => sum + m.connectionCount, 0);
  return layout(
    'Shared connections',
    `<main class="wide">
<header class="admin-header">
	<div>
		<h1>Shared connections</h1>
		<p class="muted">${members.length === 1 ? '1 colleague has' : `${members.length} colleagues have`} signed in. ${ready.length} ${
      ready.length === 1 ? 'list is' : 'lists are'
    } ready, with ${total.toLocaleString('en-US')} connections in total.</p>
	</div>
	${ready.length ? '<a class="button" href="/admin/all.xlsx">Download all</a>' : ''}
</header>
${notice ? `<p class="notice" role="status">${esc(notice)}</p>` : ''}
${
  members.length
    ? `<table>
<thead><tr><th>Name</th><th>Shared on</th><th>Status</th><th class="num">Connections</th><th>Last checked</th><th>Token expires</th><th><span class="visually-hidden">Actions</span></th></tr></thead>
<tbody>${rows}</tbody>
</table>`
    : `<p class="empty">Nobody has shared their connections yet.</p>`
}
<p class="share-link">Send colleagues this link: <a href="${esc(startUrl)}">${esc(startUrl)}</a></p>
<p class="muted small">Lists that are waiting for LinkedIn are checked again automatically.</p>
</main>`,
    { script: '/admin.js' },
  );
}

export const ADMIN_JS = `document.addEventListener('submit', (event) => {
  const form = event.target;
  const message = form.getAttribute('data-confirm');
  if (message && !window.confirm(message)) {
    event.preventDefault();
    return;
  }
  const busyLabel = form.getAttribute('data-busy-label');
  const button = form.querySelector('button');
  if (busyLabel && button) {
    button.disabled = true;
    button.textContent = busyLabel;
  }
});
`;

export const STYLE_CSS = `:root {
  --bg: #f6f6f4;
  --surface: #ffffff;
  --text: #1c1c1a;
  --muted: #5f5f5a;
  --border: #dcdcd6;
  --primary: #0a66c2;
  --primary-hover: #004182;
  --primary-text: #ffffff;
  --danger: #b3261e;
  --error-bg: #fdecea;
  --notice-bg: #e8f1fb;
  --ready: #1e7a3c;
  --waiting: #8a5a00;
  color-scheme: light;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #161615;
    --surface: #20201f;
    --text: #ececea;
    --muted: #a3a39d;
    --border: #3a3a37;
    --primary: #70b5f9;
    --primary-hover: #9ccbfb;
    --primary-text: #0b1b2b;
    --danger: #f2b8b5;
    --error-bg: #3b1d1b;
    --notice-bg: #1b2a3a;
    --ready: #7fd49a;
    --waiting: #f0c36a;
    color-scheme: dark;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 48px 16px;
  background: var(--bg);
  color: var(--text);
  font: 16px/1.55 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}
.card, .wide {
  margin: 0 auto;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 32px;
}
.card { max-width: 560px; }
.wide { max-width: 1100px; }
h1 { font-size: 1.6rem; line-height: 1.25; margin: 0 0 12px; }
h2 { font-size: 1rem; margin: 28px 0 6px; }
p, ul { margin: 0 0 12px; }
ul { padding-left: 20px; }
li { margin-bottom: 6px; }
.lead { font-size: 1.05rem; }
.muted { color: var(--muted); }
.small { font-size: 0.875rem; }
a { color: var(--primary); }
.start { margin-top: 28px; padding-top: 24px; border-top: 1px solid var(--border); }
label { display: block; font-weight: 600; }
.hint { color: var(--muted); font-size: 0.9rem; margin: 2px 0 8px; }
input[type="text"] {
  display: block;
  width: 100%;
  min-height: 44px;
  padding: 10px 12px;
  font: inherit;
  color: var(--text);
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
}
input[type="text"]:focus-visible { outline: 3px solid var(--primary); outline-offset: 1px; border-color: var(--primary); }
input[aria-invalid="true"] { border-color: var(--danger); }
.error { color: var(--danger); background: var(--error-bg); padding: 8px 12px; border-radius: 8px; font-size: 0.9rem; }
.notice { background: var(--notice-bg); padding: 10px 14px; border-radius: 8px; }
button, .button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 44px;
  margin-top: 16px;
  padding: 10px 20px;
  font: inherit;
  font-weight: 600;
  color: var(--primary-text);
  background: var(--primary);
  border: 1px solid var(--primary);
  border-radius: 999px;
  text-decoration: none;
  cursor: pointer;
}
.start button { width: 100%; }
button:hover, .button:hover { background: var(--primary-hover); border-color: var(--primary-hover); }
button:focus-visible, .button:focus-visible, a:focus-visible { outline: 3px solid var(--primary); outline-offset: 2px; }
button.secondary, .button.secondary { color: var(--primary); background: transparent; }
button.secondary:hover, .button.secondary:hover { color: var(--primary-text); background: var(--primary-hover); }
button:disabled { opacity: 0.7; cursor: progress; }
button.danger { color: var(--danger); background: transparent; border-color: var(--danger); }
button.danger:hover { color: var(--surface); background: var(--danger); }
.small.button, button.small { min-height: 36px; margin-top: 0; padding: 6px 14px; font-size: 0.875rem; white-space: nowrap; }
.admin-header { display: flex; flex-wrap: wrap; gap: 16px; align-items: flex-start; justify-content: space-between; margin-bottom: 16px; }
.admin-header .button { margin-top: 0; }
table { width: 100%; border-collapse: collapse; margin: 8px 0 20px; }
th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid var(--border); vertical-align: top; }
th { font-size: 0.85rem; color: var(--muted); font-weight: 600; }
.num { text-align: right; font-variant-numeric: tabular-nums; }
.nowrap { white-space: nowrap; }
.actions { display: flex; flex-wrap: nowrap; gap: 8px; justify-content: flex-end; }
.share-link { overflow-wrap: anywhere; }
.actions form { margin: 0; }
.status { font-weight: 600; }
.status-ready { color: var(--ready); }
.status-waiting { color: var(--waiting); }
.status-error { color: var(--danger); }
.empty { padding: 24px 0; color: var(--muted); }
.visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
@media (max-width: 760px) {
  body { padding: 16px; }
  .card, .wide { padding: 20px; }
  thead { display: none; }
  table, tbody, tr, td { display: block; width: 100%; }
  tr { border-bottom: 1px solid var(--border); padding: 8px 0; }
  td { border: 0; padding: 4px 0; }
  td[data-label]::before { content: attr(data-label) ": "; color: var(--muted); font-size: 0.85rem; }
  .num { text-align: left; }
  .actions { flex-wrap: wrap; justify-content: flex-start; padding-top: 8px; }
  .small.button, button.small { min-height: 44px; padding: 8px 16px; }
}
`;
