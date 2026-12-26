import { agentTestCmd } from './agents.js';
import { mcpServerCmd } from './mcpserver.js';
import { bugScoreCmd } from './bugscore.js';
import { faultServerCmd } from './faults.js';
import { cliJudge, judgeEvalCmd, JudgeConfigError } from './judge.js';
import { listDevices, parseDeviceOverride } from '../mobile/devices.js';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { EXPORT_FORMATS, EXPORT_TARGETS, checkVersion, exportTarget, exportTest, testPathInProject, type ExportTarget } from '../codegen/export/index.js';
import { fileURLToPath } from 'node:url';
import { aiFromEnv } from '../ai/claude.js';
import { autoHealPolicyFromEnv } from '../ai/guard.js';
import type { AiModel } from '../ai/types.js';
import type { A11yImpact, A11yMode, A11yOptions } from '../a11y/types.js';
import { STANDARD_TAGS, type A11yStandard } from '../a11y/standards.js';
import { a11ySummary } from '../a11y/scan.js';
import { ConfigError, FileSource, ServerSource, StoreSource, filterTests, type TestSource } from '../ci/sources.js';
import { PROJECT_FRAMEWORKS, PROJECT_LANGUAGES, PROJECT_LAYOUTS, exportProject, projectOptions, type ProjectOptions } from '../codegen/project/index.js';
import { uploadReader } from '../codegen/project/uploads.js';
import { QUARANTINE_MODES, detectCi, exitCodeFor, expandDataRows, exportBaselines, exportTests, runSuite, vaultFor, type QuarantineMode, type RunOptions } from '../ci/runner.js';
import { MAX_RETRIES, MAX_RETRY_DELAY_MS, isRetryOn, type RetryOn } from '../triage/retry.js';
import { loadRowsFile, type DataRow } from '../data/rows.js';
import { newSeed } from '../data/generators.js';
import { FileSnapshotStore, type SnapshotStore } from '../visual/store.js';
import { consoleLine, publishToGitHub, triageLines, writeReports } from '../ci/reporters.js';
import { uploadReport } from '../ci/upload.js';
import { applyFixes, healthScore, lintSuite, lintTest } from '../lint/doctor.js';
import { durationsFrom, failedIds, mergeReports, parseShard, readReport, shardTests } from '../ci/select.js';
import type { LoadedTest, RunReport } from '../ci/types.js';
import { gitChanges, pullRequestChanges, type Changes } from '../ci/changes.js';
import { GitHubError, findPullRequest, gitHubFromEnv, type GitHubClient, type PullRequestRef } from '../ci/github.js';
import { proofLine, proveTests, unproven } from '../ci/prove.js';
import { parseImpactMap, selectByChange, type Selection } from '../ci/impact.js';
import { commentBody, commentMarker, upsertComment } from '../ci/prComment.js';
import { desktopCmd } from '../desktop/cli.js';
import { DEFAULT_ENV_FILE, pickEnvironment, readEnvFile } from '../envs/file.js';
import { EnvironmentError, type ResolvedEnvironment } from '../envs/types.js';
import { resolveFlows } from '../flows/resolve.js';
import type { BrowserChannel, BrowserName, NetworkRule, TestCase, WebDriverTarget } from '../model/actions.js';
import { browserFamily, webDriverOrigin } from '../replay/webdriverTarget.js';
import { NETWORK_PRESETS, checkNetworkRules } from '../network/rules.js';
import { BROWSER_CHANNELS, browserInfo, browserInstalled, channelInfo, channelInstallHint, channelInstalled, channelLabel, isBrowserChannel, parseBrowsers, playwrightVersion } from '../recorder/browser.js';
import { checkPolicy } from '../exceptions/validate.js';
import { ExceptionRuleError, type ExceptionPolicy } from '../exceptions/types.js';

/** Exception rules for CI runs (export it from the studio's Exceptions page). */
import { loadLogsFile, LogsFileError } from '../logs/file.js';
import { loadMcpFile } from '../mcp/file.js';
import { McpConfigError } from '../mcp/service.js';
import { McpError } from '../mcp/types.js';
import { createHttpClient } from '../integrations/http.js';
const DEFAULT_EXCEPTIONS_FILE = 'healwright.exceptions.json';
const DEFAULT_LOGS_FILE = 'healwright.logs.json';
const DEFAULT_MCP_FILE = 'healwright.mcp.json';
const DEFAULT_IMPACT_FILE = 'healwright.impact.json';
import { runScriptsCmd, suiteCmd } from './suites.js';
import { agentCmd, monitorCmd } from './monitor.js';
import { backupCmd } from './backup.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export const EXIT = { OK: 0, TESTS_FAILED: 1, CONFIG_ERROR: 2 } as const;

