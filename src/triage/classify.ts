import type { Execution, StepResult } from '../model/actions.js';
import type { StepEvidence, Triage, TriageCategory, TriageCluster } from './types.js';

/**
 * Rule-based failure triage. Looks at the deciding attempt of a run (the
 * failing step's error plus what the page and network did around it) and
 * says which kind of problem it most likely is, who usually owns it, and what
 * to do next. Deterministic and cheap, so it runs on every failure, in the
 * studio and in CI, with or without an AI model.
 *
 * The rules are ordered from strongest to weakest evidence: an unreachable
 * host or a server error explains a missing element, never the other way round.
 */

export interface TriageInput {
  /** The attempt that decided the outcome (the last one). */
  execution: Execution;
  /** passed | failed | flaky | stopped… Flaky runs are classified as flaky, with the first failure as the reason. */
  outcome?: string;
  /** Earlier attempts, used to explain flaky runs. */
  earlier?: Execution[];
  /** Human step names, by index. */
  stepNames?: string[];
}

/** How many steps before the failing one are searched for network evidence (the click that sent a failing request is often one step earlier). */
const LOOKBACK = 2;

const NET_ENV: Array<[RegExp, string]> = [
  [/ERR_NAME_NOT_RESOLVED|ENOTFOUND|getaddrinfo/i, 'Host name does not resolve (DNS)'],
  [/ERR_CONNECTION_REFUSED|ECONNREFUSED/i, 'Connection refused: the app is not running or the port is wrong'],
  [/ERR_CONNECTION_RESET|ECONNRESET|ERR_EMPTY_RESPONSE|socket hang up/i, 'Connection dropped by the server'],
  [/ERR_CONNECTION_TIMED_OUT|ERR_TIMED_OUT|ETIMEDOUT/i, 'Connection timed out'],
  [/ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED|ERR_ADDRESS_UNREACHABLE/i, 'No network from the test machine'],
  [/ERR_CERT|SSL|certificate/i, 'TLS certificate problem'],
  [/ERR_PROXY|ERR_TUNNEL/i, 'Proxy problem'],
  [/net::ERR_(?!ABORTED)[A-Z_]+/, 'The browser could not load the page'],
];

const DATA_CLASH = /\b(already (exists|taken|registered|in use|used)|duplicate|not unique|unique constraint|is taken)\b/i;

