import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod/v4';
import type { TestSource } from '../ci/sources.js';
import { FileSource, toTestCase } from '../ci/sources.js';
import { runSuite, type RunOptions } from '../ci/runner.js';
import type { LoadedTest, TestRunResult } from '../ci/types.js';
import { generatePlaywrightTest } from '../codegen/playwright.js';
import { recordedOrigin } from '../envs/baseUrl.js';
import { resolveFlows } from '../flows/resolve.js';
import { BROWSER_NAMES, describeAction, type Action, type BrowserName, type TestCase } from '../model/actions.js';
import { browserInstalled } from '../recorder/browser.js';
import { selectorLabel } from '../selectors/locator.js';
import { CATEGORY_LABEL } from '../triage/types.js';
import { DRAFT_REASON, DraftStep, draftTest, siteOf } from './draft.js';
import { ToolInputError, text, type ServerTool, type ToolContent, type ToolResult } from './protocol.js';

export interface AgentToolsOptions {
  source: TestSource;
  /** Folder drafts are written to; undefined = no draft tool. */
  draftDir?: string;
  cwd: string;
  /** Screenshots of failed steps. */
  artifactsDir: string;
  /** Settings every run shares (environment, exceptions, snapshots, secrets). */
  run: Omit<RunOptions, 'artifactsDir'>;
  /** Extra sites tests may be pointed at, besides localhost and the ones the tests were recorded on. */
  allowSites: string[];
  /** false = the agent can read tests but not run or write them. */
  canRun: boolean;
}

const MAX_TESTS_PER_RUN = 25;
const KEEP_RUNS = 20;
const MAX_IMAGE = 1_500_000;
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

