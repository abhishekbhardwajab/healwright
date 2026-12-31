-- PostgreSQL schema for the production persistence adapter.
-- The PoC uses SqliteStore (or JsonFileStore) behind the same Store interface (src/store/Store.ts).
-- Every tenant-owned row carries tenant_id; row-level security enforces isolation.

CREATE TABLE tenants (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE projects (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Team features (src/team, docs/TEAM.md). projects are the studio's "workspaces".
CREATE TABLE users (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name        text NOT NULL,
  email       text,                                 -- lower-cased
  subject     text,                                 -- external identity, e.g. 'oidc:<iss>|<sub>'
  is_admin    boolean NOT NULL DEFAULT false,
  disabled    boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, email),
  UNIQUE (tenant_id, subject)
);

CREATE TABLE user_identities (                      -- single sign-on identities linked to a user (src/team/sso)
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  subject     text NOT NULL,                        -- 'oidc:<iss>|<sub>'
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  linked_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, subject)
);

CREATE TABLE user_credentials (                     -- local sign-in only
  user_id     uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  hash        text NOT NULL,                        -- scrypt$N$r$p$salt$hash
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE auth_tokens (                          -- browser sessions and personal API tokens
  id          text PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('session','api')),
  token_hash  text NOT NULL UNIQUE,                 -- sha256, never the secret
  name        text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz,
  last_used_at timestamptz
);

CREATE TABLE invites (
  code_hash   text PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  expires_at  timestamptz NOT NULL
);

CREATE TABLE project_members (
  project_id  uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role        text NOT NULL CHECK (role IN ('owner','editor','viewer')),
  added_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  added_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, user_id)
);

CREATE TABLE test_suites (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id  uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name        text NOT NULL
);

CREATE TABLE test_cases (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id  uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  suite_id    uuid REFERENCES test_suites(id) ON DELETE SET NULL,
  name        text NOT NULL,
  start_url   text,
  viewport    jsonb NOT NULL DEFAULT '{"width":1280,"height":800}',
  variables   jsonb NOT NULL DEFAULT '{}',          -- non-secret test data only
  version     int  NOT NULL DEFAULT 1,              -- optimistic locking for concurrent editors
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Secrets are stored encrypted (envelope encryption, KMS-held key), never in actions or logs.
CREATE TABLE test_secrets (
  test_id     uuid NOT NULL REFERENCES test_cases(id) ON DELETE CASCADE,
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name        text NOT NULL,                        -- e.g. TEST_PASSWORD
  ciphertext  bytea NOT NULL,
  key_id      text NOT NULL,
  PRIMARY KEY (test_id, name)
);

CREATE TABLE recording_sessions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  test_id     uuid REFERENCES test_cases(id) ON DELETE SET NULL,
  worker_id   text,                                 -- which browser worker hosts it
  status      text NOT NULL CHECK (status IN ('recording','paused','stopped','expired')),
  started_at  timestamptz NOT NULL DEFAULT now(),
  ended_at    timestamptz
);

-- One row per step; the full normalized Action (see src/model/actions.ts) is kept as jsonb
-- so the model can evolve without migrations, with the hot fields promoted to columns.
CREATE TABLE recorded_actions (
  id          text NOT NULL,
  test_id     uuid NOT NULL REFERENCES test_cases(id) ON DELETE CASCADE,
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  position    int  NOT NULL,
  type        text NOT NULL,
  name        text,
  disabled    boolean NOT NULL DEFAULT false,
  action      jsonb NOT NULL,                       -- target, selectors[], signals, value…
  screenshot_id uuid,
  PRIMARY KEY (test_id, id),
  UNIQUE (test_id, position) DEFERRABLE INITIALLY DEFERRED   -- reorder in one transaction
);

CREATE TABLE test_executions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  test_id     uuid NOT NULL REFERENCES test_cases(id) ON DELETE CASCADE,
  test_version int NOT NULL,
  status      text NOT NULL CHECK (status IN ('queued','running','passed','failed','stopped')),
  browser     text NOT NULL DEFAULT 'chromium',
  options     jsonb NOT NULL,
  triggered_by text NOT NULL DEFAULT 'manual',      -- manual | schedule | api
  started_at  timestamptz,
  finished_at timestamptz
);