export function triageExecution(input: TriageInput): Triage | undefined {
  const { execution: ex, outcome = ex.status } = input;
  if (outcome === 'passed' || outcome === 'skipped') return undefined;
  if (outcome === 'flaky') {
    const first = [...(input.earlier ?? [])].reverse().find((e) => e.status !== 'passed');
    const inner = first ? triageExecution({ execution: first, outcome: 'failed', stepNames: input.stepNames }) : undefined;
    return {
      category: 'flaky',
      confidence: 'high',
      headline: inner ? `Flaky: passed on a retry after "${inner.headline}"` : 'Flaky: passed on a retry',
      reasons: [
        `Failed ${input.earlier?.filter((e) => e.status !== 'passed').length ?? 1} time(s), then passed with no change to the test.`,
        ...(inner ? [`First failure looked like: ${inner.headline} (${inner.category}).`, ...inner.reasons.slice(0, 2)] : []),
      ],
      nextStep: inner?.category === 'performance' || inner?.category === 'test-maintenance'
        ? 'Replace fixed waits with a wait for the element or URL, or raise the step timeout, then watch its flaky score on the dashboard.'
        : 'Check the dashboard for how often it flips; if it keeps flipping, look for a race (data loading, animations) around this step.',
      owner: 'qa',
      signature: `flaky:${inner?.signature ?? 'unknown'}`,
      step: inner?.step,
    };
  }

  const steps = ex.steps;
  const failed = steps.find((s) => s.status === 'failed' && !s.continued);
  const name = (s?: StepResult) => (s ? input.stepNames?.[s.index] ?? `step ${s.index + 1}` : 'the test');
  const at = failed ? ` at step ${failed.index + 1} (${name(failed)})` : '';
  const error = failed?.error ?? [...ex.logs].reverse().find((l) => l.level === 'error')?.message ?? '';
  const firstLine = error.split('\n')[0];
  const window = failed ? steps.filter((s) => s.index <= failed.index && s.index >= failed.index - LOOKBACK && s.status !== 'skipped') : steps;
  const evidence = window.flatMap((s) => s.evidence ?? []);
  const make = (category: TriageCategory, confidence: Triage['confidence'], headline: string, reasons: string[], nextStep: string, owner: Triage['owner'], signature: string): Triage =>
    ({ category, confidence, headline, reasons: reasons.filter(Boolean), nextStep, owner, signature: `${category}:${signature}`, ...(failed ? { step: failed.index } : {}) });

  // 0. Every step passed but the accessibility gate failed: a real defect in the app's markup.
  if (!failed && ex.accessibility?.failed) {
    const a = ex.accessibility;
    const worst = a.violations.slice(0, 3);
    return make('product-bug', 'high', `Accessibility (${a.standardLabel}): ${worst[0]?.help ?? 'violations'}${a.violations.length > 1 ? ` and ${a.violations.length - 1} more rule(s)` : ''}`,
      worst.map((v) => `${v.impact}: ${v.help} (${v.nodeCount} element(s)${v.wcag.length ? `, WCAG ${v.wcag.join(', ')}` : ''})`),
      'Fix the markup listed in the accessibility results (each rule shows who it blocks and how to fix it), or add the rule to the ignore list if the team accepts it.', 'developers',
      `a11y:${a.violations.filter((v) => v.impact === a.violations[0]?.impact).map((v) => v.id).sort().join(',')}`);
  }

  // 1. No failing step: the run itself broke (browser launch, test timeout, stop).
  if (!failed) {
    if (ex.status === 'stopped' || /timed out|timeout/i.test(error)) {
      return make('performance', 'medium', 'Test timeout reached before the test finished', [firstLine || 'The run was stopped before every step ran.'],
        'Look at the slowest steps on the dashboard; raise --test-timeout only if the app is meant to be this slow.', 'qa', 'test-timeout');
    }
    const net = NET_ENV.find(([re]) => re.test(error));
    return make('environment', net ? 'high' : 'low', net ? net[1] : 'The run could not start', [firstLine], 'Check the test machine and the app under test are up, then re-run.', 'devops', net ? norm(net[1]) : norm(firstLine));
  }

  // 2. Missing configuration: nothing to do with the app.
  if (/Secret \S+ is not available/.test(error)) {
    const secret = /Secret (\S+)/.exec(error)?.[1] ?? '';
    return make('environment', 'high', `Secret ${secret} is not set${at}`, [firstLine], `Set the ${secret} environment variable (a CI secret) for this job.`, 'devops', `secret:${secret}`);
  }
  if (/No server-side file stored|outside the studio's uploads folder/.test(error)) {
    return make('environment', 'high', `Upload file missing${at}`, [firstLine], 'Re-attach the file in the step editor, or put it on the machine that runs the tests.', 'qa', 'upload-file');
  }

  // 3. The app could not be reached at all.
  const netErr = NET_ENV.find(([re]) => re.test(error)) ?? NET_ENV.find(([re]) => evidence.some((e) => e.kind === 'network' && e.resourceType === 'document' && re.test(e.errorText ?? '')));
  if (netErr) {
    const host = evidence.find((e) => e.kind === 'network' && e.url)?.url ?? /https?:\/\/[^\s/]+/.exec(error)?.[0] ?? '';
    return make('environment', 'high', `${netErr[1]}${host ? ` (${hostOf(host)})` : ''}`, [firstLine, ...describe(evidence.filter((e) => e.kind === 'network'))],
      'Check the environment is up and the base URL is right; this is not a test or product failure.', 'devops', `${norm(netErr[1])}:${hostOf(host)}`);
  }

  // 4. What the server said, strongest first.
  const http = evidence.filter((e) => e.kind === 'http' && e.status !== undefined);
  const docGateway = http.find((e) => e.resourceType === 'document' && [502, 503, 504].includes(e.status!));
  if (docGateway) {
    return make('environment', 'high', `${statusText(docGateway.status!)} on ${req(docGateway)}`, [`The page itself answered ${docGateway.status}${at}.`, firstLine],
      'The environment is down or restarting; check its health and deploy status, then re-run.', 'devops', `http${docGateway.status}:${req(docGateway, true)}`);
  }
  const server = http.find((e) => e.status! >= 500 && ![502, 503, 504].includes(e.status!)) ?? http.find((e) => e.status! >= 500);
  if (server) {
    const gateway = [502, 503, 504].includes(server.status!);
    return make(gateway ? 'environment' : 'product-bug', gateway ? 'medium' : 'high', `${statusText(server.status!)} on ${req(server)}`,
      [`The ${server.resourceType === 'document' ? 'page' : 'app'} answered ${server.status} ${req(server)}${at}.`, firstLine, ...describe(evidence.filter((e) => e !== server)).slice(0, 3)],
      gateway ? 'A backend service is down or overloaded; check it, then re-run.' : 'Report it to the developers with this request and the screenshot: the server failed, not the test.',
      gateway ? 'devops' : 'developers', `http${server.status}:${req(server, true)}`);
  }
  const conflict = http.find((e) => e.status === 409) ?? (DATA_CLASH.test(error) ? undefined : http.find((e) => e.status === 422));
  if (conflict || DATA_CLASH.test(error)) {
    const why = conflict ? `${conflict.status} on ${req(conflict)}` : 'the page says the data already exists';
    return make('test-data', conflict?.status === 422 ? 'medium' : 'high', `Test data clash: ${why}`, [conflict ? `The app rejected the test's data with ${conflict.status} ${req(conflict)}${at}.` : '', firstLine],
      'Use generated, unique values (for example ${fake.email} or ${unique}) or reset the data before the run.', 'qa', conflict ? `http${conflict.status}:${req(conflict, true)}` : 'data-clash');
  }
  const auth = http.find((e) => e.status === 401 || e.status === 403);
  if (auth) {
    return make('environment', 'medium', `Not signed in or not allowed: ${auth.status} on ${req(auth)}`, [`The app refused the request with ${auth.status}${at}.`, firstLine],
      'Check the test account and its password secret are still valid on this environment, and that its role has not changed.', 'qa', `http${auth.status}:${req(auth, true)}`);
  }

  // 5. The page broke in the browser.
  const pageErr = evidence.find((e) => e.kind === 'pageerror');
  const kind = errorKind(error);
  if (pageErr) {
    return make('product-bug', 'medium', `JavaScript error on the page: ${clip(pageErr.message, 90)}`, [`Uncaught error${at}: ${pageErr.message}`, firstLine],
      'Report it to the developers with the console error and screenshot; the page threw before the test could continue.', 'developers', `js:${norm(pageErr.message)}`);
  }

  // 5b. A visual snapshot step: the screen looks different from the approved baseline.
  const vis = failed.visual;
  if (vis && (vis.status === 'changed' || vis.status === 'missing')) {
    if (vis.status === 'missing') {
      return make('test-maintenance', 'high', `No approved baseline${at}`, [firstLine, `Browser: ${vis.browser}.`],
        'Run once in the studio (or with --update-snapshots) and approve the screenshot as the baseline.', 'qa', `visual-missing:${norm(name(failed))}`);
    }
    const ai = vis.ai ? `The AI reviewer says ${vis.ai.verdict === 'noise' ? 'probably noise' : 'a real change'} (${Math.round(vis.ai.confidence * 100)}%): ${vis.ai.reasoning}` : '';
    return make('assertion', vis.ai?.verdict === 'change' ? 'high' : 'medium', `Screen looks different${at}`, [firstLine, ai, ...extrasOf(evidence)].filter(Boolean),
      'Compare the baseline, this run and the difference: approve it as the new baseline if the change is intended, otherwise report a bug.', 'qa', `visual:${norm(name(failed))}`);
  }

  // 6. The test's own failure, read from the error.
  const notFound = http.find((e) => e.status === 404 && (e.resourceType === 'xhr' || e.resourceType === 'fetch' || e.resourceType === 'document'));
  const extras = describe(evidence).slice(0, 3);
  switch (kind) {
    case 'locator': {
      const target = /Element not found: (.+?)\. Tried/.exec(error)?.[1] ?? name(failed);
      const aiTried = failed.logs?.some((l) => /AI heal|AI healing/i.test(l));
      return make('test-maintenance', notFound ? 'low' : 'medium', `Element not found: ${target}${at}`,
        [notFound ? `${req(notFound)} answered 404 just before; the page may not have loaded its data.` : 'No recorded locator matched and the app showed no server errors: the page most likely changed.',
          aiTried ? 'AI healing was tried and could not find a safe match.' : 'AI healing was off or not configured.', ...extras],
        'Open the failure screenshot: if the element moved or was renamed, re-pick it in the step editor (or accept an AI fix); if it is missing, report a bug.', 'qa', `locator:${norm(target)}`);
    }
    case 'assertion': {
      const exp = /Expected(?: string| pattern| substring)?: (.+)/.exec(error)?.[1];
      const got = /Received(?: string)?: (.+)/.exec(error)?.[1];
      return make('assertion', 'medium', `Check failed${at}${exp ? `: expected ${clip(exp, 60)}${got ? `, got ${clip(got, 60)}` : ''}` : ''}`,
        [firstLine, ...extras],
        'If the new behaviour is intended, update the expected value in the step; otherwise report it as a bug with the screenshot.', 'qa', `assert:${norm(name(failed))}`);
    }
    case 'timeout':
      return make('performance', 'medium', `Timed out${at}`, [firstLine, failed.durationMs ? `The step ran for ${(failed.durationMs / 1000).toFixed(1)}s.` : '', ...extras],
        'Check whether the app is slower than usual (dashboard: slowest steps); wait for a specific element or URL instead of a fixed time.', 'qa', `timeout:${norm(name(failed))}`);
  }
  if (notFound) {
    return make('product-bug', 'low', `404 on ${req(notFound)}${at}`, [firstLine, ...extras], 'Check the right build is deployed: the app asked for something that does not exist.', 'developers', `http404:${req(notFound, true)}`);
  }
  return make('unknown', 'low', `Failed${at}: ${clip(firstLine, 100)}`, [firstLine, ...extras], 'Open the screenshot and the step log to see what happened.', 'unknown', `error:${norm(firstLine)}`);
}

