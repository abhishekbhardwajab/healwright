import { describeAction, type Action, type Assertion, type Execution, type TestCase } from '../model/actions.js';
import type { RunRecord } from '../insights/types.js';
import type { CiMetadata } from '../ci/types.js';

/**
 * A bug report written from a failed run: what a developer needs to reproduce
 * and fix it, in the shape QA teams file by hand (title, environment, steps to
 * reproduce, expected vs actual, evidence, history). Pure: no I/O.
 */
export interface BugReport {
  title: string;
  testId: string;
  testName: string;
  /** One-line summary for lists and notifications. */
  summary: string;
  environment: Array<{ label: string; value: string }>;
  steps: string[];
  /** 1-based number of the failing step in `steps`. */
  failedStep?: number;
  expected: string;
  actual: string;
  /** Raw error (first lines) for the developer. */
  error?: string;
  evidence: {
    /** Path under /artifacts (studio) or relative to the report folder (CI). */
    screenshot?: string;
    consoleErrors: string[];
    pageErrors: string[];
    failedRequests: string[];
    /** Errors the app's servers logged during the run (src/logs), failing step first. */
    serverLogs?: string[];
  };
  history: string[];
  /** Run this was written from. */
  runId: string;
  source: 'studio' | 'ci';
  createdAt: number;
}

export interface BugInput {
  test: Pick<TestCase, 'id' | 'name' | 'actions' | 'viewport'>;
  /** Studio run, or a CI attempt (has logs and screenshots). */
  execution?: Execution;
  /** History record (CI uploads have only this). */
  run?: RunRecord;
  workspaceName?: string;
  ci?: CiMetadata;
  /** Earlier runs of the test, newest first, for "last passed". */
  history?: RunRecord[];
  /** Link back to the run in the studio, if known. */
  link?: string;
  /** Step names when the test's actions are not at hand (CI results). */
  stepNames?: string[];
  now?: number;
}

