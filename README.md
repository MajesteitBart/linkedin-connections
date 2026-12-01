# LinkedIn connections exporter

A small web app that lets you download your own LinkedIn connections as an Excel file. You sign in with LinkedIn, the app asks LinkedIn's Member Data Portability API for the `CONNECTIONS` domain, and you download the result. The server stores nothing.

## How it works

1. You click "Continue with LinkedIn" and approve the app on LinkedIn's consent screen.
2. The server exchanges LinkedIn's code for an access token and puts it in an encrypted cookie in your browser. Then it sends you to `/connections`.
3. The connections page asks LinkedIn for your connections. The first time, LinkedIn needs a few minutes to prepare a snapshot, so the page checks again every 20 seconds.
4. When the list is ready, you see the count and a preview of the first 8 rows. "Download Excel (.xlsx)" fetches the list from LinkedIn again and builds the file in memory.
5. "Sign out" asks LinkedIn to revoke the access token and deletes the cookie.

LinkedIn remembers your consent, so signing in again later takes one click. To withdraw it, remove the app in LinkedIn's [Permitted Services settings](https://www.linkedin.com/mypreferences/d/data-sharing-for-permitted-services).

## Privacy and security model

### Why there is a server at all

LinkedIn's token endpoint needs the app's client secret, which cannot live in a browser. LinkedIn's API also sends no CORS headers, so a web page cannot call it directly. The server is a thin, stateless proxy between your browser and LinkedIn.

### Nothing is stored

There is no database, no file storage, no volume and no admin panel. Your connections are fetched into memory for each request and sent straight to your browser. Nothing in `src/` imports the file system, and the tests run the real server under Node's permission model with file writes denied.

### The token lives in your browser

The cookie `lc_session` holds the access token and its expiry, encrypted with AES-256-GCM. The cookie is `HttpOnly`, `SameSite=Lax` and `Secure` on https. It has no expiry date, so browsers treat it as a session cookie. Because some browsers with session restore keep session cookies when reopened, click "Sign out" and wait for the signed-out confirmation before closing the browser.

### The keys live in RAM

The server generates random 256-bit AES-256-GCM keys every time it starts (separate keys for session, OAuth state and one-shot notice cookies) and never writes them anywhere. A restart or redeploy makes every existing cookie unreadable, which signs everyone out.

### Other protections

- The OAuth `state` is random and encrypted inside a 30-minute per-attempt `HttpOnly` cookie (`lc_state_<id>`) with its own per-process key, then verified in constant time on callback. A stale or slow callback only clears its own cookie and never disrupts a newer sign-in. The server holds no per-user state in memory either.
- `POST /start` and `POST /sign-out` only accept requests from the app's own pages, checked through the `Origin` and `Sec-Fetch-Site` headers.
- Every response has a strict Content Security Policy with no inline scripts or styles, plus `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff` and `Referrer-Policy: same-origin`.
- Logs contain only fixed app error codes, numeric HTTP statuses and the granted scope on completed sign-ins. Provider error bodies, tokens, names and connection data are never logged.

### What you still trust

Whoever runs the server handles your token in memory during each request and could change the code to keep it. The footer links to the source code and, when the build provides it, the commit it was built from. That shows what the operator says is running. If that is not enough, run the app yourself.

## LinkedIn requirements

The LinkedIn app needs one of two products. Set `LINKEDIN_SCOPE` to match.

