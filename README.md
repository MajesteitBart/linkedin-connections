# LinkedIn connections

A small web app where colleagues sign in with LinkedIn to share their connections list. It uses LinkedIn's Member Data Portability API and downloads only the `CONNECTIONS` domain.

## How it works

1. A colleague opens the start page, enters their name and clicks "Continue with LinkedIn".
2. LinkedIn asks them to consent to the scope in `LINKEDIN_SCOPE` and sends them back to `/auth/linkedin/callback`.
3. The server exchanges the code for an access token, encrypts the token with AES-256-GCM and stores it in `DATA_DIR`.
4. The server fetches the `CONNECTIONS` snapshot right away. When LinkedIn has no data yet, the member is marked "Waiting for LinkedIn" and the server checks again every `RETRY_INTERVAL_MINUTES`.
5. On `/admin` (HTTP basic auth, any username, `ADMIN_PASSWORD`) you see each colleague's status. You can download one list or all lists as Excel, fetch a list again, or delete a colleague's token and data.

LinkedIn access tokens last 60 days. After that, "Fetch again" fails and the colleague needs to sign in again.

## LinkedIn requirements

The LinkedIn app needs one of two products. Set `LINKEDIN_SCOPE` to match.

| Product | `LINKEDIN_SCOPE` | Who can sign in |
|---|---|---|
| [Member Data Portability API (3rd Party)](https://learn.microsoft.com/en-us/linkedin/dma/member-data-portability/member-data-portability-3rd-party/) | `r_dma_portability_3rd_party` (default) | Any member. LinkedIn grants the product after you verify the app's company page and your business (business email, legal name, address, website and privacy policy). |
| [Member Data Portability API (Member)](https://learn.microsoft.com/en-us/linkedin/dma/member-data-portability/member-data-portability-member/) | `r_dma_portability_self_serve` | Only the app's sole admin, for their own data. Self-serve, without verification. |

Do not add other admins or owners to a self-serve app. On 2026-12-01, adding two colleagues as owners made LinkedIn refuse every Snapshot and Changelog call for the app with `401 You are not authorized to call this API`, including tokens from LinkedIn's own Token Generator. Access came back within minutes of removing them.

- Add `<PUBLIC_URL>/auth/linkedin/callback` as a redirect URL on the app's Auth tab.
- Only members in the European Economic Area can give consent.
- The Member Snapshot API only accepts `Linkedin-Version: 202312`.

## Run locally

```powershell
npm install
Copy-Item .env.example .env   # fill in the values
node --env-file=.env src/server.js
```

The server listens on `127.0.0.1:8787` by default and prints the redirect URL to register.

## Deploy

Build the Docker image and mount a persistent volume at `/data`. Set the variables from `.env.example`. The container listens on port 8787 and has a `/healthz` endpoint.

## Tests

```powershell
npm test
```

The tests run the full sign-in flow against a mock LinkedIn server.
