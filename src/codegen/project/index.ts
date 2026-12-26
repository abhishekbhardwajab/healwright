import { readFileSync } from 'node:fs';
import type { TestCase } from '../../model/actions.js';
import type { FlowLookup } from '../../flows/resolve.js';
import { buildFiles } from './build-files.js';
import { printFeature, title } from './gherkin.js';
import { printJava } from './java.js';
import { planProject } from './plan.js';
import { printPython } from './python.js';
import { printTypeScript } from './typescript.js';
import { words } from './words.js';
import { PROJECT_FRAMEWORKS, PROJECT_LANGUAGES, PROJECT_LAYOUTS, type ProjectFramework, type ProjectLanguage, type ProjectLayout, type ProjectPlan, type ProjectWarning } from './types.js';

export * from './types.js';
export { zip } from './zip.js';
export { PROJECT_VERSIONS } from './build-files.js';

/** What the export screen and the command line offer. */
export const PROJECT_CHOICES = {
  languages: [{ id: 'java', label: 'Java', runner: 'Cucumber, JUnit and Maven' }, { id: 'typescript', label: 'TypeScript', runner: 'Cucumber and npm' }, { id: 'python', label: 'Python', runner: 'behave and pip' }],
  frameworks: [{ id: 'selenium', label: 'Selenium' }, { id: 'playwright', label: 'Playwright' }, { id: 'appium', label: 'Appium' }],
  layouts: [{ id: 'split', label: 'One file per page' }, { id: 'single', label: 'One file of each kind' }],
} satisfies { languages: Array<{ id: ProjectLanguage; label: string; runner: string }>; frameworks: Array<{ id: ProjectFramework; label: string }>; layouts: Array<{ id: ProjectLayout; label: string }> };

export class ProjectOptionError extends Error {}

export interface ProjectOptions {
  language: ProjectLanguage;
  framework: ProjectFramework;
  layout: ProjectLayout;
  /** Name of the project, of its folder and of a single feature file. */
  name: string;
  /** Java package. */
  packageName: string;
}

export interface ProjectInput extends ProjectOptions {
  tests: TestCase[];
  flows?: FlowLookup;
  /** The content of an uploaded file a test attaches, or undefined when it may not or cannot be read. */
  readUpload?: (source: string) => Buffer | undefined;
}

export interface CodeProject {
  /** Folder name, also the name of the zip file. */
  folder: string;
  /** Path below the folder -> content. */
  files: Record<string, string | Buffer>;
  warnings: ProjectWarning[];
  stats: ProjectPlan['stats'];
  /** Commands that run the project. */
  run: string[];
}

const DEFAULT_PACKAGE = 'com.example.tests';
const JAVA_WORDS = new Set('abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public return short static strictfp super switch synchronized this throw throws transient try void volatile while true false null'.split(' '));

/** Checks choices that come from a request or the command line. */
export function projectOptions(raw: { language?: unknown; framework?: unknown; layout?: unknown; name?: unknown; package?: unknown }): ProjectOptions {
  const pick = <T extends string>(what: string, all: readonly T[], v: unknown, fallback: T): T => {
    if (v === undefined || v === null || v === '') return fallback;
    const found = all.find((x) => x === String(v).toLowerCase());
    if (!found) throw new ProjectOptionError(`Unknown ${what} "${title(v, 40)}". Choose one of: ${all.join(', ')}`);
    return found;
  };
  const packageName = String(raw.package ?? '').trim() || DEFAULT_PACKAGE;
  if (packageName.length > 120 || !/^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)*$/i.test(packageName) || packageName.split('.').some((p) => JAVA_WORDS.has(p))) {
    throw new ProjectOptionError(`"${title(packageName, 60)}" is not a Java package name, such as com.acme.shop`);
  }
  return {
    language: pick('language', PROJECT_LANGUAGES, raw.language, 'java'),
    framework: pick('framework', PROJECT_FRAMEWORKS, raw.framework, 'selenium'),
    layout: pick('layout', PROJECT_LAYOUTS, raw.layout, 'split'),
    name: title(raw.name ?? '', 80) || 'Recorded tests',
    packageName,
  };
}