const HELP = `healwright: run recorded tests headlessly (CI) and export them

Usage:
  healwright run [test files or folders...] [options]
  healwright export --out <folder> (--data-dir <dir> | --server <url>) [--format <id>] [--framework-version <v>]
                           Test files for "healwright run" (default), or code for another framework:
                           --format selenium-java|selenium-python|selenium-js|selenium-csharp|webdriverio|cypress|
                           playwright-ts|playwright-python|playwright-java|playwright-csharp (see --list-formats).
                           Writes the project file too (pom.xml, requirements.txt…) pinned to --framework-version.
  healwright export --out <folder> --format project [--language java|typescript|python]
                           [--framework selenium|playwright|appium] [--layout split|single] [--name <text>]
                           [--package <java package>] [--overwrite]
                           All tests as one complete code project: feature files, step definitions, locators,
                           helpers and build files (docs/CODE_PROJECTS.md). Changed files are kept unless --overwrite.
  healwright upload <results.json> --upload <studio url> [--workspace <id>] [--token <token>]
  healwright lint [test files or folders...] [--fix] [--format text|json] [--max-warnings <n>]
  healwright desktop <record|import|code|doctor> ...   Windows desktop app tests (healwright desktop --help)
  healwright merge <results.json...> [--report-dir <dir>]   (combine shard reports into one)
  healwright browsers      Browser engines and branded browsers (Chrome, Edge) installed here, and the Playwright version
  healwright quarantine <add|remove|list> [test files or folders...] [--reason <text>]
                           Mark known-flaky tests: they still run, but their failures do not fail the build
  healwright suite <list|run|upload> --server <url>   Script suites: your existing tests in any language,
                           run on a studio and on a schedule (healwright suite --help)
  healwright monitor <url | test.json> [-n 100] [-c 10]
                           Run one action many times and print status, load and finish times
                           (min/avg/p95/max); also monitor list|run on a studio (healwright monitor --help)
  healwright agent --server <url> --token <hwa_…>
                           A regional runner for synthetic monitors (healwright agent --help)
  healwright agent-test <suite.json | golden-set.csv> --directline-secret <s> | --openai-url <url> …
                           Test a chat agent (Copilot Studio over Direct Line, OpenAI-compatible or any JSON
                           chat API): replies, topics, variables, citations, tool calls (healwright agent-test --help)
  healwright judge-eval [--set labelled.json]
                           Compare one AI judge, the jury and the jury with a chair on transcripts a person
                           labelled (built-in 100, or your own) (healwright judge-eval --help)
  healwright fault-server [--port 4010] [--fault lookup_order:isError]
                           A test MCP server and HTTP API that fail on purpose, for agent tools and Power
                           Automate flows (healwright fault-server --help)
  healwright bug-score [test files or folders...] --base-url <url>
                           Plant bugs in the data your pages receive and see which tests notice
                           (healwright bug-score --help)
  healwright mcp-server [test folder]
                           Let a coding agent (Claude Code, Cursor, Copilot) list, run and draft tests
                           (healwright mcp-server --help)
  healwright run-scripts [folder] [--suite <name>] [--file <path>]
                           Run the test scripts open in your IDE on a studio, with a suite's settings,
                           and stream the output here (healwright run-scripts --help)
  healwright backup <list|create|restore>
                           Backups of a studio's data, and going back to one (healwright backup --help)

Where tests come from (pick one):
  <paths...>               Exported test JSON files, or folders searched for *.json (recommended for CI)
  --data-dir <dir>         A studio data folder (read-only; encrypted stores need DATA_KEY)
  --server <url>           A running studio (token from --token or STUDIO_TOKEN)

Selecting tests:
  --tenant <id>            Tenant / data scope (default: HEALWRIGHT_TENANT or "default")
  --project <id>           Only tests in this project
  --grep <regex>           Only tests whose name or id matches
  --grep-invert <regex>    Skip tests whose name or id matches
  --list                   Print the selected tests and exit
  --last-failed <file>     Only tests that failed or were flaky in this results.json (fast re-run after a fix)
  --changed <ref | pr>     Only tests the change can affect: compared with a branch or commit (origin/main), or
                           "pr" for the GitHub pull request this workflow runs for. A changed file that
                           matches no test runs them all. See docs/PR_CHECK.md
  --impact-map <file>      Which files belong to which tests (default: ./healwright.impact.json if present)
  --history <file>         results.json from an earlier run; with --changed, tests that failed there run too
  --prove <n>              Run new and changed tests n times (with --changed), or every selected test n times
                           (without it), every second time with a slower server. A test that does not pass every
                           time fails the run. See docs/PROVE.md
  --no-slow-server         With --prove: never slow the server down
  --shard <i/n>            Run part i of n (one per CI machine); merge the parts with healwright merge
  --durations <file>       results.json from an earlier run, to balance shards by test duration

Running:
  --env <name>             Environment profile (dev, staging…) from the environments file: base URL,
                           variables, and secrets read from the CI variables it names (default: HEALWRIGHT_ENV,
                           else the profile marked "default", else none)
  --env-file <file>        Environment profiles (default: ./healwright.environments.json; export it from the
                           studio's Environments page)
  --confirm-protected      Allow running against a protected (production-like) environment
  --browser <list>         Engines to run every test in: chromium (default), firefox, webkit, or "all".
                           Comma-separated or repeated, e.g. --browser chromium,firefox. Each needs its
                           Playwright build: npx playwright install --with-deps firefox webkit
                           (default: HEALWRIGHT_BROWSERS)
  --channel <name>         Run the Chromium runs in an installed branded browser instead of Playwright's
                           Chromium: chrome, chrome-beta, chrome-dev, chrome-canary, msedge, msedge-beta,
                           msedge-dev or msedge-canary (default: HEALWRIGHT_CHANNEL). "healwright browsers"
                           lists what is installed.
  --base-url <url>         Run against another environment: replaces the origin tests were recorded on
                           (default: HEALWRIGHT_BASE_URL)
  --wait-for-site <sec>    Wait up to this long for the base URL to answer, e.g. a preview still deploying
  --workers <n>            Tests in parallel (default 1)
  --retries <n>            Re-run a failed test up to n times (max ${MAX_RETRIES}); passing on a re-run is reported
                           as flaky (default 0, or HEALWRIGHT_RETRIES)
  --retry-on <which>       Which failures get a re-run: transient (default) = environment problems, timeouts and
                           elements that never appeared; any = every failure. Product bugs (server 500s, page
                           errors), failed checks, visual changes and data clashes fail at once with transient.
  --retry-delay <sec>      Wait before a re-run; doubles on each further attempt, max 60 (default 0)
  --step-retries <n>       Re-try a failing step this many times inside one run before it fails (default 1)
  --quarantine <mode>      Quarantined tests: run (default; reported, never fail the build) | skip | off (count
                           them like any other test). Mark them with healwright quarantine or in the studio.
  --test-timeout <sec>     Wall-clock limit per test attempt (default 300)
  --step-timeout <sec>     Wait limit per step (default 10)
  --screenshots <mode>     on-failure (default) | every-step | off
  --block <url glob>       Block requests matching this pattern in every test (e.g. "**/*hotjar.com/**"),
                           may repeat. "--block trackers" blocks common analytics, ads and chat widgets.
  --exceptions <file>      Exception rules for every test (default: ./healwright.exceptions.json if present,
                           or HEALWRIGHT_EXCEPTIONS). Export it from the studio's Exceptions page.
  --no-builtin-handlers    Turn off the built-in exception handlers (popups, stale elements, network blips…)
  --logs <file>            Read server logs (Splunk, Loki, Datadog, Elasticsearch, any JSON API) for each test
                           and put errors next to the failing step (default: ./healwright.logs.json if present,
                           or HEALWRIGHT_LOGS). Secrets are \${ENV_VAR} references. See docs/LOGS.md.
  --no-logs                Do not read server logs, even when healwright.logs.json is present
  --mcp <file>             Company MCP servers for MCP tool steps (default: ./healwright.mcp.json if present).
                           Secrets are \${ENV} references; see docs/MCP.md
  --var <name=value>       Test variable, may repeat. Secrets come from environment variables, never flags.
  --data-rows <file>       Run every selected test once per row of this file: .csv, .txt, .xml, .json or .xlsx (columns are
                           variables); replaces the tests' own data rows
  --seed <seed>            Seed for generated data (\${fake.email}, \${unique}…). Each run prints its seed;
                           pass it back to reproduce the exact same values (default: HEALWRIGHT_SEED or random)
  --ai-healing <mode>      off (default) | suggest | auto. Needs an AI provider (AI_PROVIDER + key; see docs/AI-PROVIDERS.md).
                           suggest: heal the run and report the fix. auto: also write fixes that pass the
                           safety gate back to the test files (with --update-tests).
  --update-tests           Allow --ai-healing auto to rewrite single-test JSON files
  --fail-on-flaky          Exit 1 when a test only passed on a re-run
  --windows-driver <url>   WinAppDriver / Appium URL for Windows desktop tests
                           (default: the test's own, then WINDOWS_DRIVER_URL, APPIUM_URL, http://127.0.0.1:4723)
  --webdriver <url>        Replay web tests over W3C WebDriver on this server instead of in Playwright:
                           healwright's grid (http://host:3000/wd/hub), a Selenium Grid, a device cloud or a
                           driver such as chromedriver. Credentials go in the URL. (default: HEALWRIGHT_WEBDRIVER_URL)
  --webdriver-browser <b>  Browser to ask the server for, optionally with a version: chrome (default),
                           MicrosoftEdge, firefox, safari, chrome@147 (default: HEALWRIGHT_WEBDRIVER_BROWSER)
  --webdriver-platform <p> platformName capability, e.g. linux, windows, "Windows 11", mac
  --webdriver-caps <json>  Extra capabilities as JSON, or @file.json (vendor options such as goog:chromeOptions)
  --device <name>          Mobile web: run web tests on a phone/tablet profile, e.g. "Pixel 7",
                           "iPhone 15 landscape"; "desktop" turns a test's own emulation off.
                           "--device list" prints the profiles. (default: HEALWRIGHT_DEVICE)
                           Native app tests run through Appium at APPIUM_URL (default http://127.0.0.1:4723).

Accessibility (WCAG 2.2 AA by default, axe-core + keyboard check on elements the tests operate):
  --a11y                   Scan every page each test reaches (default: HEALWRIGHT_A11Y)
  --a11y-mode <mode>       pages (each URL once, default) | every-step (also dialogs and in-page states)
  --a11y-standard <std>    wcag22aa (default) | wcag21aa | wcag2aa | wcag2a
  --a11y-fail-on <impact>  Fail a test with violations at or above: critical | serious | moderate | minor.
                           Unset = report only (default: HEALWRIGHT_A11Y_FAIL_ON)
  --a11y-ignore <rules>    Comma-separated rule ids to skip (e.g. color-contrast), may repeat
  --a11y-best-practices    Also run axe best-practice rules (not WCAG requirements)
  --a11y-explain <n>       AI explanation and code fix for the top n violations per test. Needs an AI provider.
Visual snapshots:
  --snapshot-dir <dir>     Baseline images (default: __snapshots__ next to the test files, the studio's own
                           baselines with --data-dir or --server)
  --update-snapshots       Make this run's screenshots the baselines (new and changed). Review the images
                           before committing them.
  A snapshot step without a baseline fails, unless --update-snapshots is given.

Output:
  --report-dir <dir>       junit.xml, index.html, results.json and screenshots (default: healwright-report)
  --pr-comment             Write the result as one comment on the GitHub pull request, updated on every run
                           (token from HEALWRIGHT_GITHUB_TOKEN, GITHUB_TOKEN or GH_TOKEN)
  --allow-no-tests         Exit 0 when no tests match (default: exit 2)

Run history (flaky-test and AI-fix dashboard):
  --upload <url>           After the run, send results.json to this studio (default: HEALWRIGHT_UPLOAD_URL).
                           Needs the editor role; the token comes from --token or STUDIO_TOKEN.
                           A failed upload is a warning; it never changes the exit code.
  --workspace <id>         Workspace to file the run under (default: HEALWRIGHT_WORKSPACE or "default")

Test doctor (lint):
  Checks saved tests for fixed waits, fragile or ambiguous locators, missing checks, plain-text passwords,
  tokens in URLs, hard-coded sign-up data and steps copied across tests. Same test sources as run.
  --fix                    Apply the automatic fixes to single-test JSON files (passwords become secrets)
  --format <f>             text (default) | json
  --max-warnings <n>       Exit 1 when there are more warnings than this (default: only errors fail)

Exit codes: 0 all passed, 1 tests failed (lint: errors found), 2 configuration or usage error.
`;

export interface Io {
  out: (s: string) => void;
  err: (s: string) => void;
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Raw output without an added newline (streamed logs). Default: out() per line. */
  write?: (s: string) => void;
  /** Injected in tests: GitHub calls. */
  fetch?: typeof fetch;
  /** Injected in tests; the CLI otherwise builds Claude from the environment. */
  ai?: AiModel | null;
}

const defaultIo = (): Io => ({ out: (s) => console.log(s), err: (s) => console.error(s), write: (s) => { process.stdout.write(s); }, cwd: process.cwd(), env: process.env });

function int(v: string | undefined, name: string, min: number, fallback: number): number {
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min) throw new ConfigError(`--${name} must be a number >= ${min}`);
  return n;
}

