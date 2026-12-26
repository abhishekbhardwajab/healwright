# Working as a team

healwright runs as a single-user tool by default: start it and use it, no
accounts. Turn on sign-in and the same studio becomes a shared workspace for a
team, with roles, comments on tests and steps, sharing between workspaces, and
an activity trail.

## Sign-in modes

Set `AUTH_MODE` before `npm start`.

| `AUTH_MODE` | Who you are | Use it for |
|---|---|---|
| `none` (default) | Everyone who reaches the studio is the built-in *Local user*, an administrator. `STUDIO_TOKEN`, if set, still gates access. | One person on their own machine. Nothing to set up. |
| `local` | Email and password accounts stored in the studio's (encrypted) database. Browser sessions use an `HttpOnly`, `SameSite=Strict` cookie; CI uses personal API tokens. | A team running one shared studio. |
| `sso` | Single sign-on with Google, Microsoft Entra ID or any OpenID Connect provider, built in. Same session cookie and API tokens as local accounts. | Teams with a Google Workspace or Microsoft 365 organisation, or an IdP such as Okta. See **[SSO.md](SSO.md)**. |
| `proxy` | An authenticating reverse proxy (oauth2-proxy, Cloudflare Access, an AWS ALB with OIDC, ...) signs people in with your company SSO and passes their email in a header. | Teams with an identity provider (Google, Okta, Entra ID, Cognito, ...). |

Sign-in is pluggable: `startServer({ auth })` takes `'none' | 'local' | 'sso' | 'proxy'`
or any object implementing `AuthProvider` (`src/team/auth.ts`). Single sign-on
providers are connectors of their own (`src/team/sso`); `AUTH_MODE=local` can
offer them next to passwords. See [SSO.md](SSO.md).

### Local accounts

1. `AUTH_MODE=local npm start`, then open the studio. It asks for the first
   account, which becomes the **administrator**. This page only works from the
   machine running the studio (or with `SETUP_TOKEN` set and passed), so nobody
   else can claim the admin account of a freshly exposed studio.
2. The admin opens **👤 → People**, adds a person by email and sends them the
   one-time invite link shown (valid 7 days). They choose a password on first
   visit. **Reset link** issues a new link if someone forgets their password.
3. Owners add people to a workspace in **👥 Members**.

Passwords are hashed with scrypt; sessions and API tokens are stored only as
SHA-256 hashes. Sign-in is rate limited with the "expensive" bucket (20 attempts,
then one every 2 seconds per client), and failed sign-ins are recorded in the
audit trail. Disabling a person signs them out everywhere and revokes their tokens.

### Proxy (SSO)

| Env var | Default | Purpose |
|---|---|---|
| `AUTH_PROXY_EMAIL_HEADER` | `x-forwarded-email` | Header with the signed-in user's email |
| `AUTH_PROXY_NAME_HEADER` | `x-forwarded-user` | Header with a display name (optional) |
| `AUTH_PROXY_SECRET` | unset | Shared secret the proxy sends in `x-auth-proxy-secret`. **Required** when `HOST` is not loopback, so nobody can forge the identity headers by reaching the studio directly. |
| `AUTH_ADMINS` | unset | Comma-separated emails that become administrators on first sign-in. Unset: the first person to arrive becomes admin. |

People are created on their first visit with no workspace access; an owner or
admin then adds them to workspaces.

## Workspaces and roles

Every test belongs to one workspace (`TestCase.projectId`). Each install starts
with **My workspace** (`default`), which already holds any tests from before.
Anyone signed in can create a workspace and becomes its owner.

| | viewer | editor | owner | admin |
|---|:-:|:-:|:-:|:-:|
| See tests, runs, screenshots, comments, activity; export | ✓ | ✓ | ✓ | ✓ |
| Comment on a test or step; edit and resolve own comments | ✓ | ✓ | ✓ | ✓ |
| Watch a teammate's recording live | ✓ | ✓ | ✓ | ✓ |
| Record, edit, run, clone, delete, import tests | | ✓ | ✓ | ✓ |
| Accept AI heals and AI edits | | ✓ | ✓ | ✓ |
| Share (copy or move) a test to another workspace they can edit | | ✓ | ✓ | ✓ |
| Resolve anyone's comment | | ✓ | ✓ | ✓ |
| Delete anyone's comment, manage members, rename/delete the workspace | | | ✓ | ✓ |
| Add, disable and invite people; tenant-wide audit log | | | | ✓ |

The rules are enforced on the server, in one place (`src/team/access.ts`), for
the HTTP API, the WebSocket and the `/artifacts` screenshots:

- Someone outside a workspace gets **404** for its tests, runs, comments and
  activity: they cannot learn that a test exists. A member whose role is too low
  gets **403**.
- WebSocket messages (screencast frames, step updates, run progress, comments,
  activity) go only to people who can see the workspace. Role changes and
  removals apply to open connections at once.
- Only editors can drive a recording: input events from a viewer's socket are dropped.
- `PUT /api/tests/:id` cannot move a test between workspaces; that is what
  sharing is for, and it checks both sides.
- A workspace always keeps at least one owner, and the tenant at least one active admin.

