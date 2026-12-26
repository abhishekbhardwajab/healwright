/** Runs exported code projects with their own tools and reads the results per scenario. */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { CodeProject, ProjectLanguage } from '../../src/codegen/project/index.js';

export function writeProject(project: CodeProject, dir: string) {
  rmSync(dir, { recursive: true, force: true });
  for (const [file, content] of Object.entries(project.files)) {
    const to = path.join(dir, file);
    mkdirSync(path.dirname(to), { recursive: true });
    writeFileSync(to, content);
  }
}

export interface RunResult { code: number; output: string; ms: number; scenarios: Array<{ name: string; ok: boolean; error?: string }> }

function run(cmd: string, args: string[], cwd: string, env: Record<string, string>, timeout = 1_200_000): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, timeout });
    let output = '';
    p.stdout.on('data', (d) => { output += d; });
    p.stderr.on('data', (d) => { output += d; });
    p.on('error', (e) => resolve({ code: -1, output: `${output}\n${e.message}` }));
    p.on('close', (code) => resolve({ code: code ?? -1, output }));
  });
}

/** Which python has the libraries: PYTHON, or python3. */
export const python = () => process.env.PYTHON || 'python3';
export const has = (cmd: string, args: string[]) => spawnSync(cmd, args, { stdio: 'ignore' }).status === 0;

/** npm install once per package.json, shared by the projects that have the same one. */
export async function nodeModules(dir: string, cache: string) {
  const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as { devDependencies: object };
  const key = JSON.stringify(pkg.devDependencies);
  const home = path.join(cache, createHash('sha256').update(key).digest('hex').slice(0, 12));
  if (!existsSync(path.join(home, 'done'))) {
    mkdirSync(home, { recursive: true });
    writeFileSync(path.join(home, 'package.json'), JSON.stringify({ private: true, devDependencies: pkg.devDependencies }));
    const r = await run('npm', ['install', '--no-audit', '--no-fund'], home, { PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1' });
    if (r.code !== 0) throw new Error(`npm install failed:\n${r.output.slice(-3000)}`);
    writeFileSync(path.join(home, 'done'), '');
  }
  if (!existsSync(path.join(dir, 'node_modules'))) symlinkSync(path.join(home, 'node_modules'), path.join(dir, 'node_modules'));
}

export async function runProject(dir: string, language: ProjectLanguage, env: Record<string, string>, cache: string): Promise<RunResult> {
  const start = Date.now();
  let r: { code: number; output: string };
  let report: string;
  if (language === 'java') {
    report = 'target/cucumber.xml';
    r = await run('mvn', ['-q', '-B', 'test'], dir, env);
  } else if (language === 'typescript') {
    await nodeModules(dir, cache);
    report = 'reports/results.json';
    r = await run('npx', ['tsc'], dir, env);
    if (r.code !== 0) return { ...r, output: `tsc: ${r.output}`, ms: Date.now() - start, scenarios: [] };
    r = await run('npm', ['test', '--', '--format', `json:${report}`], dir, env);
  } else {
    report = 'reports/results.json';
    mkdirSync(path.join(dir, 'reports'), { recursive: true });
    r = await run(python(), ['-m', 'behave', '--format', 'json', '--outfile', report, '--format', 'progress3'], dir, env);
  }
  const file = path.join(dir, report);
  return { ...r, ms: Date.now() - start, scenarios: existsSync(file) ? (language === 'java' ? readJUnit(file) : read(file)) : [] };
}

/** The JSON report of Cucumber and of behave. */
function read(file: string): RunResult['scenarios'] {
  interface Result { status: string; error_message?: string | string[] }
  interface Element { type?: string; name: string; steps: Array<{ result?: Result }>; before?: Array<{ result?: Result }>; after?: Array<{ result?: Result }> }
  const features = JSON.parse(readFileSync(file, 'utf8') || '[]') as Array<{ name: string; elements?: Element[] }>;
  return features.flatMap((f) => (f.elements ?? []).filter((e) => e.type !== 'background').map((e) => {
    const results = [...(e.before ?? []), ...e.steps, ...(e.after ?? [])].map((s) => s.result);
    const bad = results.find((x) => x && x.status !== 'passed' && x.status !== 'skipped');
    return { name: e.name.replace(/ -- @.*$/, ''), ok: results.every((x) => x?.status === 'passed'), ...(bad ? { error: `${bad.status}: ${[bad.error_message ?? ''].flat().join('\n').slice(0, 1500)}` } : {}) };
  }));
}

/** The JUnit report, for Cucumber in Java. */
function readJUnit(file: string): RunResult['scenarios'] {
  const text = (v: string) => v.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  return [...readFileSync(file, 'utf8').matchAll(/<testcase\b[^>]*? name="([^"]*)"[^>]*?(?:\/>|>([\s\S]*?)<\/testcase>)/g)].map((m) => {
    const failure = /<(?:failure|error|skipped)\b[\s\S]*/.exec(m[2] ?? '')?.[0];
    return { name: text(m[1]).replace(/ - (Examples.* - )?(Example )?#[\d.]+$/, '').replace(/ - Examples$/, ''), ok: !failure, ...(failure ? { error: text(failure).slice(0, 1500) } : {}) };
  });
}
