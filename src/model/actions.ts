import type { A11yOptions, A11yReport } from '../a11y/types.js';

/**
 * Normalized action model.
 *
 * This is the single source of truth for a recorded test. It is deliberately
 * independent of Playwright: the recorder produces it, the step editor mutates
 * it, and separate back-ends (Playwright code generator, replay engine, and in
 * future other engines) consume it.
 */

import type { StepEvidence, Triage } from '../triage/types.js';
import type { ExceptionRule, HandledException } from '../exceptions/types.js';
import type { RunLogs } from '../logs/findings.js';

export type SelectorStrategy =
  | 'testid'
  | 'role'
  | 'label'
  | 'placeholder'
  | 'alt'
  | 'title'
  | 'text'
  | 'css'
  | 'xpath'
  // Native app locators (Appium / WinAppDriver)
  | 'accessibilityId'
  | 'id'
  | 'name'
  | 'className'
  | 'androidUiautomator'
  | 'iosPredicate';

export interface SelectorCandidate {
  strategy: SelectorStrategy;
  /** testid value, role name, label text, placeholder, text, css or xpath. */
  value: string;
  options?: {
    /** Accessible name for role strategy. */
    name?: string;
    /** Exact (case-sensitive, full string) matching for text-like strategies. */
    exact?: boolean;
    /** Narrow matches to elements containing this text (Playwright locator.filter({ hasText })). */
    hasText?: string;
    /** Disambiguation index when nothing unique could be found. */
    nth?: number;
  };
  /** Optional scope: the locator is resolved inside this parent locator. */
  parent?: SelectorCandidate;
  /** 0-100. Higher is better (semantic + stable + unique). */
  score: number;
  /** How many elements matched at record time (1 = unique). */
  matchCount?: number;
  /** Result of re-checking the candidate with Playwright's own engine at record time. */
  verified?: boolean;
  /** Human-readable notes from the scorer, e.g. "dynamic id penalised". */
  notes?: string[];
}

/** One hop into an iframe: the selectors that identify the <iframe> element. */
export interface FrameHop {
  selectors: SelectorCandidate[];
  url?: string;
  name?: string;
}

export interface ElementTarget {
  tagName: string;
  role?: string;
  accessibleName?: string;
  text?: string;
  inputType?: string;
  attributes?: Record<string, string>;
  /** Ordered best-first. The first is the primary; the rest are fallbacks. */
  selectors: SelectorCandidate[];
  /** Iframe chain from the top page down to the element's frame. */
  framePath?: FrameHop[];
  /** True if the element lives inside (open) shadow DOM. */
  inShadowDom?: boolean;
  boundingBox?: { x: number; y: number; width: number; height: number };
}

export type ActionType =
  | 'navigate'
  | 'goBack'
  | 'goForward'
  | 'reload'
  | 'click'
  | 'dblclick'
  | 'rightClick'
  | 'hover'
  | 'fill'
  | 'clear'
  | 'press'
  | 'select'
  | 'check'
  | 'uncheck'
  | 'setInputFiles'
  | 'scroll'
  | 'dragTo'
  | 'tap'
  | 'swipe'
  | 'wait'
  | 'assert'
  | 'switchTab'
  | 'closeTab'
  | 'useFlow'
  | 'api'
  | 'mcp'
  | 'snapshot';

export const ASSERTION_KINDS = ['visible', 'hidden', 'containsText', 'hasText', 'url', 'title', 'enabled', 'disabled', 'checked', 'value', 'attribute', 'count'] as const;
export type AssertionKind = (typeof ASSERTION_KINDS)[number];

/** Test files can be written by hand: a check of a kind nobody knows must fail, not pass without checking anything. */
export function assertKnownCheck(a: { kind: unknown }): void {
  if (!(ASSERTION_KINDS as readonly unknown[]).includes(a?.kind)) throw new Error(`Unknown check type "${String(a?.kind)}". Use one of: ${ASSERTION_KINDS.join(', ')}`);
}

export interface Assertion {
  kind: AssertionKind;
  expected?: string;
  /** attribute name for kind = 'attribute'. */
  attribute?: string;
  /** For url/title/text kinds: treat expected as a regex. */
  regex?: boolean;
  negate?: boolean;
}

