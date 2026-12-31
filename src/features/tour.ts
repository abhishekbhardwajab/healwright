/**
 * The guided tour: what it says about each feature and where it points.
 *
 * Every feature in catalog.ts has at least one stop (tests/tour.spec.ts checks
 * it), so a new feature needs one here too. A stop is only shown when its
 * feature is on. No Node imports: the web app shares this file.
 */
import { AREAS, FEATURES, type FeatureArea, type FeatureDef, type FeatureId } from './catalog.js';

export type TourChapter = FeatureArea | 'settings';
export const TOUR_CHAPTERS: ReadonlyArray<{ id: TourChapter; label: string }> = [...AREAS, { id: 'settings', label: 'Settings' }];

export interface TourStop {
  /** Kept in people's browsers to remember what they have seen: do not rename. */
  id: string;
  chapter: TourChapter;
  /** The feature it explains. The stop is left out when the feature is off. */
  feature: FeatureId;
  title: string;
  /** What it is and when to use it, in two or three short sentences. */
  text: string;
  /** The studio page to open (a route in web/src/nav.tsx). */
  page: string;
  /** Test ids of the control to point at; the first one on screen wins. Without any, the whole page is shown. */
  targets?: string[];
  /** The tab of the Recorder's side panel the control is in. */
  panel?: 'steps' | 'results' | 'ai' | 'doctor' | 'comments';
  /** Test id of a folded section to open first. */
  unfold?: string;
  /** Only for people who may edit: viewers do not have the control. */
  edit?: boolean;
  /** Part of the short version. */
  short?: boolean;
}

