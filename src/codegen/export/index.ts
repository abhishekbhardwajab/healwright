import type { TestCase } from '../../model/actions.js';
import { generatePlaywrightTest, type CodegenOptions } from '../playwright.js';
import { generateWithDialect, pascal, slugOf, snakeCase, type ExportResult } from './common.js';
import { cypress, cypressUnsupported } from './cypress.js';
import { playwrightCsharp, playwrightJava, playwrightPython } from './playwright-langs.js';
import { seleniumCsharp } from './selenium-csharp.js';
import { seleniumJava } from './selenium-java.js';
import { seleniumJs } from './selenium-js.js';
import { seleniumPython } from './selenium-python.js';
import { webdriverio } from './webdriverio.js';

/**
 * Export targets: every framework and language a web test can be exported to.
 *
 * Each target writes one test file, plus (for a folder export) the project
 * files that pin the framework version, so the folder runs as is:
 * `healwright export --format selenium-java --framework-version 4.21.0`.
 * Default versions are the ones the export is tested with.
 */
export type ExportTest = Pick<TestCase, 'name' | 'actions' | 'variables'> & Partial<Pick<TestCase, 'dataRows' | 'device' | 'viewport' | 'network'>>;

export interface ExportTarget {
  id: ExportFormat;
  /** Shown in the studio's format picker. */
  label: string;
  framework: 'Playwright' | 'Selenium' | 'WebdriverIO' | 'Cypress';
  language: 'TypeScript' | 'JavaScript' | 'Python' | 'Java' | 'C#';
  /** Monaco language id for the code view. */
  editorLanguage: 'typescript' | 'javascript' | 'python' | 'java' | 'csharp';
  /** Framework version the project files pin by default. */
  defaultVersion: string;
  fileName(testName: string): string;
  generate(test: ExportTest, opts?: CodegenOptions): ExportResult;
  /** Project files for a folder export (name -> content), pinned to `version`. */
  projectFiles(version: string): Record<string, string>;
}

export const EXPORT_FORMATS = ['playwright-ts', 'playwright-python', 'playwright-java', 'playwright-csharp', 'selenium-java', 'selenium-python', 'selenium-js', 'selenium-csharp', 'webdriverio', 'cypress'] as const;
export type ExportFormat = typeof EXPORT_FORMATS[number];


/** Versions the exports are written for (and the CI job runs them with). */
export const FRAMEWORK_VERSIONS = {
  playwright: '1.65.2',
  pytestPlaywright: '0.10.0',
  selenium: '4.54.0',
  junit: '5.14.5',
  webdriverio: '10.2.0',
  cypress: '16.5.0',
  nunit: '4.6.1',
  nunitAdapter: '6.4.0',
  testSdk: '18.12.0',
} as const;

const versionPattern = /^\d+(\.\d+){0,3}([.-][\w.]+)?$/;
/** A version string that is safe to write into a project file. */
export function checkVersion(v: string): string {
  if (!versionPattern.test(v)) throw new Error(`"${v}" is not a version number (e.g. 4.21.0)`);
  return v;
}

const pom = (artifact: string, deps: string[]) => `<?xml version="1.0" encoding="UTF-8"?>
<!-- Exported by healwright. Run: mvn test -->
<project xmlns="http://maven.apache.org/POM/4.0.0" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 http://maven.apache.org/xsd/maven-4.0.0.xsd">
  <modelVersion>4.0.0</modelVersion>
  <groupId>dev.healwright.exported</groupId>
  <artifactId>${artifact}</artifactId>
  <version>1.0.0</version>
  <properties>
    <maven.compiler.release>17</maven.compiler.release>
    <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
  </properties>
  <dependencies>
${deps.join('\n')}
    <dependency>
      <groupId>org.junit.jupiter</groupId>
      <artifactId>junit-jupiter</artifactId>
      <version>${FRAMEWORK_VERSIONS.junit}</version>
      <scope>test</scope>
    </dependency>
  </dependencies>
  <build>
    <!-- The exported tests sit next to this file. -->
    <testSourceDirectory>tests</testSourceDirectory>
    <plugins>
      <plugin>
        <groupId>org.apache.maven.plugins</groupId>
        <artifactId>maven-surefire-plugin</artifactId>
        <version>3.5.4</version>
      </plugin>
    </plugins>
  </build>
</project>
`;
const dep = (g: string, a: string, v: string) => `    <dependency>\n      <groupId>${g}</groupId>\n      <artifactId>${a}</artifactId>\n      <version>${v}</version>\n      <scope>test</scope>\n    </dependency>`;
const csproj = (packages: Array<[string, string]>) => `<!-- Exported by healwright. Run: dotnet test -->
<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net8.0</TargetFramework>
    <Nullable>enable</Nullable>
    <IsPackable>false</IsPackable>
    <IsTestProject>true</IsTestProject>
  </PropertyGroup>
  <ItemGroup>
${packages.map(([n, v]) => `    <PackageReference Include="${n}" Version="${v}" />`).join('\n')}
  </ItemGroup>
</Project>
`;
const pkg = (scripts: Record<string, string>, devDependencies: Record<string, string>) => JSON.stringify({ name: 'healwright-exported-tests', private: true, type: 'module', scripts, devDependencies }, null, 2) + '\n';