function source(values: Record<string, unknown>, positionals: string[], io: Io, tenant: string): TestSource {
  const picked = [positionals.length > 0, !!values['data-dir'], !!values.server].filter(Boolean).length;
  if (picked === 0) throw new ConfigError('Say where the tests are: test files/folders, --data-dir or --server');
  if (picked > 1) throw new ConfigError('Use only one of: test paths, --data-dir, --server');
  if (values['data-dir']) return new StoreSource(path.resolve(io.cwd, String(values['data-dir'])), tenant);
  if (values.server) return new ServerSource(String(values.server), (values.token as string | undefined) ?? io.env.STUDIO_TOKEN);
  return new FileSource(positionals, io.cwd);
}

export async function main(argv: string[], io: Io = defaultIo()): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') { io.out(HELP); return cmd ? EXIT.OK : EXIT.CONFIG_ERROR; }
  if (cmd === '--version' || cmd === '-v') {
    io.out(JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version);
    return EXIT.OK;
  }
  try {
    if (cmd === 'run') return await run(rest, io);
    if (cmd === 'export') return await exportCmd(rest, io);
    if (cmd === 'browsers') return browsersCmd(io);
    if (cmd === 'upload') return await uploadCmd(rest, io);
    if (cmd === 'desktop') return await desktopCmd(rest, io);
    if (cmd === 'lint') return await lintCmd(rest, io);
    if (cmd === 'merge') return await mergeCmd(rest, io);
    if (cmd === 'quarantine') return await quarantineCmd(rest, io);
    if (cmd === 'suite' || cmd === 'suites') return await suiteCmd(rest, io);
    if (cmd === 'run-scripts') return await runScriptsCmd(rest, io);
    if (cmd === 'monitor' || cmd === 'monitors') return await monitorCmd(rest, io);
    if (cmd === 'agent') return await agentCmd(rest, io);
    if (cmd === 'fault-server') return await faultServerCmd(rest, io);
    if (cmd === 'agent-test' || cmd === 'agent-tests') return await agentTestCmd(rest, io, cliJudge(io));
    if (cmd === 'mcp-server') return await mcpServerCmd(rest, io);
    if (cmd === 'bug-score') return await bugScoreCmd(rest, io, { source, snapshots: snapshotStoreFor });
    if (cmd === 'backup') return await backupCmd(rest, io);
    if (cmd === 'judge-eval') return await judgeEvalCmd(rest, io);
    throw new ConfigError(`Unknown command "${cmd}". Try: healwright --help`);
  } catch (e) {
    if (e instanceof ConfigError || e instanceof JudgeConfigError || (e as { code?: string }).code?.startsWith('ERR_PARSE_ARGS')) {
      io.err(`healwright: ${(e as Error).message}`);
      return EXIT.CONFIG_ERROR;
    }
    throw e;
  }
}

const common = {
  'data-dir': { type: 'string' },
  server: { type: 'string' },
  token: { type: 'string' },
  tenant: { type: 'string' },
  project: { type: 'string' },
  grep: { type: 'string' },
  'grep-invert': { type: 'string' },
} as const;

const IMPACTS = ['critical', 'serious', 'moderate', 'minor'] as const;
const MODES = ['pages', 'every-step'] as const;

/** --a11y flags (or HEALWRIGHT_A11Y / HEALWRIGHT_A11Y_FAIL_ON) as replay options; undefined when off. */
function a11yOptions(values: Record<string, unknown>, env: NodeJS.ProcessEnv): A11yOptions | undefined {
  const envOn = env.HEALWRIGHT_A11Y && !['0', 'false', 'off', ''].includes(env.HEALWRIGHT_A11Y.toLowerCase());
  const mode = (values['a11y-mode'] as string | undefined) ?? (envOn && MODES.includes(env.HEALWRIGHT_A11Y as never) ? env.HEALWRIGHT_A11Y : undefined);
  const on = !!values.a11y || !!values['a11y-mode'] || !!envOn;
  if (!on) {
    for (const f of ['a11y-standard', 'a11y-fail-on', 'a11y-ignore', 'a11y-best-practices']) if (values[f] !== undefined) throw new ConfigError(`--${f} needs --a11y`);
    return undefined;
  }
  if (mode && !MODES.includes(mode as never)) throw new ConfigError('--a11y-mode must be pages or every-step');
  const standard = (values['a11y-standard'] as string | undefined) ?? 'wcag22aa';
  if (!(standard in STANDARD_TAGS)) throw new ConfigError(`--a11y-standard must be one of: ${Object.keys(STANDARD_TAGS).join(', ')}`);
  const failOn = (values['a11y-fail-on'] as string | undefined) ?? env.HEALWRIGHT_A11Y_FAIL_ON ?? undefined;
  if (failOn && !IMPACTS.includes(failOn as never)) throw new ConfigError(`--a11y-fail-on must be one of: ${IMPACTS.join(', ')}`);
  const ignoreRules = ((values['a11y-ignore'] as string[] | undefined) ?? []).flatMap((x) => x.split(',')).map((x) => x.trim()).filter(Boolean);
  return {
    mode: (mode ?? 'pages') as A11yMode,
    standard: standard as A11yStandard,
    ...(failOn ? { failOn: failOn as A11yImpact } : {}),
    ...(ignoreRules.length ? { ignoreRules } : {}),
    ...(values['a11y-best-practices'] ? { bestPractices: true } : {}),
  };
}

