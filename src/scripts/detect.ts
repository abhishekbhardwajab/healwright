/**
 * Works out how to run a test project by reading its files, so nobody has to
 * know the runtime, the install step, the command or where results are written.
 *
 * Only reads: nothing from the project is run here. The caller gives a list of
 * paths and a way to read one, so the same code serves a git clone and an
 * uploaded archive. File contents are untrusted: the patterns below are plain
 * (no nested repetition) and reads are capped by the caller.
 */

export interface ProjectFiles {
  /** Forward-slash paths relative to the project root. */
  paths: string[];
  /** File text, or undefined when it is missing or too large. */
  read(path: string): string | undefined;
}

export interface DetectOptions {
  /** Where runs happen: a container per run, or a process on the studio machine. */
  executor: string;
  platform?: NodeJS.Platform;
  /** The studio's browser grid can be reached from runs. */
  grid: boolean;
  /** Used to name the suites ("shop-tests"). */
  name: string;
  /** False for uploads: the suite cannot start in a subfolder, so commands `cd` into it. */
  canUseDir: boolean;
}

export interface SuiteProposal {
  key: string;
  name: string;
  /** "Selenium, Cucumber" */
  framework: string;
  runtime: string;
  image?: string;
  /** Folder of the repository the suite runs in. */
  dir?: string;
  setup: string;
  command: string;
  results: string[];
  env: Record<string, string>;
  useGrid: boolean;
  /** Files that led to this ("pom.xml"). */
  because: string[];
  /** Things the person should know before running it. */
  notes: string[];
  /** Program the run needs on the studio machine (local executor only). */
  needs?: { bins: string[]; label: string };
}

export interface DetectedVariable {
  name: string;
  secret: boolean;
  /** First file that reads it. */
  file: string;
  /** Value from .env.example, for settings that are not secret. */
  example?: string;
}

export interface Detection { suites: SuiteProposal[]; variables: DetectedVariable[] }

export const MAX_PROPOSALS = 8;
const IGNORED = new Set(['node_modules', '.git', 'target', 'build', 'dist', 'vendor', 'third_party', 'examples', 'example', 'fixtures', '__fixtures__', 'templates', '.venv', 'venv', 'bin', 'obj']);
/** Variables the run gets by itself when the suite uses the grid. */
const GRID_VARS = new Set(['SELENIUM_REMOTE_URL', 'SELENIUM_GRID_URL', 'REMOTE_WEBDRIVER_URL', 'HEALWRIGHT_GRID_URL']);
/** Other names projects use for the same thing: filled from SELENIUM_REMOTE_URL in the command. */
const GRID_LIKE = /^(SELENIUM_)?(GRID|HUB|REMOTE|SELENIUM|WEBDRIVER|REMOTE_DRIVER|SELENIUM_HUB|SELENIUM_SERVER)_(URL|HUB_URL|ENDPOINT)$/;
const COMMON_VARS = /^(CI|HOME|USER|USERNAME|USERPROFILE|PATH|PWD|SHELL|TMPDIR|TEMP|TMP|LANG|TZ|TERM|DISPLAY|NODE_ENV|NODE_OPTIONS|DEBUG|JAVA_HOME|PORT|HOSTNAME|CHROMEDRIVER_PATH|CHROME_BIN|HW_\w+|HEALWRIGHT\w*|GITHUB_\w+|JENKINS_\w+|BUILD_\w+|GITLAB_\w+|CI_\w+|npm_\w+)$/;
const SECRET_NAME = /PASS|SECRET|TOKEN|KEY|CREDENTIAL|PRIVATE|PWD|_PSW/i;

const base = (p: string) => p.slice(p.lastIndexOf('/') + 1);
const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const under = (p: string, dir: string) => !dir || p.startsWith(dir + '/');
const uniq = <T,>(a: T[]) => [...new Set(a)];
const ignored = (p: string) => p.split('/').slice(0, -1).some((s) => IGNORED.has(s));
/** Folder and file names that go into a command: nothing a shell would act on. */
const plain = (s: string) => /^[\w@./+-]+$/.test(s) && !s.startsWith('-') && !s.split('/').includes('..');
const semver = (s: string | undefined) => /(\d+)\.(\d+)\.(\d+)/.exec(s ?? '')?.[0];