export type WaitKind = 'timeout' | 'loadState' | 'elementVisible' | 'elementHidden' | 'url';

/** Side-effects observed while recording, which replay/codegen must anticipate. */
export interface ActionSignals {
  /** Action opened a new tab/popup; alias of the new page (e.g. "page1"). */
  popup?: string;
  /** Action triggered a JS dialog. */
  dialog?: { type: string; message: string; response: 'accept' | 'dismiss'; promptText?: string };
  /** Action triggered a download. */
  download?: { suggestedFilename: string };
  /** Action caused a top-level navigation (informational: Playwright auto-waits). */
  navigation?: { url: string };
}

export interface ActionBase {
  id: string;
  type: ActionType;
  /** User-editable label shown in the step list. */
  name?: string;
  timestamp: number;
  /** Which tab the action happens in. "page" is the first tab. */
  pageAlias: string;
  target?: ElementTarget;
  signals?: ActionSignals;
  /** Disabled steps are kept but skipped by replay and codegen. */
  disabled?: boolean;
  /** Per-step overrides. */
  timeoutMs?: number;
  optional?: boolean;
  /**
   * Clean-up step: runs even after an earlier step failed (delete the order
   * the test created, sign out, reset a setting), so one failure does not
   * leave data behind that breaks the next run.
   */
  always?: boolean;
  /**
   * Step-level exception rules: what to do when this step fails (retry with
   * recovery, continue, fail fast…). On a shared-steps (useFlow) step they also
   * apply to every step inside the group. See src/exceptions/types.ts.
   */
  onError?: ExceptionRule[];
  metadata: {
    url: string;
    title?: string;
    /** Path (relative to artifacts dir) of the screenshot captured at record time. */
    screenshot?: string;
  };
}

export interface NavigateAction extends ActionBase { type: 'navigate'; url: string }
export interface HistoryAction extends ActionBase { type: 'goBack' | 'goForward' | 'reload' }
export interface PointerAction extends ActionBase {
  type: 'click' | 'dblclick' | 'rightClick' | 'hover';
  target: ElementTarget;
  modifiers?: Array<'Alt' | 'Control' | 'Meta' | 'Shift'>;
  /** Click position relative to element; only used when element is a canvas-like surface. */
  position?: { x: number; y: number };
}
export interface FillAction extends ActionBase {
  type: 'fill';
  target: ElementTarget;
  value: string;
  /**
   * If set, the value is sensitive and `value` holds a placeholder only.
   * The real value is looked up from variables / env at replay time.
   */
  secretVariable?: string;
}
export interface ClearAction extends ActionBase { type: 'clear'; target: ElementTarget }
export interface PressAction extends ActionBase {
  type: 'press';
  /** Playwright key syntax e.g. "Enter", "Control+A". */
  key: string;
  /** Absent = press on page.keyboard (focused element). */
  target?: ElementTarget;
}
export interface SelectAction extends ActionBase {
  type: 'select';
  target: ElementTarget;
  values: string[];
  labels?: string[];
}
export interface CheckAction extends ActionBase { type: 'check' | 'uncheck'; target: ElementTarget }
export interface FilesAction extends ActionBase {
  type: 'setInputFiles';
  target: ElementTarget;
  /** File names as seen by the page. */
  files: string[];
  /** Server-side paths (sandboxed uploads dir) used for replay. */
  filePaths?: string[];
}
export interface ScrollAction extends ActionBase {
  type: 'scroll';
  x: number;
  y: number;
  /** Absent = window scroll. */
  target?: ElementTarget;
}
export interface DragAction extends ActionBase {
  type: 'dragTo';
  target: ElementTarget;
  destination: ElementTarget;
}
/** A touch tap (mobile devices). Replays as a click on a desktop browser. */
export interface TapAction extends ActionBase { type: 'tap'; target: ElementTarget }
export type SwipeDirection = 'up' | 'down' | 'left' | 'right';
/**
 * A touch swipe: finger down on the element (or the middle of the screen when
 * there is no target), moved `distance` CSS pixels (native: device pixels) in
 * `direction`, then lifted. Used for carousels, pull-to-refresh, swipe-to-delete
 * and native lists. Plain page scrolls are recorded as `scroll` instead.
 */