async function run(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true, strict: true,
    options: {
      ...common,
      list: { type: 'boolean' },
      'base-url': { type: 'string' },
      env: { type: 'string' },
      'env-file': { type: 'string' },
      'confirm-protected': { type: 'boolean' },
      browser: { type: 'string', multiple: true },
      channel: { type: 'string' },
      workers: { type: 'string' },
      retries: { type: 'string' },
      'retry-on': { type: 'string' },
      'retry-delay': { type: 'string' },
      'step-retries': { type: 'string' },
      quarantine: { type: 'string' },
      'test-timeout': { type: 'string' },
      'step-timeout': { type: 'string' },
      screenshots: { type: 'string' },
      var: { type: 'string', multiple: true },
      'data-rows': { type: 'string' },
      seed: { type: 'string' },
      block: { type: 'string', multiple: true },
      exceptions: { type: 'string' },
      'no-builtin-handlers': { type: 'boolean' },
      logs: { type: 'string' },
      'no-logs': { type: 'boolean' },
      mcp: { type: 'string' },
      'ai-healing': { type: 'string' },
      'update-tests': { type: 'boolean' },
      'fail-on-flaky': { type: 'boolean' },
      a11y: { type: 'boolean' },
      'a11y-mode': { type: 'string' },
      'a11y-standard': { type: 'string' },
      'a11y-fail-on': { type: 'string' },
      'a11y-ignore': { type: 'string', multiple: true },
      'a11y-best-practices': { type: 'boolean' },
      'a11y-explain': { type: 'string' },
      'snapshot-dir': { type: 'string' },
      'update-snapshots': { type: 'boolean' },
      'report-dir': { type: 'string' },
      'allow-no-tests': { type: 'boolean' },
      'last-failed': { type: 'string' },
      shard: { type: 'string' },
      changed: { type: 'string' },
      'impact-map': { type: 'string' },
      history: { type: 'string', multiple: true },
      prove: { type: 'string' },
      'no-slow-server': { type: 'boolean' },
      'pr-comment': { type: 'boolean' },
      'wait-for-site': { type: 'string' },
      durations: { type: 'string' },
      upload: { type: 'string' },
      workspace: { type: 'string' },
      'windows-driver': { type: 'string' },
      webdriver: { type: 'string' },
      'webdriver-browser': { type: 'string' },
      'webdriver-platform': { type: 'string' },
      'webdriver-caps': { type: 'string' },
      device: { type: 'string' },
    },
  });
  const env = io.env;
  const tenant = values.tenant ?? env.HEALWRIGHT_TENANT ?? 'default';
  const aiHealing = (values['ai-healing'] ?? 'off') as 'off' | 'suggest' | 'auto';
  if (!['off', 'suggest', 'auto'].includes(aiHealing)) throw new ConfigError('--ai-healing must be off, suggest or auto');
  const screenshots = (values.screenshots ?? 'on-failure') as 'on-failure' | 'every-step' | 'off';
  if (!['on-failure', 'every-step', 'off'].includes(screenshots)) throw new ConfigError('--screenshots must be on-failure, every-step or off');
  const variables: Record<string, string> = {};
  for (const kv of values.var ?? []) {
    const i = kv.indexOf('=');
    if (i < 1) throw new ConfigError(`--var expects name=value, got "${kv}"`);
    variables[kv.slice(0, i)] = kv.slice(i + 1);
  }
  const baseUrl = values['base-url'] ?? env.HEALWRIGHT_BASE_URL ?? undefined;
  if (baseUrl) { try { if (!/^https?:$/.test(new URL(baseUrl).protocol)) throw 0; } catch { throw new ConfigError(`--base-url must be an http(s) URL, got "${baseUrl}"`); } }
  let environment: ResolvedEnvironment | undefined;
  {
    const envName = values.env ?? env.HEALWRIGHT_ENV ?? undefined;
    const file = path.resolve(io.cwd, values['env-file'] ?? env.HEALWRIGHT_ENV_FILE ?? DEFAULT_ENV_FILE);
    const explicitFile = values['env-file'] !== undefined || env.HEALWRIGHT_ENV_FILE !== undefined;
    if (envName || explicitFile || existsSync(file)) {
      try {
        if (!existsSync(file) && envName) throw new ConfigError(`--env ${envName} needs an environments file: ${path.relative(io.cwd, file) || file} not found (export it from the studio's Environments page, or pass --env-file)`);
        const picked = pickEnvironment(readEnvFile(file), envName, env);
        environment = picked.env;
        if (environment?.protected && !values['confirm-protected']) throw new ConfigError(`"${environment.name}" is a protected environment; add --confirm-protected to run against it`);
        if (picked.missing.length) io.err(`healwright: warning: environment "${environment!.name}" needs CI variable(s) that are not set: ${picked.missing.join(', ')}`);
      } catch (e) { if (e instanceof EnvironmentError) throw new ConfigError(e.message); throw e; }
    }
  }
  const network: NetworkRule[] = [];
  for (const b of values.block ?? []) {
    if (b === 'trackers') network.push(...NETWORK_PRESETS.trackers.rules.map((r, i) => ({ ...r, id: `cli-trackers-${i + 1}` })));
    else network.push({ id: `cli-block-${network.length + 1}`, url: b, action: 'block' });
  }
  try { checkNetworkRules(network); } catch (e) { throw new ConfigError(`--block: ${(e as Error).message}`); }
  let exceptions: ExceptionPolicy | undefined;
  {
    const named = values.exceptions ?? env.HEALWRIGHT_EXCEPTIONS ?? undefined;
    const file = path.resolve(io.cwd, named ?? DEFAULT_EXCEPTIONS_FILE);
    if (named || existsSync(file)) {
      if (!existsSync(file)) throw new ConfigError(`--exceptions: ${path.relative(io.cwd, file) || file} not found (export it from the studio's Exceptions page)`);
      let raw: unknown;
      try { raw = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { throw new ConfigError(`--exceptions: cannot read ${path.relative(io.cwd, file) || file}: ${(e as Error).message}`); }
      try { exceptions = checkPolicy(raw); } catch (e) { if (e instanceof ExceptionRuleError) throw new ConfigError(`--exceptions: ${e.message}`); throw e; }
      io.out(`healwright: ${exceptions.rules.length} exception rule(s) from ${path.relative(io.cwd, file) || file}`);
    }
  }
  let logs: RunOptions['logs'];
  if (!values['no-logs']) {
    const named = values.logs ?? env.HEALWRIGHT_LOGS ?? undefined;
    const file = path.resolve(io.cwd, named ?? DEFAULT_LOGS_FILE);
    if (named || existsSync(file)) {
      const rel = path.relative(io.cwd, file) || file;
      if (!existsSync(file)) throw new ConfigError(`--logs: ${rel} not found`);
      let raw: unknown;
      try { raw = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { throw new ConfigError(`--logs: cannot read ${rel}: ${(e as Error).message}`); }
      let f;
      try { f = loadLogsFile(raw, env); } catch (e) { if (e instanceof LogsFileError) throw new ConfigError(`--logs: ${e.message}`); throw e; }
      if (f.sources.length) {
        logs = { sources: f.sources, book: f.book, http: createHttpClient({ allowedHosts: f.hosts, timeoutMs: 15_000 }) };
        io.out(`healwright: server logs from ${f.sources.map((s) => s.name).join(', ')} (${rel})`);
      }
    }
  }
  let mcp: Awaited<ReturnType<typeof loadMcpFile>>['runner'] | undefined;
  {
    const named = values.mcp ?? env.HEALWRIGHT_MCP ?? undefined;
    const file = path.resolve(io.cwd, named ?? DEFAULT_MCP_FILE);
    if (named || existsSync(file)) {
      const rel = path.relative(io.cwd, file) || file;
      if (!existsSync(file)) throw new ConfigError(`--mcp: ${rel} not found`);
      let raw: unknown;
      try { raw = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { throw new ConfigError(`--mcp: cannot read ${rel}: ${(e as Error).message}`); }
      try { mcp = loadMcpFile(raw, env).runner; } catch (e) { if (e instanceof McpConfigError || e instanceof McpError) throw new ConfigError(`--mcp: ${e.message}`); throw e; }
      io.out(`healwright: MCP servers ${mcp.keys.join(', ')} (${rel})`);
    }
  }
  let browsers: BrowserName[];
  try { browsers = parseBrowsers(values.browser ?? env.HEALWRIGHT_BROWSERS); } catch (e) { throw new ConfigError((e as Error).message); }
  const channelArg = values.channel ?? env.HEALWRIGHT_CHANNEL;
  if (channelArg && !isBrowserChannel(channelArg)) throw new ConfigError(`Unknown --channel "${channelArg}". Use one of: ${BROWSER_CHANNELS.join(', ')}`);
  const channel = channelArg as BrowserChannel | undefined;
  if (channel && !browsers.includes('chromium')) throw new ConfigError(`--channel ${channel} needs chromium in --browser (it replaces Playwright's Chromium with ${channelLabel(channel)})`);
  const webdriver = webDriverOption(values, env, io.cwd);
  if (webdriver) {
    if (values.browser) io.err('healwright: --browser is for Playwright runs; with --webdriver, pick the browser with --webdriver-browser');
    if (channel) throw new ConfigError('--channel is for Playwright runs; with --webdriver, pick the browser with --webdriver-browser (e.g. MicrosoftEdge)');
    browsers = [browserFamily(webdriver.browserName)];
  }
  const workers = int(values.workers, 'workers', 1, 1);
  const retries = int(values.retries ?? env.HEALWRIGHT_RETRIES, 'retries', 0, 0);
  if (retries > MAX_RETRIES) throw new ConfigError(`--retries must be at most ${MAX_RETRIES}`);
  const retryOn = (values['retry-on'] ?? env.HEALWRIGHT_RETRY_ON ?? 'transient') as RetryOn;
  if (!isRetryOn(retryOn)) throw new ConfigError('--retry-on must be transient or any');
  const retryDelayMs = Math.min(MAX_RETRY_DELAY_MS, int(values['retry-delay'], 'retry-delay', 0, 0) * 1000);
  const stepRetries = values['step-retries'] !== undefined ? int(values['step-retries'], 'step-retries', 0, 1) : undefined;
  if (stepRetries !== undefined && stepRetries > MAX_RETRIES) throw new ConfigError(`--step-retries must be at most ${MAX_RETRIES}`);
  const quarantine = (values.quarantine ?? env.HEALWRIGHT_QUARANTINE ?? 'run') as QuarantineMode;
  if (!QUARANTINE_MODES.includes(quarantine)) throw new ConfigError('--quarantine must be run, skip or off');
  const testTimeoutMs = int(values['test-timeout'], 'test-timeout', 1, 300) * 1000;
  const stepTimeoutMs = int(values['step-timeout'], 'step-timeout', 1, 10) * 1000;

  const accessibility = a11yOptions(values, env);
  const a11yExplain = values['a11y-explain'] !== undefined ? int(values['a11y-explain'], 'a11y-explain', 0, 0) : 0;
  if (a11yExplain && !accessibility) throw new ConfigError('--a11y-explain needs --a11y');
  let dataRows: DataRow[] | undefined;
  if (values['data-rows']) {
    try {
      const file = await loadRowsFile(path.resolve(io.cwd, values['data-rows']));
      dataRows = file.rows;
      for (const n of file.notes) io.err(`${values['data-rows']}: ${n}`);
    }
    catch (e) { throw new ConfigError(`Cannot read --data-rows ${values['data-rows']}: ${(e as Error).message}`); }
  }
  const seed = values.seed ?? env.HEALWRIGHT_SEED ?? newSeed();
  if (!/^[\w.-]{1,64}$/.test(seed)) throw new ConfigError('--seed must be 1-64 letters, digits, _ . or -');
  const device = values.device ?? env.HEALWRIGHT_DEVICE ?? undefined;
  if (device === 'list') {
    for (const d of listDevices()) io.out(`${d.name}\t${d.os}\t${d.kind}\t${d.viewport.width}x${d.viewport.height}${d.featured ? '\t*' : ''}`);
    return EXIT.OK;
  }
  if (device) { try { parseDeviceOverride(device); } catch (e) { throw new ConfigError(`--device: ${(e as Error).message}`); } }

  const src = source(values, positionals, io, tenant);
  const all = await src.load();
  // Shared steps (flows) run inside the tests that use them, never on their own.
  let tests = filterTests(all, { project: values.project, grep: values.grep, grepInvert: values['grep-invert'] }).filter((t) => t.test.kind !== 'flow');
  const flowLibrary = new Map(all.filter((t) => t.test.kind === 'flow').map((t) => [t.test.id, t.test]));
  const flows = (id: string) => flowLibrary.get(id);
  const earlier: RunReport[] = [];
  if (values['last-failed']) {
    const prev = readReport(path.resolve(io.cwd, values['last-failed']));
    earlier.push(prev);
    const ids = failedIds(prev);
    tests = tests.filter((t) => ids.has(t.test.id));
    io.out(`healwright: --last-failed: ${ids.size} test(s) failed or were flaky last time; ${tests.length} of them found`);
    if (!tests.length) { io.out('healwright: nothing to re-run'); return EXIT.OK; }
  }

  if (values['pr-comment'] && values.shard) throw new ConfigError('--pr-comment does not work with --shard: each part would overwrite the others');
  const prove = values.prove === undefined ? 0 : int(values.prove, 'prove', 2, 0);
  if (!Number.isInteger(prove) || prove > 100) throw new ConfigError('--prove must be a whole number from 2 to 100');
  if (values['no-slow-server'] && !prove) throw new ConfigError('--no-slow-server needs --prove');
  const waitForSite = int(values['wait-for-site'], 'wait-for-site', 0, 0);
  if (waitForSite && !(baseUrl ?? environment?.baseUrl)) throw new ConfigError('--wait-for-site needs --base-url');
  const gh = values['pr-comment'] || values.changed === 'pr' ? gitHubFromEnv(env, io.fetch) : undefined;
  const pull = values['pr-comment'] || values.changed === 'pr' ? await findPullRequest(env, gh) : undefined;
  let selection: Selection | undefined;
  if (values.changed && tests.length) {
    const picked = await pickChanged(values.changed, tests, all.filter((t) => t.test.kind === 'flow'), { map: values['impact-map'], history: values.history ?? [] }, io, gh, pull?.number);
    if (picked) { tests = picked.tests; selection = picked.selection; }
  } else if (!values.changed) for (const f of ['impact-map', 'history'] as const) if (values[f]) throw new ConfigError(`--${f} needs --changed`);

  if (values.durations) earlier.push(readReport(path.resolve(io.cwd, values.durations)));
  if (values.shard) {
    const shard = parseShard(values.shard);
    const before = tests.length;
    tests = shardTests(tests, shard, durationsFrom(earlier));
    io.out(`healwright: shard ${shard.index}/${shard.total}: ${tests.length} of ${before} test(s)`);
    if (!tests.length) { io.out('healwright: this shard has no tests'); return EXIT.OK; }
  }

  if (values.list) {
    const runs = expandDataRows(tests, dataRows);
    for (const t of tests) io.out(`${t.test.projectId}\t${t.test.id}\t${t.test.name}\t${t.source}${runs.filter((r) => r.test.id === t.test.id).length > 1 ? `\t${runs.filter((r) => r.test.id === t.test.id).length} data rows` : ''}`);
    io.out(`${tests.length} test(s)${runs.length !== tests.length ? `, ${runs.length} run(s) with data rows` : ''}`);
    return EXIT.OK;
  }
  if (!tests.length && !selection) {
    io.err(`healwright: no tests found in ${src.describe()}${all.length ? ' matching the filters' : ''}`);
    return values['allow-no-tests'] ? EXIT.OK : EXIT.CONFIG_ERROR;
  }
  // Browsers are only needed for web tests (Windows desktop tests run through the Windows driver).
  if (!webdriver && tests.some((t) => (t.test.platform ?? 'web') === 'web')) {
    const missingBrowsers = browsers.filter((b) => !browserInstalled(b));
    if (missingBrowsers.length) throw new ConfigError(`Browser not installed: ${missingBrowsers.join(', ')}. Install with: npx playwright install --with-deps ${missingBrowsers.join(' ')}`);
    if (channel && !channelInstalled(channel)) throw new ConfigError(channelInstallHint(channel));
  }

  let ai: AiModel | undefined;
  if (aiHealing !== 'off') {
    ai = io.ai === undefined ? aiFromEnv() : io.ai ?? undefined;
    if (!ai) io.err('healwright: --ai-healing needs an AI provider (ANTHROPIC_API_KEY, OPENAI_API_KEY, AZURE_OPENAI_*, GEMINI_API_KEY, or AI_PROVIDER=bedrock/ollama...; see docs/AI-PROVIDERS.md); continuing without AI healing');
  }
  let advisor: AiModel | undefined;
  if (a11yExplain) {
    advisor = ai ?? (io.ai === undefined ? aiFromEnv() : io.ai ?? undefined);
    if (!advisor) io.err('healwright: --a11y-explain needs an AI provider (see docs/AI-PROVIDERS.md); continuing without AI accessibility advice');
  }
  if (values['update-tests'] && aiHealing !== 'auto') io.err('healwright: --update-tests only applies with --ai-healing auto; ignoring it');
  const missing = vaultFor(tests.map((t) => { try { return resolveFlows(t.test, flows); } catch { return t.test; } }), env).missing.filter((n) => environment?.secrets[n] === undefined);
  if (missing.length) io.err(`healwright: warning: secret environment variable(s) not set: ${missing.join(', ')}. Steps that need them will fail.`);

  const snapshots = {
    store: snapshotStoreFor(src, values['snapshot-dir'], positionals, io.cwd, tenant),
    missing: 'fail' as const,
    update: !!values['update-snapshots'],
  };
  const reportDir = path.resolve(io.cwd, values['report-dir'] ?? 'healwright-report');
  const artifactsDir = path.join(reportDir, 'artifacts');
  const ci = detectCi(env);
  const runCount = expandDataRows(tests, dataRows).length;
  io.out(`healwright: running ${tests.length} test(s)${runCount !== tests.length ? ` as ${runCount} data-driven run(s)` : ''} from ${src.describe()}${environment ? ` in ${environment.name}` : ''}${baseUrl ?? environment?.baseUrl ? ` against ${baseUrl ?? environment?.baseUrl}` : ''}${device ? ` on ${device}` : ''} (${webdriver ? `${webdriver.browserName}${webdriver.browserVersion ? ` ${webdriver.browserVersion}` : ''} over WebDriver at ${webDriverOrigin(webdriver.url)}` : browsers.map((b) => (b === 'chromium' && channel ? `${b}: ${channelLabel(channel)}` : b)).join(', ')}; tenant ${tenant}, ${workers} worker(s), ${retries} retr${retries === 1 ? 'y' : 'ies'}${retries ? ` on ${retryOn} failures${retryDelayMs ? `, ${retryDelayMs / 1000}s apart` : ''}` : ''}, data seed ${seed})`);
  const quarantinedCount = tests.filter((t) => t.test.quarantine).length;
  if (quarantinedCount && quarantine !== 'off') io.out(`healwright: ${quarantinedCount} quarantined test(s) ${quarantine === 'skip' ? 'will be skipped' : 'run, but cannot fail the build'} (--quarantine ${quarantine === 'skip' ? 'run' : 'off'} to change)`);

  if (waitForSite && tests.length) await siteReady((baseUrl ?? environment?.baseUrl)!, waitForSite, io);
  // Tests read secrets from the environment by name: the check's own GitHub token is not theirs.
  const { HEALWRIGHT_GITHUB_TOKEN: _token, ...testEnv } = env;
  const options: RunOptions = {
    artifactsDir, tenant, baseUrl, environment, browsers, ...(channel ? { channel } : {}), workers, retries, retryOn, retryDelayMs, stepRetries, quarantine, testTimeoutMs, stepTimeoutMs, screenshots, variables, seed, dataRows,
    aiHealing: ai ? aiHealing : 'off', ai, autoHeal: autoHealPolicyFromEnv(env), updateTests: !!values['update-tests'],
    failOnFlaky: !!values['fail-on-flaky'], ci, env: testEnv, snapshots, device, windowsDriverUrl: values['windows-driver'], webdriver, flows, network,
    exceptions, builtinHandlers: values['no-builtin-handlers'] ? false : undefined, logs, mcp,
    accessibility, advisor, a11yAdvice: advisor ? a11yExplain : 0,
    onResult: (r, i, n) => io.out(consoleLine(r, i, n, false)),
  };
  let report: RunReport;
  try {
    report = await runSuite(tests, options);
    if (prove) await proveInto(report, tests, options, { runs: prove, slow: !values['no-slow-server'] }, values.changed ? selection?.changedTests ?? [] : undefined, io);
  } finally { mcp?.close(); }
  if (selection) report.selection = selection;
  const files = writeReports(report, reportDir, artifactsDir);
  publishToGitHub(report, files, env, io.out);
  const T = report.totals;
  io.out(`\n${T.passed} passed, ${T.failed} failed, ${T.flaky} flaky${T.quarantined ? ` (${T.quarantined} quarantined, not failing the build)` : ''}, ${T.healedSteps} healed step(s) in ${((report.finishedAt - report.startedAt) / 1000).toFixed(1)}s`);
  if (report.accessibility) io.out(`Accessibility (${report.accessibility.standardLabel}): ${a11ySummary(report.accessibility)} on ${report.accessibility.pagesScanned} page(s)`);
  const causes = triageLines(report);
  if (causes.length) io.out(`\nWhy tests failed (${causes.length} root cause${causes.length > 1 ? 's' : ''}):\n${causes.map((l) => `  - ${l}`).join('\n')}`);
  if (T.failed || T.flaky) io.out(`Generated test data used seed ${seed}: re-run with --seed ${seed} to get the same values.`);
  io.out(`Reports: ${path.relative(io.cwd, files.html) || files.html}, ${path.relative(io.cwd, files.junit) || files.junit}`);
  if (files.bugs?.length) io.out(`Bug reports (ready to file): ${path.relative(io.cwd, path.dirname(files.bugs[0])) || path.dirname(files.bugs[0])}/ (${files.bugs.length})`);
  const uploadTo = values.upload ?? env.HEALWRIGHT_UPLOAD_URL;
  if (uploadTo) await sendReport(report, uploadTo, values.workspace ?? env.HEALWRIGHT_WORKSPACE ?? 'default', values.token ?? env.STUDIO_TOKEN, io);
  const code = exitCodeFor(report);
  if (values['pr-comment']) await commentOnPullRequest(report, code, pull, gh, io);
  return code;
}

/** Where visual baselines live for this run: --snapshot-dir, the source's own store, or __snapshots__ next to the tests. */
function snapshotStoreFor(src: TestSource, dir: string | undefined, positionals: string[], cwd: string, tenant: string): SnapshotStore {
  if (dir) return new FileSnapshotStore(path.resolve(cwd, dir), { tenantDirs: false });
  const own = src.baselines?.(tenant);
  if (own) return own;
  const first = path.resolve(cwd, positionals[0] ?? '.');
  let base = first;
  try { if (!statSync(first).isDirectory()) base = path.dirname(first); } catch { base = cwd; }
  return new FileSnapshotStore(path.join(base, '__snapshots__'), { tenantDirs: false });
}

/** What --browser and --channel can use on this machine. */
function browsersCmd(io: Io): number {
  io.out(`Playwright ${playwrightVersion()}`);
  io.out('Engines (--browser):');
  for (const b of browserInfo()) io.out(`  ${b.installed ? '✓' : '✗'} ${b.name.padEnd(14)} ${b.label}${b.installed ? '' : `  (npx playwright install --with-deps ${b.name})`}`);
  io.out('Branded browsers for Chromium runs (--channel):');
  for (const c of channelInfo()) io.out(`  ${c.installed ? '✓' : '✗'} ${c.channel.padEnd(14)} ${c.label}`);
  return EXIT.OK;
}

/** --prove: repeats the new and changed tests that passed the main run, and adds the outcome to the report. */
async function proveInto(report: RunReport, tests: LoadedTest[], options: RunOptions, o: { runs: number; slow: boolean }, changed: string[] | undefined, io: Io): Promise<void> {
  const wanted = tests.filter((t) => (!changed || changed.includes(t.test.id)) && !(t.test.quarantine && options.quarantine === 'skip'));
  if (!wanted.length) { io.out('healwright: --prove: no new or changed test files'); return; }
  const bad = new Set(report.tests.filter((r) => r.outcome === 'failed').map((r) => r.testId.replace(/#\d+$/, '')));
  const ready = wanted.filter((t) => !bad.has(t.test.id));
  if (ready.length) io.out(`\nhealwright: running ${ready.length} ${changed ? 'new or changed ' : ''}test(s) ${o.runs} times${o.slow ? ', every second time with a slower server' : ''}`);
  const proof = ready.length ? await proveTests(ready, options, { ...o, onRound: (i, n, failed) => io.out(`  run ${i}/${n}: ${failed.length ? `failed: ${failed.join(', ')}` : 'passed'}`) }) : { runs: o.runs, tests: [], notProven: [] };
  proof.notProven = wanted.filter((t) => bad.has(t.test.id)).map((t) => t.test.id);
  report.proof = proof;
  report.finishedAt = Date.now();
  for (const t of proof.tests) io.out(`${t.verdict === 'stable' ? 'STABLE  ' : 'UNSTABLE'} ${t.name} ${proofLine(t)}${t.quarantined ? ' (quarantined: does not fail the build)' : ''}`);
  if (proof.notProven.length) io.out(`Not repeated, because they already failed: ${wanted.filter((t) => bad.has(t.test.id)).map((t) => t.test.name).join(', ')}`);
  if (unproven(report).length) io.out('Fix an unstable test before it joins the build, or keep it out of the way with: healwright quarantine add <file>');
}

/** Tests affected by a change; undefined = no change to compare (a push, not a pull request), so run them all. */
async function pickChanged(changed: string, tests: LoadedTest[], flows: LoadedTest[], files: { map?: string; history: string[] }, io: Io, gh: GitHubClient | undefined, pr: number | undefined) {
  if (changed === 'pr' && pr === undefined) { io.out('healwright: --changed pr: this run is not for a pull request, so every test runs'); return undefined; }
  if (changed === 'pr' && !gh) throw new ConfigError('--changed pr needs a GitHub token: set HEALWRIGHT_GITHUB_TOKEN or GITHUB_TOKEN (and GITHUB_REPOSITORY outside Actions)');
  const file = path.resolve(io.cwd, files.map ?? DEFAULT_IMPACT_FILE);
  if (files.map && !existsSync(file)) throw new ConfigError(`--impact-map: ${files.map} not found`);
  let raw: unknown = {};
  if (existsSync(file)) { try { raw = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { throw new ConfigError(`impact map: cannot read ${path.relative(io.cwd, file) || file}: ${(e as Error).message}`); } }
  const map = parseImpactMap(raw);
  let changes: Changes;
  try { changes = changed === 'pr' ? await pullRequestChanges(gh!, pr!, io.cwd, io.env) : await gitChanges(changed, io.cwd); }
  catch (e) { if (e instanceof ConfigError) throw e; throw new ConfigError(`--changed: could not read the changed files: ${(e as Error).message}`); }
  // The first run of a workflow has no earlier results to read.
  const history = files.history.map((f) => path.resolve(io.cwd, f)).filter((f) => existsSync(f)).map(readReport);
  const picked = selectByChange(tests, flows, changes, map, history);
  const s = picked.selection;
  io.out(`healwright: ${s.files} file(s) changed against ${s.against}: ${s.all ? `all ${s.outOf} tests run (${s.all})` : s.picked.length ? `${s.picked.length} of ${s.outOf} tests can be affected` : `none of the ${s.outOf} tests can be affected`}`);
  if (!s.all) for (const p of s.picked) io.out(`  ${p.name}: ${p.reasons.join('; ')}`);
  if (!s.all && s.unmatched.length) io.out(`  no test found for: ${s.unmatched.slice(0, 20).join(', ')}`);
  return picked;
}

/** Waits until the site answers with anything but "not found" or a server error. */
async function siteReady(url: string, seconds: number, io: Io): Promise<void> {
  const until = Date.now() + seconds * 1000;
  let last = '';
  let missing = false;
  for (let first = true; ; first = false) {
    try {
      const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
      await res.body?.cancel();
      if (res.status < 500 && res.status !== 404) return;
      last = `HTTP ${res.status}`;
      missing = res.status === 404;
    } catch (e) { missing = false; last = (e as Error & { cause?: Error }).cause?.message ?? (e as Error).message; }
    // Hosts answer 404 until a preview exists, but some sites really have no front page.
    if (Date.now() >= until && missing) return;
    if (Date.now() >= until) throw new ConfigError(`${new URL(url).origin} was not ready after ${seconds}s (${last})`);
    if (first) io.out(`healwright: waiting for ${new URL(url).origin} (${last})`);
    await new Promise((r) => setTimeout(r, 2000));
  }
}

/** A comment that cannot be written is a warning: it never changes the result. */
async function commentOnPullRequest(report: RunReport, exitCode: number, pull: PullRequestRef | undefined, gh: GitHubClient | undefined, io: Io): Promise<void> {
  if (!gh) { io.err('healwright: warning: --pr-comment needs a GitHub token (HEALWRIGHT_GITHUB_TOKEN or GITHUB_TOKEN); no comment written'); return; }
  if (!pull) { io.out('healwright: --pr-comment: this run is not for a pull request; no comment written'); return; }
  try {
    const marker = commentMarker(io.env);
    const done = await upsertComment(gh, pull.number, marker, commentBody(report, { marker, headSha: pull.headSha, exitCode }));
    io.out(`healwright: ${done} the comment on pull request #${pull.number}`);
  } catch (e) {
    io.err(`healwright: warning: could not comment on pull request #${pull.number}: ${(e as Error).message}${e instanceof GitHubError && e.status === 403 ? '. The job needs "pull-requests: write"; pull requests from forks only get a read token' : ''}`);
  }
}

async function exportCmd(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, strict: true, options: { ...common, out: { type: 'string' }, format: { type: 'string' }, 'framework-version': { type: 'string' }, 'list-formats': { type: 'boolean' },
    language: { type: 'string' }, framework: { type: 'string' }, layout: { type: 'string' }, name: { type: 'string' }, package: { type: 'string' }, overwrite: { type: 'boolean' } } });
  if (values['list-formats']) {
    for (const t of EXPORT_TARGETS) io.out(`${t.id.padEnd(18)} ${t.label} (default version ${t.defaultVersion})`);
    io.out(`${'json'.padEnd(18)} healwright test files, for "healwright run" (the default)`);
    io.out(`${'project'.padEnd(18)} One complete project: --language ${PROJECT_LANGUAGES.join('|')}, --framework ${PROJECT_FRAMEWORKS.join('|')}, --layout ${PROJECT_LAYOUTS.join('|')}`);
    return EXIT.OK;
  }
  if (!values.out) throw new ConfigError('export needs --out <folder>');
  const projectFlag = (['language', 'framework', 'layout', 'name', 'package', 'overwrite'] as const).find((k) => values[k] !== undefined);
  const format = values.format ?? (projectFlag ? 'project' : 'json');
  if (projectFlag && format !== 'project') throw new ConfigError(`--${projectFlag} is for --format project`);
  const target = format === 'json' || format === 'project' ? undefined : exportTarget(format);
  if (format !== 'json' && format !== 'project' && !target) throw new ConfigError(`Unknown --format "${format}". Use json, project or one of: ${EXPORT_FORMATS.join(', ')} (healwright export --list-formats)`);
  if (values['framework-version'] && !target) throw new ConfigError('--framework-version needs a code --format');
  let version = target?.defaultVersion;
  if (values['framework-version']) { try { version = checkVersion(values['framework-version']); } catch (e) { throw new ConfigError((e as Error).message); } }
  let project: ProjectOptions | undefined;
  if (format === 'project') { try { project = projectOptions(values); } catch (e) { throw new ConfigError((e as Error).message); } }
  const tenant = values.tenant ?? io.env.HEALWRIGHT_TENANT ?? 'default';
  const src = source(values, positionals, io, tenant);
  const loaded = await src.load();
  const tests = filterTests(loaded, { project: values.project, grep: values.grep, grepInvert: values['grep-invert'] });
  if (!tests.length) { io.err(`healwright: no tests found in ${src.describe()}`); return EXIT.CONFIG_ERROR; }
  if (project) {
    return exportCodeProject(tests.map((t) => t.test), loaded.map((t) => t.test), project, path.resolve(io.cwd, values.out), !!values.overwrite,
      values['data-dir'] ? path.resolve(io.cwd, values['data-dir'], 'uploads') : undefined, io);
  }
  if (target) return exportCode(tests.map((t) => t.test), target, version!, path.resolve(io.cwd, values.out), io);
  const files = exportTests(tests, path.resolve(io.cwd, values.out));
  for (const f of files) io.out(path.relative(io.cwd, f) || f);
  const own = src.baselines?.(tenant);
  if (own && tests.some((t) => t.test.actions.some((a) => a.type === 'snapshot'))) {
    const n = await exportBaselines(tests, own, path.resolve(io.cwd, values.out), tenant);
    io.out(`Copied ${n} visual baseline image(s) to ${path.relative(io.cwd, path.join(path.resolve(io.cwd, values.out), '__snapshots__'))}`);
  }
  const uploads = tests.filter((t) => t.test.actions.some((a) => a.type === 'setInputFiles'));
  if (uploads.length) io.err(`healwright: note: ${uploads.length} test(s) upload files from the studio's data folder; those steps need the same files on the CI machine.`);
  io.out(`Exported ${files.length} test(s). Secrets are not included: set them as environment variables in CI.`);
  return EXIT.OK;
}

/** Tests as one complete code project. Files someone changed since the last export stay as they are, unless --overwrite. */
function exportCodeProject(picked: TestCase[], all: TestCase[], options: ProjectOptions, outDir: string, overwrite: boolean, uploads: string | undefined, io: Io): number {
  const flows = new Map(all.filter((t) => t.kind === 'flow').map((t) => [t.id, t]));
  const tests = picked.filter((t) => t.kind !== 'flow');
  if (!tests.length) throw new ConfigError('Only shared steps were found. Export the tests that use them: the steps come with them.');
  const p = exportProject({ ...options, tests, flows: (id) => flows.get(id), readUpload: uploads ? uploadReader(uploads) : undefined });
  const changed = Object.entries(p.files).filter(([name, content]) => {
    const file = path.join(outDir, name);
    return existsSync(file) && !readFileSync(file).equals(Buffer.from(content));
  }).map(([name]) => name);
  if (changed.length && !overwrite) {
    throw new ConfigError(`${path.relative(io.cwd, outDir) || outDir} already has ${changed.length} file(s) that differ from this export: ${changed.slice(0, 5).join(', ')}${changed.length > 5 ? '…' : ''}. Nothing was written. Use --overwrite to replace them, or another --out folder`);
  }
  for (const [name, content] of Object.entries(p.files)) {
    const file = path.join(outDir, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
    io.out(path.relative(io.cwd, file) || file);
  }
  for (const w of p.warnings) io.err(`healwright: ${w.test ? `${w.test}: ` : ''}${w.message}`);
  io.out(`Exported ${p.stats.scenarios} test(s) as a ${options.language} project for ${options.framework}: ${p.stats.stepDefinitions} step definitions and ${p.stats.elements} locators. To run it:`);
  for (const c of [`cd ${path.relative(io.cwd, outDir) || '.'}`, ...p.run]) io.out(`  ${c}`);
  return EXIT.OK;
}

/** Tests as code for another framework, plus the project files that pin its version. */
function exportCode(tests: TestCase[], target: ExportTarget, version: string, outDir: string, io: Io): number {
  mkdirSync(outDir, { recursive: true });
  const written: string[] = [];
  const used = new Set<string>();
  let warned = 0;
  let testCount = 0;
  for (const t of tests) {
    if (t.platform && t.platform !== 'web') { io.err(`healwright: skipped "${t.name}": ${t.platform} app tests export only as Appium/WebdriverIO code (studio Code tab)`); continue; }
    const out = exportTest(t, target.id);
    let rel = testPathInProject(target, out.fileName);
    for (let n = 2; used.has(rel); n++) rel = testPathInProject(target, out.fileName.replace(/(\.[^.]+(\.[^.]+)?)$/, `${n}$1`));
    used.add(rel);
    const file = path.join(outDir, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, out.code);
    written.push(file);
    testCount++;
    if (out.warnings.length) { warned++; for (const w of out.warnings) io.err(`healwright: ${t.name}: ${w}`); }
  }
  const kept: string[] = [];
  for (const [name, content] of Object.entries(target.projectFiles(version))) {
    const file = path.join(outDir, name);
    // A project file the team already has (and may have edited) is never overwritten.
    if (existsSync(file)) { kept.push(name); continue; }
    writeFileSync(file, content);
    written.push(file);
  }
  for (const f of written) io.out(path.relative(io.cwd, f) || f);
  if (kept.length) io.out(`Kept the existing ${kept.join(', ')} (delete it to get one pinned to ${target.framework} ${version}).`);
  io.out(`Exported ${testCount} test(s) as ${target.label}, ${target.framework} ${version}.${warned ? ` ${warned} test(s) have steps that could not be exported exactly (see the comments at the top of each file).` : ''}`);
  return EXIT.OK;
}

async function lintCmd(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, strict: true, options: { ...common, fix: { type: 'boolean' }, format: { type: 'string' }, 'max-warnings': { type: 'string' } } });
  const format = values.format ?? 'text';
  if (format !== 'text' && format !== 'json') throw new ConfigError('--format must be text or json');
  const maxWarnings = values['max-warnings'] === undefined ? Infinity : int(values['max-warnings'], 'max-warnings', 0, 0);
  const tenant = values.tenant ?? io.env.HEALWRIGHT_TENANT ?? 'default';
  const src = source(values, positionals, io, tenant);
  const tests = filterTests(await src.load(), { project: values.project, grep: values.grep, grepInvert: values['grep-invert'] });
  if (!tests.length) { io.err(`healwright: no tests found in ${src.describe()}`); return EXIT.CONFIG_ERROR; }

  const fixedFiles: string[] = [];
  const needSecrets = new Set<string>();
  const needVars = new Set<string>();
  if (values.fix) {
    for (const item of tests) {
      if (!item.file) continue;
      const r = applyFixes(item.test);
      if (!r.applied.length) continue;
      writeFileSync(item.file, JSON.stringify(r.test, null, 2) + '\n');
      item.test = r.test;
      fixedFiles.push(item.file);
      Object.keys(r.secrets).forEach((k) => needSecrets.add(k));
      Object.keys(r.variables).forEach((k) => needVars.add(k));
    }
  }
  const per = tests.map((t) => { const findings = lintTest(t.test); return { testId: t.test.id, name: t.test.name, source: t.source, score: healthScore(findings), findings }; });
  const suite = lintSuite(tests.map((t) => t.test));
  const all = per.flatMap((p) => p.findings);
  const count = (s: string) => all.filter((f) => f.severity === s).length + suite.filter((f) => f.severity === s).length;
  const totals = { tests: per.length, errors: count('error'), warnings: count('warning'), info: count('info'), fixable: all.filter((f) => f.fix).length, score: Math.round(per.reduce((n, p) => n + p.score, 0) / per.length) };

  if (format === 'json') io.out(JSON.stringify({ tool: 'healwright-lint', version: 1, totals, tests: per, suite, fixed: fixedFiles }, null, 2));
  else {
    const icon = { error: 'ERROR', warning: 'warn ', info: 'info ' };
    for (const p of per) {
      if (!p.findings.length) continue;
      io.out(`\n${p.name}  (${p.source})  health ${p.score}/100`);
      for (const f of p.findings) io.out(`  ${icon[f.severity]} ${f.message}  [${f.rule}]${f.fix ? `\n        fix: ${f.fix}` : ''}`);
    }
    if (suite.length) {
      io.out('\nAcross tests');
      for (const f of suite) io.out(`  ${icon[f.severity]} ${f.message}  [${f.rule}]\n        ${f.tests.map((t) => t.name).join(', ')}`);
    }
    io.out(`\n${totals.tests} test(s), health ${totals.score}/100: ${totals.errors} error(s), ${totals.warnings} warning(s), ${totals.info} note(s)${totals.fixable && !values.fix ? `; ${totals.fixable} can be fixed with --fix` : ''}`);
    if (fixedFiles.length) io.out(`Fixed ${fixedFiles.length} file(s): ${fixedFiles.map((f) => path.relative(io.cwd, f) || f).join(', ')}`);
    if (needSecrets.size) io.out(`Passwords were moved out of the tests. Set these environment variables (CI secrets): ${[...needSecrets].join(', ')}`);
    if (needVars.size) io.out(`Tokens were removed from URLs. Provide them per environment: ${[...needVars].map((v) => `--var ${v}=...`).join(' ')}`);
  }
  return totals.errors > 0 || totals.warnings > maxWarnings ? EXIT.TESTS_FAILED : EXIT.OK;
}

/** Combines shard (or repeated) results.json files into one report folder. */
async function mergeCmd(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, strict: true, options: { 'report-dir': { type: 'string' } } });
  if (!positionals.length) throw new ConfigError('merge takes one or more results.json files');
  const merged = mergeReports(positionals.map((f) => readReport(path.resolve(io.cwd, f))));
  const reportDir = path.resolve(io.cwd, values['report-dir'] ?? 'healwright-report');
  // Bring each shard's screenshots along (execution ids are unique, so folders never clash).
  const artifactsDir = path.join(reportDir, 'artifacts');
  for (const f of positionals) {
    const from = path.join(path.dirname(path.resolve(io.cwd, f)), 'artifacts');
    if (existsSync(from) && path.resolve(from) !== path.resolve(artifactsDir)) cpSync(from, artifactsDir, { recursive: true });
  }
  const files = writeReports(merged, reportDir, artifactsDir);
  publishToGitHub(merged, files, io.env, io.out);
  const T = merged.totals;
  io.out(`Merged ${positionals.length} report(s): ${T.total} tests, ${T.passed} passed, ${T.failed} failed, ${T.flaky} flaky`);
  io.out(`Reports: ${path.relative(io.cwd, files.html) || files.html}, ${path.relative(io.cwd, files.junit) || files.junit}`);
  return exitCodeFor(merged);
}

async function sendReport(report: RunReport, server: string, workspace: string, token: string | undefined, io: Io): Promise<boolean> {
  try {
    const r = await uploadReport(report, server, workspace, token);
    io.out(r.duplicate ? `Run history: this run was already uploaded (${r.dashboardUrl})` : `Run history: uploaded ${r.runs} test run(s) to ${r.dashboardUrl}`);
    return true;
  } catch (e) {
    io.err(`healwright: warning: could not upload results: ${(e as Error).message}`);
    return false;
  }
}

/** Uploads an existing results.json (e.g. from a CI artifact) into a studio's run history. */
async function uploadCmd(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, strict: true, options: { upload: { type: 'string' }, server: { type: 'string' }, workspace: { type: 'string' }, token: { type: 'string' } } });
  const server = values.upload ?? values.server ?? io.env.HEALWRIGHT_UPLOAD_URL;
  if (!server) throw new ConfigError('upload needs the studio URL: --upload <url> (or HEALWRIGHT_UPLOAD_URL)');
  if (positionals.length !== 1) throw new ConfigError('upload takes one results.json file');
  let report: RunReport;
  try { report = JSON.parse(readFileSync(path.resolve(io.cwd, positionals[0]), 'utf8')); }
  catch (e) { throw new ConfigError(`Cannot read ${positionals[0]}: ${(e as Error).message}`); }
  const ok = await sendReport(report, server, values.workspace ?? io.env.HEALWRIGHT_WORKSPACE ?? 'default', values.token ?? io.env.STUDIO_TOKEN, io);
  return ok ? EXIT.OK : EXIT.TESTS_FAILED;
}