CREATE TABLE execution_steps (
  execution_id uuid NOT NULL REFERENCES test_executions(id) ON DELETE CASCADE,
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  step_index   int  NOT NULL,
  action_id    text NOT NULL,
  status       text NOT NULL,
  duration_ms  int,
  attempts     int,
  healed       boolean NOT NULL DEFAULT false,
  used_selector jsonb,
  error        text,                                -- secret-masked before insert
  screenshot_id uuid,
  PRIMARY KEY (execution_id, step_index)
);

CREATE TABLE screenshots (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  storage_key text NOT NULL,                        -- object storage (S3/GCS), not the DB
  kind        text NOT NULL CHECK (kind IN ('record','step','failure','baseline')),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE snapshot_baselines (                   -- approved images for visual snapshot steps (src/visual/store.ts)
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  test_id     uuid NOT NULL REFERENCES test_cases(id) ON DELETE CASCADE,
  action_id   text NOT NULL,
  browser     text NOT NULL CHECK (browser IN ('chromium','firefox','webkit')),
  storage_key text NOT NULL,                        -- object storage, prefixed with the tenant id
  width       int  NOT NULL,
  height      int  NOT NULL,
  sha256      text NOT NULL,
  updated_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  from_execution uuid,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, test_id, action_id, browser)
);

CREATE TABLE execution_logs (
  id           bigserial PRIMARY KEY,
  execution_id uuid NOT NULL REFERENCES test_executions(id) ON DELETE CASCADE,
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  ts           timestamptz NOT NULL,
  level        text NOT NULL,
  message      text NOT NULL                         -- secret-masked before insert
);

CREATE TABLE comments (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id  uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  test_id     uuid NOT NULL REFERENCES test_cases(id) ON DELETE CASCADE,
  step_id     text,                                 -- null = whole test
  author_id   uuid REFERENCES users(id) ON DELETE SET NULL,
  body        text NOT NULL CHECK (length(body) <= 4000),
  resolved    boolean NOT NULL DEFAULT false,
  resolved_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  edited_at   timestamptz
);

CREATE TABLE activity_events (                      -- append-only audit trail
  id          bigserial PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id  uuid,                                 -- null = tenant-level (sign-in, users)
  actor_id    text NOT NULL,
  action      text NOT NULL,                        -- e.g. 'test.updated', 'member.added'
  target_type text,
  target_id   text,
  test_id     uuid,
  details     jsonb,
  at          timestamptz NOT NULL DEFAULT now()
);

-- Run history for the dashboard (studio runs and uploaded CI results).
CREATE TABLE run_batches (                          -- one uploaded results.json
  id          text PRIMARY KEY,                     -- hash of tenant, workspace, start/finish, CI run id
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id  uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  uploaded_by uuid REFERENCES users(id) ON DELETE SET NULL,
  uploaded_at timestamptz NOT NULL DEFAULT now(),
  started_at  timestamptz NOT NULL,
  finished_at timestamptz NOT NULL,
  ci          jsonb NOT NULL,                       -- provider, commit, branch, pullRequest, runId, runUrl
  totals      jsonb NOT NULL
);

CREATE TABLE run_records (
  id          text PRIMARY KEY,                     -- execution id (studio) or batch:test (CI)
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id  uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  test_id     text NOT NULL,                        -- not a FK: CI tests may come from files
  test_name   text NOT NULL,
  source      text NOT NULL CHECK (source IN ('studio','ci')),
  browser     text NOT NULL DEFAULT 'chromium' CHECK (browser IN ('chromium','firefox','webkit')),
  outcome     text NOT NULL CHECK (outcome IN ('passed','failed','flaky')),
  started_at  timestamptz NOT NULL,
  finished_at timestamptz NOT NULL,
  duration_ms integer NOT NULL,
  attempts    smallint NOT NULL DEFAULT 1,
  actor_id    uuid REFERENCES users(id) ON DELETE SET NULL,
  batch_id    text REFERENCES run_batches(id) ON DELETE CASCADE,
  ci_commit   text,
  error       text,
  failed_step integer,
  steps       jsonb NOT NULL                        -- [{actionId,index,name,status,durationMs,healed,error,visual}]
);