/** Tests as a complete project: feature files, step definitions, locators, helpers and build files. */
export function exportProject(input: ProjectInput): CodeProject {
  const { language, framework, layout, packageName } = input;
  const plan = planProject({ tests: input.tests, flows: input.flows, framework, layout, projectName: input.name });
  const folder = words(input.name).join('-') || 'recorded-tests';
  const warnings = [...plan.warnings];
  const files: Record<string, string | Buffer> = {};
  const build = buildFiles({ plan, language, framework, packageName, name: input.name, folder, warnings });
  const template = (file: string) => fill(readFileSync(new URL(`./templates/${language}/${file}`, import.meta.url), 'utf8'), framework, packageName);
  const kind = framework === 'playwright' ? 'playwright' : 'webdriver';
  const features = Object.fromEntries(plan.features.map((f) => [`${f.file}.feature`, printFeature(f)]));

  if (language === 'java') {
    const code = `src/test/java/${packageName.split('.').join('/')}`;
    for (const [f, c] of Object.entries(features)) files[`src/test/resources/features/${f}`] = c;
    for (const [f, c] of Object.entries(printJava(plan, framework, packageName))) files[`${code}/${f}`] = c;
    files[`${code}/support/Ui.java`] = template(`Ui.${kind}.java`);
    files[`${code}/support/Element.java`] = template(`Element.${kind}.java`);
    for (const f of ['TestData', 'Api', 'Settings', 'Hooks']) files[`${code}/support/${f}.java`] = template(`${f}.java`);
    files[`${code}/RunCucumberTest.java`] = template('RunCucumberTest.java');
  } else if (language === 'typescript') {
    for (const [f, c] of Object.entries(features)) files[`features/${f}`] = c;
    for (const [f, c] of Object.entries(printTypeScript(plan, framework))) files[`src/${f}`] = c;
    files['src/support/ui.ts'] = template(`ui.${kind}.ts`);
    files['src/support/element.ts'] = template(`element.${kind}.ts`);
    for (const f of ['test-data', 'api', 'settings', 'world']) files[`src/support/${f}.ts`] = template(`${f}.ts`);
  } else {
    for (const [f, c] of Object.entries(features)) files[`features/${f}`] = c;
    Object.assign(files, printPython(plan, framework));
    files['features/environment.py'] = template('environment.py');
    files['support/ui.py'] = template(`ui.${kind}.py`);
    files['support/element.py'] = template(`element.${kind}.py`);
    for (const f of ['test_data', 'api', 'settings', 'text']) files[`support/${f}.py`] = template(`${f}.py`);
  }
  for (const u of plan.uploads) {
    const content = u.source ? input.readUpload?.(u.source) : undefined;
    if (content) files[`test-files/${u.name}`] = content;
    else warnings.push({ message: `Put the file "${u.name}" in the test-files folder: healwright does not have its content.` });
  }
  Object.assign(files, build.files);
  files['README.md'] = build.readme(Object.keys(files), warnings);
  return { folder, files, warnings, stats: plan.stats, run: build.run };
}

/** Fills in a helper file: keeps the `//#if selenium` parts of the chosen framework. */
function fill(text: string, framework: ProjectFramework, pkg: string): string {
  const out: string[] = [];
  let keep = true;
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    const m = /^\s*(?:\/\/|#)#(if|else|endif)\b\s*(\w*)/.exec(line);
    if (!m) { if (keep) out.push(line); } else keep = m[1] === 'if' ? m[2] === framework : m[1] === 'else' ? !keep : true;
  }
  return out.join('\n').replace(/__PACKAGE__/g, pkg).replace(/__WHAT__/g, framework === 'appium' ? 'app or browser' : 'browser').replace(/\n{3,}(?!def |class |@|_)/g, '\n\n');
}