![Members and roles of a workspace](screenshots/demo/team-members.png)

### Sharing a test

**Share** in the header copies or moves the open test to another workspace you
can edit:

- **Copy**: the other workspace gets its own version. Recorded passwords are
  *not* copied, because members of that workspace could otherwise replay them
  against any site. Set them again there, or use `TEST_*` variables.
- **Move**: the test keeps its id, comments and run history, and leaves the
  original workspace.

### Comments

The 💬 tab lists the discussion on the open test. Pick a step (or press
**Comment** when hovering a step) to comment on that step; steps with open
comments show a 💬 badge. Comments update live for everyone looking at the
test. Resolved comments are hidden unless *show resolved* is ticked. A comment
on a step that is later deleted stays, labelled "A removed step".

![A viewer's comment on a step, seen by an editor](screenshots/team-comments.png)

### Activity and audit trail

The **Activity** tab shows what happened in the workspace, or to the open test:
tests created, edited, renamed, shared, moved or deleted; recordings and runs
(with their result); AI heals and AI edits accepted or rejected; comments; and
member changes. Repeated autosaves by the same person within a minute count as
one edit.

![Workspace activity](screenshots/team-activity.png)

Admins can read the tenant-wide log, including sign-ins, failed sign-ins, user
changes and API tokens: `GET /api/activity` (`?workspaceId=tenant` for the
tenant-level events only).

### Concurrent edits

`PUT /api/tests/:id` accepts an optional `baseUpdatedAt`. If someone saved the
test after that time, the request fails with **409** instead of silently
overwriting their change.

## CI with sign-in

Create a personal API token in **👤 → API tokens for CI** and pass it to the
runner. It acts as you, with your roles, so the runner sees exactly the tests
you can see:

```bash
healwright run --server https://healwright.example.com --token hwt_... 
```

`STUDIO_TOKEN` applies to `AUTH_MODE=none` only and is ignored (with a warning)
when sign-in is on. A token cannot create more tokens.

## API

All endpoints are JSON and need a signed-in caller unless noted.

| Method and path | Who | |
|---|---|---|
| `GET /api/auth/me` | anyone | Sign-in mode, current user, whether setup is needed, password and SSO sign-in options, workspaces with your role |
| `GET /api/auth/sso/:id/start`, `/callback`, `POST /api/auth/sso/token` | anyone | Single sign-on (see [SSO.md](SSO.md)) |
| `POST /api/auth/setup` | anyone, once | First admin (local mode; from this machine or with `setupToken`) |
| `POST /api/auth/login`, `/logout` | anyone | Local mode |
| `POST /api/auth/accept-invite` | anyone with a code | Set a password from an invite link |
| `PUT /api/auth/password` | signed in | Change your password (signs out your other sessions) |
| `GET/POST /api/auth/tokens`, `DELETE /api/auth/tokens/:id` | signed in | Personal API tokens |
| `GET/POST /api/users`, `PATCH /api/users/:id`, `POST /api/users/:id/invite` | admin | People |
| `GET/POST /api/workspaces`, `PATCH/DELETE /api/workspaces/:id` | member / anyone / owner | Workspaces |
| `GET/POST /api/workspaces/:id/members`, `PATCH/DELETE .../members/:userId` | viewer / owner | Members (anyone may remove themselves) |
| `GET /api/tests?workspaceId=` | viewer | Tests you can see (all workspaces without the parameter). `&view=list` leaves out steps and data; `&limit=` returns pages, with the next page's `cursor` in the `X-Next-Cursor` header |
| `POST /api/tests/:id/share` `{ workspaceId, mode: "copy" \| "move" }` | editor in both | Share |
| `GET/POST /api/tests/:id/comments`, `PATCH/DELETE /api/comments/:id` | viewer | Comments |
| `GET /api/workspaces/:id/activity`, `GET /api/tests/:id/activity` | viewer | Activity (`?before=<ms>&limit=` to page) |
| `GET /api/activity` | admin | Tenant-wide audit log |

## Ready for a hosted, multi-tenant service

- All team data goes through the `Store` port (`TeamStore` in
  `src/store/Store.ts`). A store instance holds one tenant's data, under that
  tenant's encryption scope; a database adapter binds `tenant_id` when it is
  created. `docs/schema.sql` has the matching tables, each with `tenant_id`
  and row-level security.
- Every workspace-owned record (tests, comments, memberships, activity, runs)
  carries its workspace id, so the adapter can index and isolate on
  `(tenant_id, workspace_id)`.
- No code assumes one user: the single-user mode is just an `AuthProvider` that
  returns a built-in admin.
- Sign-in, rate-limit keys and encryption keys are all pluggable, so a hosted
  service can use its own identity provider (for example Cognito via OIDC),
  per-tenant limits and per-tenant KMS keys.

## Limits

- The JSON-file store keeps the latest 20,000 activity events; a database adapter keeps everything.
- No email delivery: invite links are shown to the admin to pass on.
- No native OIDC provider yet; use `proxy` mode with your identity provider's proxy.
- One active recording session is driven by the editor who started it, though
  every editor in the workspace may send input; there is no turn-taking.