export interface SwipeAction extends ActionBase {
  type: 'swipe';
  target?: ElementTarget;
  direction: SwipeDirection;
  distance: number;
  durationMs?: number;
}
export interface WaitAction extends ActionBase {
  type: 'wait';
  wait: WaitKind;
  ms?: number;
  loadState?: 'load' | 'domcontentloaded' | 'networkidle';
  urlPattern?: string;
}
export interface AssertAction extends ActionBase { type: 'assert'; assertion: Assertion }
export interface TabAction extends ActionBase { type: 'switchTab' | 'closeTab' }
/**
 * Runs a shared-steps test (TestCase.kind 'flow', e.g. "Log in") in place.
 * `params` fill the flow's ${name} placeholders for this use only.
 */
export interface UseFlowAction extends ActionBase {
  type: 'useFlow';
  flowId: string;
  /** Shown when the flow cannot be loaded; refreshed whenever the test runs. */
  flowName: string;
  params?: Record<string, string>;
  /**
   * The flow's steps as resolved for a run or an export (params filled in).
   * Saved tests leave this out: the flow is looked up fresh each time.
   */
  steps?: Action[];
  /** Copied from the flow when resolved. */
  reuseSession?: boolean;
  sessionTtlMinutes?: number;
  /** The flow's own exception rules (TestCase.exceptions of the flow), copied when resolved for a run. */
  flowExceptions?: ExceptionRule[];
}

/**
 * Visual check: a screenshot of the page or one element, compared with an
 * approved baseline image (per browser). Masked areas are painted over first,
 * for content that changes on every run (dates, ads, avatars).
 */
export interface SnapshotAction extends ActionBase {
  type: 'snapshot';
  /** Absent = the page (viewport, or the whole page with fullPage). */
  target?: ElementTarget;
  fullPage?: boolean;
  /** Largest share of pixels that may differ, 0..1. Default 0.001 (0.1%). */
  maxDiffRatio?: number;
  /** Per-pixel colour tolerance, 0..1. Default 0.1. */
  colorThreshold?: number;
  masks?: ElementTarget[];
}

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';

/**
 * A check on an API response.
 * - status: the HTTP status (expected "200", or with op "matches" e.g. "^2\\d\\d$")
 * - header: a response header (`name`)
 * - json: a value at `path` in the JSON body, e.g. "data.items[0].id" ("$" or "" = the whole body)
 * - body: the raw body text
 * - time: response time in ms (ops lessThan / greaterThan)
 */
export interface ApiAssertion {
  kind: 'status' | 'header' | 'json' | 'body' | 'time';
  /** Header name or JSON path. */
  path?: string;
  op: 'equals' | 'notEquals' | 'contains' | 'notContains' | 'matches' | 'exists' | 'notExists' | 'lessThan' | 'greaterThan' | 'length';
  /** Compared as text, or as JSON when it parses (so 3 equals the number 3 and true the boolean). */
  expected?: string;
}

/** Saves part of a response as a run variable, usable as ${name} in later steps. */
export interface ApiExtract {
  variable: string;
  from: 'json' | 'header' | 'status' | 'body';
  path?: string;
}

/**
 * An HTTP request inside a test, with checks on the response. It runs in the
 * test's browser context, so it shares cookies with the page (a step can call
 * the app's API as the signed-in user). URL, headers and body take ${variables};
 * ${secret.NAME} reads a secret from the environment (or the studio's vault)
 * and is masked everywhere.
 */
export interface ApiAction extends ActionBase {
  type: 'api';
  request: {
    method: HttpMethod;
    url: string;
    headers?: Record<string, string>;
    body?: string;
    /** json (default when the body parses as JSON), form (name=value&...), or text. */
    bodyType?: 'json' | 'form' | 'text';
    /** Send the page's cookies (default true). */
    withCookies?: boolean;
  };
  asserts: ApiAssertion[];
  extract?: ApiExtract[];
}

/**
 * A tool call on one of the company's MCP servers (see src/mcp/types.ts):
 * create test data, reset an order, read a record in a back office, check a
 * feature flag. The server is named by its key on the workspace's MCP servers
 * page (or in healwright.mcp.json for the CLI). Arguments are a JSON object
 * whose string values take ${variables} and ${secret.NAME}. Checks and saved
 * values work as in API steps, on the tool's result: "json" reads its
 * structured content (or its text when that is JSON), "body" its text, "time"
 * how long it took. A result the tool marks as an error fails the step unless
 * expectError is set.
 */