CREATE TABLE heal_records (
  run_id      text NOT NULL REFERENCES run_records(id) ON DELETE CASCADE,
  heal_id     text NOT NULL,
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id  uuid NOT NULL,
  action_id   text NOT NULL,
  step_index  integer NOT NULL,
  step_name   text NOT NULL,
  source      text NOT NULL CHECK (source IN ('fallback','ai')),
  status      text NOT NULL CHECK (status IN ('pending','accepted','rejected')),
  auto        boolean NOT NULL DEFAULT false,
  confidence  real,
  model       text,
  locator     text,
  risk_flags  text[],
  decided_at  timestamptz,
  decided_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  PRIMARY KEY (run_id, heal_id)
);

CREATE INDEX ON run_records (tenant_id, project_id, started_at DESC);
CREATE INDEX ON run_records (tenant_id, project_id, test_id, started_at DESC);
CREATE INDEX ON run_records (tenant_id, project_id, browser, started_at DESC);
CREATE INDEX ON run_batches (tenant_id, project_id, started_at DESC);
CREATE INDEX ON heal_records (tenant_id, project_id, decided_at DESC);

-- Alert integrations (Slack, Teams, Jira, webhooks) per workspace.
CREATE TABLE integrations (
  id             text PRIMARY KEY,
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id     uuid NOT NULL,                     -- workspace
  kind           text NOT NULL,                     -- provider id: slack | teams | jira | webhook | ...
  name           text NOT NULL,
  enabled        boolean NOT NULL DEFAULT true,
  events         text[] NOT NULL,
  filters        jsonb NOT NULL DEFAULT '{}',       -- {sources, branches}
  cooldown_min   integer NOT NULL DEFAULT 60,
  config         jsonb NOT NULL DEFAULT '{}',       -- non-secret settings only
  secrets        jsonb,                             -- sealed {healwright:'enc-v1',...}; per-tenant KMS key
  secret_hints   jsonb NOT NULL DEFAULT '{}',
  last_delivery  jsonb,
  created_at     timestamptz NOT NULL DEFAULT now(),
  created_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  updated_by     uuid REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE integration_state (                  -- cool-downs, failing markers, Jira issue per test
  integration_id text NOT NULL REFERENCES integrations(id) ON DELETE CASCADE,
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  key            text NOT NULL,
  at             timestamptz NOT NULL,
  issue_key      text,
  PRIMARY KEY (integration_id, key)
);

CREATE TABLE integration_deliveries (
  id             text PRIMARY KEY,
  integration_id text NOT NULL REFERENCES integrations(id) ON DELETE CASCADE,
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id     uuid NOT NULL,
  at             timestamptz NOT NULL,
  kind           text NOT NULL,
  ok             boolean NOT NULL,
  attempts       integer NOT NULL,
  status         integer,
  detail         text,                              -- secret-free summary
  tests          integer NOT NULL DEFAULT 0,
  is_test        boolean NOT NULL DEFAULT false
);

-- Environment profiles (dev, staging, production) per workspace. Secrets are sealed
-- with the tenant key and bound to (environment id, workspace id).
CREATE TABLE environments (
  id            text PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id    uuid NOT NULL,
  name          text NOT NULL,
  base_url      text,
  variables     jsonb NOT NULL DEFAULT '{}',
  secrets       jsonb,                             -- sealed blob, never returned by the API
  secret_hints  jsonb NOT NULL DEFAULT '{}',
  color         text,
  is_default    boolean NOT NULL DEFAULT false,
  protected     boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL,
  created_by    text NOT NULL,
  updated_at    timestamptz NOT NULL,
  updated_by    text NOT NULL,
  UNIQUE (tenant_id, project_id, lower(name))
);
CREATE UNIQUE INDEX ON environments (tenant_id, project_id) WHERE is_default;
ALTER TABLE run_records ADD COLUMN environment text;

CREATE INDEX ON integrations (tenant_id, project_id);
CREATE INDEX ON integration_deliveries (tenant_id, integration_id, at DESC);

-- QA test planner: source documents, custom knowledge packs, test plans (src/planner).
CREATE TABLE planner_documents (
  id          text PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id  uuid NOT NULL,
  title       text NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('requirements','implementation','policy','other')),
  origin      text NOT NULL CHECK (origin IN ('pdf','text','confluence')),
  source_url  text,
  file_name   text,
  pages       integer,
  text_ref    text NOT NULL,                        -- object storage key (tenant-encrypted); text is not kept in the row
  chars       integer NOT NULL,
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL,
  updated_at  timestamptz NOT NULL
);
CREATE TABLE planner_domain_packs (
  id          text PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id  uuid NOT NULL,
  name        text NOT NULL,
  pack        jsonb NOT NULL,                       -- workflows, rules, regulations, risks, cases, keywords
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL
);
CREATE TABLE test_plans (
  id          text PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id  uuid NOT NULL,
  name        text NOT NULL,
  generator   jsonb NOT NULL,                       -- {kind: ai|rules, model, ms}
  inputs      jsonb NOT NULL,
  plan        jsonb NOT NULL,                       -- summary, scope, strategy, requirements, limits, risks, cases, questions, notes
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL,
  updated_at  timestamptz NOT NULL
);
CREATE INDEX ON planner_documents (tenant_id, project_id, created_at DESC);
CREATE INDEX ON planner_domain_packs (tenant_id, project_id);
CREATE INDEX ON test_plans (tenant_id, project_id, created_at DESC);

