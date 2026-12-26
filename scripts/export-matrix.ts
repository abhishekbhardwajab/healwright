/**
 * How well do exported code projects work? Exports the test scenarios in every
 * language and framework, runs the projects with their own tools (Maven, npm,
 * behave) against a small app, then runs them again against a broken copy of
 * the app, where they must fail.
 *
 *   npm run export-matrix -- [java-selenium typescript-playwright …] [--layout single] [--no-broken] [--only text]
 *
 * Needs Java 17+ and Maven, Node.js, Python with behave, requests, selenium,
 * playwright and Appium-Python-Client (PYTHON=/path/to/python), and Chrome with
 * chromedriver. Appium combinations need APPIUM_URL and a phone or a desktop
 * driver (APPIUM_CAPABILITIES).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { exportProject, PROJECT_FRAMEWORKS, PROJECT_LANGUAGES, type ProjectFramework, type ProjectLanguage, type ProjectLayout } from '../src/codegen/project/index.js';
import { startApp } from '../tests/code-projects/app.js';
import { runProject, writeProject } from '../tests/code-projects/run.js';
import { atAddress, recordedScenarios, SECRETS, sharedSteps, writtenScenarios } from '../tests/code-projects/scenarios.js';
import { title } from '../src/codegen/project/gherkin.js';

const args = process.argv.slice(2);
const option = (name: string) => { const i = args.indexOf(name); return i < 0 ? undefined : args.splice(i, 2)[1]; };
const layout = (option('--layout') ?? 'split') as ProjectLayout;
const only = option('--only');
const out = path.resolve(option('--out') ?? '.tmp/export-matrix');
const broken = !args.includes('--no-broken');
const wanted = args.filter((a) => !a.startsWith('--'));
const combos = PROJECT_LANGUAGES.flatMap((l) => PROJECT_FRAMEWORKS.map((f) => [l, f] as [ProjectLanguage, ProjectFramework])).filter(([l, f]) => (wanted.length ? wanted.includes(`${l}-${f}`) : f !== 'appium'));

const app = await startApp();
const dead = await startApp({ broken: true });
const scenarios = [...recordedScenarios(), ...writtenScenarios()].filter((s) => !only || s.test.name.includes(only));
const flows = atAddress(sharedSteps(), app.url);
const all: unknown[] = [];
let wrong = 0;

for (const [language, framework] of combos) {
  const combo = `${language}-${framework}`;
  const usable = scenarios.filter((s) => !s.not?.includes(framework));
  const project = exportProject({ tests: atAddress(usable.map((s) => s.test), app.url), flows: (id) => flows.find((f) => f.id === id), language, framework, layout, name: 'Tea shop tests', packageName: 'com.acme.shop', readUpload: (f) => readFileSync(f) });
  for (const [round, target] of [['works', app.url], ...(broken ? [['broken app', dead.url]] : [])]) {
    const dir = path.join(out, `${combo}-${layout}${round === 'works' ? '' : '-broken'}`);
    writeProject(project, dir);
    const env = { ...SECRETS, BASE_URL: target, UI_TIMEOUT: round === 'works' ? '5' : '1' };
    const r = await runProject(dir, language, env, path.join(out, 'npm'));
    const rows = usable.map((s) => {
      const mine = r.scenarios.filter((x) => x.name === title(s.test.name));
      const expected = round === 'works' ? !s.fails : !s.catches && !s.fails;
      // Against the broken app only the scenarios that check a reaction have to fail.
      const skip = round !== 'works' && expected;
      const good = skip || (mine.length === (s.test.dataRows?.length ?? 1) && mine.every((x) => x.ok === expected));
      return { scenario: s.test.name, from: s.from, runs: mine.length, passed: mine.filter((x) => x.ok).length, expected: skip ? 'any' : expected ? 'pass' : 'fail', good, error: mine.find((x) => x.error)?.error };
    });
    const bad = rows.filter((x) => !x.good);
    wrong += bad.length;
    all.push({ combo, layout, round, seconds: Math.round(r.ms / 1000), good: rows.length - bad.length, total: rows.length, rows });
    console.log(`${bad.length ? '✗' : '✓'} ${combo} (${layout}, ${round}): ${rows.length - bad.length}/${rows.length} as expected, ${Math.round(r.ms / 1000)} s`);
    for (const b of bad) console.log(`   ${b.scenario}: expected ${b.expected}, ${b.passed}/${b.runs} passed\n      ${(b.error ?? (b.runs ? '' : 'did not run')).split('\n').slice(0, 8).join('\n      ')}`);
    if (!r.scenarios.length) console.log(r.output.slice(0, 6000));
  }
}
mkdirSync(out, { recursive: true });
writeFileSync(path.join(out, `results-${layout}-${combos.map((c) => c.join('-')).join('_')}.json`), JSON.stringify(all, null, 1));
await Promise.all([app.close(), dead.close()]);
process.exit(wrong ? 1 : 0);