/** Java files must live where pom.xml's testSourceDirectory points. */
export const JAVA_TEST_DIR = 'tests';

export const EXPORT_TARGETS: ExportTarget[] = [
  {
    id: 'playwright-ts', label: 'Playwright · TypeScript', framework: 'Playwright', language: 'TypeScript', editorLanguage: 'typescript', defaultVersion: FRAMEWORK_VERSIONS.playwright,
    fileName: (n) => `${slugOf(n)}.spec.ts`,
    generate: (t, o) => ({ code: generatePlaywrightTest(t, o), warnings: [] }),
    projectFiles: (v) => ({
      'package.json': pkg({ test: 'playwright test' }, { '@playwright/test': v }),
      'playwright.config.ts': "import { defineConfig } from '@playwright/test';\n\nexport default defineConfig({ testDir: '.', testMatch: '*.spec.ts' });\n",
    }),
  },
  {
    id: 'playwright-python', label: 'Playwright · Python (pytest)', framework: 'Playwright', language: 'Python', editorLanguage: 'python', defaultVersion: FRAMEWORK_VERSIONS.playwright,
    fileName: (n) => `test_${snakeCase(n)}.py`,
    generate: (t) => generateWithDialect(t, playwrightPython(), 'Playwright for Python'),
    projectFiles: (v) => ({ 'requirements.txt': `playwright==${v}\npytest-playwright>=${FRAMEWORK_VERSIONS.pytestPlaywright}\n` }),
  },
  {
    id: 'playwright-java', label: 'Playwright · Java (JUnit 5)', framework: 'Playwright', language: 'Java', editorLanguage: 'java', defaultVersion: FRAMEWORK_VERSIONS.playwright,
    fileName: (n) => `${pascal(n)}Test.java`,
    generate: (t) => generateWithDialect(t, playwrightJava(), 'Playwright for Java'),
    projectFiles: (v) => ({ 'pom.xml': pom('playwright-tests', [dep('com.microsoft.playwright', 'playwright', v)]) }),
  },
  {
    id: 'playwright-csharp', label: 'Playwright · C# (NUnit)', framework: 'Playwright', language: 'C#', editorLanguage: 'csharp', defaultVersion: FRAMEWORK_VERSIONS.playwright,
    fileName: (n) => `${pascal(n)}Test.cs`,
    generate: (t) => generateWithDialect(t, playwrightCsharp(), 'Playwright for .NET'),
    projectFiles: (v) => ({ 'HealwrightTests.csproj': csproj([['Microsoft.Playwright.NUnit', v], ['Microsoft.NET.Test.Sdk', FRAMEWORK_VERSIONS.testSdk], ['NUnit', FRAMEWORK_VERSIONS.nunit], ['NUnit3TestAdapter', FRAMEWORK_VERSIONS.nunitAdapter]]) }),
  },
  {
    id: 'selenium-java', label: 'Selenium · Java (JUnit 5)', framework: 'Selenium', language: 'Java', editorLanguage: 'java', defaultVersion: FRAMEWORK_VERSIONS.selenium,
    fileName: (n) => `${pascal(n)}Test.java`,
    generate: (t) => generateWithDialect(t, seleniumJava, 'Selenium (Java)'),
    projectFiles: (v) => ({ 'pom.xml': pom('selenium-tests', [dep('org.seleniumhq.selenium', 'selenium-java', v)]) }),
  },
  {
    id: 'selenium-python', label: 'Selenium · Python (pytest)', framework: 'Selenium', language: 'Python', editorLanguage: 'python', defaultVersion: FRAMEWORK_VERSIONS.selenium,
    fileName: (n) => `test_${snakeCase(n)}.py`,
    generate: (t) => generateWithDialect(t, seleniumPython, 'Selenium (Python)'),
    projectFiles: (v) => ({ 'requirements.txt': `selenium==${v}\npytest>=8\n` }),
  },
  {
    id: 'selenium-js', label: 'Selenium · JavaScript (node:test)', framework: 'Selenium', language: 'JavaScript', editorLanguage: 'javascript', defaultVersion: FRAMEWORK_VERSIONS.selenium,
    fileName: (n) => `${slugOf(n)}.selenium.test.mjs`,
    generate: (t) => generateWithDialect(t, seleniumJs, 'Selenium (JavaScript)'),
    projectFiles: (v) => ({ 'package.json': pkg({ test: 'node --test' }, { 'selenium-webdriver': v }) }),
  },
  {
    id: 'selenium-csharp', label: 'Selenium · C# (NUnit)', framework: 'Selenium', language: 'C#', editorLanguage: 'csharp', defaultVersion: FRAMEWORK_VERSIONS.selenium,
    fileName: (n) => `${pascal(n)}Test.cs`,
    generate: (t) => generateWithDialect(t, seleniumCsharp, 'Selenium (C#)'),
    projectFiles: (v) => ({ 'HealwrightTests.csproj': csproj([['Selenium.WebDriver', v], ['Selenium.Support', v], ['Microsoft.NET.Test.Sdk', FRAMEWORK_VERSIONS.testSdk], ['NUnit', FRAMEWORK_VERSIONS.nunit], ['NUnit3TestAdapter', FRAMEWORK_VERSIONS.nunitAdapter]]) }),
  },
  {
    id: 'webdriverio', label: 'WebdriverIO · JavaScript', framework: 'WebdriverIO', language: 'JavaScript', editorLanguage: 'javascript', defaultVersion: FRAMEWORK_VERSIONS.webdriverio,
    fileName: (n) => `${slugOf(n)}.e2e.js`,
    generate: (t) => generateWithDialect(t, webdriverio, 'WebdriverIO'),
    projectFiles: (v) => ({
      'package.json': pkg({ test: 'wdio run wdio.conf.js' }, { '@wdio/cli': v, '@wdio/local-runner': v, '@wdio/mocha-framework': v, '@wdio/spec-reporter': v, webdriverio: v }),
      'wdio.conf.js': WDIO_CONF,
    }),
  },
  {
    id: 'cypress', label: 'Cypress · JavaScript', framework: 'Cypress', language: 'JavaScript', editorLanguage: 'javascript', defaultVersion: FRAMEWORK_VERSIONS.cypress,
    fileName: (n) => `${slugOf(n)}.cy.js`,
    generate: (t) => generateWithDialect(t, cypress, 'Cypress', { unsupported: cypressUnsupported }),
    projectFiles: (v) => ({
      'package.json': pkg({ test: 'cypress run' }, { cypress: v }),
      'cypress.config.js': "import { defineConfig } from 'cypress';\n\nexport default defineConfig({\n  e2e: { specPattern: '*.cy.js', supportFile: false, video: false },\n});\n",
    }),
  },
];