-- Team defect style (learned from the team's Jira defects and from reviewers' corrections)
CREATE TABLE defect_styles (
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id  uuid NOT NULL,                        -- workspace
  version     integer NOT NULL,
  source      jsonb NOT NULL,                       -- integration, project key, JQL, severity field, counts
  fingerprints jsonb NOT NULL,                      -- issue shapes (titles, headings, fields), never full descriptions
  ai_conventions jsonb NOT NULL,
  overrides   jsonb NOT NULL,
  corrections jsonb NOT NULL,
  style       jsonb NOT NULL,                       -- computed profile
  updated_at  timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, project_id)
);
CREATE TABLE defect_drafts (
  id          text PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id  uuid NOT NULL,
  run_id      text NOT NULL,
  draft       jsonb NOT NULL,                       -- summary, description, fields, notes, writer, filed
  created_at  timestamptz NOT NULL
);
CREATE INDEX ON defect_drafts (tenant_id, project_id, created_at DESC);

CREATE INDEX ON test_cases (tenant_id, project_id);
CREATE INDEX ON comments (tenant_id, test_id, created_at);
CREATE INDEX ON activity_events (tenant_id, project_id, at DESC);
CREATE INDEX ON activity_events (tenant_id, test_id, at DESC);
CREATE INDEX ON test_executions (tenant_id, test_id, started_at DESC);
CREATE INDEX ON execution_logs (execution_id, ts);

