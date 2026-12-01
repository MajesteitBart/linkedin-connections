// LinkedIn OAuth (3-legged) and Member Snapshot API calls.
// Docs: https://learn.microsoft.com/en-us/linkedin/shared/authentication/authorization-code-flow
//       https://learn.microsoft.com/en-us/linkedin/dma/member-data-portability/shared/member-snapshot-api
// No function in this file logs anything, so tokens never reach a log.

// The Member Snapshot API only accepts this version; others fail with 426.
export const LINKEDIN_VERSION = '202312';

export class LinkedInError extends Error {
  constructor(code, status, detail) {
    super(detail ? `${code} (${status}): ${detail}` : `${code} (${status})`);
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

export function authorizationUrl({ authBase, clientId, redirectUri, scope, state }) {
  const url = new URL('/oauth/v2/authorization', authBase);
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    state,
    scope,
  }).toString();
  return url.toString();
}

export async function exchangeCode({ authBase, clientId, clientSecret, redirectUri, code }) {
  const res = await fetch(new URL('/oauth/v2/accessToken', authBase), {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
    }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || typeof body?.access_token !== 'string' || !body.access_token) {
    throw new LinkedInError('token_exchange_failed', res.status, short(body?.error_description || body?.error));
  }
  const expiresIn = Number(body.expires_in);
  return {
    accessToken: body.access_token,
    expiresAt: Number.isFinite(expiresIn) ? new Date(Date.now() + expiresIn * 1000).toISOString() : null,
    scope: typeof body.scope === 'string' ? body.scope : '',
  };
}

// Asks LinkedIn to revoke an access token. Best effort: never throws.
export async function revokeToken({ authBase, clientId, clientSecret, token }) {
  try {
    const res = await fetch(new URL('/oauth/v2/revoke', authBase), {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token, client_id: clientId, client_secret: clientSecret }),
    });
    await res.arrayBuffer().catch(() => null);
    return { ok: res.ok, status: res.status };
  } catch {
    return { ok: false, status: 0 };
  }
}

// Fetches every page of the CONNECTIONS domain.
// Returns { status: 'not_ready' } when LinkedIn has no data for the member yet.
// LinkedIn signals the last page with 404 "No data found for this domain and memberId".
export async function fetchConnections({ apiBase, accessToken, maxPages = 100 }) {
  const rows = [];
  for (let start = 0; start < maxPages; start++) {
    const url = new URL('/rest/memberSnapshotData', apiBase);
    url.search = new URLSearchParams({ q: 'criteria', domain: 'CONNECTIONS', start: String(start) }).toString();
    const res = await fetch(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(60_000),
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Linkedin-Version': LINKEDIN_VERSION,
        'X-Restli-Protocol-Version': '2.0.0',
      },
    });
    const body = await res.json().catch(() => null);
    if (res.status === 404 && /no data found/i.test(body?.message ?? '')) {
      return start === 0 ? { status: 'not_ready', rows } : { status: 'ok', rows };
    }
    if (!res.ok) {
      const detail = [body?.message, body?.code, body?.serviceErrorCode].filter((v) => v != null && v !== '').join(' / ');
      throw new LinkedInError('snapshot_failed', res.status, short(detail));
    }
    // Only the 404 above ends the list. Anything else unexpected is an error, so a
    // partial list is never presented as complete.
    const element = Array.isArray(body?.elements) ? body.elements[0] : undefined;
    if (!element || !Array.isArray(element.snapshotData)) {
      throw new LinkedInError('malformed_response', res.status, `page ${start}`);
    }
    if (element.snapshotDomain !== 'CONNECTIONS') {
      throw new LinkedInError('unexpected_domain', res.status, String(element.snapshotDomain));
    }
    rows.push(...element.snapshotData);
  }
  throw new LinkedInError('too_many_pages', 0);
}

function short(value) {
  return typeof value === 'string' ? value.slice(0, 200) : undefined;
}