export interface McpAction extends ActionBase {
  type: 'mcp';
  server: string;
  tool: string;
  /** JSON object as text. */
  arguments?: string;
  asserts: ApiAssertion[];
  extract?: ApiExtract[];
  /** The tool is expected to answer with an error (a negative test). */
  expectError?: boolean;
}

export type Action =
  | NavigateAction
  | HistoryAction
  | PointerAction
  | FillAction
  | ClearAction
  | PressAction
  | SelectAction
  | CheckAction
  | FilesAction
  | ScrollAction
  | DragAction
  | TapAction
  | SwipeAction
  | WaitAction
  | AssertAction
  | TabAction
  | UseFlowAction
  | ApiAction
  | McpAction
  | SnapshotAction;

/** Where a test runs: a web page (default) or a native app driven over WebDriver. */
export type TestPlatform = 'web' | 'android' | 'ios' | 'windows';

/** Native app under test: WebDriver capabilities and the driver server to use. */
export interface AppTarget {
  /** Appium / WinAppDriver URL; falls back to APPIUM_URL. */
  serverUrl?: string;
  capabilities: Record<string, unknown>;
}

/**
 * Mobile web: the device a web test is emulated on (Playwright device profile:
 * viewport, user agent, pixel ratio, touch). Absent = desktop browser.
 */
export interface DeviceSetting {
  /** A device profile name, e.g. "iPhone 15" or "Pixel 7". */
  name: string;
  landscape?: boolean;
}

/**
 * A rule for the test browser's network traffic: block a third party, fake an
 * API's answer (an error, an empty list, a slow reply), or just watch that a
 * call happens. Applied to every tab of the run.
 */
export interface NetworkRule {
  id: string;
  /** Glob in Playwright route syntax ("**\/api/orders*", "https://*.hotjar.com/**"), or /regex/. */
  url: string;
  /** Only this HTTP method (GET, POST…). Empty = any. */
  method?: string;
  /** block: never reaches the server. mock: answered with status/body. fail: answered with an error status. delay: slowed down. watch: unchanged, only counted. */
  action: 'block' | 'mock' | 'fail' | 'delay' | 'watch';
  status?: number;
  contentType?: string;
  body?: string;
  delayMs?: number;
  /** The run fails when no request matched this rule ("the checkout must call the payment API"). */
  expectCalled?: boolean;
  disabled?: boolean;
  /** Why the rule exists, shown in the list. */
  note?: string;
}

/** What each rule did during a run. */
export interface NetworkRuleResult {
  ruleId: string;
  url: string;
  action: NetworkRule['action'];
  hits: number;
  /** First few matching requests ("POST https://…/api/orders"). */
  examples: string[];
  expectCalled?: boolean;
}

export interface TestCase {
  id: string;
  name: string;
  projectId: string;
  suiteId?: string;
  createdAt: number;
  updatedAt: number;
  startUrl?: string;
  viewport: { width: number; height: number };
  /** Non-secret test data, referenced from fill values as ${name}. */
  variables: Record<string, string>;
  /**
   * Data-driven runs: one run per row, each row's columns used as variables
   * (on top of `variables`). Absent or empty = one run with `variables` only.
   */
  dataRows?: Array<Record<string, string>>;
  /** The workspace's test data table `dataRows` is a copy of; saving that table updates them. */
  dataSetId?: string;
  actions: Action[];
  /** Absent = 'web'. */
  platform?: TestPlatform;
  /** Native app settings (platform android / ios / windows). */
  app?: AppTarget;
  /** Mobile web device emulation (web tests only). */
  device?: DeviceSetting;
  /** 'flow' = shared steps other tests use (Log in, Add to cart). Absent = a normal test. */
  kind?: 'test' | 'flow';
  /**
   * Flows only: save the browser's sign-in (cookies, local and session storage)
   * after the flow passes, and let later runs start signed in instead of
   * repeating it. In memory only, per studio or CI run, for sessionTtlMinutes.
   */
  reuseSession?: boolean;
  sessionTtlMinutes?: number;
  /** Network rules (block, mock, fail, delay, watch) applied while the test runs. */
  network?: NetworkRule[];
  /**
   * Test-level exception rules, tried after the step's own and before the
   * workspace's. On a flow (shared steps) they apply to the flow's steps
   * wherever it is used.
   */
  exceptions?: ExceptionRule[];
  /** User ids (team mode). Absent on tests made before sign-in existed. */
  createdBy?: string;
  updatedBy?: string;
  /** The test plan case this test was made from (QA planner). */
  plan?: { planId: string; caseId: string; key: string; type: string; priority: string };
  /**
   * Quarantined: a known-flaky (or known-broken) test that still runs and is
   * still reported, but whose failure does not fail the CI build or send
   * alerts until someone fixes it and takes it out of quarantine.
   */
  quarantine?: TestQuarantine;
}

