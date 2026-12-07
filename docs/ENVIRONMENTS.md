# Environments: dev, staging, production

Record a test once, run it anywhere your app runs. An **environment** is a named profile in a workspace:

| Part | What it does |
|---|---|
| **Base URL** | Replaces the site the test was recorded on. `http://localhost:3000/cart` recorded locally runs as `https://staging.example.com/cart`. URLs on other sites (a payment page, an identity provider) are left alone, as are regex URL checks. |
| **Variables** | Fill `${name}` in typed values and checks. Precedence, lowest first: the test's own variables, the environment's, then variables given for one run (`--var`). |
| **Secrets** | Fill masked steps (passwords recorded as `••••`, stored as a secret name such as `PASSWORD`). Encrypted with the workspace's data key, bound to that environment, and never sent back to the browser: the page shows only a hint like `••••ging`. |
| **Default** | Used when a run does not pick an environment. One per workspace. |
| **Protected** | For production-like environments. Every run must confirm it (a tick next to ▶ Run test, `confirmProtected` in the API, `--confirm-protected` in CI), and only workspace owners can change or delete it. |

The saved test is never rewritten. Heals found while running on staging are applied to the test as it was recorded.

## In the studio

1. Open **🌐 Environments** in the sidebar (under Workspace) and **+ Add environment**. Give it a name, a base URL, variables (`name=value`, one per line) and any secrets.
2. Under **Check a test against …**, pick a test to see what changes: which URLs move, where each `${variable}` comes from, and which secrets are missing.
3. Back on the test, pick the environment in the box next to **▶ Run test**. The run log starts with `Environment: staging (https://staging.example.com)`, and the dashboard's run history records the environment name.

Who can do what: viewers see profiles (never secret values); editors add, change and remove unprotected ones; owners protect a profile and manage protected ones.

## In CI

**⬇ File for CI** on the Environments page downloads `healwright.environments.json`. Commit it next to your exported tests. Secret values are not in the file: each secret names the CI variable that holds it.

```json
{
  "environments": [
    { "name": "staging", "baseUrl": "https://staging.example.com", "default": true,
      "variables": { "user": "qa-bot@example.com" },
      "secrets": { "PASSWORD": "STAGING_PASSWORD" } },
    { "name": "production", "baseUrl": "https://shop.example.com", "protected": true,
      "secrets": { "PASSWORD": "PRODUCTION_PASSWORD" } }
  ]
}
```

```bash
STAGING_PASSWORD=*** npx healwright run healwright-tests --env staging
PRODUCTION_PASSWORD=*** npx healwright run healwright-tests --env production --confirm-protected
```

| Option | |
|---|---|
| `--env <name>` | Environment to run in (default `HEALWRIGHT_ENV`, else the one marked `"default": true`, else none) |
| `--env-file <file>` | Profiles file (default `./healwright.environments.json`, or `HEALWRIGHT_ENV_FILE`) |
| `--confirm-protected` | Needed for a protected environment; without it the run stops with exit code 2 |
| `--base-url <url>` | Still works, and wins over the environment's base URL |

A missing CI variable is a warning, and the steps that need it fail with a clear message. `results.json` records `options.environment`, so uploaded runs show which environment they ran in.

## API

| | |
|---|---|
| `GET /api/workspaces/:id/environments` | List (viewer). Secrets appear only as `secretHints`. |
| `POST /api/workspaces/:id/environments` | Create (editor): `{ name, baseUrl?, variables?, secrets?, color?, isDefault?, protected? }` (protected needs owner) |
| `PATCH /api/workspaces/:id/environments/:eid` | Change. `secrets: { NAME: "value" }` sets, `{ NAME: "" }` removes, names left out are kept. |
| `DELETE /api/workspaces/:id/environments/:eid` | Remove |
| `GET /api/workspaces/:id/environments/export` | The CI file (editor) |
| `GET /api/tests/:tid/environments/:eid/preview` | What running that test there changes |
| `POST /api/tests/:id/run` | `options.environment` (id or name; `""` = the recorded site) and `options.confirmProtected` |

## Design notes (SaaS-ready)

- Profiles live in the store per workspace (`EnvironmentStore`), so a hosted adapter keeps them in one table keyed by tenant and workspace (`docs/schema.sql`).
- Secrets are sealed with the tenant's `KeyProvider` (a KMS in a hosted deployment) whether or not `db.json` encryption is on, and the sealed blob carries the environment and workspace ids, so it cannot be copied onto another profile.
- Live replays inside a recording session run on the page that is open and ignore environments.
