# Record in your own Chrome (browser extension)

The studio records in a browser it runs itself. The **healwright recorder**
extension records in *your* Chrome instead: on the site you already have open,
with your sign-ins, extensions and window size. When you stop, it saves the
recording to a healwright workspace as a normal test, ready to replay, edit,
heal, export and run in CI.

It uses the studio's own recorder code, so a test recorded in Chrome gets the
same steps, selectors and generated code as one recorded in the studio:

| Part | Shared code |
|---|---|
| Event capture, element roles and names, ranked selector candidates | `src/recorder/injected.js` (the same file, loaded as a content script) |
| Raw events → steps, merge rules (keystrokes → one *fill*, focus clicks dropped, scrolls merged…), secret handling | `src/recorder/normalize.ts` (now also used by `RecorderSession`) |
| Step labels and the offline *Copy Playwright code* | `src/model/actions.ts`, `src/codegen/playwright.ts` |

## Install

```bash
npm run build:extension        # builds dist/extension
```

1. Open `chrome://extensions` and turn on **Developer mode**.
2. **Load unpacked** → choose the `dist/extension` folder.
3. The settings page opens. Enter the server URL (default `http://localhost:3000`) and how to sign in:
   - **None**: a local studio started without a token (`npm start`).
   - **API token**: a personal token from the studio's **Access tokens** dialog (`AUTH_MODE=local`, `sso` or `proxy`), or the `STUDIO_TOKEN` of a single-user studio.
   - **Single sign-on**: the buttons the server offers (Google, Microsoft, ...). The extension signs in through the studio and keeps a 30-day API token; **Sign out** revokes it. See [SSO.md](SSO.md#the-chrome-extension).
4. **Test connection** lists the workspaces you can record into. Pick where recordings go, then **Save settings**.

Works in Chrome, Edge and other Chromium browsers (version 116 or later).

## Record

1. Open the page you want to test and click the healwright icon → **● Record this tab**. The badge shows **REC**.
2. Use the page as usual. Recorded: clicks, double and right clicks, typing, selects, checkboxes and radios, key presses, scrolling, drag and drop, file inputs (names only), iframes (same- and cross-origin), open shadow DOM, links that open new tabs, switching between recorded tabs, and the browser's own address bar, **back**, **forward** and **reload**.
3. Add checks while you record:
   - **✔ Assert element**: the popup closes and the badge shows **PICK**. Click an element. The assertion is pre-filled like the studio's: the field's value, else its text, else "visible". Recording then carries on.
   - **Assert URL** / **Assert title** for the current tab.
4. **Pause** / **Resume** to do something that should not be recorded. **✕** next to a step removes it.
5. **■ Stop**, name the test, choose the workspace, **Save to healwright**. **Open in healwright** opens the new test in the studio.

**Copy Playwright code** puts a `@playwright/test` spec on the clipboard without a server.

Only the tab you started in, and tabs it opens, are recorded. Other tabs are left alone: the recorder's hook is not even defined there.

## Passwords and other secrets

Password-class fields (type `password`, `autocomplete` of passwords, one-time codes and card numbers, or names such as `token`, `pin`, `cvv`) are **never recorded or sent**. The step keeps only a variable name such as `TEST_PASSWORD`, which the popup lists. Provide it when the test runs (`TEST_PASSWORD=… npm start`, or a CI secret).

## Server side

| Endpoint | Role | What it does |
|---|---|---|
| `GET /api/recorder/config` | signed in | The user, the workspaces with `canRecord`, and the default workspace (`null` for a viewer-only user) |
| `POST /api/workspaces/:id/recordings` | editor | Saves `{ name, startUrl, viewport, actions, recorder }` as a new test |

- **Roles** apply as everywhere else: viewers get 403, people outside the workspace 404. The save is logged in the activity trail as `test.created` with `via: chrome-extension`, the extension version and the step count, and pushed live to studios that have the workspace open.
- **Origin.** The API only accepts state-changing requests from its own origin. The extension's origin (`chrome-extension://<id>`) is also accepted for `/api/*`, and only that exact id. The bundled build has a fixed id, `aeipdefgppjhmblaoaedkpnfofnbjene` (pinned by the `key` in `extension/manifest.json`), which is allowed by default. `EXTENSION_ORIGINS` replaces the list: a comma-separated list of `chrome-extension://<id>`, or empty to turn extension access off. A request from the extension still needs a signed-in caller like any other.
- **Untrusted input.** The server checks what the extension sends rather than trusting it: only known step types, at most 2000 steps, no server file paths (uploads need re-attaching in the studio), no screenshot paths, no secret values, and a valid variable name for each secret.
- **Uploads.** Server-side runs now read upload files only from the studio's own uploads folder. That also closes a gap for imported tests, which could previously name any file on the server.

## Hosted and multi-tenant

Nothing in the extension assumes one user or one server:

- The server URL and sign-in are settings. Sign-in is an `AuthStrategy` (`extension/src/client.ts`): `none`, `token` and `sso` (`extension/src/sso.ts`, `chrome.identity.launchWebAuthFlow` plus PKCE; needs the `identity` permission).
- Every save names its workspace, and the server checks the caller's role in it. Tenant scoping stays on the server (store, keys, rate limits), the same as for the studio.
- For the Chrome Web Store, build with `npm run build:extension -- --store` (`dist/extension-store`, without the `key`). The store assigns its own id; add it to `EXTENSION_ORIGINS`.

## How it works

```
 page frame(s)                         service worker                      healwright server
 ─────────────                         ──────────────                      ─────────────────
 injected.js  (captures, describes)    recording.ts (state machine)
     │ window.__rp_emit                  normalize.ts: raw event → step     POST /api/workspaces/:id/recordings
 bridge.js ── chrome.runtime ────────►   mergeAction: intent-level steps ─► sanitize → Store → activity + live push
  (iframe path via postMessage)          webNavigation: back/forward/reload/typed URLs
                                         tabs: popups → page1, page2…
```

- `bridge.js` and `injected.js` run in Chrome's isolated world, so the page cannot see or call them. The bridge defines `window.__rp_emit` only while its tab is being recorded.
- A child frame asks its parent (by `postMessage`) which `<iframe>` it lives in; the parent describes that element with the same selector engine. That gives each step the same `framePath` the studio gets from Playwright.
- The service worker keeps the recording in `chrome.storage.session` (memory only, cleared when Chrome quits), so a worker restart in the middle of a recording loses nothing.

## Limits

- Selectors are ranked in the page but not re-checked by Playwright at record time, as the studio does. The replay engine's fallback locators and healing cover the rare mismatch.
- Uploaded files are recorded by name. Attach the file to the step in the studio before replaying it.
- Hover is not recorded automatically (same as the studio).
- Pages Chrome does not let extensions touch (`chrome://`, the Web Store) cannot be recorded.
- Tested headless in Chromium against the bundled fixture site (`tests/extension.spec.ts`).