-- Script suites: existing tests in any language, run on demand or on a schedule (docs/SCRIPTS.md).
-- Uploaded files live in object storage keyed by (tenant_id, suite id); run output logs likewise.
CREATE TABLE script_suites (
  id            text PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id    uuid NOT NULL,
  name          text NOT NULL,
  runtime       text NOT NULL,
  source        jsonb NOT NULL,                      -- {kind: upload|git|none, ...}
  config        jsonb NOT NULL,                      -- setup, command, results, env, image, useGrid, timeoutMinutes, notify
  secret_env    jsonb,                               -- sealed with the tenant key, bound to the suite id
  enabled       boolean NOT NULL DEFAULT true,
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL,
  updated_by    text NOT NULL,
  updated_at    timestamptz NOT NULL
);
CREATE TABLE script_schedules (
  id            text PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  suite_id      text NOT NULL REFERENCES script_suites(id) ON DELETE CASCADE,
  cron          text NOT NULL,
  timezone      text NOT NULL DEFAULT 'UTC',
  enabled       boolean NOT NULL DEFAULT true,
  env           jsonb,
  next_run_at   timestamptz,                         -- schedulers claim due rows with FOR UPDATE SKIP LOCKED
  last_run_at   timestamptz,
  last_skip     jsonb
);
CREATE TABLE script_runs (
  id            text PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id    uuid NOT NULL,
  suite_id      text NOT NULL REFERENCES script_suites(id) ON DELETE CASCADE,
  trigger       text NOT NULL,                       -- manual | schedule | api
  schedule_id   text,
  actor_id      text NOT NULL,
  status        text NOT NULL,                       -- queued | running | passed | failed | error | timeout | cancelled
  queued_at     timestamptz NOT NULL,
  started_at    timestamptz,
  finished_at   timestamptz,
  exit_code     int,
  reason        text,
  commit_sha    text,
  executor      text NOT NULL,
  totals        jsonb,
  tests         jsonb NOT NULL DEFAULT '[]',
  log_tail      text,
  batch_id      text,                                -- run_batches row the results went into
  notified      jsonb
);
CREATE INDEX ON script_suites (tenant_id, project_id);
CREATE INDEX ON script_schedules (next_run_at) WHERE enabled;
CREATE INDEX ON script_runs (tenant_id, project_id, queued_at DESC);
CREATE INDEX ON script_runs (suite_id, queued_at DESC);

-- Synthetic monitors: one action run N times from several locations at once (docs/MONITORING.md).
CREATE TABLE monitor_locations (                     -- regional runner agents; "local" (the studio) is built in
  id            text PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id    uuid NOT NULL,
  name          text NOT NULL,
  region        text,
  token_hash    text NOT NULL UNIQUE,                -- sha256 of the agent token (shown once)
  token_hint    text NOT NULL,
  enabled       boolean NOT NULL DEFAULT true,
  agent         jsonb,                               -- version, hostname, platform, browser, last_seen_at
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL
);
CREATE TABLE monitors (
  id            text PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id    uuid NOT NULL,
  name          text NOT NULL,
  target        jsonb NOT NULL,                      -- {kind: http|page|test, ...}
  load          jsonb NOT NULL,                      -- iterations, concurrency, intervalMs, timeoutMs
  thresholds    jsonb NOT NULL,                      -- loadP95Ms, finishP95Ms, maxFailurePct
  locations     text[] NOT NULL,
  environment_id text,
  schedules     jsonb NOT NULL DEFAULT '[]',         -- a database scheduler claims due ones with FOR UPDATE SKIP LOCKED
  notify        jsonb NOT NULL DEFAULT '[]',
  enabled       boolean NOT NULL DEFAULT true,
  last_run      jsonb,
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL,
  updated_by    text NOT NULL,
  updated_at    timestamptz NOT NULL
);
CREATE TABLE monitor_runs (
  id            text PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id    uuid NOT NULL,
  monitor_id    text NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
  trigger       text NOT NULL,                       -- manual | schedule | api
  actor_id      text NOT NULL,
  status        text NOT NULL,                       -- queued | running | passed | failed | error | cancelled
  queued_at     timestamptz NOT NULL,
  start_at      timestamptz NOT NULL,                -- shared start time for every location
  finished_at   timestamptz,
  target        jsonb NOT NULL,
  locations     jsonb NOT NULL,                      -- per location: status, iterations, stats, breaches
  stats         jsonb
);
CREATE INDEX ON monitors (tenant_id, project_id);
CREATE INDEX ON monitor_locations (tenant_id, project_id);
CREATE INDEX ON monitor_runs (tenant_id, project_id, queued_at DESC);
CREATE INDEX ON monitor_runs (monitor_id, queued_at DESC);