export function agentTools(o: AgentToolsOptions): ServerTool[] {
  const runs = new Map<string, TestRunResult[]>();
  let runCount = 0;
  let queue: Promise<unknown> = Promise.resolve();

  const load = async () => {
    const all = await o.source.load();
    return { all, tests: all.filter((t) => t.test.kind !== 'flow'), flows: new Map(all.filter((t) => t.test.kind === 'flow').map((t) => [t.test.id, t.test])) };
  };
  const stepsOf = (t: TestCase, flows: Map<string, TestCase>) => { try { return resolveFlows(t, (id) => flows.get(id)); } catch { return t; } };

  /** Finds a test by id, exact name or, when only one fits, part of its name. */
  const find = (tests: LoadedTest[], q: string): LoadedTest => {
    const l = q.trim().toLowerCase();
    const exact = tests.filter(({ test: t }) => t.id === q || t.name.toLowerCase() === l);
    const hits = exact.length ? exact : tests.filter(({ test: t }) => t.name.toLowerCase().includes(l));
    if (hits.length === 1) return hits[0];
    if (!hits.length) throw new ToolInputError(`No test matches "${q}". Use list_tests to see them.`);
    throw new ToolInputError(`"${q}" matches ${hits.length} tests; use an id: ${hits.slice(0, 10).map(({ test: t }) => `${t.id} (${t.name})`).join(', ')}`);
  };

  const siteAllowed = (tests: LoadedTest[]) => {
    const known = new Set([...o.allowSites, o.run.baseUrl, o.run.environment?.baseUrl, ...tests.filter(({ test: t }) => t.quarantine?.reason !== DRAFT_REASON).map(({ test: t }) => recordedOrigin(t))].map((u) => u && siteOf(u)).filter(Boolean));
    return (origin: string) => known.has(origin) || ['localhost', '127.0.0.1', '[::1]'].includes(new URL(origin).hostname);
  };

  /** One run at a time: the browser is shared and closed after each run. */
  const run = (picked: LoadedTest[], flows: Map<string, TestCase>, extra: Partial<RunOptions>, progress: (m: string, done: number, total?: number) => void) => {
    const job = queue.then(async () => {
      const browsers = extra.browsers ?? o.run.browsers ?? ['chromium'];
      const missing = picked.some(({ test: t }) => (t.platform ?? 'web') === 'web') ? browsers.filter((b) => !browserInstalled(b)) : [];
      if (missing.length) throw new ToolInputError(`Browser not installed: ${missing.join(', ')}. Install it with: npx playwright install ${missing.join(' ')}`);
      const report = await runSuite(picked, {
        ...o.run, ...extra, artifactsDir: o.artifactsDir, flows: (id) => flows.get(id),
        onResult: (r, i, n) => progress(`${r.outcome}: ${r.name}`, i, n),
      });
      const id = `run-${++runCount}`;
      runs.set(id, report.tests);
      if (runs.size > KEEP_RUNS) runs.delete(runs.keys().next().value!);
      return { id, results: report.tests };
    });
    queue = job.catch(() => {});
    return job;
  };

  const image = (r: TestRunResult): ToolContent[] => {
    const shot = r.failedStep !== undefined ? r.attempts.at(-1)?.steps[r.failedStep]?.screenshot : undefined;
    const file = shot && path.join(o.artifactsDir, shot);
    if (!file || !existsSync(file) || statSync(file).size > MAX_IMAGE) return [];
    return [{ type: 'image', data: readFileSync(file).toString('base64'), mimeType: 'image/png' }];
  };

  const tools: ServerTool[] = [];
  const tool = <S extends z.ZodType>(t: Omit<ServerTool, 'input' | 'call'> & { input: S; call: (a: z.infer<S>, ctx: Parameters<ServerTool['call']>[1]) => Promise<ToolResult> }) => { tools.push(t as unknown as ServerTool); };

  tool({
    name: 'list_tests', title: 'List tests',
    description: 'Lists the healwright browser tests with their id, name, site and number of steps. Use it to find which tests cover a feature you are changing.',
    input: z.strictObject({ search: z.string().optional().describe('Only tests whose name, address or step text contains this') }),
    annotations: { readOnlyHint: true, openWorldHint: false },
    async call({ search }) {
      const { tests, flows } = await load();
      const l = search?.trim().toLowerCase();
      const hits = l ? tests.filter(({ test: t }) => [t.name, t.id, ...stepsOf(t, flows).actions.flatMap((a) => [describeAction(a), a.type === 'navigate' ? a.url : a.metadata.url])].some((x) => x.toLowerCase().includes(l))) : tests;
      if (!hits.length) return { content: [text(tests.length ? `None of the ${tests.length} tests match "${search}".` : 'There are no tests yet.')] };
      const lines = hits.slice(0, 200).map(({ test: t, source }) => `- ${t.id}: ${t.name} (${t.actions.length} steps${recordedOrigin(t) ? `, ${recordedOrigin(t)}` : ''}${t.platform && t.platform !== 'web' ? `, ${t.platform}` : ''}, ${source})${t.quarantine ? ' [quarantined]' : ''}`);
      return { content: [text(`${hits.length} test(s)${hits.length > 200 ? ', first 200 shown' : ''}:\n${lines.join('\n')}`)] };
    },
  });

  tool({
    name: 'get_test', title: 'Read a test',
    description: 'Shows one test: its steps in plain words with the locator each step uses, or the same test as Playwright code.',
    input: z.strictObject({ test: z.string().min(1).describe('Test id or name'), format: z.enum(['steps', 'code']).default('steps') }),
    annotations: { readOnlyHint: true, openWorldHint: false },
    async call({ test, format }) {
      const { tests, flows } = await load();
      const { test: t, source } = find(tests, test);
      const full = stepsOf(t, flows);
      if (format === 'code') return { content: [text(generatePlaywrightTest(full))] };
      const line = (a: Action, n: string): string[] => [
        `${n}. ${a.name || describeAction(a)}${a.target ? `  [${selectorLabel(a.target.selectors[0])}]` : ''}${a.disabled ? ' (disabled)' : ''}`,
        ...(a.type === 'useFlow' ? (a.steps ?? []).flatMap((x, i) => line(x, `   ${n}.${i + 1}`)) : []),
      ];
      return { content: [text([`${t.name} (${t.id}, ${source})`, ...(t.quarantine ? [`Quarantined: ${t.quarantine.reason ?? 'no reason given'}`] : []), ...full.actions.flatMap((a, i) => line(a, String(i + 1)))].join('\n'))] };
    },
  });

  if (!o.canRun) return tools;

  tool({
    name: 'run_tests', title: 'Run tests',
    description: `Runs browser tests in a headless browser and says what passed, what failed and the likely cause. Run the tests that cover your change before you say it is done. At most ${MAX_TESTS_PER_RUN} per call. A run takes seconds to minutes.`,
    input: z.strictObject({
      tests: z.array(z.string().min(1)).min(1).max(MAX_TESTS_PER_RUN).describe('Test ids or names'),
      base_url: z.string().optional().describe('Run against this address instead of the recorded site, e.g. http://localhost:3000 for your dev server'),
      browser: z.enum(BROWSER_NAMES).optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async call({ tests: names, base_url, browser }, { progress }) {
      const { tests, flows } = await load();
      const picked = [...new Set(names.map((n) => find(tests, n)))];
      if (base_url !== undefined) {
        const site = siteOf(base_url);
        if (!site) throw new ToolInputError(`base_url must be an http(s) address, got "${base_url}"`);
        if (!siteAllowed(tests)(site)) throw new ToolInputError(`${site} is not a site these tests may run against. A person can allow it with --allow-site ${site}`);
      }
      const r = await run(picked, flows, { ...(base_url ? { baseUrl: base_url } : {}), ...(browser ? { browsers: [browser as BrowserName] } : {}) }, progress);
      return summary(r, image);
    },
  });

  tool({
    name: 'get_failure', title: 'Explain a failed test',
    description: 'Details of a failed test from an earlier run_tests call: every step, the error, server and console errors seen on the page, and a screenshot of the failed step.',
    input: z.strictObject({ run: z.string().describe('Run id from run_tests, e.g. run-1'), test: z.string().min(1).describe('Test id or name') }),
    annotations: { readOnlyHint: true, openWorldHint: false },
    async call({ run: id, test }) {
      const results = runs.get(id);
      if (!results) throw new ToolInputError(`No run "${id}" in this session${runs.size ? `. Known: ${[...runs.keys()].join(', ')}` : '. Call run_tests first'}`);
      const l = test.toLowerCase();
      const hits = results.filter((r) => r.testId === test || r.testId.split('#')[0] === test || r.name.toLowerCase().includes(l));
      if (!hits.length) throw new ToolInputError(`${id} did not include "${test}"`);
      const r = hits.find((x) => x.outcome === 'failed') ?? hits[0];
      return { content: [text(details(r)), ...image(r)] };
    },
  });

  const dir = o.draftDir;
  if (dir) tool({
    name: 'draft_test', title: 'Draft a test',
    description: 'Writes a new browser test for a person to review, and runs it once. Read the app\'s code or an existing test first to get real labels and test ids. The draft is quarantined: it runs and is reported, but cannot fail the build until a person approves it. Calling it again with the same name replaces your draft; it never changes any other test.',
    input: z.strictObject({
      name: z.string().trim().min(3).max(120).describe('What the test proves, e.g. "Guest can check out with one item"'),
      steps: z.array(DraftStep).min(2).max(100),
      run: z.boolean().default(true).describe('Run it once after saving'),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async call({ name, steps, run: runIt }, { progress }) {
      const { all, tests, flows } = await load();
      const slug = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
      if (!slug) throw new ToolInputError('The name needs some letters or digits');
      const id = `draft-${slug}`;
      const file = path.join(dir, `${id}.json`);
      const old = existsSync(file) ? toTestCase(JSON.parse(readFileSync(file, 'utf8')), id) : undefined;
      if (old && old.quarantine?.reason !== DRAFT_REASON) throw new ToolInputError(`"${name}" has already been approved by a person, so it is no longer a draft. Pick another name.`);
      if (all.some((t) => t.test.id === id && t.file !== file)) throw new ToolInputError(`Another test already uses the id ${id}. Pick another name.`);
      // Only what people have approved widens what a draft may do: other drafts do not count.
      const secrets = new Set(all.filter(({ test: t }) => t.quarantine?.reason !== DRAFT_REASON).flatMap(({ test: t }) => t.actions.flatMap((a) => (a.type === 'fill' && a.secretVariable ? [a.secretVariable] : []))));
      const t = draftTest(name, steps, id, { allowed: siteAllowed(tests), secrets });
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, JSON.stringify(old ? { ...t, createdAt: old.createdAt } : t, null, 2) + '\n');
      const rel = path.relative(o.cwd, file) || file;
      const saved = `${old ? 'Replaced' : 'Saved'} draft ${id} in ${rel} (${t.actions.length} steps). A person has to review it and run "healwright quarantine remove ${rel}" before it can fail a build.`;
      if (!runIt) return { content: [text(saved)] };
      const r = summary(await run([{ test: t, source: rel, file }], flows, {}, progress), image);
      return { ...r, content: [text(saved), ...r.content] };
    },
  });

  return tools;
}

/** A folder that may not exist yet, for a team's first draft. */
export class FolderSource implements TestSource {
  private inner: FileSource;
  constructor(private dir: string, cwd: string) { this.inner = new FileSource([dir], cwd); }
  describe() { return this.inner.describe(); }
  async load() { return existsSync(this.dir) ? this.inner.load() : []; }
}

function summary(r: { id: string; results: TestRunResult[] }, image: (r: TestRunResult) => ToolContent[]): ToolResult {
  const count = (k: TestRunResult['outcome']) => r.results.filter((x) => x.outcome === k).length;
  const failed = r.results.filter((x) => x.outcome === 'failed');
  const out = [`${r.id}: ${r.results.length} test(s), ${count('passed')} passed, ${failed.length} failed${count('flaky') ? `, ${count('flaky')} flaky` : ''}`];
  for (const x of r.results) {
    out.push(`\n${x.outcome.toUpperCase()} ${x.name} (${x.testId}, ${(x.durationMs / 1000).toFixed(1)}s)`);
    if (x.healedSteps) out.push(`  ${x.healedSteps} step(s) needed a fallback locator: the page changed, so the test should be updated`);
    if (x.outcome === 'failed') out.push(...verdict(x).map((l) => `  ${l}`));
  }
  if (failed.length) out.push(`\nMore on a failure: get_failure { "run": "${r.id}", "test": "<id>" }`);
  // A failing test is a normal answer, not a tool error: the agent should read it, not retry the call.
  return { content: [text(out.join('\n')), ...(failed.length === 1 ? image(failed[0]) : [])] };
}

function verdict(x: TestRunResult): string[] {
  const t = x.triage;
  return [
    ...(x.failedStep !== undefined ? [`Failed at step ${x.failedStep + 1}: ${x.stepNames[x.failedStep] ?? ''}`] : []),
    `Error: ${clip(x.error ?? 'unknown', 1200)}`,
    ...(t ? [`Likely cause: ${CATEGORY_LABEL[t.category]} (${t.confidence} confidence). ${t.headline}`, `Next: ${t.nextStep}`] : []),
  ];
}

function details(r: TestRunResult): string {
  const ex = r.attempts.at(-1);
  const out = [`${r.outcome.toUpperCase()} ${r.name} (${r.testId})`, ...(r.outcome === 'failed' ? verdict(r) : []), ...(r.triage?.reasons.length ? ['Evidence:', ...r.triage.reasons.map((x) => `- ${x}`)] : []), 'Steps:'];
  for (const s of ex?.steps ?? []) {
    out.push(`${s.index + 1}. [${s.status}] ${r.stepNames[s.index] ?? ''}${s.healed && s.usedSelector ? ` (found with a fallback: ${selectorLabel(s.usedSelector)})` : ''}`);
    if (s.error) out.push(`   ${clip(s.error, 2000).replace(/\n/g, '\n   ')}`);
    for (const e of (s.evidence ?? []).slice(0, 8)) out.push(`   ${e.kind}: ${clip(e.message, 300)}`);
  }
  return out.join('\n');
}