export interface TestQuarantine {
  /** Why, e.g. "Flaky on the search results page, ticket QA-123". */
  reason?: string;
  /** User id (studio) or "ci"/"cli". */
  by?: string;
  at: number;
}

export type StepStatus = 'pending' | 'running' | 'passed' | 'failed' | 'skipped';

export interface StepResult {
  actionId: string;
  index: number;
  status: StepStatus;
  startedAt?: number;
  durationMs?: number;
  error?: string;
  /** Which selector was actually used; differs from primary when fallback kicked in. */
  usedSelector?: SelectorCandidate;
  healed?: boolean;
  attempts?: number;
  screenshot?: string;
  logs?: string[];
  /** Set when the element was found by the AI healer. */
  ai?: { model: string; confidence: number; reasoning: string };
  /** New accessibility findings (failing elements) first seen after this step. */
  a11yFindings?: number;
  /** Shared-steps (useFlow) step: one result per step of the flow. */
  children?: StepResult[];
  /** Shared steps skipped because a saved sign-in from an earlier run was reused. */
  reusedSession?: boolean;
  /** Server errors, failed requests, console and page errors seen while the step ran (masked, capped). */
  evidence?: StepEvidence[];
  /** API steps: what was sent and what came back (secrets masked, body clipped). */
  api?: ApiResult;
  /** MCP tool steps: the call and its result (secrets masked, clipped). */
  mcp?: McpStepResult;
  /** Outcome of a visual snapshot step. */
  visual?: VisualResult;
  /** Errors the exception chain handled for this step, in order (which rule, at which level, what it did). */
  exceptions?: HandledException[];
  /** The step failed, but an exception rule said to continue: it does not fail the test. */
  continued?: boolean;
}

/**
 * What a snapshot step saw. Image paths are relative to the artifacts folder
 * (the images as they were at run time, so the review does not change when the
 * baseline is later replaced).
 */
export interface VisualResult {
  /** match: within the limit. changed: over the limit. new: no baseline yet, this screenshot became it. updated: baseline overwritten on request. missing: no baseline and the run may not create one. */
  status: 'match' | 'changed' | 'new' | 'updated' | 'missing';
  browser: string;
  actual?: string;
  baseline?: string;
  diff?: string;
  diffPixels?: number;
  diffRatio?: number;
  maxDiffRatio: number;
  sizeChanged?: boolean;
  /** Changed areas, largest first, in screenshot pixels. */
  regions?: Array<{ x: number; y: number; width: number; height: number }>;
  /** The AI reviewer's opinion on a change. */
  ai?: { verdict: 'noise' | 'change'; confidence: number; reasoning: string; changes: string[]; model: string };
  /** Auto mode passed the step because the AI judged the difference to be noise. */
  passedAsNoise?: boolean;
  /** Someone made this run's screenshot the new baseline. */
  approved?: { by: string; at: number };
}

export interface ApiResult {
  method: string;
  /** Final URL with variables filled in (secrets masked). */
  url: string;
  status?: number;
  statusText?: string;
  durationMs?: number;
  /** Response headers (lower-case names; set-cookie and authorization left out). */
  headers?: Record<string, string>;
  /** First 4 KB of the response body. */
  body?: string;
  bodyTruncated?: boolean;
  contentType?: string;
  checks: Array<{ label: string; ok: boolean; actual?: string }>;
  /** Variables saved for later steps (values masked when they hold a secret). */
  extracted?: Record<string, string>;
}

