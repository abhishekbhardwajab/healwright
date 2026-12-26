import { FRAMEWORK_VERSIONS } from '../export/index.js';
import type { ProjectFramework, ProjectLanguage, ProjectPlan, ProjectWarning } from './types.js';

/** Versions the exported projects ask for (the framework versions are shared with the single-file exports). */
export const PROJECT_VERSIONS = {
  selenium: '4.55.0', playwright: '1.66.1', webdriverio: FRAMEWORK_VERSIONS.webdriverio,
  cucumberJvm: '8.1.0', junit: '6.1.3', jackson: '3.3.1', javaClient: '11.1.0', surefire: '3.7.0',
  cucumberJs: '13.3.0', tsx: '4.23.16', typescript: '5.9.3', nodeTypes: '26.6.12', seleniumTypes: '4.35.7',
  behave: '1.3.3', appiumPython: '6.7.12', requests: '2.34.2',
} as const;

interface BuildInput { plan: ProjectPlan; language: ProjectLanguage; framework: ProjectFramework; packageName: string; name: string; folder: string; warnings: ProjectWarning[] }
interface Build { files: Record<string, string>; readme: (paths: string[], warnings: ProjectWarning[]) => string; run: string[] }

const V = PROJECT_VERSIONS;
const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;
const LABEL = { java: 'Java', typescript: 'TypeScript', python: 'Python', selenium: 'Selenium', playwright: 'Playwright', appium: 'Appium' };

/** Everything that is not code: build files, settings, app descriptions and the README. */
export function buildFiles(b: BuildInput): Build {
  const files: Record<string, string> = {
    'settings.env': settings(b),
    '.gitignore': ['.env', ...({ java: ['target/'], typescript: ['node_modules/', 'reports/'], python: ['.venv/', '__pycache__/', 'reports/'] }[b.language]), ''].join('\n'),
  };
  if (b.plan.secrets.length) files['.env.example'] = `# Copy this file to .env and fill it in. The .env file is yours: never commit it.\n${b.plan.secrets.map((s) => `${s}=`).join('\n')}\n`;
  if (b.framework === 'appium') {
    for (const a of b.plan.apps) files[`capabilities/${a.name}.json`] = json(a.capabilities);
    if (b.plan.baseUrl || !b.plan.apps.length) files['capabilities/browser.json'] = json({ platformName: 'Android', browserName: 'Chrome', 'appium:automationName': 'UiAutomator2' });
  }
  if (b.language === 'java') files['pom.xml'] = pom(b);
  if (b.language === 'typescript') {
    files['package.json'] = json({
      name: b.folder, version: '1.0.0', private: true,
      scripts: { test: 'cucumber-js', typecheck: 'tsc' },
      devDependencies: Object.fromEntries(Object.entries({
        '@cucumber/cucumber': V.cucumberJs, tsx: V.tsx, typescript: V.typescript, '@types/node': V.nodeTypes,
        ...(b.framework === 'selenium' ? { 'selenium-webdriver': V.selenium, '@types/selenium-webdriver': V.seleniumTypes } : b.framework === 'playwright' ? { playwright: V.playwright } : { webdriverio: V.webdriverio }),
      }).sort(([x], [y]) => x.localeCompare(y))),
    });
    files['cucumber.js'] = "/** Settings of the test runner. Only some tests: npm test -- --tags @smoke */\nmodule.exports = {\n  default: {\n    paths: ['features/**/*.feature'],\n    requireModule: ['tsx/cjs'],\n    require: ['src/support/world.ts', 'src/steps/*.ts'],\n    format: ['progress-bar', 'html:reports/cucumber.html', 'junit:reports/junit.xml'],\n  },\n};\n";
    files['tsconfig.json'] = json({ compilerOptions: { target: 'ES2022', module: 'commonjs', moduleResolution: 'node10', lib: ['ES2023', 'DOM'], types: ['node'], strict: true, esModuleInterop: true, skipLibCheck: true, noEmit: true }, include: ['src'] });
  }
  if (b.language === 'python') {
    files['requirements.txt'] = [`behave==${V.behave}`, `requests==${V.requests}`, ...(b.framework === 'playwright' ? [`playwright==${V.playwright}`] : [`selenium==${V.selenium}`]), ...(b.framework === 'appium' ? [`Appium-Python-Client==${V.appiumPython}`] : []), ''].join('\n');
    files['behave.ini'] = '[behave]\npaths = features\njunit = true\njunit_directory = reports/junit\nshow_timings = false\n';
  }
  return { files, run: commands(b), readme: (paths, warnings) => readme(b, paths, warnings) };
}