-- Tenant isolation
ALTER TABLE test_cases ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON test_cases USING (tenant_id = current_setting('app.tenant_id')::uuid);
-- (repeat for every tenant-owned table)

-- Server logs during runs (src/logs): connected logging tools per workspace.
CREATE TABLE log_sources (
  id             text PRIMARY KEY,
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id     uuid NOT NULL,                     -- workspace
  kind           text NOT NULL,                     -- splunk | loki | datadog | elastic | http | ...
  name           text NOT NULL,
  enabled        boolean NOT NULL DEFAULT true,
  config         jsonb NOT NULL DEFAULT '{}',       -- non-secret settings only
  secrets        jsonb,                             -- sealed; per-tenant KMS key
  secret_hints   jsonb NOT NULL DEFAULT '{}',
  query          text NOT NULL DEFAULT '',
  min_level      text NOT NULL DEFAULT 'error',
  environments   text[] NOT NULL DEFAULT '{}',
  pad_before_sec integer NOT NULL DEFAULT 5,
  pad_after_sec  integer NOT NULL DEFAULT 5,
  last_check     jsonb,
  created_at     timestamptz NOT NULL DEFAULT now(),
  created_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  updated_by     uuid REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX log_sources_project ON log_sources (tenant_id, project_id);

-- Errors seen in runs, by fingerprint, and what the team decided about each.
CREATE TABLE known_log_errors (
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id     uuid NOT NULL,
  fingerprint    text NOT NULL,                     -- lf_<16 hex>
  pattern        text NOT NULL,
  sample         text NOT NULL,                     -- masked, clipped
  service        text,
  level          text NOT NULL,
  first_seen     timestamptz NOT NULL,
  last_seen      timestamptz NOT NULL,
  failed_runs    integer NOT NULL DEFAULT 0,
  passed_runs    integer NOT NULL DEFAULT 0,
  tests          jsonb NOT NULL DEFAULT '[]',
  last_run_id    text,
  decision       jsonb,                             -- {action, issueKey, issueUrl, note, by, at, origin, reviewed}
  history        jsonb NOT NULL DEFAULT '[]',
  PRIMARY KEY (tenant_id, project_id, fingerprint)
);
CREATE INDEX known_log_errors_recent ON known_log_errors (tenant_id, project_id, last_seen DESC);

-- AI agent testing (docs/AGENT_TESTING.md): agents under test, golden-set suites, runs.
CREATE TABLE agent_targets (
  id             text PRIMARY KEY,
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id     uuid NOT NULL,
  name           text NOT NULL,
  kind           text NOT NULL CHECK (kind IN ('directline', 'openai', 'http')),
  settings       jsonb NOT NULL,                    -- directLine / openai / http settings
  secrets        jsonb,                             -- sealed, bound to (tenant, project, id)
  secret_hint    text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  created_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX agent_targets_project ON agent_targets (tenant_id, project_id);

CREATE TABLE agent_suites (
  id             text PRIMARY KEY,
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id     uuid NOT NULL,
  name           text NOT NULL,
  description    text,
  target_id      text REFERENCES agent_targets(id) ON DELETE SET NULL,
  cases          jsonb NOT NULL,                    -- [{id, name, category, knowledge, turns: [{user, expected, checks}]}]
  settings       jsonb NOT NULL,
  gates          jsonb,
  created_at     timestamptz NOT NULL DEFAULT now(),
  created_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX agent_suites_project ON agent_suites (tenant_id, project_id);

CREATE TABLE agent_runs (
  id             text PRIMARY KEY,
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id     uuid NOT NULL,
  suite_id       text NOT NULL REFERENCES agent_suites(id) ON DELETE CASCADE,
  status         text NOT NULL,
  trigger        text NOT NULL,
  started_by     text NOT NULL,
  started_at     timestamptz NOT NULL,
  finished_at    timestamptz,
  release        text,
  build          text,
  summary        jsonb NOT NULL,                    -- pass rate, scores, gates
  cases          jsonb NOT NULL                     -- transcripts and check results (object storage past a size limit)
);
CREATE INDEX agent_runs_suite ON agent_runs (tenant_id, project_id, suite_id, started_at DESC);

-- AI provider and model per workspace (src/ai/workspace.ts). No row = the studio default.
CREATE TABLE workspace_ai (
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id     uuid NOT NULL,                     -- workspace
  mode           text NOT NULL,                     -- custom | off
  settings       jsonb,                             -- {provider, model, baseUrl, apiVersion, region, jsonMode, vision}; no secrets
  secrets        jsonb,                             -- sealed; per-tenant KMS key; bound to the workspace id
  secret_hints   jsonb NOT NULL DEFAULT '{}',
  updated_at     timestamptz NOT NULL DEFAULT now(),
  updated_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  PRIMARY KEY (tenant_id, project_id)
);

-- Company MCP servers connected to a workspace (src/mcp/types.ts). Tool permissions are pinned to a
-- fingerprint of each tool's definition; a changed definition blocks the tool until an owner approves it again.
CREATE TABLE mcp_servers (
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  id             text NOT NULL,
  project_id     uuid NOT NULL,                     -- workspace
  key            text NOT NULL,                     -- name steps use ("orders"); same in healwright.mcp.json
  name           text NOT NULL,
  description    text,
  enabled        boolean NOT NULL DEFAULT true,
  catalog_id     text,                              -- operator catalog entry (MCP_SERVERS_FILE); address and sign-in come from there
  transport      text NOT NULL,                     -- http | sse | stdio (stdio: catalog only)
  url            text,
  auth           jsonb NOT NULL,                    -- {kind, headerName, tokenUrl, clientId, scope, audience}; no secrets
  secrets        jsonb,                             -- sealed; per-tenant KMS key; bound to workspace, server and host
  secret_hints   jsonb NOT NULL DEFAULT '{}',
  timeout_sec    integer NOT NULL DEFAULT 30,
  tools          jsonb NOT NULL DEFAULT '[]',       -- as last listed
  tools_at       timestamptz,
  server_info    jsonb,
  policies       jsonb NOT NULL DEFAULT '{}',       -- per tool: {tests, ai, readOnly, pin, approved, by, at}
  last_check     jsonb,
  created_at     timestamptz NOT NULL DEFAULT now(),
  created_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  updated_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, project_id, key)
-- Release readiness (src/readiness): definition of done, releases, hash-chained audit trail.
CREATE TABLE readiness_templates (
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id     uuid NOT NULL,                     -- workspace
  criteria       jsonb NOT NULL,
  signoffs       jsonb NOT NULL,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  updated_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  PRIMARY KEY (tenant_id, project_id)
);
CREATE TABLE releases (
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id     uuid NOT NULL,
  id             text NOT NULL,
  name           text NOT NULL,
  status         text NOT NULL,                     -- open | approved | rejected | released | cancelled
  target_date    date,
  body           jsonb NOT NULL,                    -- criteria, slots, signoffs, waivers, attestations, snapshot
  created_at     timestamptz NOT NULL DEFAULT now(),
  created_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX releases_ws ON releases (tenant_id, project_id, created_at DESC);
-- Append-only: grant INSERT/SELECT only to the app role. Append in a transaction that locks the
-- workspace's last row (SELECT … ORDER BY seq DESC LIMIT 1 FOR UPDATE) to read prev_hash.
CREATE TABLE audit_entries (
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id     uuid NOT NULL,
  seq            bigint NOT NULL,
  at             timestamptz NOT NULL,
  actor_id       text NOT NULL,
  actor_name     text NOT NULL,
  action         text NOT NULL,
  target_type    text NOT NULL,
  target_id      text NOT NULL,
  summary        text NOT NULL,
  details        jsonb,
  prev_hash      text NOT NULL,
  hash           text NOT NULL,
  PRIMARY KEY (tenant_id, project_id, seq)
);
CREATE INDEX audit_target ON audit_entries (tenant_id, project_id, target_id, seq);

-- Stakeholder digests and read-only share links (src/reports).
CREATE TABLE digest_schedules (
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id     uuid NOT NULL,
  id             text NOT NULL,
  body           jsonb NOT NULL,                    -- name, audience, cron, timezone, days, integrationIds, links, lastSent
  enabled        boolean NOT NULL DEFAULT true,
  next_run_at    timestamptz,
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX digest_due ON digest_schedules (next_run_at) WHERE enabled;
CREATE TABLE share_links (
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id     uuid NOT NULL,
  id             text NOT NULL,
  token_hash     text NOT NULL UNIQUE,              -- sha256 of the token; the token itself is never stored
  kind           text NOT NULL,                     -- release | digest
  target         jsonb NOT NULL,                    -- {targetId} or {audience, days}
  label          text NOT NULL,
  expires_at     timestamptz NOT NULL,
  revoked_at     timestamptz,
  views          integer NOT NULL DEFAULT 0,
  created_at     timestamptz NOT NULL DEFAULT now(),
  created_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  PRIMARY KEY (tenant_id, id)
);

-- Feature switches per workspace (src/features). Features not in choices follow the catalog's defaults.
CREATE TABLE workspace_features (
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id     uuid NOT NULL,                     -- workspace
  choices        jsonb NOT NULL DEFAULT '{}',       -- {"grid": true, "planner": false}
  updated_at     timestamptz NOT NULL DEFAULT now(),
  updated_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  PRIMARY KEY (tenant_id, project_id)
);

-- Passwords a person asked to have remembered for one recorded test (src/envs/remembered.ts).
CREATE TABLE remembered_secrets (
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id     uuid NOT NULL,
  test_id        text NOT NULL,
  names          text[] NOT NULL,                   -- variable names, never values
  origins        text[] NOT NULL,                   -- sites the values may be typed on
  sealed         jsonb NOT NULL,                    -- sealed blob, bound to test and workspace; never returned by the API
  saved_at       timestamptz NOT NULL,
  saved_by       uuid REFERENCES users(id) ON DELETE SET NULL,
  PRIMARY KEY (tenant_id, test_id)
);

-- Website check-ups (src/sitecheck). The last 20 per workspace are kept.
CREATE TABLE site_checks (
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id     uuid NOT NULL,
  id             text NOT NULL,
  url            text NOT NULL,
  status         text NOT NULL CHECK (status IN ('running','done','stopped','failed')),
  result         jsonb NOT NULL,                    -- pages, findings, linksChecked, blocked, cutShort
  started_at     timestamptz NOT NULL,
  finished_at    timestamptz,
  started_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX site_checks_project ON site_checks (tenant_id, project_id, started_at DESC);

-- Websites checked every week (src/server/sitechecks.ts).
CREATE TABLE site_watches (
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id     uuid NOT NULL,
  id             text NOT NULL,
  url            text NOT NULL,
  notify         text[] NOT NULL DEFAULT '{}',      -- integration ids
  next_at        timestamptz NOT NULL,
  recheck_at     timestamptz,                       -- did not open: looked at again before telling anybody
  down           boolean NOT NULL DEFAULT false,
  last_check_id  text,
  problem        text,
  created_at     timestamptz NOT NULL,
  created_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, project_id, url)
);
CREATE INDEX site_watches_due ON site_watches (next_at);

-- Tables of test data per workspace. Tests hold a copy of the rows; data_set_id says which table it follows.
CREATE TABLE data_sets (
  id            text PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id    uuid NOT NULL,
  name          text NOT NULL,
  rows          jsonb NOT NULL,
  source        jsonb,                             -- file name and format it came from
  created_at    timestamptz NOT NULL,
  created_by    text NOT NULL,
  updated_at    timestamptz NOT NULL,
  updated_by    text NOT NULL
);
CREATE UNIQUE INDEX ON data_sets (tenant_id, project_id, lower(name));