/** healwright quarantine add|remove|list <files or folders> [--reason <text>]: edits single-test JSON files in place. */
async function quarantineCmd(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true, strict: true,
    options: { reason: { type: 'string' }, grep: { type: 'string' }, project: { type: 'string' } },
  });
  const [action, ...paths] = positionals;
  if (!action || !['add', 'remove', 'list'].includes(action)) throw new ConfigError('Usage: healwright quarantine <add|remove|list> [test files or folders...] [--reason <text>] [--grep <regex>]');
  if (values.reason !== undefined && values.reason.length > 300) throw new ConfigError('--reason must be at most 300 characters');
  const src = new FileSource(paths.length ? paths : ['.'], io.cwd);
  const tests = filterTests(await src.load(), { project: values.project, grep: values.grep }).filter((t) => t.test.kind !== 'flow');
  if (action === 'list') {
    const q = tests.filter((t) => t.test.quarantine);
    for (const t of q) io.out(`${t.test.id}\t${t.test.name}\t${t.source}\t${new Date(t.test.quarantine!.at).toISOString().slice(0, 10)}${t.test.quarantine!.reason ? `\t${t.test.quarantine!.reason}` : ''}`);
    io.out(`${q.length} quarantined test(s)`);
    return EXIT.OK;
  }
  if (action === 'add' && !values.grep && !paths.length) throw new ConfigError('Name the test files (or use --grep) to quarantine');
  let changed = 0;
  for (const t of tests) {
    if (!t.file) { io.err(`healwright: ${t.test.name}: only single-test JSON files can be changed (${t.source})`); continue; }
    if (action === 'add' && t.test.quarantine) continue;
    if (action === 'remove' && !t.test.quarantine) continue;
    const raw = JSON.parse(readFileSync(t.file, 'utf8')) as Record<string, unknown>;
    if (action === 'add') raw.quarantine = { ...(values.reason ? { reason: values.reason } : {}), by: 'cli', at: Date.now() };
    else delete raw.quarantine;
    writeFileSync(t.file, JSON.stringify(raw, null, 2) + '\n');
    io.out(`${action === 'add' ? 'Quarantined' : 'Released'}: ${t.test.name} (${t.source})`);
    changed++;
  }
  io.out(`${changed} test(s) ${action === 'add' ? 'quarantined' : 'taken out of quarantine'}`);
  return EXIT.OK;
}