function settings(b: BuildInput): string {
  const out = ['# Shared settings. An environment variable or a line in .env with the same name wins.', ''];
  if (b.plan.baseUrl || b.plan.features.length && b.framework !== 'appium') out.push('# The site under test: change it to run against another environment.', `BASE_URL=${b.plan.baseUrl ?? ''}`, '');
  out.push('# Seconds to wait for an element or a check.', 'UI_TIMEOUT=10', '');
  if (b.framework === 'appium') {
    out.push('# The Appium server. Phones and apps are described in the capabilities folder.', 'APPIUM_URL=http://127.0.0.1:4723', '');
    return out.join('\n');
  }
  out.push('# 0 shows the browser window.', 'HEADLESS=1', '');
  if (b.framework === 'selenium') out.push('# chrome, edge or firefox', 'BROWSER=chrome', '', '# A Selenium server or grid, for example http://localhost:4444/wd/hub. Empty: a browser on this computer.', 'SELENIUM_REMOTE_URL=', '');
  else out.push('# chromium, chrome, edge, firefox or webkit', 'BROWSER=chromium', '');
  out.push('# Extra start options for Chrome, Edge and Chromium.', 'CHROME_ARGS=', '', '# Another Chrome than the installed one.', 'CHROME_BIN=', '');
  return out.join('\n');
}

const dependency = (group: string, artifact: string, version?: string, scope = 'test') => `    <dependency>
      <groupId>${group}</groupId>
      <artifactId>${artifact}</artifactId>${version ? `\n      <version>${version}</version>` : ''}${scope ? `\n      <scope>${scope}</scope>` : ''}
    </dependency>`;

function pom(b: BuildInput): string {
  const deps = [
    dependency('io.cucumber', 'cucumber-java'), dependency('io.cucumber', 'cucumber-junit-platform-engine'), dependency('io.cucumber', 'cucumber-picocontainer'),
    dependency('org.junit.platform', 'junit-platform-suite'), dependency('tools.jackson.core', 'jackson-databind', V.jackson),
    ...(b.framework === 'playwright' ? [dependency('com.microsoft.playwright', 'playwright', V.playwright)] : [dependency('org.seleniumhq.selenium', 'selenium-java', V.selenium)]),
    ...(b.framework === 'appium' ? [dependency('io.appium', 'java-client', V.javaClient)] : []),
  ];
  return `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 http://maven.apache.org/xsd/maven-4.0.0.xsd">
  <modelVersion>4.0.0</modelVersion>
  <groupId>${b.packageName}</groupId>
  <artifactId>${b.folder}</artifactId>
  <version>1.0.0</version>
  <properties>
    <maven.compiler.release>17</maven.compiler.release>
    <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
  </properties>
  <dependencyManagement>
    <dependencies>
      <dependency>
        <groupId>io.cucumber</groupId>
        <artifactId>cucumber-bom</artifactId>
        <version>${V.cucumberJvm}</version>
        <type>pom</type>
        <scope>import</scope>
      </dependency>
      <dependency>
        <groupId>org.junit</groupId>
        <artifactId>junit-bom</artifactId>
        <version>${V.junit}</version>
        <type>pom</type>
        <scope>import</scope>
      </dependency>
    </dependencies>
  </dependencyManagement>
  <dependencies>
${deps.join('\n')}
  </dependencies>
  <build>
    <plugins>
      <plugin>
        <groupId>org.apache.maven.plugins</groupId>
        <artifactId>maven-surefire-plugin</artifactId>
        <version>${V.surefire}</version>
      </plugin>
    </plugins>
  </build>
</project>
`;
}