const MAX_EVIDENCE = 8;
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const when = (ts: number) => new Date(ts).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
// eslint-disable-next-line no-control-regex
const clean = (s: string) => s.replace(/\u001b\[[0-9;]*m/g, '').trim();

/** "The heading should contain “Welcome”" for an assertion step. */
export function expectation(as: Assertion, target?: string): string {
  const what = target ? `${target}` : 'The page';
  const not = as.negate ? ' not' : '';
  const v = as.expected !== undefined ? `“${as.expected}”` : '';
  switch (as.kind) {
    case 'url': return `The address should${not} ${as.regex ? 'match' : 'be'} ${v}`;
    case 'title': return `The page title should${not} ${as.regex ? 'match' : 'be'} ${v}`;
    case 'visible': return `${what} should${not} be visible`;
    case 'hidden': return `${what} should${not} be hidden`;
    case 'enabled': return `${what} should${not} be enabled`;
    case 'disabled': return `${what} should${not} be disabled`;
    case 'checked': return `${what} should${not} be checked`;
    case 'containsText': return `${what} should${not} contain ${v}`;
    case 'hasText': return `${what} should${not} read ${v}`;
    case 'value': return `${what} should${not} have the value ${v}`;
    case 'attribute': return `${what} should${not} have ${as.attribute ?? 'the attribute'} = ${v}`;
    case 'count': return `There should${not} be ${as.expected ?? 0} of ${what}`;
  }
}

/** Plain-English "actual" from a Playwright / healwright error. */
export function actualFrom(error: string | undefined, a?: Action): string {
  if (!error) return 'The step did not complete.';
  const e = clean(error);
  const received = /Received(?: string| value)?:\s*(.+)/.exec(e)?.[1]?.trim();
  if (/^Element not found|No recorded locator matches/.test(e)) return `The ${a?.target ? describeTargetShort(a) : 'element'} could not be found on the page.`;
  if (/Secret \w+ is not available/.test(e)) return clip(e.split('\n')[0], 300);
  if (received !== undefined) return `It was ${received}${/Timeout|timed out/i.test(e) ? ' (waited for the step timeout)' : ''}.`;
  if (/element is not (visible|enabled|stable)|intercepts pointer events/i.test(e)) return `The element was on the page but could not be used: ${clip(e.split('\n')[0], 200)}`;
  if (/net::ERR_|NS_ERROR|ECONNREFUSED/.test(e)) return `The page did not load: ${clip(e.split('\n')[0], 200)}`;
  if (/Timeout \d+ms exceeded|timed out/i.test(e)) return `Nothing happened within the step timeout: ${clip(e.split('\n')[0], 200)}`;
  return clip(e.split('\n')[0], 300);
}

function describeTargetShort(a: Action): string {
  const t = a.target!;
  const name = t.accessibleName || t.text || t.attributes?.placeholder || '';
  return `${t.role || t.tagName.toLowerCase()}${name ? ` “${clip(name, 40)}”` : ''}`;
}

/** Evidence from a run log: browser console errors, uncaught page errors, failed requests. */
function evidenceFrom(e?: Execution): Omit<BugReport['evidence'], 'screenshot'> {
  const out = { consoleErrors: [] as string[], pageErrors: [] as string[], failedRequests: [] as string[] };
  for (const l of e?.logs ?? []) {
    const m = l.message;
    if (/\[\w+ console\.error\]/.test(m)) out.consoleErrors.push(m.replace(/^\[\w+ console\.error\]\s*/, ''));
    else if (/\[\w+ page error\]/.test(m)) out.pageErrors.push(m.replace(/^\[\w+ page error\]\s*/, ''));
    else if (/\[\w+ request failed\]/.test(m)) out.failedRequests.push(m.replace(/^\[\w+ request failed\]\s*/, ''));
  }
  const dedupe = (xs: string[]) => [...new Set(xs.map((x) => clip(x, 300)))].slice(0, MAX_EVIDENCE);
  return { consoleErrors: dedupe(out.consoleErrors), pageErrors: dedupe(out.pageErrors), failedRequests: dedupe(out.failedRequests) };
}

export function buildBugReport(input: BugInput): BugReport {
  const { test, execution: e, run } = input;
  const now = input.now ?? Date.now();
  const stepStates = e?.steps ?? run?.steps ?? [];
  const failedIdx = e ? e.steps.find((s) => s.status === 'failed')?.index : run?.failedStep ?? run?.steps.find((s) => s.status === 'failed')?.index;
  const byId = new Map(test.actions.map((a) => [a.id, a]));
  const actionAt = (i: number): Action | undefined => byId.get(stepStates[i]?.actionId ?? '') ?? test.actions[i];
  const nameAt = (i: number) => {
    const a = actionAt(i);
    return a ? (a.name || describeAction(a)) : run?.steps[i]?.name ?? input.stepNames?.[i] ?? `Step ${i + 1}`;
  };
  // Steps to reproduce: everything up to the failing step that ran (skipped/disabled steps left out).
  const last = failedIdx ?? stepStates.length - 1;
  const steps: string[] = [];
  let failedStep: number | undefined;
  for (let i = 0; i <= last && i < Math.max(stepStates.length, test.actions.length); i++) {
    const st = stepStates[i]?.status;
    if (st === 'skipped' || actionAt(i)?.disabled) continue;
    steps.push(nameAt(i));
    if (i === failedIdx) failedStep = steps.length;
  }
  const fa = failedIdx !== undefined ? actionAt(failedIdx) : undefined;
  const rawError = failedIdx !== undefined ? (e?.steps[failedIdx]?.error ?? run?.steps[failedIdx]?.error ?? run?.error) : (run?.error ?? e?.logs.filter((l) => l.level === 'error').pop()?.message);
  const expected = fa?.type === 'assert' ? expectation(fa.assertion, fa.target ? describeTargetShort(fa) : undefined)
    : fa ? `“${nameAt(failedIdx!)}” works and the test carries on.` : 'Every step passes.';
  const actual = actualFrom(rawError, fa);
  const shortWhat = fa ? clip(nameAt(failedIdx!), 70) : 'the run';
  const title = clip(`${test.name}: ${fa?.type === 'assert' ? clip(expected.replace(/ should/, ' does not'), 90) : `${shortWhat} fails`}`, 160);

  const env: BugReport['environment'] = [];
  const ex = e as (Execution & { browser?: string; browserVersion?: string; environment?: { name: string; baseUrl?: string }; device?: { name: string } }) | undefined;
  const pageUrl = fa?.metadata.url || (failedIdx !== undefined ? test.actions.slice(0, failedIdx + 1).reverse().find((a) => a.type === 'navigate')?.metadata.url : undefined);
  if (pageUrl) env.push({ label: 'Page', value: pageUrl });
  if (ex?.environment) env.push({ label: 'Environment', value: `${ex.environment.name}${ex.environment.baseUrl ? ` (${ex.environment.baseUrl})` : ''}` });
  env.push({ label: 'Browser', value: `${ex?.browser ?? (run as { browser?: string } | undefined)?.browser ?? 'chromium'}${ex?.browserVersion ? ` ${ex.browserVersion}` : ''}${ex?.device ? ` emulating ${ex.device.name}` : ''}` });
  env.push({ label: 'Window', value: `${test.viewport.width}×${test.viewport.height}` });
  // Generated data and data rows: the seed lets a developer replay the exact values (--seed in CI, "Re-run with the same data" in the studio).
  if (e?.data) env.push({ label: 'Test data', value: `${e.data.rowLabel ? `row ${e.data.rowLabel}, ` : ''}seed ${e.data.seed}` });
  const ci = input.ci ?? run?.ci;
  if (ci && ci.provider !== 'local') {
    env.push({ label: 'CI', value: [ci.provider, ci.branch && `branch ${ci.branch}`, ci.commit && `commit ${ci.commit.slice(0, 10)}`, ci.pullRequest && `PR ${ci.pullRequest}`].filter(Boolean).join(', ') });
    if (ci.runUrl) env.push({ label: 'CI run', value: ci.runUrl });
  }
  const startedAt = e?.startedAt ?? run?.startedAt ?? now;
  env.push({ label: 'When', value: when(startedAt) });
  if (input.workspaceName) env.push({ label: 'Workspace', value: input.workspaceName });
  if (input.link) env.push({ label: 'Run in healwright', value: input.link });

  const history: string[] = [];
  const earlier = (input.history ?? []).filter((r) => r.startedAt < startedAt);
  const lastPass = earlier.find((r) => r.outcome === 'passed' || r.outcome === 'flaky');
  if (lastPass) history.push(`Last passed ${when(lastPass.startedAt)} (${lastPass.source}${lastPass.ci?.commit ? `, commit ${lastPass.ci.commit.slice(0, 10)}` : ''}${(lastPass as { environment?: string }).environment ? `, ${(lastPass as { environment?: string }).environment}` : ''}).`);
  else if (earlier.length) history.push('Has not passed in the recorded history.');
  else history.push('First recorded run of this test.');
  const recent = earlier.slice(0, 9);
  if (recent.length) {
    const fails = recent.filter((r) => r.outcome === 'failed').length + 1;
    const sameStep = recent.filter((r) => r.outcome === 'failed' && r.failedStep === failedIdx).length;
    history.push(`Failed ${fails} of the last ${recent.length + 1} runs${sameStep ? `, ${sameStep + 1} times at this same step` : ''}.`);
    if (recent.some((r) => r.outcome === 'flaky')) history.push('Has also passed on a retry recently: it may be flaky, check before filing.');
  }
  const healed = stepStates.filter((s) => s.healed).length;
  if (healed) history.push(`${healed} step(s) only passed because a fallback or AI locator was used: the page may have changed.`);

  const screenshot = failedIdx !== undefined ? e?.steps[failedIdx]?.screenshot : undefined;
  const serverLogs = serverLogLines(e, run, failedIdx);
  const known = (e?.serverLogs?.findings ?? run?.logs?.errors ?? []).find((f) => f.status === 'linked' && f.issueKey && f.step === failedIdx);
  if (known) history.unshift(`The server error at the failing step is already tracked as ${known.issueKey}: check it before filing a new bug.`);
  return {
    title, testId: test.id, testName: test.name,
    summary: clip(`${test.name} fails at step ${failedStep ?? '?'}: ${actual}`, 240),
    environment: env, steps, failedStep, expected, actual,
    error: rawError ? clip(clean(rawError).split('\n').slice(0, 12).join('\n'), 2000) : undefined,
    evidence: { ...(screenshot ? { screenshot } : {}), ...evidenceFrom(e), ...(serverLogs.length ? { serverLogs } : {}) },
    history, runId: e?.id ?? run?.id ?? '', source: run?.source ?? 'studio', createdAt: now,
  };
}

/** One line per server log error: failing step first, then by time. Ignored errors are not in the run at all. */
function serverLogLines(e: Execution | undefined, run: RunRecord | undefined, failedIdx: number | undefined): string[] {
  const rows: Array<{ step?: number; level: string; service?: string; message: string; count: number; status: string; issueKey?: string; ts?: number; traceId?: string }> =
    e?.serverLogs?.findings ?? run?.logs?.errors ?? [];
  const tag = (s: string, k?: string) => (s === 'linked' ? ` [known: ${k}]` : s === 'passed' ? ' [expected]' : '');
  return [...rows].sort((a, b) => Number(b.step === failedIdx) - Number(a.step === failedIdx) || (a.ts ?? 0) - (b.ts ?? 0)).slice(0, 10).map((f) =>
    `${f.ts ? new Date(f.ts).toISOString().slice(11, 23) + ' ' : ''}${f.level.toUpperCase()}${f.step !== undefined ? ` (step ${f.step + 1})` : ''} ${f.service ? `${f.service}: ` : ''}${clip(f.message.split('\n')[0], 300)}${f.count > 1 ? ` ×${f.count}` : ''}${f.traceId ? ` trace=${f.traceId}` : ''}${tag(f.status, f.issueKey)}`);
}

const mdEsc = (s: string) => s.replace(/([\\`*_[\]<>|])/g, '\\$1');

/** GitHub / GitLab / Azure DevOps flavoured Markdown. `shotUrl` turns the screenshot path into a link. */
export function bugToMarkdown(b: BugReport, shotUrl?: (p: string) => string): string {
  const L: string[] = [`## ${mdEsc(b.title)}`, ''];
  L.push('**Environment**', '', '| | |', '|---|---|', ...b.environment.map((e) => `| ${e.label} | ${mdEsc(e.value)} |`), '');
  L.push('**Steps to reproduce**', '');
  b.steps.forEach((s, i) => L.push(`${i + 1}. ${mdEsc(s)}${b.failedStep === i + 1 ? ' ⟵ **fails here**' : ''}`));
  L.push('', `**Expected:** ${mdEsc(b.expected)}`, '', `**Actual:** ${mdEsc(b.actual)}`, '');
  if (b.evidence.screenshot) L.push(`**Screenshot:** ${shotUrl ? `![failure](${shotUrl(b.evidence.screenshot)})` : `\`${b.evidence.screenshot}\``}`, '');
  const ev = (label: string, xs: string[]) => { if (xs.length) L.push(`**${label}**`, '', '```', ...xs, '```', ''); };
  ev('Browser console errors', b.evidence.consoleErrors);
  ev('Uncaught page errors', b.evidence.pageErrors);
  ev('Failed network requests', b.evidence.failedRequests);
  ev('Server logs', b.evidence.serverLogs ?? []);
  if (b.error) L.push('<details><summary>Error from the test run</summary>', '', '```', b.error.replace(/```/g, "'''"), '```', '</details>', '');
  if (b.history.length) L.push('**History**', '', ...b.history.map((h) => `- ${mdEsc(h)}`), '');
  L.push(`_Written by healwright from run ${b.runId}._`);
  return L.join('\n') + '\n';
}

/** Jira wiki markup (REST API v2), with user text escaped. */
export function bugToJira(b: BugReport, shotUrl?: (p: string) => string): string {
  const w = (s: string) => s.replace(/([{}[\]|*_^~+\-#!\\])/g, '\\$1');
  const nf = (s: string) => s.replace(/\{noformat\}/gi, '{ noformat }');
  const L: string[] = ['*Environment*', ...b.environment.map((e) => `||${w(e.label)}|${/^https?:\/\//.test(e.value) ? `[${w(e.value)}|${e.value}]` : w(e.value)}|`), ''];
  L.push('*Steps to reproduce*', ...b.steps.map((s, i) => `# ${w(s)}${b.failedStep === i + 1 ? ' *(fails here)*' : ''}`), '');
  L.push(`*Expected:* ${w(b.expected)}`, '', `*Actual:* ${w(b.actual)}`, '');
  if (b.evidence.screenshot && shotUrl) L.push(`*Screenshot:* [${w(b.evidence.screenshot)}|${shotUrl(b.evidence.screenshot)}]`, '');
  const ev = (label: string, xs: string[]) => { if (xs.length) L.push(`*${label}*`, '{noformat}', ...xs.map(nf), '{noformat}', ''); };
  ev('Browser console errors', b.evidence.consoleErrors);
  ev('Uncaught page errors', b.evidence.pageErrors);
  ev('Failed network requests', b.evidence.failedRequests);
  ev('Server logs', b.evidence.serverLogs ?? []);
  if (b.error) L.push('*Error*', '{noformat}', nf(b.error), '{noformat}', '');
  if (b.history.length) L.push('*History*', ...b.history.map((h) => `* ${w(h)}`), '');
  L.push(`_Written by healwright from run ${w(b.runId)}._`);
  return L.join('\n');
}