/** --webdriver and friends -> the runner's WebDriver target (undefined = Playwright). */
function webDriverOption(values: { webdriver?: string; 'webdriver-browser'?: string; 'webdriver-platform'?: string; 'webdriver-caps'?: string }, env: NodeJS.ProcessEnv, cwd: string): (WebDriverTarget & { url: string }) | undefined {
  const url = values.webdriver ?? env.HEALWRIGHT_WEBDRIVER_URL;
  if (!url) {
    if (values['webdriver-browser'] || values['webdriver-caps'] || values['webdriver-platform']) throw new ConfigError('--webdriver-browser, --webdriver-platform and --webdriver-caps need --webdriver <url>');
    return undefined;
  }
  try { webDriverOrigin(url); } catch (e) { throw new ConfigError(`--webdriver: ${(e as Error).message}`); }
  const [browserName, browserVersion] = (values['webdriver-browser'] ?? env.HEALWRIGHT_WEBDRIVER_BROWSER ?? 'chrome').split('@');
  let capabilities: Record<string, unknown> | undefined;
  const raw = values['webdriver-caps'];
  if (raw) {
    const text = raw.startsWith('@') ? readFileSync(path.resolve(cwd, raw.slice(1)), 'utf8') : raw;
    try { capabilities = JSON.parse(text); } catch (e) { throw new ConfigError(`--webdriver-caps is not valid JSON: ${(e as Error).message}`); }
    if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) throw new ConfigError('--webdriver-caps must be a JSON object');
  }
  return { url, browserName: browserName || 'chrome', ...(browserVersion ? { browserVersion } : {}), ...(values['webdriver-platform'] ? { platformName: values['webdriver-platform'] } : {}), ...(capabilities ? { capabilities } : {}) };
}
