# Security reviews

## Review 4 (2026-12-19): data reaching the wrong people

Grey-box review and pen test of `main` (4f43a6d) after script suites, IDE runs, server logs, defect style, exceptions and synthetic monitoring (PRs #43 to #51), focused on anything that lets one person read another workspace's data or the server itself. Every finding below was confirmed with a working attack against a running studio before the fix. Regression tests: `tests/security-review4.spec.ts`.

| # | Severity | Finding | Fix |
|---|---|---|---|
| R1 | **Critical** | **Any editor ran code on the studio's host, outside the Docker sandbox.** A run's variables (from an editor's "Run now" or local run, or from the suite) were put in the environment of the `docker` command itself. `LD_PRELOAD=/path/lib.so` made the docker CLI load a library: code ran as the server's user (root in the test container), with every workspace's data and the data key in reach. `DOCKER_HOST=tcp://attacker:2375` sent the whole container request, the suite's secret variables included, to another machine. | Variables go to the container in a file it reads and deletes at start; the docker CLI gets only the server's own settings (`PATH`, `DOCKER_HOST`/`DOCKER_CONFIG`… of the server). |
| R2 | **High** | **Editors read secrets they are not given.** An editor's "Run now" could add any variable to a run that gets the suite's secret variables (`BASH_ENV`, `NODE_OPTIONS`, `PYTHONSTARTUP`… make the owner's command run the editor's code, which can send the secrets anywhere). Docs say only owners get the secrets. | Editors may change the values of the suite's own variables but not add new ones (403); owners can. |
| R3 | **High** | **With `SCRIPTS=local`, editors ran their own files on the studio's machine.** `SCRIPTS_ALLOW_LOCAL=true` trusts workspace owners with the machine, but local runs (IDE files, `?command=`) were open to editors. | Without containers, local-file runs need the owner role. |
| R4 | **High** | **A suite run's grid credential was a full API token.** `HEALWRIGHT_TOKEN` / the password in `SELENIUM_REMOTE_URL` was a normal API token of the person who started the run, or of the suite's last editor for scheduled runs. Code in the suite, or in the git repository it checks out (people outside the studio can push there), could use it on the whole API: every workspace that person (often an admin) can see. | The token is grid-only and bound to the suite's workspace (`scope`): the API, the WebSocket and `/artifacts` refuse it; the grid opens sessions only in that workspace. Tokens without a scope are unchanged. |
| R5 | **High** | **Run screenshots of any workspace.** The `/artifacts` check took the first path segment as the run id, but the file server decodes `%2F`: `/artifacts/exec-123%2Fstep-1.png` skipped the check and served another workspace's screenshot to anyone signed in. Run ids are hard to guess, but people removed from a workspace, alert and Jira recipients, and anyone with a shared link have them. | The path is decoded before the check, and the check is deny-by-default: a file is served only when its run (or recording) is known and the caller can see that workspace. |
| R6 | Medium | **Recording screenshots were open to everyone signed in**, and so were files of deleted runs. | Recording shots are served to viewers of the live recording's workspace, or of a test that uses them; files nobody owns are not served. |
| R7 | Medium | **A script run could freeze the whole studio.** The container writes a phase marker that the server read after the run; a run that swapped it for a named pipe blocked the server's event loop for good (every workspace down), and `/dev/zero` used up its memory. | The marker is opened without following links and without blocking, and read only when it is a regular file; result files are opened the same way. |
| R8 | Low | **Saving a recording into another workspace's test** copied the recording's remembered passwords into that workspace, which "share as copy" deliberately avoids. | A recording saves into tests of its own workspace only. |

Checked and held up: workspace role checks on every new route (scripts, monitors and their agent API, server logs and known errors, defect style and drafts, exceptions, planner, environments, bug reports, insights, grid sessions and files), monitor agents only see jobs of their own location, CI uploads cannot overwrite another workspace's runs (batch ids include the workspace), log and alert credentials are never sent to a new host, suite uploads and git checkouts cannot plant links, cross-site requests and WebSockets are refused, scoped flow sign-ins are per workspace.

### Residual risks (Review 4)

- **Single-user mode with `STUDIO_TOKEN` on a network address** still serves `/artifacts` without the token (the UI loads screenshots with plain `<img>` tags). Run ids are hard to guess, but use `AUTH_MODE=local` or `sso` for anything shared.
- **Files uploaded during a recording** (file pickers) are kept under `uploads/<recording id>/`, and any test's upload step may use any file there. Recording ids are hard to guess; moving uploads under a per-workspace folder is a follow-up.
- **Editors and secrets** (unchanged): an editor can run a test or a monitor against an environment and send its secrets to a page they control; protected environments make this an explicit choice, not a wall.
- Ids (`newId`) use `Math.random`; they are never the only protection, but a crypto source would make leaked-link cases even harder.

## Review 3 (2026-12-12): launch hardening (grid, exporters, mobile, network rules)

Grey-box review of `main` after the grid, exporters, planner, mobile, Windows, environments, test data and network mock work (PRs #13 to #35). Every finding below was confirmed with a working attack before the fix. Regression tests: `tests/security-launch.spec.ts`.

| # | Severity | Finding | Fix |
|---|---|---|---|
| L1 | **Critical** | **Run any program on the studio server through the grid.** Browser flags are filtered by a `^--name` deny-list, but Chrome also takes flags written without dashes (chromedriver adds them). A grid client (any editor with an API token, or anyone on the machine in single-user mode) sent `utility-cmd-prefix=/path/script` in `goog:chromeOptions.args`, and Chrome ran it as the server's user. Confirmed: `id` ran as root in the test container. | Flags are checked by bare switch name, whatever the dashes, against families that launch programs, name files or folders, proxies, the resolver, debugging, extensions, plugins or turn off web security; positional arguments (start-up URLs, paths) and values that are paths or `file:` URLs are dropped. |
| L2 | **High** | **Read and write server files through the grid.** `POST /url` checked only cloud metadata, so `file:///etc/...` opened and `GET /source` returned the file. Chrome DevTools pass-through (`/goog/cdp/execute`, `/chromium/send_command…`) also opened `file:` pages and set the download folder anywhere on disk (`Browser.setDownloadBehavior`). | Grid navigation allows only http(s), `about:blank` and `data:`. DevTools pass-through is refused on local sessions unless `GRID_ALLOW_CDP=true` (single-user grids you trust); relays are not affected. |
| L3 | **High** | **Write files anywhere through browser options.** `goog:chromeOptions.prefs` (`download.default_directory`, `savefile.default_directory`), `minidumpPath`, `localState`, `detach` and `--log-net-log=/path` were passed through: a page download landed in any folder the server can write. | Only `args`, `prefs`, `excludeSwitches`, `mobileEmulation`, `perfLoggingPrefs`, `windowTypes` and `w3c` reach the driver; preferences that name folders, files, downloads, plugins or extensions are dropped; `excludeSwitches` cannot remove the session's own profile or debugging port; PAC files must be http(s). |
| L4 | **High** | **Code injection in exported Java tests.** Java turns `\u000a` into a line break before it reads comments. A step named `x \u000a Runtime.getRuntime().exec(...); //` became a line of code in the exported Selenium Java / Playwright Java test, and ran on the machine or CI runner of whoever ran it. Confirmed with `javac`. | Comments break up every `\u` (all languages). |
| L5 | Medium | **One regular expression froze the whole server (ReDoS).** Network rules (`/(a+)+$/`), API checks, URL waits and native/desktop text checks run test authors' patterns in Node; a nested repetition took minutes on a short URL and stopped every request for everyone. | `src/net/safeRegex.ts` refuses nested repetition, back-references and patterns over 500 characters, with a message that explains why; network rules are refused when saved. |
| L6 | Medium | **Appium capabilities picked programs on the Appium machine.** `appium:chromedriverExecutable` and friends (in a native test's capabilities, or from a grid client through a relay) made Appium run any file. | Refused in test settings and stripped before a session starts (studio, CI and grid relays). |

Also fixed in the crash hunt (see `tests/fuzz-api.spec.ts`): a WebSocket frame of `null` stopped the whole server (any signed-in viewer could do it), and malformed test steps saved through the API broke every page and run that read the workspace.

### Residual risks (Review 3)

- Grid browsers still run without Chromium's own sandbox by default (`GRID_CHROMIUM_SANDBOX=true` turns it on where the host allows it). A browser exploit in a page under test runs as the server's user: run the grid as an unprivileged user, in its own container.
- Environment secrets: an editor can write a test that types a secret into a page they control. Protect production environments (`protected`) and keep editor rights to people you would give the secret to.
- Network rules, waits and checks still run regular expressions in the server process; the safety check refuses the known catastrophic shapes, not every slow pattern.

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
