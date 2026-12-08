# Security reviews

## Review 2 (2026-12-05): team, SSO, extension, CI upload, alerts, code export

Grey-box review of `main` after PRs #5 to #12, plus a load test (docs/LOAD_TEST.md). Regression tests: `tests/security-sweep.spec.ts`.

| # | Severity | Finding | Fix |
|---|---|---|---|
| S1 | **High** | **Code injection in exported specs.** Codegen wrote test fields into TypeScript unescaped or half-escaped: step names with a carriage return or U+2028 broke out of `//` comments; `ms`, scroll `x/y`, `nth`, count, page aliases, popup names, dialog response, secret names and regex patterns went in raw. A test imported from a file or edited by a teammate (editor role) could make the exported `.spec.ts` run any code on the machine or CI runner of whoever runs it. Confirmed with a working payload. | Every value now goes through `jsString` (all line terminators escaped), `jsInt`, an identifier allow-list, a comment sanitizer or a safe regex-literal builder. 19 payload tests execute the generated code and check nothing ran. |
| S2 | Medium | **First-admin setup could take over an SSO admin.** With `AUTH_MODE=local` plus SSO, admins who sign in with Google/Microsoft have no password, so `/api/auth/setup` still counted as "not done" and, from the studio machine (or through a same-host reverse proxy that sets no `X-Forwarded-For`), set a password on the admin's existing account by email. | Setup is closed once any account exists (password, SSO identity, or admin); an existing email is never reused without `SETUP_TOKEN`; token compared in constant time. |
| S3 | Medium | **Server-side request forgery through the browser.** Any editor could make the server's Chromium open `http://169.254.169.254/` (cloud credentials) or internal hosts and read them back in screenshots. | Cloud metadata endpoints are always refused. New `BROWSER_NETWORK=public` checks every request a page makes (DNS-resolved) and blocks private, loopback and link-local addresses, with `BROWSER_ALLOWED_HOSTS` for internal sites you test. Startup warns when a shared studio runs without it. |
| S4 | Low | **Memory exhaustion via viewport.** Import, edit and new-session APIs accepted any viewport size (e.g. 10,000,000 px). | Clamped to 200 to 4,000 px everywhere. |
| S5 | Low | **SSRF guard blind spots (alerts).** IPv4-compatible (`::127.0.0.1`), 6to4 (`2002:7f00:1::`) and Teredo addresses were treated as public. | Shared `src/net/address.ts` decodes them. |
| S6 | Low | Changing a password (`PUT /api/auth/password`) was not in the tighter "expensive" rate limit. | Added. |
| P1 | Medium (availability/integrity) | Store writes starved under constant load; scrypt blocked the event loop; dashboard and run trimming were O(all runs). | See docs/LOAD_TEST.md. |

Checked and held up: OIDC (PKCE, state cookie, nonce, issuer/audience/expiry, no `none`/HMAC algorithms, JWKS refresh throttled), Microsoft email trust rule, `returnTo` open-redirect guard, extension redirect allow-list and one-time codes, session cookies (`HttpOnly`, `SameSite=Strict`), API tokens hashed, workspace role checks on every route and WebSocket send, CI upload validation and tenant check, recording upload sanitizer, alert secrets sealed, JUnit/HTML/GitHub annotation escaping, Origin/Host checks.

### Residual risks

- `BROWSER_NETWORK=default` (the local default) still lets the browser reach localhost and the LAN: that is the point of a local testing tool. Shared studios should set `public`.
- In `public` mode, WebSockets opened by pages are not intercepted, and a host that changes its DNS answer between our check and Chromium's lookup can slip through.
- Single-user mode (`AUTH_MODE=none`) serves screenshots without auth on loopback; anyone on the same machine can read them.
- `X-Forwarded-Proto` is trusted for the cookie `Secure` flag; run behind a proxy that sets it.
- No TLS in the studio itself; terminate TLS at a proxy.
- WebDriver runs (`engine: "webdriver"`) only go to servers listed in `WEBDRIVER_URL` / `WEBDRIVER_ALLOWED_URLS`, and the studio refuses browser-binary capabilities (`goog:chromeOptions`, `moz:firefoxOptions`…). The browser on that server is outside `BROWSER_NETWORK`: a grid's browsers reach whatever the grid's network reaches. Upload steps send paths on the studio's machine, which only a local driver can read.
- **WebDriver grid** (`/wd/hub`, docs/GRID.md): grid browsers are driven by the client, so page sub-requests are not filtered and only navigations (`POST /url`) are checked against `BROWSER_NETWORK`; metadata host names never resolve, but metadata IP literals reached from a page script or link are not blocked. Clients cannot set flags that leave the session's sandbox (profile dir, debugging port, proxy, resolver rules, extensions). Run grid browsers in a network that only reaches what you test, or set `GRID=off`.

### Hardening checklist for a shared studio

`AUTH_MODE=sso` (or `local`) · `BROWSER_NETWORK=public` · `PUBLIC_URL` and `ALLOWED_HOSTS` set · TLS proxy in front · `DATA_KEY` kept outside the data folder · `SETUP_TOKEN` only during setup · `GRID_MAX_SESSIONS_PER_USER` set, or `GRID=off` if nobody needs the WebDriver grid.

## Review 1 (2026-11-19)

Findings H1 to H4, M1, L1 to L3 (no auth by default, CSRF, cross-site WebSocket, `file://` navigation, missing headers, plaintext store, rate limits, prompt injection) were fixed in PRs #2 and #4. Tests: `tests/security.spec.ts`, `tests/security-followups.spec.ts`.
