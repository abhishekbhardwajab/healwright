/**
 * Every feature a workspace owner can switch on or off, with its default.
 *
 * This file is the one place to change a default, a name or a dependency: the
 * server, the Features page and the navigation all read it. It has no Node
 * imports, so the web app shares it.
 */
export type FeatureArea = 'basics' | 'build' | 'run' | 'ai' | 'results' | 'team';

export const AREAS: Array<{ id: FeatureArea; label: string }> = [
  { id: 'basics', label: 'Basics' },
  { id: 'build', label: 'Building tests' },
  { id: 'run', label: 'Running tests' },
  { id: 'ai', label: 'AI' },
  { id: 'results', label: 'Results and reporting' },
  { id: 'team', label: 'Team' },
];

export type FeatureId =
  | 'record' | 'replay' | 'start' | 'tour' | 'simple' | 'remember'
  | 'planner' | 'data' | 'flows' | 'api' | 'visual' | 'environments' | 'network' | 'doctor' | 'export' | 'extension' | 'mcp'
  | 'browsers' | 'phones' | 'native' | 'windows' | 'webdriver' | 'retries' | 'exceptions' | 'a11y' | 'ci' | 'scripts' | 'grid' | 'monitors' | 'sitecheck'
  | 'ai' | 'heal' | 'aiEdit' | 'writer' | 'agents' | 'jury'
  | 'triage' | 'dashboard' | 'bugs' | 'defects' | 'alerts' | 'logs' | 'readiness' | 'digests'
  | 'accounts' | 'sso';

export interface FeatureDef {
  id: FeatureId;
  area: FeatureArea;
  label: string;
  /** One plain sentence: what it does. */
  blurb: string;
  /** The recommended state for a workspace that has not chosen. */
  default: boolean;
  /** Cannot be switched off: the rest builds on it. */
  always?: boolean;
  /** Decided by whoever runs the server, not by a workspace. */
  server?: boolean;
  /** Features this one cannot work without. */
  needs?: FeatureId[];
  /** What switching it off changes beyond hiding it. */
  whenOff?: string;
}