export const TOUR_STOPS: readonly TourStop[] = [
  // Basics
  { id: 'record', chapter: 'basics', feature: 'record', page: 'studio', targets: ['record', 'url'], edit: true, short: true, title: 'Record a test',
    text: 'Type the address of the page you want to test, press Record and use the site like a visitor would. Every click and keystroke becomes a step.' },
  { id: 'steps', chapter: 'basics', feature: 'record', page: 'studio', panel: 'steps', targets: ['tab-steps'], short: true, title: 'Read and change the steps',
    text: 'The steps of the open test are listed here in plain words. Point at one to edit it, replay only that step or comment on it.' },
  { id: 'checks', chapter: 'basics', feature: 'record', page: 'studio', panel: 'steps', targets: ['add-step'], edit: true, short: true, title: 'Add a check',
    text: 'Without a check, a test only proves that the clicks were possible. While recording, press Add assertion and click what a visitor should see. Add step has more kinds of checks.' },
  { id: 'run', chapter: 'basics', feature: 'replay', page: 'studio', targets: ['run'], edit: true, short: true, title: 'Run it',
    text: 'healwright replays every step and shows which ones worked, each with a screenshot.' },
  { id: 'tests', chapter: 'basics', feature: 'record', page: 'tests', short: true, title: 'All your tests',
    text: 'Every test in this workspace with its last result. Search, show only the failing or flaky ones, and open, copy or import a test.' },
  { id: 'runs', chapter: 'basics', feature: 'replay', page: 'runs', short: true, title: 'What ran, and what failed',
    text: 'Recent runs from the studio and from CI. A failed run names the step that broke.' },
  { id: 'start', chapter: 'basics', feature: 'start', page: 'start', title: 'Your setup checklist',
    text: 'The way from an empty workspace to tests that run by themselves. Its steps tick themselves off as you go, so come back here when you wonder what is next.' },
  { id: 'simple', chapter: 'basics', feature: 'simple', page: 'studio', targets: ['user-menu'], title: 'A simple view for everyone else',
    text: 'Click your name and choose Use the simple view. It has the same tests in everyday words, for colleagues who only want to know whether the site works.' },
  { id: 'remember', chapter: 'basics', feature: 'remember', page: 'studio', targets: ['user-menu'], title: 'Passwords stay out of your tests',
    text: 'A password typed while recording is never written into the test. In the simple view you can ask healwright to remember it: it is kept encrypted, for that test and that website only.' },

  // Building tests
  { id: 'planner', chapter: 'build', feature: 'planner', page: 'planner', title: 'Plan what to test',
    text: 'Give it requirements, dev notes or a PDF. You get a list of test cases with the riskiest first, to review and approve.' },
  { id: 'data', chapter: 'build', feature: 'data', page: 'data', title: 'Run one test with many values',
    text: 'Upload a CSV, Excel, XML, JSON or text file here, connect its columns to the steps of a test, and the test runs once per row. Values like ${fake.email} are new on every run, so tests do not trip over data from yesterday.' },
  { id: 'flows', chapter: 'build', feature: 'flows', page: 'flows', title: 'Record Log in only once',
    text: 'Save steps that many tests need, such as signing in, and use them everywhere. When the sign-in page changes, you fix one place.' },
  { id: 'api', chapter: 'build', feature: 'api', page: 'studio', panel: 'steps', targets: ['add-step'], edit: true, title: 'Call an API inside a test',
    text: 'Under Add step. Create an order through the API, then check that it shows up on the page.' },
  { id: 'visual', chapter: 'build', feature: 'visual', page: 'studio', panel: 'steps', targets: ['add-step'], edit: true, title: 'Notice when a page looks different',
    text: 'Under Add step, compare the page with an approved screenshot. When it changes, you see both side by side and decide whether the change is fine.' },
  { id: 'environments', chapter: 'build', feature: 'environments', page: 'environments', title: 'One test for every environment',
    text: 'Add dev, staging and production with their own address, variables and secrets. Then pick one when you run a test, without changing the test.' },
  { id: 'network', chapter: 'build', feature: 'network', page: 'network', title: 'Control what the page talks to',
    text: 'Block a chat widget, fake an answer from a server or slow it down, to see how your site copes.' },
  { id: 'doctor', chapter: 'build', feature: 'doctor', page: 'studio', panel: 'doctor', targets: ['tab-doctor'], title: 'A health score for each test',
    text: 'The test doctor finds steps that are likely to break, such as fixed waits or missing checks, and fixes many of them with one click.' },
  { id: 'export', chapter: 'build', feature: 'export', page: 'export', title: 'Take your tests with you',
    text: 'Turn recorded tests into a complete Java, TypeScript or Python project for Selenium, Playwright or Appium. It runs without healwright.' },
  { id: 'extension', chapter: 'build', feature: 'extension', page: 'tests', title: 'Record in your own Chrome',
    text: 'With the healwright extension you record in the browser you already use, where you are signed in. The recording is saved here like any other test.' },
  { id: 'mcp', chapter: 'build', feature: 'mcp', page: 'mcp', title: 'Use your company\'s own tools',
    text: 'Connect MCP servers your company runs. Tests can call their tools, for example to create a customer, and the AI can read from the ones an owner approved.' },

  // Running tests
  { id: 'browsers', chapter: 'run', feature: 'browsers', page: 'studio', panel: 'steps', targets: ['run-browser'], unfold: 'run-settings', edit: true, title: 'Try it in another browser',
    text: 'Under Run settings, replay the same recording in Firefox, WebKit (the engine of Safari), Chrome or Edge.' },
  { id: 'retries', chapter: 'run', feature: 'retries', page: 'studio', panel: 'steps', targets: ['test-retries'], unfold: 'run-settings', edit: true, title: 'Calm down flaky tests',
    text: 'Run a failed test again when a second try can help, such as after a slow network. On the Tests page you can set a known flaky test aside until it is fixed.' },
  { id: 'phones', chapter: 'run', feature: 'phones', page: 'studio', targets: ['target-select'], edit: true, title: 'Test on a phone screen',
    text: 'Pick a phone or tablet before you record. The site opens in that size, with taps and swipes.' },
  { id: 'native', chapter: 'run', feature: 'native', page: 'studio', targets: ['target-select'], edit: true, title: 'Test Android and iOS apps',
    text: 'Pick Android or iOS in the same list to record and replay an app through Appium.' },
  { id: 'windows', chapter: 'run', feature: 'windows', page: 'studio', targets: ['new-windows-test', 'record'], edit: true, title: 'Test Windows programs',
    text: 'Start a new test and choose Windows app to test a desktop program through a Windows driver.' },
  { id: 'webdriver', chapter: 'run', feature: 'webdriver', page: 'studio', targets: ['run'], edit: true, title: 'Replay on a Selenium server',
    text: 'Recorded tests can also run on a Selenium grid or device cloud. Add --webdriver and the server\'s address to healwright run, or ask for it through the API.' },
  { id: 'a11y', chapter: 'run', feature: 'a11y', page: 'studio', panel: 'steps', targets: ['a11y-mode'], unfold: 'run-settings', edit: true, title: 'Check accessibility on the way',
    text: 'Switch it on under Run settings. Each page the test visits is checked against the WCAG rules, and the result lists what to fix.' },
  { id: 'exceptions', chapter: 'run', feature: 'exceptions', page: 'exceptions', title: 'Decide what happens when a step fails',
    text: 'Close a popup and try again, sign in again, carry on or stop. Set a rule for the whole workspace, one test or one step.' },
  { id: 'ci', chapter: 'run', feature: 'ci', page: 'ci', title: 'Run on every change',
    text: 'Copy the setup for GitHub Actions, Jenkins or GitLab. Your tests then run on every push, and the results come back here.' },
  { id: 'scripts', chapter: 'run', feature: 'scripts', page: 'scripts', title: 'Bring the tests you already have',
    text: 'Paste the link to your test repository. healwright works out how to run it, in any language, now or on a schedule, with the results next to your recorded tests.' },
  { id: 'grid', chapter: 'run', feature: 'grid', page: 'grid', title: 'A browser grid for your code',
    text: 'Point Selenium, Appium or Playwright tests at this studio. Each session keeps its logs, screenshots and video.' },
  { id: 'monitors', chapter: 'run', feature: 'monitors', page: 'monitors', title: 'Watch a live site',
    text: 'Repeat one action on a schedule, from several places at once, and see how long it takes and when it stops working.' },
  { id: 'sitecheck', chapter: 'run', feature: 'sitecheck', page: 'studio', targets: ['user-menu'], title: 'Check a site from its address',
    text: 'In the simple view, type an address and get a list of broken links, missing pictures and slow pages. Nothing to record.' },

  // AI
  { id: 'ai', chapter: 'ai', feature: 'ai', page: 'ai', title: 'Choose the AI you trust',
    text: 'Use Anthropic, OpenAI, Azure, Gemini, Bedrock or a model on your own computers. The AI features need one; everything else works without.' },
  { id: 'heal', chapter: 'ai', feature: 'heal', page: 'studio', panel: 'results', targets: ['tab-results'], title: 'Tests that repair themselves',
    text: 'When a button was moved or renamed, healwright finds it and the run goes on. The fix waits in Results for you to accept or reject.' },
  { id: 'aiEdit', chapter: 'ai', feature: 'aiEdit', page: 'studio', panel: 'ai', targets: ['tab-ai'], title: 'Change a test by asking',
    text: 'Write what should be different, such as "also check the total is 42". You see the new steps before anything is saved.' },
  { id: 'writer', chapter: 'ai', feature: 'writer', page: 'planner', title: 'Let AI write a planned test',
    text: 'For an approved case in the test planner, AI carries it out in a real browser and saves the steps as a test for you to review.' },
  { id: 'agents', chapter: 'ai', feature: 'agents', page: 'agents', title: 'Test a chat agent',
    text: 'Ask your chatbot the same questions every time and check its answers, sources, tools and safety.' },
  { id: 'jury', chapter: 'ai', feature: 'jury', page: 'ai', targets: ['judging-effective'], title: 'More than one judge',
    text: 'Let several AI models judge a chat agent\'s answers. When they disagree, another one decides or the answer is left for a person. It appears here once a model is set up.' },

  // Results and reporting
  { id: 'dashboard', chapter: 'results', feature: 'dashboard', page: 'dashboard', short: true, title: 'The big picture',
    text: 'How often tests pass, which ones are flaky, which steps fail most and what was repaired. Start with the test at the top of the flaky list.' },
  { id: 'triage', chapter: 'results', feature: 'triage', page: 'studio', panel: 'results', targets: ['tab-results'], title: 'Why did it fail?',
    text: 'A failed run says what most likely happened (a bug in the product, bad test data, a slow server, a flaky test), why healwright thinks so and who should look.' },
  { id: 'bugs', chapter: 'results', feature: 'bugs', page: 'bugs', title: 'Bug reports, already written',
    text: 'Every failed run becomes a report with the steps to repeat it, what was expected and a screenshot. Copy it, or send it to Jira.' },
  { id: 'alerts', chapter: 'results', feature: 'alerts', page: 'studio', targets: ['alerts-btn'], edit: true, short: true, title: 'Hear about it first',
    text: 'Send failures to Slack, Teams, Jira or email the moment they happen.' },
  { id: 'defects', chapter: 'results', feature: 'defects', page: 'defects', title: 'Bugs in your team\'s own style',
    text: 'healwright reads how your team writes bugs in Jira and drafts new ones the same way.' },
  { id: 'logs', chapter: 'results', feature: 'logs', page: 'logs', title: 'What the server said',
    text: 'Errors from Splunk, Grafana, Datadog or Elasticsearch appear next to the step they happened in. Decide once what to do about an error, and later runs remember.' },
  { id: 'readiness', chapter: 'results', feature: 'readiness', page: 'readiness', title: 'Is this release ready?',
    text: 'Set what "done" means, see it measured from real results, and collect sign-offs with a record of who decided what.' },
  { id: 'digests', chapter: 'results', feature: 'digests', page: 'readiness', targets: ['add-digest', 'reports'], title: 'Reports for people outside the team',
    text: 'Send managers, product or compliance a report in their own words, on a schedule or as a link.' },

  // Team
  { id: 'comments', chapter: 'team', feature: 'record', page: 'studio', panel: 'comments', targets: ['tab-comments'], title: 'Talk about a test',
    text: 'Leave a comment on a test or on one step. The Activity tab next to it shows who changed what.' },
  { id: 'accounts', chapter: 'team', feature: 'accounts', page: 'studio', targets: ['members-btn'], title: 'Work as a team',
    text: 'Viewers read and comment, editors record and run, owners decide who is in and which tools the team uses.' },
  { id: 'sso', chapter: 'team', feature: 'sso', page: 'studio', targets: ['user-menu'], title: 'Sign in with your work account',
    text: 'People sign in to this studio with an account they already have, such as Google or Microsoft, so there is no extra password.' },

  // Settings
  { id: 'features', chapter: 'settings', feature: 'record', page: 'features', short: true, title: 'Switch tools on and off',
    text: 'healwright can do more than you see at first. Every tool is listed here with a switch. A workspace owner chooses for the whole team.' },
  { id: 'tour', chapter: 'settings', feature: 'tour', page: 'tour', short: true, title: 'Play the tour again',
    text: 'The tour lives here, under Settings. Play all of it, one chapter or a single feature. Tools that are switched on later show up as not seen yet.' },
];