export interface McpStepResult {
  /** Server key and display name. */
  server: string;
  serverName?: string;
  tool: string;
  /** Arguments sent, variables filled in (secrets masked). */
  arguments: string;
  isError?: boolean;
  durationMs?: number;
  /** First 4 KB of the result (JSON when the tool returned JSON). */
  result?: string;
  resultTruncated?: boolean;
  checks: Array<{ label: string; ok: boolean; actual?: string }>;
  extracted?: Record<string, string>;
}

/**
 * A locator fix found during a run, waiting for review. Accepting it rewrites
 * the step's selectors (new primary first, old ones kept as fallbacks), which
 * also changes the generated code.
 */
export interface HealProposal {
  id: string;
  actionId: string;
  stepIndex: number;
  field: 'target' | 'destination';
  /** Set when the step lives in shared steps: accepting the fix changes that flow, for every test using it. */
  flowId?: string;
  source: 'fallback' | 'ai';
  selectors: SelectorCandidate[];
  previousPrimary?: SelectorCandidate;
  reasoning?: string;
  confidence?: number;
  model?: string;
  /** Why this heal needs a person to look at it (possible prompt injection, kind change, found only by position, a check step…). Auto mode never applies a flagged heal. */
  riskFlags?: string[];
  /** Set when auto mode left this proposal pending, with the reason. */
  heldForReview?: string;
  status: 'pending' | 'accepted' | 'rejected';
}

/** Browser engines a test can be replayed in. Recording always uses Chromium. */
export const BROWSER_NAMES = ['chromium', 'firefox', 'webkit'] as const;
export type BrowserName = typeof BROWSER_NAMES[number];
/**
 * Branded browsers a Chromium replay can use instead of Playwright's own
 * Chromium build: Google Chrome and Microsoft Edge, each in its release
 * channels (stable, beta, dev, canary). They must be installed on the machine.
 */
export const BROWSER_CHANNELS = ['chrome', 'chrome-beta', 'chrome-dev', 'chrome-canary', 'msedge', 'msedge-beta', 'msedge-dev', 'msedge-canary'] as const;
export type BrowserChannel = typeof BROWSER_CHANNELS[number];

export interface ExecutionOptions {
  /** Engine to replay in (default chromium). Live browser mode and live-session replays are Chromium only. */
  browser?: BrowserName;
  /** Chromium only: replay in installed Google Chrome or Microsoft Edge (a release channel) instead of Playwright's Chromium. */
  channel?: BrowserChannel;
  /** Run only this one step index. */
  onlyStep?: number;
  /** Start from this step index (navigates to that step's recorded URL first). */
  fromStep?: number;
  stepTimeoutMs?: number;
  /** Re-attempts per step (selector fallback is always attempted within one attempt). */
  stepRetries?: number;
  /** Studio runs: re-run the whole test after a failure, up to this many times (0–5). A pass on a re-run is reported as flaky. */
  testRetries?: number;
  /** Which failures get a whole-test re-run: 'transient' (default: environment, slowness, element not found) or 'any'. */
  retryOn?: 'any' | 'transient';
  /** Wait before a whole-test re-run, in ms (doubles on each further attempt, max 60 s). */
  retryDelayMs?: number;
  continueOnFailure?: boolean;
  screenshots?: 'every-step' | 'on-failure' | 'off';
  /** Wait strategy applied after navigation-like steps. */
  settle?: 'none' | 'load' | 'domcontentloaded' | 'networkidle';
  /** false = replay in a real, visible browser window (live browser mode). */
  headless?: boolean;
  /** Pause between steps, so a live replay can be followed by eye. */
  stepDelayMs?: number;
  variables?: Record<string, string>;
  /** Seed for generated data (${fake.email}, ${unique}…). Same seed, same values: use it to reproduce a run. */
  seed?: string;
  /** Which of the test's data rows to use (0-based). Default: the first row, if the test has any. */
  dataRow?: number;
  /**
   * AI healing when every recorded locator fails: 'off'; 'suggest' (heal the run and
   * propose the fix for review); 'auto' (also apply the fix to the saved test).
   * Defaults to 'suggest' when an AI model is configured.
   */
  aiHealing?: 'off' | 'suggest' | 'auto';
  /** WCAG checks during the replay (axe-core plus interaction checks). Off when unset. */
  accessibility?: A11yOptions;
  /**
   * Run a web test on another device than the one it was recorded on: a device
   * profile name (e.g. "Pixel 7"), optionally with " landscape", or "desktop"
   * to turn emulation off. Absent = the test's own device setting.
   */
  device?: string;
  /** Environment profile (id or name) to run against; '' or 'none' = the recorded site. Unset = the workspace default. */
  environment?: string;
  /** Required to run against a protected (production-like) environment. */
  confirmProtected?: boolean;
  /** Extra network rules for this run only (e.g. `healwright run --block`), after the test's own. */
  network?: NetworkRule[];
  /** Exception rules for this run only (level "run": after the test's, before the workspace's). */
  exceptions?: ExceptionRule[];
  /** Turn healwright's built-in exception handlers off for this run. */
  builtinHandlers?: boolean;
  /**
   * Driver for web tests: 'playwright' (default) or 'webdriver', which replays
   * the test over W3C WebDriver on a Selenium-compatible server (a grid,
   * chromedriver, a device cloud) set in `webdriver`.
   */
  engine?: 'playwright' | 'webdriver';
  webdriver?: WebDriverTarget;
}