/** Groups failing and flaky tests that share a root cause, biggest group first. */
export function clusterFailures(items: Array<{ testId: string; name: string; outcome: string; triage?: Triage }>): TriageCluster[] {
  const by = new Map<string, TriageCluster>();
  for (const t of items) {
    if (!t.triage) continue;
    const c = by.get(t.triage.signature) ?? { signature: t.triage.signature, category: t.triage.category, headline: t.triage.headline, nextStep: t.triage.nextStep, owner: t.triage.owner, tests: [] };
    c.tests.push({ testId: t.testId, name: t.name, outcome: t.outcome });
    by.set(t.triage.signature, c);
  }
  for (const c of by.values()) if (c.tests.length > 1) c.headline = c.headline.replace(/ at step \d+ \([^)]*\)/, '');
  return [...by.values()].sort((a, b) => b.tests.length - a.tests.length || a.signature.localeCompare(b.signature));
}

function errorKind(error: string): 'locator' | 'assertion' | 'timeout' | 'other' {
  if (/Element not found|No recorded locator matches/.test(error)) return 'locator';
  if (/expect\(|Expected|toHave|toBe|toContain/.test(error)) return 'assertion';
  if (/Timeout \d+ms exceeded|timed out/i.test(error)) return 'timeout';
  return 'other';
}

const extrasOf = (ev: StepEvidence[]) => describe(ev).slice(0, 3);

function describe(ev: StepEvidence[]): string[] {
  return ev.slice(0, 4).map((e) => e.message);
}

function req(e: StepEvidence, normalized = false): string {
  const u = e.url ?? '';
  let p = u;
  try { p = new URL(u).pathname; } catch { /* keep */ }
  if (normalized) p = p.replace(/\/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, '/:id').replace(/\/\d+(?=\/|$)/g, '/:id').replace(/\/[0-9a-f]{16,}(?=\/|$)/gi, '/:id');
  return `${e.method ?? 'GET'} ${p || '?'}`;
}

function hostOf(u: string): string {
  try { return new URL(u).host; } catch { return u; }
}

function statusText(s: number): string {
  return ({ 500: 'Server error 500', 502: 'Bad gateway 502', 503: 'Service unavailable 503', 504: 'Gateway timeout 504' } as Record<number, string>)[s] ?? `HTTP ${s}`;
}

/** Signature-friendly: lower case, numbers and quotes stripped, short. */
function norm(s: string): string {
  return s.toLowerCase().replace(/https?:\/\/\S+/g, 'url').replace(/\d+/g, '#').replace(/["'`]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
}

function clip(s: string, n: number) {
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}
