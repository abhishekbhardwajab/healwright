/**
 * How well do exported code projects work? Exports the test scenarios in every
 * language and framework, runs the projects with their own tools (Maven, npm,
 * behave) against a small app, then runs them again against a broken copy of
 * the app, where they must fail.
 *
 *   npm run export-matrix -- [java-selenium typescript-playwright java-appium …] [--layout single] [--no-broken] [--only text]
 *
 * Needs Java 17+ and Maven, Node.js, Python with behave, requests, selenium,
 * playwright and Appium-Python-Client (PYTHON=/path/to/python), and Chrome with
 * chromedriver. Appium combinations run the app scenarios against a made-up
 * Android app (tests/fake-appium.ts), and the browser ones too when APPIUM_URL
 * says where an Appium server is (APPIUM_CAPABILITIES picks its browser).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { exportProject, PROJECT_FRAMEWORKS, PROJECT_LANGUAGES, type ProjectFramework, type ProjectLanguage, type ProjectLayout } from '../src/codegen/project/index.js';
import { title } from '../src/codegen/project/gherkin.js';
import { startApp } from '../tests/code-projects/app.js';
import { runProject, writeProject } from '../tests/code-projects/run.js';
import { appScenarios, atAddress, recordedScenarios, SECRETS, sharedSteps, writtenScenarios, type Scenario } from '../tests/code-projects/scenarios.js';
import { startFakeAppium } from '../tests/fake-appium.js';

const args = process.argv.slice(2);
const option = (name: string) => { const i = args.indexOf(name); return i < 0 ? undefined : args.splice(i, 2)[1]; };
const layout = (option('--layout') ?? 'split') as ProjectLayout;
const only = option('--only');
const out = path.resolve(option('--out') ?? '.tmp/export-matrix');
const broken = !args.includes('--no-broken');
const wanted = args.filter((a) => !a.startsWith('--'));
const combos = PROJECT_LANGUAGES.flatMap((l) => PROJECT_FRAMEWORKS.map((f) => [l, f] as [ProjectLanguage, ProjectFramework])).filter(([l, f]) => !wanted.length || wanted.includes(`${l}-${f}`));

const app = await startApp();
const dead = await startApp({ broken: true });
const flows = atAddress(sharedSteps(), app.url);
const browser = [...recordedScenarios(), ...writtenScenarios()];
const all: Array<{ good: number; total: number }> = [];

async function round(language: ProjectLanguage, framework: ProjectFramework, what: string, scenarios: Scenario[], env: Record<string, string>, breaks = false) {
  const combo = `${language}-${framework}`;
  const usable = scenarios.filter((s) => !s.not?.includes(framework) && (!only || s.test.name.includes(only)));
  if (!usable.length) return;
  const project = exportProject({ tests: atAddress(usable.map((s) => s.test), app.url), flows: (id) => flows.find((f) => f.id === id), language, framework, layout, name: 'Tea shop tests', packageName: 'com.acme.shop', readUpload: (f) => readFileSync(f) });
  const dir = path.join(out, `${combo}-${layout}-${what.replace(/\W+/g, '-')}`);
  writeProject(project, dir);
  const r = await runProject(dir, language, { ...SECRETS, UI_TIMEOUT: breaks ? '1' : '5', ...env }, path.join(out, 'npm'));
  const rows = usable.map((s) => {
    const mine = r.scenarios.filter((x) => x.name === title(s.test.name));
    // Against the broken app, only the scenarios that check a reaction have to fail.
    const expected = breaks ? (s.catches || s.fails ? 'fail' : 'any') : s.fails ? 'fail' : 'pass';
    const good = mine.length === (s.test.dataRows?.length ?? 1) && (expected === 'any' || mine.every((x) => x.ok === (expected === 'pass')));
    return { scenario: s.test.name, from: s.from, runs: mine.length, passed: mine.filter((x) => x.ok).length, expected, good, error: mine.find((x) => x.error)?.error };
  });
  const bad = rows.filter((x) => !x.good);
  all.push({ combo, layout, what, seconds: Math.round(r.ms / 1000), good: rows.length - bad.length, total: rows.length, mustFail: rows.filter((x) => x.expected === 'fail').length, rows } as (typeof all)[number]);
  console.log(`${bad.length ? '✗' : '✓'} ${combo} (${layout}, ${what}): ${rows.length - bad.length}/${rows.length} as expected${breaks ? `, ${rows.filter((x) => x.expected === 'fail').length} had to fail` : ''}, ${Math.round(r.ms / 1000)} s`);
  for (const b of bad) console.log(`   ${b.scenario}: expected ${b.expected}, ${b.passed}/${b.runs} passed\n      ${(b.error ?? (b.runs ? '' : 'did not run')).split('\n').slice(0, 8).join('\n      ')}`);
  if (!r.scenarios.length) console.log(r.output.slice(0, 6000));
}

for (const [language, framework] of combos) {
  if (framework === 'appium') {
    const phone = await startFakeAppium(undefined, { restart: true });
    await round(language, framework, 'Android app', appScenarios(), { APPIUM_URL: phone.url });
    await phone.close();
    if (!process.env.APPIUM_URL) continue;
  }
  await round(language, framework, 'website', browser, { BASE_URL: app.url });
  if (broken) await round(language, framework, 'broken website', browser, { BASE_URL: dead.url }, true);
}
mkdirSync(out, { recursive: true });
writeFileSync(path.join(out, `results-${layout}-${combos.map((c) => c.join('-')).join('_')}.json`), JSON.stringify(all, null, 1));
await Promise.all([app.close(), dead.close()]);
process.exit(all.some((r) => r.good < r.total) ? 1 : 0);