function stripComments(xml: string): string {
  let out = '', i = 0;
  for (;;) {
    const a = xml.indexOf('<!--', i);
    if (a < 0) return out + xml.slice(i);
    out += xml.slice(i, a);
    const b = xml.indexOf('-->', a + 4);
    if (b < 0) return out;
    i = b + 3;
  }
}
/** Inner text of every <tag>…</tag> (tags that do not contain themselves). */
function blocks(xml: string, tag: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (out.length < 500) {
    const a = xml.indexOf(`<${tag}`, i);
    if (a < 0) break;
    const open = xml.indexOf('>', a);
    if (open < 0) break;
    if (!/[\s>/]/.test(xml[a + tag.length + 1]) || xml[open - 1] === '/') { i = open + 1; continue; }
    const b = xml.indexOf(`</${tag}>`, open);
    if (b < 0) break;
    out.push(xml.slice(open + 1, b));
    i = b + tag.length + 3;
  }
  return out;
}

/** What Java dependencies say about the kind of tests. */
function javaFrameworks(text: string): string[] {
  const has = (s: string) => text.includes(s);
  return [
    ...(has('selenium-java') || has('selenium-chrome-driver') || has('org.seleniumhq') ? ['Selenium'] : []),
    ...(has('com.microsoft.playwright') ? ['Playwright'] : []),
    ...(has('java-client') && has('io.appium') ? ['Appium'] : []),
    ...(has('selenide') ? ['Selenide'] : []),
    ...(has('cucumber') ? ['Cucumber'] : []),
    ...(has('serenity') ? ['Serenity'] : []),
    ...(has('karate') ? ['Karate'] : []),
    ...(has('rest-assured') ? ['REST Assured'] : []),
    ...(/<artifactId>\s*testng|org\.testng/.test(text) ? ['TestNG'] : []),
    ...(has('junit') && !has('cucumber') ? ['JUnit'] : []),
  ];
}

const KIND: Array<[RegExp, string]> = [
  [/api|rest|contract|service/i, 'API tests'], [/smoke/i, 'Smoke tests'], [/regression/i, 'Regression tests'],
  [/e2e|end.?to.?end/i, 'End-to-end tests'], [/ui|web|browser|selenium/i, 'UI tests'], [/mobile|android|ios/i, 'Mobile tests'],
  [/integration|\bit\b/i, 'Integration tests'], [/unit/i, 'Unit tests'],
];
const kindOf = (s: string) => KIND.find(([re]) => re.test(s))?.[1];
const BROWSER_FW = ['Selenium', 'Selenide', 'Playwright', 'Serenity', 'Appium'];
const javaKind = (fw: string[]) => (fw.some((f) => BROWSER_FW.includes(f)) ? 'UI tests' : fw.includes('REST Assured') || fw.includes('Karate') ? 'API tests' : 'Tests');