export const FEATURES: readonly FeatureDef[] = [
  { id: 'record', area: 'basics', label: 'Record and edit tests', default: true, always: true, blurb: 'Record in a browser, then edit the steps.' },
  { id: 'replay', area: 'basics', label: 'Replay tests and see past runs', default: true, always: true, blurb: 'Run a test and read each step\'s result.' },
  { id: 'start', area: 'basics', label: 'Get started checklist', default: true, blurb: 'Tracks how far the workspace is through setup.' },
  { id: 'tour', area: 'basics', label: 'Guided tour', default: true, blurb: 'Shows new people around, one feature at a time. It can be played again from Settings.', whenOff: 'Nobody is offered the tour.' },
  { id: 'simple', area: 'basics', label: 'Simple view', default: true, blurb: 'A plain screen for people who are not testers. Each person chooses which view they see.', whenOff: 'Everybody sees all tools.' },
  { id: 'remember', area: 'basics', label: 'Remembered passwords', default: true, blurb: 'Keeps a password typed while recording, encrypted, when the person asks for it.', whenOff: 'Nothing new is kept, and passwords already kept are not used.' },

  { id: 'planner', area: 'build', label: 'Test planner', default: true, blurb: 'Turns requirements and dev notes into a risk-based test plan.' },
  { id: 'data', area: 'build', label: 'Test data', default: true, blurb: 'Tables from CSV, Excel, XML, JSON or text files, one run per row, and fresh fake values on every run.' },
  { id: 'flows', area: 'build', label: 'Shared steps', default: true, blurb: 'Steps like Log in, recorded once and used in many tests.' },
  { id: 'api', area: 'build', label: 'API steps', default: true, blurb: 'Call an HTTP API inside a test and check the answer.' },
  { id: 'visual', area: 'build', label: 'Visual snapshots', default: true, blurb: 'Compare a page with an approved screenshot.' },
  { id: 'environments', area: 'build', label: 'Environments', default: true, blurb: 'Run the same tests on dev, staging or production.', whenOff: 'Runs keep using the workspace\'s default environment.' },
  { id: 'network', area: 'build', label: 'Network rules', default: false, blurb: 'Block, fake or slow down requests the page makes.' },
  { id: 'doctor', area: 'build', label: 'Test doctor', default: true, blurb: 'Finds fragile or risky steps, with one-click fixes.' },
  { id: 'export', area: 'build', label: 'Export as code', default: true, blurb: 'One test as Selenium, Cypress, WebdriverIO and more, or many tests as a complete Java, TypeScript or Python project.', whenOff: 'Playwright code stays available.' },
  { id: 'extension', area: 'build', label: 'Chrome extension recorder', default: false, blurb: 'Record in your own Chrome and save to this workspace.', whenOff: 'The extension can no longer save recordings here.' },
  { id: 'mcp', area: 'build', label: 'Company MCP servers', default: false, blurb: 'Call tools on your company\'s MCP servers in tests, and let the AI read context through them.', whenOff: 'Nothing is sent to MCP servers: MCP steps fail with a clear message and the planner cannot use them.' },

  { id: 'browsers', area: 'run', label: 'Other browsers', default: true, blurb: 'Replay in Firefox, WebKit, Chrome or Edge.' },
  { id: 'phones', area: 'run', label: 'Emulated phones', default: false, blurb: 'Record and replay web pages on phone and tablet screens.' },
  { id: 'native', area: 'run', label: 'Android and iOS apps', default: false, blurb: 'Test native apps through Appium.' },
  { id: 'windows', area: 'run', label: 'Windows desktop apps', default: false, blurb: 'Test Windows programs through a Windows driver.' },
  { id: 'webdriver', area: 'run', label: 'Replay on Selenium servers', default: false, blurb: 'Replay on a Selenium grid or device cloud.' },
  { id: 'retries', area: 'run', label: 'Retries and quarantine', default: true, blurb: 'Re-run failures a re-run can fix, and set known-flaky tests aside.', whenOff: 'Tests already in quarantine stay there.' },
  { id: 'exceptions', area: 'run', label: 'Exception handling', default: true, blurb: 'Rules for what happens when a step fails.', whenOff: 'Rules already saved still apply.' },
  { id: 'a11y', area: 'run', label: 'Accessibility checks', default: false, blurb: 'Check pages against WCAG while a test runs.' },
  { id: 'ci', area: 'run', label: 'Run in CI', default: true, blurb: 'Run tests on every push and send the results here.', whenOff: 'Result uploads from CI are refused.' },
  { id: 'scripts', area: 'run', label: 'Script suites', default: false, blurb: 'Run the tests you already have, in any language, on demand or on a schedule.', whenOff: 'Schedules pause.' },
  { id: 'grid', area: 'run', label: 'Grid', default: false, blurb: 'Point Selenium, Appium or Playwright tests at this studio.', whenOff: 'New sessions are refused, unless script suites are on (they use it).' },
  { id: 'monitors', area: 'run', label: 'Synthetic monitors', default: false, blurb: 'Repeat one action from several places and time it.', whenOff: 'Schedules pause.' },
  { id: 'sitecheck', area: 'run', label: 'Website check-up', default: true, blurb: 'Give an address and get a list of what is broken, without recording anything.' },

  { id: 'ai', area: 'ai', label: 'AI model', default: true, blurb: 'The AI provider and model this workspace uses.', whenOff: 'Nothing from this workspace is sent to an AI model.' },
  { id: 'heal', area: 'ai', label: 'Self-healing by AI', default: true, needs: ['ai'], blurb: 'When a step cannot find its element, AI finds it and suggests a fix.', whenOff: 'Healing with recorded fallback locators still works. AI no longer reviews screenshot changes.' },
  { id: 'aiEdit', area: 'ai', label: 'Edit tests in plain English', default: true, needs: ['ai'], blurb: 'Describe a change and review it before it is saved.' },
  { id: 'writer', area: 'ai', label: 'AI writes planned tests', default: true, needs: ['ai', 'planner'], blurb: 'Carries out an approved plan case in a browser and saves it as a test for you to review.' },
  { id: 'agents', area: 'ai', label: 'AI agent testing', default: false, blurb: 'Test chat agents: answers, topics, tools and safety.' },
  { id: 'jury', area: 'ai', label: 'AI jury', default: false, needs: ['ai', 'agents'], blurb: 'Several models judge an agent\'s answers instead of one.', whenOff: 'One model judges.' },

  { id: 'triage', area: 'results', label: 'Failure triage', default: true, blurb: 'Says why a test likely failed and who should look.' },
  { id: 'dashboard', area: 'results', label: 'Dashboard', default: true, blurb: 'Pass rates, flaky tests and self-heal history.' },
  { id: 'bugs', area: 'results', label: 'Bug reports', default: true, blurb: 'A ready-to-file report for every failed run.' },
  { id: 'defects', area: 'results', label: 'Team defect style', default: false, needs: ['bugs', 'alerts'], blurb: 'Learns how your team writes bugs in Jira and drafts new ones the same way.' },
  { id: 'alerts', area: 'results', label: 'Alerts', default: true, blurb: 'Failures and reports sent to Slack, Teams, Jira or email.', whenOff: 'Nothing is sent.' },
  { id: 'logs', area: 'results', label: 'Server logs', default: false, blurb: 'Errors from Splunk, Grafana and others next to the step they happened in.', whenOff: 'Runs stop reading your logging tools.' },
  { id: 'readiness', area: 'results', label: 'Release readiness', default: false, blurb: 'A definition of done, sign-offs and an audit trail per release.' },
  { id: 'digests', area: 'results', label: 'Stakeholder digests', default: false, needs: ['readiness'], blurb: 'Reports for executives, product, compliance and QA, on a schedule or as a link.', whenOff: 'Schedules pause and shared links stop opening.' },

  { id: 'accounts', area: 'team', label: 'Accounts, workspaces and roles', default: false, server: true, blurb: 'People sign in, and each has a role.' },
  { id: 'sso', area: 'team', label: 'Single sign-on', default: false, server: true, needs: ['accounts'], blurb: 'Sign in with Google, Microsoft or your own provider.' },
];

const BY_ID = new Map<string, FeatureDef>(FEATURES.map((f) => [f.id, f]));
export const featureDef = (id: string): FeatureDef | undefined => BY_ID.get(id);

/** One feature as a workspace sees it. */
export interface FeatureState {
  id: FeatureId;
  /** In effect right now. */
  on: boolean;
  /** What the workspace chose (or its default); may be true while `on` is false. */
  chosen: boolean;
  default: boolean;
  /** Chosen, but these are off. */
  waitingFor?: FeatureId[];
  /** Turned off for the whole server. */
  unavailable?: boolean;
  /** Something still to set up before it does anything. */
  setup?: string;
}

export interface WorkspaceFeaturesView { canChange: boolean; features: FeatureState[] }

/** What a workspace saved. Features it never touched follow the default. */
export interface WorkspaceFeatures {
  workspaceId: string;
  choices: Partial<Record<FeatureId, boolean>>;
  updatedAt: number;
  updatedBy: string;
}
