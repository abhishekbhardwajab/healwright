import { ConfigError } from './sources.js';
import type { ChangedFile, Changes } from './changes.js';
import type { LoadedTest, RunReport } from './types.js';
import { failedIds } from './select.js';
import { resolveFlows } from '../flows/resolve.js';
import type { Action, ElementTarget, SelectorCandidate, TestCase } from '../model/actions.js';

/**
 * Picks the tests a change can affect. There is no coverage data for a
 * recorded browser test, so this reads what is there: your own map, the
 * locators and texts tests use, and the pages they visit. It leans towards
 * running too much: a changed file that matches nothing runs every test,
 * unless you say otherwise.
 */

/** healwright.impact.json */
export interface ImpactMap {
  rules: Array<{ files: string[]; tests: string }>;
  /** Tests that run on every change that is not documentation (regex on the name or id). */
  always?: string;
  /** What to do for a changed file nothing matches: all (default) or none. */
  unmatched: 'all' | 'none';
}

export interface Selection {
  against: string;
  /** Tests in the suite before picking. */
  outOf: number;
  /** Every test was picked, and why. */
  all?: string;
  picked: Array<{ testId: string; name: string; reasons: string[] }>;
  /** Changed files that matched no test. */
  unmatched: string[];
  /** Files changed in total. */
  files: number;
  /** Ids of tests whose own file is new or changed. */
  changedTests?: string[];
}

export function parseImpactMap(raw: unknown): ImpactMap {
  const bad = (m: string): never => { throw new ConfigError(`impact map: ${m}`); };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return bad('must be an object like { "rules": [{ "files": "src/checkout/**", "tests": "checkout" }] }');
  const r = raw as Record<string, unknown>;
  for (const k of Object.keys(r)) if (!['rules', 'always', 'unmatched', '$schema'].includes(k)) bad(`unknown setting "${k}"`);
  if (r.unmatched !== undefined && r.unmatched !== 'all' && r.unmatched !== 'none') bad('"unmatched" must be "all" or "none"');
  if (r.always !== undefined && typeof r.always !== 'string') bad('"always" must be a pattern for test names');
  if (r.rules !== undefined && !Array.isArray(r.rules)) bad('"rules" must be a list');
  const rules = ((r.rules as unknown[] | undefined) ?? []).map((x, i) => {
    const o = (x ?? {}) as { files?: unknown; tests?: unknown };
    const files = typeof o.files === 'string' ? [o.files] : o.files;
    if (!Array.isArray(files) || !files.length || files.some((f) => typeof f !== 'string' || !f)) return bad(`rule ${i + 1}: "files" must be a file pattern or a list of them`);
    if (typeof o.tests !== 'string' || !o.tests) return bad(`rule ${i + 1}: "tests" must be a pattern for test names, "all" or "none"`);
    if (o.tests !== 'all' && o.tests !== 'none') pattern(o.tests, `rule ${i + 1}`);
    return { files: files as string[], tests: o.tests };
  });
  if (r.always) pattern(r.always as string, 'always');
  return { rules, unmatched: (r.unmatched as 'all' | 'none' | undefined) ?? 'all', ...(r.always ? { always: r.always as string } : {}) };
}

function pattern(s: string, where: string): RegExp {
  try { return new RegExp(s, 'i'); } catch { throw new ConfigError(`impact map: ${where}: "${s}" is not a valid pattern`); }
}

/** Glob with **, *, ? and {a,b}. A pattern without a slash matches the file name anywhere. */
export function globMatch(glob: string, file: string): boolean {
  let re = '';
  let depth = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (glob.startsWith('**/', i)) { re += '(?:[^/]+/)*'; i += 2; }
    else if (glob.startsWith('**', i)) { re += '.*'; i++; }
    else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '{' && glob.indexOf('}', i) > 0) { re += '(?:'; depth++; }
    else if (c === '}' && depth) { re += ')'; depth--; }
    else if (c === ',' && depth) re += '|';
    else re += c.replace(/[.+^$()|[\]\\{}]/g, '\\$&');
  }
  return new RegExp(`^${re}$`).test(glob.includes('/') ? file : file.split('/').pop()!);
}

/** Files that cannot change what a browser test sees. */
const HARMLESS = ['*.md', '*.mdx', '*.txt', 'LICENSE*', 'CODEOWNERS', '.gitignore', '.editorconfig', '.github/**', '.vscode/**', '**/*.{test,spec}.{js,jsx,ts,tsx,mjs,py}', '**/__tests__/**'];
/** Files that can change everything. */
const WIDE = ['package.json', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'requirements*.txt', 'poetry.lock', 'pyproject.toml', 'go.mod', 'go.sum', 'Gemfile.lock', 'pom.xml', 'build.gradle*', '*.csproj', 'Dockerfile*', 'docker-compose*', 'tsconfig*.json', '{vite,webpack,next,nuxt,svelte,astro,babel,postcss,tailwind,angular}.config.*', 'angular.json', '.env*', 'healwright.*.json'];