export function detectProject(files: ProjectFiles, o: DetectOptions): Detection {
  const paths = files.paths.filter((p) => !ignored(p));
  const all = new Set(paths);
  const win = o.executor === 'local' && (o.platform ?? process.platform) === 'win32';
  const local = o.executor === 'local';
  const cache = new Map<string, string>();
  const read = (p: string) => { if (!cache.has(p)) cache.set(p, files.paths.includes(p) ? files.read(p) ?? '' : ''); return cache.get(p)!; };
  const at = (dir: string, f: string) => (dir ? `${dir}/${f}` : f);
  const env = readVariables(paths, read);
  const suites: SuiteProposal[] = [];

  /** Manifests of one kind, outermost first, without those inside another one's folder. */
  const roots = (match: (name: string) => boolean, nested = false) => {
    const found = paths.filter((p) => match(base(p)) && p.split('/').length <= 5).sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
    const out: string[] = [];
    for (const p of found) {
      const d = dirOf(p);
      if (!plain(d || '.')) continue;
      if (out.some((q) => dirOf(q) === d) || (!nested && out.some((q) => under(d + '/', dirOf(q))))) continue;
      out.push(p);
    }
    return out;
  };

  type Draft = Omit<SuiteProposal, 'key' | 'name' | 'dir' | 'env' | 'useGrid' | 'notes' | 'setup'> & { kind: string; setup?: string; env?: Record<string, string>; useGrid?: boolean; notes?: string[] };
  const add = (dir: string, d: Draft, opts: { cd?: boolean } = {}) => {
    const { kind, ...rest } = d;
    const s: SuiteProposal = {
      key: `s${suites.length + 1}`, name: `${dir ? `${o.name}/${dir}` : o.name}: ${kind}`.slice(0, 120), setup: '', env: {}, useGrid: false, notes: [], ...rest,
    };
    if (dir && (opts.cd || !o.canUseDir)) {
      // With `cd`, everything stays relative to the project's root.
      const go = win ? `cd /d ${dir.replace(/\//g, '\\')} && ` : `cd ${dir} && `;
      if (s.setup && !opts.cd) s.setup = go + s.setup;
      s.command = go + s.command;
      s.results = s.results.map((r) => (r.startsWith('**/') ? r : `${dir}/${r}`));
    } else if (dir) s.dir = dir;
    if (!local) delete s.needs;
    suites.push(s);
  };

  /** Does the project's code pick up the grid by itself? */
  const gridUse = (dir: string, native = false): { useGrid: boolean; prefix: string; notes: string[] } => {
    const names = env.filter((v) => v.files.some((f) => under(f, dir))).map((v) => v.name);
    const reads = native || names.some((n) => GRID_VARS.has(n));
    const other = names.find((n) => !GRID_VARS.has(n) && GRID_LIKE.test(n));
    if (!o.grid) return { useGrid: false, prefix: '', notes: [local ? 'The studio\'s browser grid is off, so these tests open their own browser.' : 'Runs cannot reach the studio\'s browser grid (an administrator sets SCRIPTS_GRID_URL), so the container image needs a browser of its own.'] };
    if (reads) return { useGrid: true, prefix: '', notes: [] };
    if (other) return { useGrid: true, prefix: win ? `set "${other}=%SELENIUM_REMOTE_URL%" && ` : `export ${other}="$SELENIUM_REMOTE_URL"; `, notes: [] };
    return { useGrid: true, prefix: '', notes: [`I found no place where this project reads a browser address, so it may try to open its own browser${local ? '' : ', which the container does not have'}. To use the studio's browsers, create a RemoteWebDriver from the variable SELENIUM_REMOTE_URL.`] };
  };

  // --- Java with Maven --------------------------------------------------------------------
  for (const pom of roots((n) => n === 'pom.xml')) {
    const dir = dirOf(pom);
    const poms = paths.filter((p) => base(p) === 'pom.xml' && under(p, dir)).slice(0, 40);
    if (!paths.some((p) => under(p, dir) && /(^|\/)src\/test\//.test(p)) && !javaFrameworks(poms.map(read).join('\n')).length) continue;
    const xml = stripComments(poms.map(read).join('\n'));
    const profiles = blocks(xml, 'profile');
    let main = xml;
    for (const p of profiles) main = main.replace(p, () => '');
    const wrapper = all.has(at(dir, 'mvnw')) && all.has(at(dir, '.mvn/wrapper/maven-wrapper.properties'));
    const mvn = wrapper ? (win ? 'mvnw.cmd' : 'sh ./mvnw') : 'mvn';
    const goal = main.includes('maven-failsafe-plugin') ? 'verify' : 'test';
    const java = Math.max(0, ...['maven.compiler.release', 'maven.compiler.source', 'java.version', 'release'].flatMap((t) => blocks(xml, t)).map((v) => Number(v.trim().replace(/^1\./, ''))).filter((n) => n > 0 && n < 100));
    const fw = javaFrameworks(main);
    const pw = fw.includes('Playwright') ? /<artifactId>\s*playwright\s*<\/artifactId>\s*<version>\s*(\d+\.\d+\.\d+)/.exec(main)?.[1] : undefined;
    const image = pw ? `mcr.microsoft.com/playwright/java:v${pw}-noble` : java > 21 ? 'maven:3.9-eclipse-temurin-25' : undefined;
    const common = {
      runtime: 'java-maven', ...(image ? { image } : {}), because: [pom],
      results: ['**/target/surefire-reports/TEST-*.xml', ...(goal === 'verify' ? ['**/target/failsafe-reports/TEST-*.xml'] : [])],
      needs: { bins: wrapper ? ['java'] : ['mvn'], label: wrapper ? 'Java' : 'Maven' },
    };
    const browser = fw.includes('Selenium') || fw.includes('Selenide') || fw.includes('Serenity');
    const g = browser ? gridUse(dir) : { useGrid: false, prefix: '', notes: [] };
    // Profiles that pick a different set of tests are suites of their own; ones that only change how tests run are not.
    const extra = profiles.map((p) => ({ id: (blocks(p, 'id')[0] ?? '').trim(), xml: p }))
      .filter((p) => /^[\w.-]{1,60}$/.test(p.id) && !/remote|parallel|rerun|retry|fail|debug|local|docker|headless|coverage|report|release/i.test(p.id))
      .filter((p) => /<(suiteXmlFile|groups|includes|test)>/.test(p.xml) || (kindOf(p.id) && /surefire|failsafe/.test(p.xml)));
    add(dir, { ...common, kind: javaKind(fw), framework: fw.join(', ') || 'Java', command: `${g.prefix}${mvn} -B ${goal}`, useGrid: g.useGrid, notes: g.notes });
    for (const p of extra.slice(0, 4)) {
      const own = javaFrameworks(p.xml);
      const kind = kindOf(p.id) ?? `Profile ${p.id}`;
      const api = kind === 'API tests' || (own.includes('REST Assured') && !own.includes('Selenium'));
      add(dir, { ...common, because: [`${pom} (profile ${p.id})`], kind, framework: (own.length ? own : fw).join(', ') || 'Java', command: `${api ? '' : g.prefix}${mvn} -B ${goal} -P${p.id}`, useGrid: !api && g.useGrid, notes: api ? [] : g.notes });
    }
  }

  // --- Java or Kotlin with Gradle ----------------------------------------------------------
  for (const f of roots((n) => /^(settings|build)\.gradle(\.kts)?$/.test(n))) {
    const dir = dirOf(f);
    if (all.has(at(dir, 'pom.xml')) || !paths.some((p) => under(p, dir) && /(^|\/)src\/test\//.test(p))) continue;
    const text = paths.filter((p) => under(p, dir) && /(\.gradle(\.kts)?|\.versions\.toml)$/.test(p)).slice(0, 40).map(read).join('\n');
    if (text.includes('com.android.application')) continue;
    const wrapper = all.has(at(dir, 'gradlew')) && all.has(at(dir, 'gradle/wrapper/gradle-wrapper.jar'));
    const fw = javaFrameworks(text);
    const g = fw.includes('Selenium') || fw.includes('Selenide') || fw.includes('Serenity') ? gridUse(dir) : { useGrid: false, prefix: '', notes: [] };
    add(dir, {
      kind: javaKind(fw), framework: fw.join(', ') || 'Java', runtime: 'java-gradle', because: [f],
      command: `${g.prefix}${wrapper ? (win ? 'gradlew.bat' : 'sh ./gradlew') : 'gradle'} test --no-daemon`, results: ['**/build/test-results/**/*.xml'], useGrid: g.useGrid, notes: g.notes,
      needs: { bins: [wrapper ? 'java' : 'gradle'], label: wrapper ? 'Java' : 'Gradle' },
    });
  }

  // --- JavaScript and TypeScript -----------------------------------------------------------
  for (const f of roots((n) => n === 'package.json', true)) {
    const dir = dirOf(f);
    let pkg: { dependencies?: Record<string, string>; devDependencies?: Record<string, string>; scripts?: Record<string, string>; workspaces?: unknown; engines?: { node?: string }; packageManager?: string };
    try { pkg = JSON.parse(read(f)); } catch { continue; }
    if (!pkg || typeof pkg !== 'object') continue;
    const deps: Record<string, string> = { ...pkg.dependencies, ...pkg.devDependencies };
    const has = (d: string) => typeof deps[d] === 'string';
    const mine = paths.filter((p) => under(p, dir));
    const conf = (re: RegExp) => mine.filter((p) => dirOf(p) === dir && re.test(base(p)))[0];
    const lockIn = (d: string) => ['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml'].find((l) => files.paths.includes(at(d, l)));
    // A package of a monorepo without a lockfile of its own installs from the root.
    const fromRoot = !!dir && !lockIn(dir) && !!lockIn('') && (files.paths.includes('pnpm-workspace.yaml') || /"workspaces"/.test(read('package.json')));
    const lockDir = fromRoot ? '' : dir;
    const lock = lockIn(lockDir);
    const berry = files.paths.includes(at(lockDir, '.yarnrc.yml'));
    const install = lock === 'yarn.lock' ? `corepack yarn install ${berry ? '--immutable' : '--frozen-lockfile'}` : lock === 'pnpm-lock.yaml' ? 'corepack pnpm install --frozen-lockfile' : lock ? 'npm ci' : 'npm install';
    const saveNoLock = (p: string) => (lock === 'yarn.lock' || lock === 'pnpm-lock.yaml' ? undefined : `${install} && npm install --no-save ${p}`);
    const lockText = lock && lock !== 'yarn.lock' && lock !== 'pnpm-lock.yaml' ? read(at(lockDir, lock)) : '';
    const locked = (name: string): string | undefined => {
      try { return semver(JSON.parse(lockText).packages?.[`node_modules/${name}`]?.version); } catch { return undefined; }
    };
    const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
    /** The project's own script for a tool when it is just that tool (keeps its options), else the tool. */
    const via = (tool: string, start: string, names: string[]) => {
      const own = names.find((n) => typeof scripts[n] === 'string' && new RegExp(`^(cross-env( \\w+=[\\w./:-]+)+ )?(npx )?${tool}\\b[^&|;><]*$`).test(scripts[n]) && !/--(watch|ui|headed|debug|reporter|format)\b|\bopen\b/.test(scripts[n]) && (start === '' || scripts[n].includes(start)));
      return own ? `npm run ${own} --` : `npx ${tool}${start ? ` ${start}` : ''}`;
    };
    const nodeMajor = /(\d+)/.exec(read(at(dir, '.nvmrc')) || pkg.engines?.node || '')?.[1];
    const nodeImage = nodeMajor && Number(nodeMajor) >= 18 && Number(nodeMajor) !== 22 && Number(nodeMajor) % 2 === 0 ? { image: `node:${nodeMajor}-bookworm` } : {};
    const node = { runtime: 'node', because: [f], setup: install, needs: { bins: ['npm'], label: 'Node.js' } };
    const put = (d: Draft) => add(dir, d, { cd: fromRoot });

    if (has('@playwright/test')) {
      const v = locked('@playwright/test') ?? semver(deps['@playwright/test']);
      // The image has the browsers of its own version only; without a pinned version, fetch the matching ones.
      const exact = !!locked('@playwright/test') && !local;
      const cfg = conf(/^playwright\.config\.[cm]?[jt]s$/) ?? f;
      put({
        ...node, kind: 'Playwright tests', framework: 'Playwright', because: uniq([f, cfg]), ...(v ? { image: `mcr.microsoft.com/playwright:v${v}-noble` } : {}),
        setup: exact ? install : `${install} && ${fromRoot && !win ? `cd ${dir} && ` : ''}npx playwright install`,
        command: `${via('playwright', 'test', ['test:e2e', 'e2e', 'test', 'test:ui'])} --reporter=list,junit`,
        env: { PLAYWRIGHT_JUNIT_OUTPUT_NAME: 'results/junit.xml' }, results: ['results/junit.xml'],
      });
    }
    if (has('cypress')) {
      const v = locked('cypress');
      put({ ...node, runtime: 'cypress', kind: 'Cypress tests', framework: 'Cypress', ...(v ? { image: `cypress/included:${v}` } : {}),
        command: 'npx cypress run --reporter junit --reporter-options "mochaFile=results/junit-[hash].xml"', results: ['results/*.xml'] });
    }
    const wdio = has('@wdio/cli') ? mine.filter((p) => /^wdio(\.[\w-]+)*\.conf\.[cm]?[jt]s$/.test(base(p)) && plain(p))
      // The plain config of the project rather than one for a cloud service or a phone.
      .sort((a, b) => Number(/browserstack|sauce|lambda|testingbot|\.bs\.|cloud/i.test(a)) - Number(/browserstack|sauce|lambda|testingbot|\.bs\.|cloud/i.test(b)) || a.split('/').length - b.split('/').length || a.length - b.length)[0] : undefined;
    if (wdio) {
      const text = read(wdio);
      const out = /outputDir:\s*['"`]\.?\/?([\w./-]+)['"`]/.exec(text)?.[1]?.replace(/\/+$/, '');
      const junit = has('@wdio/junit-reporter') && text.includes('junit');
      put({ ...node, ...nodeImage, kind: 'WebdriverIO tests', framework: 'WebdriverIO', because: [wdio], command: `npx wdio run ${dir ? wdio.slice(dir.length + 1) : wdio}`,
        results: out && plain(out) ? [`${out}/**/*.xml`] : ['**/*junit*.xml', 'results/**/*.xml', 'reports/**/*.xml'], useGrid: o.grid,
        notes: [...(junit ? [] : ['There is no JUnit reporter in this project, so you will see one pass or fail for the whole run. Add @wdio/junit-reporter to see each test.']),
          ...(o.grid && !/SELENIUM_REMOTE_URL|GRID_URL/.test(text) ? ['To use the studio\'s browsers, set hostname, port and path in the WebdriverIO config from SELENIUM_REMOTE_URL.'] : [])] });
    }
    const cucumber = has('@cucumber/cucumber');
    const selenium = has('selenium-webdriver');
    // selenium-webdriver reads SELENIUM_REMOTE_URL by itself.
    const g = selenium ? gridUse(dir, true) : { useGrid: false, prefix: '', notes: [] };
    const more = (fw: string) => [...(selenium ? ['Selenium'] : []), fw].join(', ');
    const kind = selenium ? 'UI tests' : has('supertest') || has('pactum') ? 'API tests' : undefined;
    if (cucumber) put({ ...node, ...nodeImage, kind: kind ?? 'Cucumber tests', framework: more('Cucumber'), command: `${via('cucumber-js', '', ['test', 'test:e2e', 'cucumber'])} --format junit:results/junit.xml`, results: ['results/junit.xml'], useGrid: g.useGrid, notes: g.notes });
    if (has('jest')) {
      const setup = has('jest-junit') ? install : saveNoLock('jest-junit');
      put({ ...node, ...nodeImage, kind: kind ?? 'Jest tests', framework: more('Jest'), ...(setup ? { setup } : {}),
        command: `${via('jest', '', ['test', 'test:unit'])} --ci${setup ? ' --reporters=default --reporters=jest-junit' : ''}`, results: ['junit.xml'], useGrid: g.useGrid,
        notes: [...g.notes, ...(setup ? [] : ['Add jest-junit to the project to see each test; until then you will see one pass or fail for the whole run.'])] });
    }
    if (has('vitest')) put({ ...node, ...nodeImage, kind: kind ?? 'Vitest tests', framework: more('Vitest'), command: 'npx vitest run --reporter=default --reporter=junit --outputFile.junit=results/junit.xml', results: ['results/junit.xml'], useGrid: g.useGrid, notes: g.notes });
    if (has('mocha') && !wdio) put({ ...node, ...nodeImage, kind: kind ?? 'Mocha tests', framework: more('Mocha'), command: `${via('mocha', '', ['test', 'test:e2e', 'test:unit'])} --reporter xunit --reporter-option output=results/junit.xml`, results: ['results/junit.xml'], useGrid: g.useGrid, notes: g.notes });
    // Something else behind `npm test`: runs, and the exit code decides.
    if (!dir && !suites.length && typeof scripts.test === 'string' && !/no test specified/.test(scripts.test)) {
      put({ ...node, ...nodeImage, kind: 'Tests', framework: 'npm test', command: 'npm test', results: ['**/junit*.xml', 'results/**/*.xml', 'reports/**/*.xml'], notes: ['I do not know this test tool, so you may see one pass or fail for the whole run.'] });
    }
  }

  // --- Python --------------------------------------------------------------------------------
  const PY = /^(requirements.*\.txt|pyproject\.toml|pytest\.ini|tox\.ini|setup\.cfg|Pipfile|conftest\.py)$/;
  for (const f of roots((n) => PY.test(n))) {
    const dir = dirOf(f);
    const mine = paths.filter((p) => under(p, dir));
    const manifests = mine.filter((p) => dirOf(p) === dir && PY.test(base(p)));
    const deps = manifests.map(read).join('\n').toLowerCase();
    const robot = mine.filter((p) => p.endsWith('.robot'));
    const behave = /\bbehave\b/.test(deps);
    const testFiles = mine.filter((p) => /^(test_\w+|\w+_test)\.py$/.test(base(p)));
    if (!robot.length && !behave && !testFiles.length) continue;
    const code = mine.filter((p) => p.endsWith('.py')).slice(0, 200).map(read).join('\n');
    const pw = /\bplaywright\b/.test(deps);
    const selenium = /\bselenium\b|seleniumlibrary/.test(deps) || /^\s*(from|import) selenium\b/m.test(code);
    // A folder of its own for packages, so a run on the studio machine never touches its Python.
    const py = !local ? 'python' : win ? '.hwvenv\\Scripts\\python' : '.hwvenv/bin/python';
    const reqs = manifests.filter((p) => /^requirements.*\.txt$/.test(base(p)) && plain(base(p))).map(base).sort();
    const pick = uniq([...(reqs.includes('requirements.txt') ? ['requirements.txt'] : []), ...reqs.filter((r) => /test|dev|qa/i.test(r))]);
    const chosen = pick.length ? pick : reqs.slice(0, 1);
    const pyproject = manifests.some((p) => base(p) === 'pyproject.toml');
    const poetry = pyproject && /\[tool\.poetry/.test(deps);
    const pipfile = manifests.some((p) => base(p) === 'Pipfile');
    const tool = (name: string) => (new RegExp(`(^|[^\\w-])${name}([^\\w-]|$)`, 'm').test(deps) ? '' : ` ${name}`);
    const installWith = (runner: string) => {
      const extra = tool(runner);
      const pip = `${py} -m pip install`;
      const step = chosen.length ? `${pip} ${chosen.map((r) => `-r ${r}`).join(' ')}${extra}`
        : poetry ? `${pip} poetry && ${py} -m poetry config virtualenvs.create false --local && ${py} -m poetry install --no-root --all-groups`
          : pipfile ? `${pip} pipenv && ${py} -m pipenv requirements --dev > hw-requirements.txt && ${pip} -r hw-requirements.txt${extra}`
            : pyproject && /\[project\]/.test(deps) ? `${pip} .${extra}` : `${pip} ${runner}${selenium && !/\bselenium\b/.test(deps) ? ' selenium' : ''}`;
      return `${local ? `${win ? 'python' : 'python3'} -m venv .hwvenv && ` : ''}${step}${pw ? ` && ${py} -m playwright install` : ''}`;
    };
    const pwv = /playwright[=~]=\s*"?(\d+\.\d+\.\d+)/.exec(deps)?.[1] ?? '1.63.0';
    const g = selenium ? gridUse(dir) : { useGrid: false, prefix: '', notes: [] };
    const lib = pw ? ['Playwright'] : selenium ? ['Selenium'] : /\b(requests|httpx)\b/.test(deps) ? ['Requests'] : [];
    const kind = pw || selenium ? 'UI tests' : lib.length ? 'API tests' : 'Tests';
    const common = { runtime: 'python', ...(pw ? { image: `mcr.microsoft.com/playwright/python:v${pwv}-noble` } : {}), useGrid: g.useGrid, notes: g.notes, needs: { bins: [win ? 'python' : 'python3'], label: 'Python 3' } };
    if (testFiles.length) add(dir, { ...common, kind: robot.length || behave ? 'pytest tests' : kind, framework: [...lib, 'pytest'].join(', '), because: [manifests[0], testFiles[0]], setup: installWith('pytest'), command: `${g.prefix}${py} -m pytest --junitxml=results/junit.xml`, results: ['results/junit.xml'] });
    if (robot.length) {
      const tops = uniq(robot.map((p) => (dir ? p.slice(dir.length + 1) : p).split('/')).map((s) => (s.length > 1 ? s[0] : '.')));
      const where = tops.length === 1 && plain(tops[0]) ? tops[0] : '.';
      add(dir, { ...common, kind: 'Robot tests', framework: [...lib, 'Robot Framework'].join(', '), because: [robot[0]], setup: installWith('robotframework'), command: `${g.prefix}${py} -m robot --outputdir results --xunit junit.xml ${where}`, results: ['results/junit.xml'] });
    }
    if (behave) add(dir, { ...common, kind: 'Behave tests', framework: [...lib, 'Behave'].join(', '), because: [manifests[0]], setup: installWith('behave'), command: `${g.prefix}${py} -m behave --junit --junit-directory results`, results: ['results/*.xml'] });
  }

  // --- .NET ------------------------------------------------------------------------------------
  const csprojs = paths.filter((p) => /\.(cs|fs|vb)proj$/.test(p) && /Microsoft\.NET\.Test\.Sdk/i.test(read(p)));
  if (csprojs.length) {
    const text = csprojs.map(read).join('\n');
    const slns = paths.filter((p) => /\.slnx?$/.test(p) && !p.includes('/'));
    const target = slns.length === 1 ? slns[0] : csprojs[0];
    const v = Math.max(8, ...[...text.matchAll(/net(\d{1,2})\.0/g)].map((m) => Number(m[1])));
    const fw = [...(/Selenium\.WebDriver/i.test(text) ? ['Selenium'] : []), ...(/Microsoft\.Playwright/i.test(text) ? ['Playwright'] : []), ...(/Reqnroll/i.test(text) ? ['Reqnroll'] : /SpecFlow/i.test(text) ? ['SpecFlow'] : []),
      ...(/NUnit/i.test(text) ? ['NUnit'] : /xunit/i.test(text) ? ['xUnit'] : /MSTest/i.test(text) ? ['MSTest'] : [])];
    const g = fw.includes('Selenium') ? gridUse('') : { useGrid: false, prefix: '', notes: [] };
    if (/^[\w@./+ -]+$/.test(target)) add('', {
      kind: fw.includes('Selenium') || fw.includes('Playwright') ? 'UI tests' : /RestSharp|Flurl/i.test(text) ? 'API tests' : 'Tests', framework: fw.join(', ') || '.NET', runtime: 'dotnet', ...(v !== 8 ? { image: `mcr.microsoft.com/dotnet/sdk:${v}.0` } : {}), because: [target],
      command: `${g.prefix}dotnet test "${target}" --logger trx --results-directory results`, results: ['results/**/*.trx'], useGrid: g.useGrid,
      notes: [...g.notes, ...(fw.includes('Playwright') ? ['Playwright for .NET needs its browsers installed: use an image that has them, or add the install step.'] : [])], needs: { bins: ['dotnet'], label: '.NET SDK' },
    });
  }

  // --- a script at the top ----------------------------------------------------------------------
  if (!suites.length) {
    const sh = paths.find((p) => /^(run[-_]?)?tests?\.sh$/i.test(p));
    if (sh && !win) add('', { kind: 'Tests', framework: 'Shell script', runtime: 'shell', because: [sh], command: `sh ./${sh}`, results: ['**/*junit*.xml', '**/TEST-*.xml', 'results/**/*.xml'], notes: ['This runs the script as it is. Its exit code decides the result unless it writes JUnit XML.'] });
  }

  const found = suites.slice(0, MAX_PROPOSALS);
  const seen = new Map<string, number>();
  for (const s of found) { const n = (seen.get(s.name) ?? 0) + 1; seen.set(s.name, n); if (n > 1) s.name = `${s.name} ${n}`; }
  return {
    suites: found,
    variables: env.filter((v) => !COMMON_VARS.test(v.name) && !GRID_VARS.has(v.name) && !GRID_LIKE.test(v.name)).slice(0, 30)
      .map(({ name, files: f, example }) => { const secret = SECRET_NAME.test(name); return { name, secret, file: f[0], ...(example && !secret ? { example } : {}) }; }),
  };
}

/** Environment variables the code reads, and those listed in an example .env file. */
function readVariables(paths: string[], read: (p: string) => string): Array<{ name: string; files: string[]; example?: string }> {
  const found = new Map<string, { name: string; files: string[]; example?: string }>();
  const hit = (name: string, file: string, example?: string) => {
    const v = found.get(name) ?? { name, files: [] };
    if (!v.files.includes(file)) v.files.push(file);
    if (example) v.example ??= example;
    found.set(name, v);
  };
  const name = '([A-Za-z_][A-Za-z0-9_]{1,80})';
  const readers: Array<[RegExp, RegExp[]]> = [
    [/\.(java|kt|groovy)$/, [new RegExp(`getenv\\(\\s*"${name}"`, 'g'), new RegExp(`getenv\\(\\)\\.get(?:OrDefault)?\\(\\s*"${name}"`, 'g')]],
    [/\.[cm]?[jt]sx?$/, [new RegExp(`process\\.env\\.${name}`, 'g'), new RegExp(`process\\.env\\[['"]${name}['"]\\]`, 'g'), new RegExp(`Cypress\\.env\\(['"]${name}['"]`, 'g')]],
    [/\.py$/, [new RegExp(`environ\\[['"]${name}['"]\\]`, 'g'), new RegExp(`(?:environ\\.get|getenv)\\(\\s*['"]${name}['"]`, 'g')]],
    [/\.(cs|fs|vb)$/, [new RegExp(`GetEnvironmentVariable\\(\\s*"${name}"`, 'g')]],
    [/\.(robot|resource)$/, [new RegExp(`%\\{${name}[=}]`, 'g')]],
  ];
  for (const p of paths.filter((x) => readers.some(([ext]) => ext.test(x))).slice(0, 400)) {
    const text = read(p);
    for (const [ext, res] of readers) if (ext.test(p)) for (const re of res) for (const m of text.matchAll(re)) hit(m[1], p);
  }
  for (const p of paths.filter((x) => /^\.env\.(example|sample|template|dist)$/.test(base(x)))) {
    for (const line of read(p).split('\n').slice(0, 200)) {
      const m = /^\s*(?:export )?([A-Za-z_][A-Za-z0-9_]{1,80})\s*=(.*)$/.exec(line);
      if (m) hit(m[1], p, m[2].trim().replace(/^(['"])(.*)\1$/, '$2').slice(0, 500) || undefined);
    }
  }
  return [...found.values()];
}