function commands(b: BuildInput): string[] {
  const secret = b.plan.secrets.length ? ['cp .env.example .env   # then fill in the secrets'] : [];
  const appium = b.framework === 'appium' ? ['npx appium   # in another terminal, with a phone or emulator connected'] : [];
  if (b.language === 'java') return [...secret, ...appium, 'mvn test'];
  if (b.language === 'typescript') return [...secret, ...appium, 'npm install', ...(b.framework === 'playwright' ? ['npx playwright install chromium'] : []), 'npm test'];
  return [...secret, ...appium, 'python -m venv .venv && source .venv/bin/activate', 'pip install -r requirements.txt', ...(b.framework === 'playwright' ? ['playwright install chromium'] : []), 'behave'];
}

function readme(b: BuildInput, paths: string[], warnings: ProjectWarning[]): string {
  const code = b.language === 'java' ? `src/test/java/${b.packageName.split('.').join('/')}/` : b.language === 'typescript' ? 'src/' : '';
  const has = (start: string) => paths.some((p) => p.startsWith(start));
  const rows = [
    [b.language === 'java' ? 'src/test/resources/features/' : 'features/', 'What is tested, in plain sentences (Given, When, Then)'],
    [b.language === 'python' ? 'features/steps/' : `${code}steps/`, 'What each sentence does'],
    [`${code}pages/`, 'The locators. When the page changes, this is the place to fix'],
    [`${code}support/`, 'The helpers: clicking, typing, checking, test data, API calls'],
    ['settings.env', 'The address of the site, the browser and the waiting time'],
    ...(has('capabilities/') ? [['capabilities/', 'The phones and apps to test on']] : []),
    ...(has('test-files/') || b.plan.uploads.length ? [['test-files/', 'Files the tests upload']] : []),
  ];
  const only = { java: 'mvn test -Dcucumber.filter.tags="@smoke"', typescript: 'npm test -- --tags @smoke', python: 'behave --tags=@smoke' }[b.language];
  const report = { java: 'target/cucumber.html', typescript: 'reports/cucumber.html', python: 'reports/junit' }[b.language];
  const needs = { java: 'Java 17 or newer and Maven', typescript: 'Node.js 22 or newer', python: 'Python 3.10 or newer' }[b.language];
  const line = (s: string) => s.replace(/\s+/g, ' ').replace(/[\\`*_<>[\]|]/g, '\\$&');
  return `# ${line(b.name)}

Tests recorded with healwright, exported as a ${LABEL[b.language]} project for ${LABEL[b.framework]}. The project runs on its own and does not need healwright.

## Run it

You need ${needs}${b.framework === 'selenium' ? ', and Chrome' : ''}.

\`\`\`sh
${commands(b).join('\n')}
\`\`\`

The report is in \`${report}\`. Run some of the tests: \`${only}\`.

Run against another environment: \`BASE_URL=https://staging.example.com ${b.language === 'java' ? 'mvn test' : b.language === 'typescript' ? 'npm test' : 'behave'}\`. A value from a "test data" table can be changed the same way: \`TEST_\` and its name, for example \`TEST_USER_NAME\` for \`userName\`.

## What is where

| Path | What |
| --- | --- |
${rows.map(([p, w]) => `| \`${p}\` | ${w} |`).join('\n')}
${warnings.length ? `\n## Please check\n\n${warnings.map((w) => `- ${w.test ? `**${line(w.test)}**: ` : ''}${line(w.message)}`).join('\n')}\n` : ''}`;
}