/** Where and on what a WebDriver replay runs. */
export interface WebDriverTarget {
  /** Server URL without credentials; must be an allowed one. Absent = the first allowed server. */
  url?: string;
  /** W3C browserName, e.g. chrome, MicrosoftEdge, firefox, safari. Default chrome. */
  browserName?: string;
  browserVersion?: string;
  platformName?: string;
  /** Extra capabilities, merged over the defaults (vendor options such as goog:chromeOptions too). */
  capabilities?: Record<string, unknown>;
}

export interface Execution {
  id: string;
  testId: string;
  status: 'queued' | 'running' | 'passed' | 'failed' | 'stopped';
  startedAt: number;
  finishedAt?: number;
  options: ExecutionOptions;
  steps: StepResult[];
  logs: Array<{ ts: number; level: 'info' | 'warn' | 'error'; message: string }>;
  healProposals?: HealProposal[];
  /** Engine the run used (absent on runs made before cross-browser replay: Chromium). */
  browser?: BrowserName;
  /** Browser version string reported by Playwright (or the WebDriver server), e.g. "155.0". */
  browserVersion?: string;
  /** Branded browser the run used (Chromium runs only), e.g. "msedge". */
  channel?: BrowserChannel;
  /** Driver the run used, when not Playwright. */
  engine?: 'webdriver';
  /** Workspace the test belonged to when it ran, and who started it (team mode). */
  workspaceId?: string;
  startedBy?: string;
  /** Accessibility results, when the run scanned for them. */
  accessibility?: A11yReport;
  /** Test data used by this run: the seed for generated values, the data row, and what was generated. */
  data?: { seed: string; row?: number; rowLabel?: string; generated: Record<string, string> };
  /** Environment the run used (dev, staging…), if any. */
  environment?: { id?: string; name: string; baseUrl?: string };
  /** Per network rule: how many requests it matched. */
  network?: NetworkRuleResult[];
  /** Why the run failed (category, evidence, next step), set when it fails. */
  triage?: Triage;
  /** Device profile the run was emulated on (mobile web), or the native platform. */
  device?: string;
  /** Whole-test retries (studio): which attempt this is (1 = first run), and the attempt before it. */
  attempt?: number;
  retryOf?: string;
  /** Set on a failed attempt: whether it was re-run, and why (or why not). */
  retry?: { retried: boolean; reason: string };
  /** The test was quarantined when this ran: a failure is reported but does not alert or fail a build. */
  quarantined?: boolean;
  /** How many errors exception rules handled (retried or continued) in this run. */
  exceptionsHandled?: number;
  /** Errors the app's servers logged while the run went on (Splunk, Loki, Datadog…), placed by step. */
  serverLogs?: RunLogs;
}