const WDIO_CONF = `// Exported by healwright. Runs the specs in this folder in Chrome.
// To run them on a grid (healwright's or any Selenium Grid), set WDIO_GRID_URL=http://host:port/wd/hub.
const grid = process.env.WDIO_GRID_URL ? new URL(process.env.WDIO_GRID_URL) : undefined;
const chromeArgs = [...(process.env.HEADLESS === '0' ? [] : ['--headless=new']), ...(process.env.CHROME_ARGS ?? '').split(/\\s+/).filter(Boolean)];

export const config = {
  runner: 'local',
  specs: ['./*.e2e.js'],
  maxInstances: 1,
  ...(grid ? { protocol: grid.protocol.replace(':', ''), hostname: grid.hostname, port: Number(grid.port || (grid.protocol === 'https:' ? 443 : 80)), path: grid.pathname } : {}),
  ...(process.env.CHROMEDRIVER_PORT ? { hostname: '127.0.0.1', port: Number(process.env.CHROMEDRIVER_PORT), path: '/' } : {}),
  capabilities: [{
    browserName: 'chrome',
    // Exported specs switch frames the WebDriver Classic way.
    'wdio:enforceWebDriverClassic': true,
    'goog:chromeOptions': { args: chromeArgs, ...(process.env.CHROME_BIN ? { binary: process.env.CHROME_BIN } : {}) },
  }],
  logLevel: 'warn',
  waitforTimeout: Number(process.env.HEALWRIGHT_TIMEOUT ?? 10) * 1000,
  framework: 'mocha',
  reporters: ['spec'],
  mochaOpts: { ui: 'bdd', timeout: 120000 },
};
`;

export function exportTarget(id: string): ExportTarget | undefined {
  return EXPORT_TARGETS.find((t) => t.id === id);
}

/** Generates one test in one format. Throws on an unknown format. */
export function exportTest(test: ExportTest, format: string, opts?: CodegenOptions): ExportResult & { fileName: string; target: ExportTarget } {
  const target = exportTarget(format);
  if (!target) throw new Error(`Unknown export format "${format}". Use one of: ${EXPORT_FORMATS.join(', ')}`);
  return { ...target.generate(test, opts), fileName: target.fileName(test.name), target };
}

/** Where a test file goes inside an exported project folder. */
export function testPathInProject(target: ExportTarget, fileName: string): string {
  return target.language === 'Java' ? `${JAVA_TEST_DIR}/${fileName}` : fileName;
}