| Product | `LINKEDIN_SCOPE` | Who can sign in |
|---|---|---|
| [Member Data Portability API (3rd Party)](https://learn.microsoft.com/en-us/linkedin/dma/member-data-portability/member-data-portability-3rd-party/) | `r_dma_portability_3rd_party` (default) | Any member in the EEA. LinkedIn grants the product after you verify the app's company page and your business (business email, legal name, address, website and privacy policy). |
| [Member Data Portability API (Member)](https://learn.microsoft.com/en-us/linkedin/dma/member-data-portability/member-data-portability-member/) | `r_dma_portability_self_serve` | Only the app's sole admin, for their own data. Self-serve, without verification. |

Do not add other admins or owners to a self-serve app. On 2026-12-01, adding two colleagues as owners made LinkedIn refuse every Snapshot and Changelog call for the app with `401 You are not authorized to call this API`, including tokens from LinkedIn's own Token Generator. Access came back within minutes of removing them.

- Add `<PUBLIC_URL>/auth/linkedin/callback` as a redirect URL on the app's Auth tab.
- Only members in the European Economic Area can give consent.
- LinkedIn's consent screen asks for access to all of a member's data, because the Digital Markets Act permission has no narrower option. This app only requests the `CONNECTIONS` domain.
- The Member Snapshot API only accepts `Linkedin-Version: 202312`.

## Configuration

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `LINKEDIN_CLIENT_ID` | yes | | Client ID of the LinkedIn app. |
| `LINKEDIN_CLIENT_SECRET` | yes | | Client secret of the LinkedIn app. |
| `PUBLIC_URL` | yes | | Public address of the app. Cookies get `Secure` when it starts with `https:`. |
| `LINKEDIN_SCOPE` | no | `r_dma_portability_3rd_party` | See the table above. |
| `HOST` | no | `127.0.0.1` (`0.0.0.0` in Docker) | Address to listen on. |
| `PORT` | no | `8787` | Port to listen on. |
| `REPO_URL` | no | this repository | Source link in the footer. Must be an http or https URL. |
| `SOURCE_COMMIT` or `COMMIT_SHA` | no | | Commit shown in the footer. Ignored unless it is 7 to 40 hex characters. |
| `LINKEDIN_AUTH_BASE`, `LINKEDIN_API_BASE` | no | LinkedIn | Only for tests against a mock LinkedIn. |

The app ignores any other variables, so leftovers from an older deploy do no harm.

## Run locally

```powershell
npm install
Copy-Item .env.example .env   # fill in the values
node --env-file=.env src/server.js
```

The server listens on `127.0.0.1:8787` and prints the redirect URL to register with LinkedIn.

## Deploy with Docker

```sh
docker build --build-arg SOURCE_COMMIT="$(git rev-parse HEAD)" -t linkedin-connections .
docker run --read-only --cap-drop=ALL --security-opt no-new-privileges \
  -p 8787:8787 --env-file .env linkedin-connections
```

The container needs no volume and runs with a read-only file system. Put it behind a reverse proxy that terminates TLS, and set `PUBLIC_URL` to the https address. `/healthz` answers `ok` for health checks.

Run exactly one instance. Each instance generates its own in-memory cookie keys, so a load balancer that spreads one member's requests over several instances breaks their session.

### Upgrading from an earlier disk-backed deploy

Older versions of this app mounted a `/data` volume holding encrypted tokens (`members.json`) and connection snapshots (`connections/*.json`). Deploying this stateless build stops using `/data`, yet your host or orchestrator may keep the old volume mounted until you remove it. After upgrading:

1. Detach and delete the old `/data` volume (after exporting anything you still need, or deleting retained files if you do not).
2. Remove the unused environment variables (`ADMIN_PASSWORD`, `TOKEN_ENCRYPTION_KEY`, `DATA_DIR`, `RECIPIENT_NAME`, `RETRY_INTERVAL_MINUTES`).
3. Enable read-only root filesystem mode (`--read-only`) on the container so no process can write to disk.

## Tests

```powershell
npm test
```

The tests start a mock LinkedIn and cover every route: sign-in, session encryption and expiry, restart invalidation, pagination, the waiting, empty, error and refused states, the Excel download, sign-out with and without a successful revocation, the same-origin checks, the security headers and the footer. One test runs `src/server.js` under `node --permission` without write access and completes a full journey.

## License

[MIT](LICENSE)