let counter = 0;
export function newId(prefix: string): string {
  counter = (counter + 1) % 1_000_000;
  return `${prefix}-${Date.now().toString(36)}-${counter.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

/** Short human description of a step for UIs and logs. */
export function describeAction(a: Action): string {
  const t = a.target ? describeTarget(a.target) : '';
  switch (a.type) {
    case 'navigate': return `Open ${a.url}`;
    case 'goBack': return 'Go back';
    case 'goForward': return 'Go forward';
    case 'reload': return 'Reload page';
    case 'click': return `Click ${t}`;
    case 'dblclick': return `Double-click ${t}`;
    case 'rightClick': return `Right-click ${t}`;
    case 'hover': return `Hover ${t}`;
    case 'fill': return `Type ${a.secretVariable ? '••••••' : JSON.stringify(a.value)} into ${t}`;
    case 'clear': return `Clear ${t}`;
    case 'press': return `Press ${a.key}${t ? ` on ${t}` : ''}`;
    case 'select': return `Select ${(a.labels ?? a.values).join(', ')} in ${t}`;
    case 'check': return `Check ${t}`;
    case 'uncheck': return `Uncheck ${t}`;
    case 'setInputFiles': return `Upload ${a.files.join(', ')} to ${t}`;
    case 'scroll': return `Scroll ${t || 'page'} to ${a.x},${a.y}`;
    case 'dragTo': return `Drag ${t} to ${describeTarget(a.destination)}`;
    case 'tap': return `Tap ${t}`;
    case 'swipe': return `Swipe ${a.direction}${t ? ` on ${t}` : ''} (${a.distance}px)`;
    case 'wait': return a.wait === 'timeout' ? `Wait ${a.ms}ms` : `Wait for ${a.wait}${t ? ` ${t}` : ''}`;
    case 'assert': return `Assert ${a.assertion.negate ? 'not ' : ''}${a.assertion.kind}${a.assertion.expected !== undefined ? ` "${a.assertion.expected}"` : ''}${t ? ` on ${t}` : ''}`;
    case 'switchTab': return `Switch to tab ${a.pageAlias}`;
    case 'closeTab': return `Close tab ${a.pageAlias}`;
    case 'useFlow': return `Run shared steps "${a.flowName}"${a.params && Object.keys(a.params).length ? ` with ${Object.entries(a.params).map(([k, v]) => `${k}=${v}`).join(', ')}` : ''}`;
    case 'api': return `${a.request.method} ${shortUrl(a.request.url)}${a.asserts.length ? ` and check ${a.asserts.length === 1 ? apiAssertLabel(a.asserts[0]) : `${a.asserts.length} things`}` : ''}`;
    case 'mcp': return `Call ${a.tool} on ${a.server}${a.asserts.length ? ` and check ${a.asserts.length === 1 ? apiAssertLabel(a.asserts[0]) : `${a.asserts.length} things`}` : ''}`;
    case 'snapshot': return `Visual snapshot of ${t || (a.fullPage ? 'the full page' : 'the page')}`;
  }
}

export function describeTarget(t: ElementTarget): string {
  const name = t.accessibleName || t.text || t.attributes?.placeholder || t.attributes?.name || '';
  const role = t.role || t.tagName.toLowerCase();
  return name ? `${role} "${truncate(name, 40)}"` : role;
}

function shortUrl(u: string) {
  // Plain text, not URL parsing: ${variables} in the path must stay readable.
  return truncate(u.replace(/^https?:\/\/[^/]+/i, '') || '/', 60);
}

/** "status equals 200", "json data.id exists". */
export function apiAssertLabel(c: ApiAssertion): string {
  const what = c.kind === 'status' ? 'status' : c.kind === 'time' ? 'response time' : c.kind === 'body' ? 'body' : `${c.kind} ${c.path || '$'}`;
  const op = { equals: 'is', notEquals: 'is not', contains: 'contains', notContains: 'does not contain', matches: 'matches', exists: 'exists', notExists: 'does not exist', lessThan: '<', greaterThan: '>', length: 'has length' }[c.op];
  return `${what} ${op}${c.op === 'exists' || c.op === 'notExists' ? '' : ` ${c.expected ?? ''}`}${c.kind === 'time' ? ' ms' : ''}`;
}

function truncate(s: string, n: number) {
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}