/** The stops for one person in one workspace, in order. */
export const stopsFor = (on: (id: FeatureId) => boolean, canEdit: boolean): TourStop[] => TOUR_STOPS.filter((s) => on(s.feature) && (canEdit || !s.edit));

/** Features the tour leaves out because they are off here. */
export const featuresOff = (on: (id: FeatureId) => boolean): FeatureDef[] => FEATURES.filter((f) => !on(f.id));

/** The simple view has its own, very short tour. */
export const SIMPLE_STOPS: readonly TourStop[] = [
  { id: 'simple-site', chapter: 'basics', feature: 'sitecheck', page: 'simple', targets: ['site-url'], edit: true, title: 'Check a whole website',
    text: 'Type an address and press Check it. About a minute later you see what is broken and what to do about it. We only look, nothing is sent.' },
  { id: 'simple-show', chapter: 'basics', feature: 'simple', page: 'simple', targets: ['show-us'], edit: true, title: 'Show us something once',
    text: 'Sign in or send a form while we watch. From then on we do it for you, every day if you like, and tell you when it stops working.' },
  { id: 'simple-mine', chapter: 'basics', feature: 'simple', page: 'simple', targets: ['simple-checks', 'simple-mine'], title: 'See if it still works',
    text: 'Your checks are listed here. A green tick means it worked, a red cross means it did not. Click one to read what happened.' },
  { id: 'simple-all', chapter: 'basics', feature: 'simple', page: 'simple', targets: ['show-all-tools'], title: 'There is more when you need it',
    text: 'This opens the full studio, for people who build tests. Your checks are there too, and you can come back at any time.' },
];