/** Words in paths that say nothing about which feature a file belongs to. */
const GENERIC = new Set('src app apps web www client server frontend backend front back end page pages view views screen screens route routes router component components module modules feature features lib libs util utils helper helpers common shared core main index default layout template templates style styles css scss js jsx ts tsx mjs vue svelte html htm php asp aspx jsp py rb java go cs public static asset assets image images img icon icons font fonts api service services controller controllers model models hook hooks store stores state context type types test tests e2e spec config package packages fixture fixtures site sites demo example examples http https com org net new the and add for with from into see can user get set'.split(' '));

export function words(s: string): Set<string> {
  const out = new Set<string>();
  for (const w of s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/)) {
    const x = w.length > 4 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w;
    if (x.length > 2 && !/^\d+$/.test(x) && !GENERIC.has(w) && !GENERIC.has(x)) out.add(x);
  }
  return out;
}

interface Profile { test: LoadedTest; tokens: Map<string, 'id' | 'text'>; pages: Set<string>; name: Set<string>; flows: Set<string> }

function profile(t: LoadedTest, flows: Map<string, TestCase>): Profile {
  const tokens: Profile['tokens'] = new Map();
  const pages = new Set<string>();
  const used = new Set<string>();
  const add = (v: string | undefined, kind: 'id' | 'text') => { const s = v?.trim(); if (s && s.length >= 3 && s.length <= 120 && !s.includes('${')) tokens.set(s, tokens.get(s) ?? kind); };
  const visit = (u: string | undefined) => { try { for (const w of words(decodeURIComponent(new URL(u!).pathname))) pages.add(w); } catch { /* no page */ } };
  const selector = (s: SelectorCandidate) => {
    if (s.strategy === 'testid') add(s.value, 'id');
    else if (s.strategy === 'role') add(s.options?.name, 'text');
    else if (['label', 'placeholder', 'alt', 'title', 'text'].includes(s.strategy)) add(s.value, 'text');
    else if (s.strategy === 'css') for (const m of s.value.matchAll(/#([\w-]+)|\[[\w-]+=["']?([^"'\]]+)["']?\]/g)) add(m[1] ?? m[2], 'id');
    if (s.parent) selector(s.parent);
  };
  const target = (x?: ElementTarget) => x?.selectors.forEach(selector);
  const step = (a: Action) => {
    if (a.disabled) return;
    if (a.type === 'useFlow') { used.add(a.flowId); (a.steps ?? []).forEach(step); return; }
    visit(a.type === 'navigate' ? a.url : a.metadata.url);
    if (a.type === 'api') visit(a.request.url);
    target(a.target);
    if (a.type === 'dragTo') target(a.destination);
    if (a.type === 'assert' && ['hasText', 'containsText', 'title'].includes(a.assertion.kind) && !a.assertion.regex) add(a.assertion.expected, 'text');
  };
  let full = t.test;
  try { full = resolveFlows(t.test, (id) => flows.get(id)); } catch { /* a missing flow fails the run with its own message */ }
  full.actions.forEach(step);
  return { test: t, tokens, pages, name: words(t.test.name), flows: used };
}

const edge = (c: string | undefined) => c === undefined || !/[A-Za-z0-9_]/.test(c);
/** The token as a whole word, and for ids also not as part of a longer-id. */
function mentions(line: string, token: string, kind: 'id' | 'text'): boolean {
  for (let i = line.indexOf(token); i >= 0; i = line.indexOf(token, i + 1)) {
    const a = line[i - 1]; const b = line[i + token.length];
    if (edge(a) && edge(b) && (kind === 'text' || (a !== '-' && b !== '-'))) return true;
  }
  return false;
}

export function selectByChange(tests: LoadedTest[], flows: LoadedTest[], changes: Changes, map: ImpactMap, history: RunReport[] = []): { tests: LoadedTest[]; selection: Selection } {
  const library = new Map(flows.map((f) => [f.test.id, f.test]));
  const profiles = tests.map((t) => profile(t, library));
  const reasons = new Map<LoadedTest, string[]>();
  const pick = (t: LoadedTest, why: string) => { const l = reasons.get(t) ?? []; if (!l.includes(why)) l.push(why); reasons.set(t, l); };
  const unmatched: string[] = [];
  let all: string | undefined = changes.incomplete ? 'the change is too large to list completely' : undefined;
  let relevant = 0;

  for (const f of changes.files) {
    const paths = [f.path, ...(f.oldPath ? [f.oldPath] : [])];
    const inAny = (globs: string[]) => paths.some((p) => globs.some((g) => globMatch(g, p)));
    const rules = map.rules.filter((r) => inAny(r.files));
    if (rules.length) {
      // Your map decides alone for the files it names.
      const wanted = rules.filter((r) => r.tests !== 'none');
      if (!wanted.length) continue;
      relevant++;
      for (const r of wanted) {
        if (r.tests === 'all') { all ??= `the impact map runs all tests for ${f.path}`; continue; }
        const re = pattern(r.tests, 'rules');
        for (const { test: t } of profiles) if (re.test(t.test.name) || re.test(t.test.id)) pick(t, `impact map: ${f.path}`);
      }
      continue;
    }
    if (matchTestFile(f, changes.prefix, profiles, flows, pick)) { relevant++; continue; }
    if (inAny(WIDE)) { relevant++; all ??= `${f.path} can affect every page`; continue; }
    if (inAny(HARMLESS)) continue;
    relevant++;
    if (!matchContent(f, paths, profiles, pick)) unmatched.push(f.path);
  }

  if (unmatched.length && map.unmatched === 'all') all ??= `nothing shows which tests cover ${unmatched[0]}${unmatched.length > 1 ? ` and ${unmatched.length - 1} more file(s)` : ''}`;
  if (relevant) {
    if (map.always) { const re = pattern(map.always, 'always'); for (const t of tests) if (re.test(t.test.name) || re.test(t.test.id)) pick(t, 'always runs'); }
    const failed = new Set(history.flatMap((r) => [...failedIds(r)]));
    for (const t of tests) if (failed.has(t.test.id)) pick(t, 'failed or was flaky last time');
  }
  const chosen = all ? [...tests] : tests.filter((t) => reasons.has(t));
  // Most telling first: a test that failed last time, then the one most parts of the change point to.
  const rank = (t: LoadedTest) => { const r = reasons.get(t) ?? []; return (r.includes('failed or was flaky last time') ? 1000 : 0) + r.length; };
  chosen.sort((a, b) => rank(b) - rank(a));
  return {
    tests: chosen,
    selection: {
      against: changes.against, outOf: tests.length, files: changes.files.length, unmatched, ...(all ? { all } : {}),
      changedTests: chosen.filter((t) => changes.files.some((f) => ownFile(t, changes.prefix, f))).map((t) => t.test.id),
      picked: chosen.map((t) => ({ testId: t.test.id, name: t.test.name, reasons: reasons.get(t) ?? [] })),
    },
  };
}

const ownFile = (t: LoadedTest, prefix: string, f: ChangedFile) => prefix + t.source.replace(/\\/g, '/') === f.path;

/** A changed test, shared-steps file or baseline image: run the tests it belongs to. */
function matchTestFile(f: ChangedFile, prefix: string, profiles: Profile[], flows: LoadedTest[], pick: (t: LoadedTest, why: string) => void): boolean {
  const isSource = (t: LoadedTest) => ownFile(t, prefix, f);
  let hit = false;
  for (const p of profiles) if (isSource(p.test)) { pick(p.test, 'the test itself changed'); hit = true; }
  for (const flow of flows.filter(isSource)) {
    hit = true;
    for (const p of profiles) if (p.flows.has(flow.test.id)) pick(p.test, `its shared steps "${flow.test.name}" changed`);
  }
  if (!hit && f.path.includes('__snapshots__/')) for (const p of profiles) if (f.path.split('/').includes(p.test.test.id)) { pick(p.test, 'its approved screenshot changed'); hit = true; }
  return hit;
}

function matchContent(f: ChangedFile, paths: string[], profiles: Profile[], pick: (t: LoadedTest, why: string) => void): boolean {
  let hit = false;
  const text = f.lines.join('\n');
  const fileWords = new Set(paths.flatMap((p) => [...words(p)]));
  for (const p of profiles) {
    const token = [...p.tokens].find(([v, kind]) => text.includes(v) && f.lines.some((l) => mentions(l, v, kind)));
    if (token) { pick(p.test, `uses "${token[0]}", changed in ${f.path}`); hit = true; continue; }
    const page = [...fileWords].find((w) => p.pages.has(w));
    if (page) { pick(p.test, `visits a "${page}" page, and ${f.path} changed`); hit = true; continue; }
    const named = [...fileWords].find((w) => p.name.has(w));
    if (named) { pick(p.test, `its name mentions "${named}", and ${f.path} changed`); hit = true; }
  }
  return hit;
}
