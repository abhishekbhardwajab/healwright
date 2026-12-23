import type { Frame, Locator, Page, Request } from 'playwright';
import { AiUnavailableError, type AiModel, type SnapshotElement } from '../ai/types.js';
import { incompatibility, injectionSignals, snapshotTexts } from '../ai/guard.js';
import { snapshotFrame } from '../ai/heal.js';
import { createDataContext, interpolate } from '../data/generators.js';
import { describeAction, newId, type Action, type Assertion, type ElementTarget } from '../model/actions.js';
import { assertNavigable } from '../net/navigation.js';
import type { BrowserNetworkPolicy } from '../net/browserGuard.js';
import type { PlanCase } from '../planner/types.js';
import { RecorderSession } from '../recorder/RecorderSession.js';
import { checkElement, checkPage } from '../replay/check.js';
import { buildLocator, frameRoot } from '../selectors/locator.js';
import { alreadyTrue, missingFacts, uncalledFor } from './rules.js';
import type { WriterCase, WriterMove, WriterStatus } from './types.js';

/**
 * Writes a test from an approved plan case: the model picks one move at a time
 * from a small list, the move is made in a real browser, and only moves that
 * worked are kept, with the selectors a recording would have used. The model
 * never writes selectors or code, and every rule in rules.ts is enforced here
 * whatever it answers.
 */

export interface WriteOptions {
  ai: AiModel;
  appUrl: string;
  artifactsDir: string;
  uploadsDir: string;
  network?: BrowserNetworkPolicy;
  /** Passwords and tokens by name. The model sees the names only. */
  secrets?: Record<string, string>;
  variables?: Record<string, string>;
  /** Default: 8 plus 6 for each step, at most 80. */
  maxMoves?: number;
  /** Default 10 minutes. */
  timeoutMs?: number;
  actionTimeoutMs?: number;
  /** How long a page must be still before the model sees it. Default 500 ms. */
  quietMs?: number;
  signal?: AbortSignal;
  /** Replays the finished steps once. `slow` = with a slower server. */
  replay?: (actions: Action[], slow: boolean) => Promise<{ passed: boolean; error?: string }>;
  onProgress?: (p: WriteProgress) => void;
}

export interface WriteProgress { phase: 'writing' | 'replaying'; step: number; of: number; last?: string }

export interface WriteResult {
  status: Exclude<WriterStatus, 'failed'> | 'failed';
  actions: Action[];
  /** One sentence on how it ended. */
  summary: string;
  /** What a reviewer should look at. */
  notes: string[];
  /** Per plan step: the checks written for its expected result. */
  steps: Array<{ number: number; expected: string; done: boolean; checks: string[] }>;
  moves: number;
  replays: { runs: number; passed: number };
}

/** Refused or failed moves in a row before giving up. */
const MAX_PROBLEMS = 5;
const REPLAYS: boolean[] = [false, true, false];

class Refused extends Error {}
/** Ends the writing: nothing the model answers next can help. */
class Halt extends Error {}

export function writerCase(c: PlanCase): WriterCase {
  return { title: c.title, objective: c.objective, preconditions: c.preconditions, testData: c.testData, steps: c.steps.map((s, i) => ({ number: i + 1, action: s.action, expected: s.expected })) };
}

interface Seen { page: Page; url: string; title: string; elements: SnapshotElement[]; at: Map<number, { frame: Frame; loc: Locator }> }

/** The page as the model sees it: every visible frame, one numbering. */
async function look(page: Page): Promise<Seen> {
  const elements: SnapshotElement[] = [];
  const at: Seen['at'] = new Map();
  const frames = page.frames().slice(0, 6);
  for (const [n, frame] of frames.entries()) {
    const main = frame === page.mainFrame();
    if (!main && !(await frame.frameElement().then((e) => e.isVisible()).catch(() => false))) continue;
    const token = `w${Date.now().toString(36)}f${n}`;
    const found = await snapshotFrame(frame, token).catch(() => [] as SnapshotElement[]);
    for (const e of found) {
      const index = elements.length;
      at.set(index, { frame, loc: frame.locator(`[data-rp-ai="${token}-${e.index}"]`) });
      elements.push({ ...e, index, ...(main ? {} : { context: `iframe${e.context ? ` > ${e.context}` : ''}` }) });
    }
  }
  return { page, url: page.url(), title: await page.title().catch(() => ''), elements, at };
}

const firstLine = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/\u001b\[[0-9;]*m/g, '').split('\n')[0].slice(0, 300);
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export async function writeTest(planCase: PlanCase, o: WriteOptions): Promise<WriteResult> {
  const next = o.ai.nextMove?.bind(o.ai);
  if (!next) throw new AiUnavailableError(`${o.ai.name} cannot write tests`);
  const c = writerCase(planCase);
  const home = new URL(o.appUrl).origin;
  const vars = o.variables ?? {};
  const data = createDataContext();
  const value = (s: string) => interpolate(s, vars, data);
  const timeout = o.actionTimeoutMs ?? 5000;
  const deadline = Date.now() + (o.timeoutMs ?? 10 * 60_000);
  const maxMoves = o.maxMoves ?? Math.min(80, 8 + 6 * c.steps.length);
  const notes: string[] = [];
  const note = (s: string) => { if (!notes.includes(s) && notes.length < 30) notes.push(s); };
  const result: WriteResult['steps'] = c.steps.map((s) => ({ number: s.number, expected: s.expected, done: false, checks: [] }));

  const session = new RecorderSession({ artifactsDir: o.artifactsDir, uploadsDir: o.uploadsDir, network: o.network, screencast: false, screenshots: false });
  for (const [k, v] of Object.entries(o.secrets ?? {})) session.vault.set(k, v);
  // Moves are recorded here, not from page events; the session still attaches new tabs, dialogs and downloads to them.
  session.mode = 'off';
  const stop = () => { void session.stop(); };
  o.signal?.addEventListener('abort', stop, { once: true });

  let moves = 0;
  let status: WriterStatus | undefined;
  let summary = '';
  let blocked: string | undefined;
  const done: string[] = [];
  /** Steps whose expected result is not fully checked. */
  const unproven: number[] = [];

  const loading = new Set<Request>();
  /** Waits until nothing loads and the page stops changing: the model should not judge a page that is still on its way. */
  const quiet = async (forMs: number, atMost: number) => {
    const until = Date.now() + atMost;
    let last = '';
    let since = Date.now();
    while (Date.now() < until && !o.signal?.aborted) {
      const page = session.page;
      if (!page) return;
      const now = `${page.url()}|${await page.evaluate(() => document.readyState + (document.body?.innerHTML ?? '')).catch(() => 'navigating')}`;
      if (now !== last || loading.size) { last = now; since = Date.now(); } else if (Date.now() - since >= forMs) return;
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const settle = async () => {
    const page = session.page;
    if (!page) throw new Halt('the app closed its window');
    await page.waitForLoadState('domcontentloaded', { timeout }).catch(() => {});
    await quiet(o.quietMs ?? 500, 4000);
    await session.settled();
    const url = session.page?.url() ?? '';
    if (blocked) { const to = blocked; blocked = undefined; throw new Halt(`the app went to ${to}, which is not part of ${home}`); }
    if (/^https?:/.test(url) && new URL(url).origin !== home) throw new Halt(`the app went to ${new URL(url).origin}, which is not part of ${home}`);
  };
  const base = () => ({ id: newId('step'), timestamp: Date.now(), pageAlias: session.activeAlias, metadata: { url: session.page.url() } });
  /** Records the step first, so its side effects find it, and takes it back if it did not work. */
  const act = async (a: Action, run: () => Promise<unknown>) => {
    session.addAction(a);
    try { await run(); } catch (e) {
      session.actions = session.actions.filter((x) => x !== a);
      throw new Refused(`That did not work: ${session.vault.mask(firstLine(e))}`);
    }
    // A step that leaves the app's own site is not kept: a replay must not go there either.
    try { await settle(); } catch (e) { session.actions = session.actions.filter((x) => x !== a); throw e; }
  };

  try {
    await session.start();
    session.context.on('request', (q) => { if (['document', 'xhr', 'fetch', 'script'].includes(q.resourceType())) loading.add(q); });
    for (const over of ['requestfinished', 'requestfailed'] as const) session.context.on(over as 'requestfinished', (q) => loading.delete(q));
    await session.context.route('**/*', async (route) => {
      const req = route.request();
      let top = false;
      try { top = req.isNavigationRequest() && !req.frame().parentFrame(); } catch { top = req.isNavigationRequest(); }
      if (top && /^https?:/.test(req.url()) && new URL(req.url()).origin !== home) { blocked = new URL(req.url()).origin; await route.abort('blockedbyclient').catch(() => {}); return; }
      await route.fallback().catch(() => {});
    });
    const open = async (url: string) => {
      assertNavigable(url, { network: o.network });
      await act({ ...base(), type: 'navigate', url, metadata: { url } } as Action, () => session.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 }));
    };
    try { await open(o.appUrl); } catch (e) { if (e instanceof Refused) throw new Halt(`${o.appUrl} did not open. ${e.message}`); throw e; }

    let seen = await look(session.page);
    const everSeen = new Set<string>();
    let problems = 0;
    let problem: string | undefined;

    for (const step of c.steps) {
      const mine = result[step.number - 1];
      o.onProgress?.({ phase: 'writing', step: step.number, of: c.steps.length, last: done.at(-1) });
      const before = seen;
      let acted = false;
      let warned = false;
      const checked: string[] = [];
      for (;;) {
        if (o.signal?.aborted) throw new Halt('stopped');
        if (Date.now() > deadline) throw new Halt('it ran out of time');
        if (moves >= maxMoves) throw new Halt(`it used all ${maxMoves} moves`);
        if (problems >= MAX_PROBLEMS) throw new Halt(`${MAX_PROBLEMS} moves in a row did not work. The last one: ${problem}`);
        const hostile = injectionSignals(snapshotTexts(seen.elements));
        if (hostile.length) note(`A page has text that reads like instructions to an AI ("${hostile[0]}"). Check these steps with extra care.`);
        for (const e of seen.elements) if (e.text) everSeen.add(e.text);
        const elements = JSON.parse(session.vault.mask(JSON.stringify(seen.elements))) as SnapshotElement[];
        moves++;
        const move: WriterMove = await next({
          case: c, currentStep: step.number, done: done.slice(-30), problem, secrets: Object.keys(o.secrets ?? {}), variables: vars,
          movesLeft: maxMoves - moves, page: { url: session.vault.mask(seen.url), title: seen.title }, elements,
        });
        if (o.signal?.aborted) throw new Halt('stopped');
        const reason = session.vault.mask(move.reason).slice(0, 400);
        if (move.move === 'mismatch') { status = 'mismatch'; throw new Halt(reason); }
        if (move.move === 'blocked') throw new Halt(reason);
        if (move.move === 'step_done') {
          const gaps = step.expected ? (checked.length ? missingFacts(step.expected, checked).map((f) => `"${f}"`) : ['any of it']) : [];
          if (gaps.length && !warned) { warned = true; problems++; problem = `The expected result of step ${step.number} is "${step.expected}", and no check covers ${gaps.join(', ')}. Add one, or answer mismatch if the app does something else.`; continue; }
          if (gaps.length) unproven.push(step.number);
          if (gaps.length) note(checked.length ? `Step ${step.number}: the plan mentions ${gaps.join(', ')}, and no check looks for it.` : `Step ${step.number} has no check. The plan expects: ${step.expected}`);
          mine.done = true; problem = undefined; problems = 0;
          break;
        }
        try {
          const picked = seen.at.get(move.elementIndex);
          const e = seen.elements[move.elementIndex];
          const need = () => { if (!picked || !e) throw new Refused(`There is no element ${move.elementIndex} on this page.`); return { picked, e }; };
          const target = async (forCheck = false): Promise<{ t: ElementTarget; loc: Locator; e: SnapshotElement }> => {
            const n = need();
            const t = await session.describeElement(n.picked.frame, n.picked.loc, forCheck);
            if (!t) throw new Refused('The page changed and that element is gone.');
            // Use the element the way a replay will find it, so a step that works here works there.
            const loc = buildLocator(frameRoot(seen.page, t.framePath), t.selectors[0]);
            const mark = await n.picked.loc.getAttribute('data-rp-ai').catch(() => null);
            if (!t.selectors[0]?.verified || await loc.getAttribute('data-rp-ai', { timeout: 1000 }).catch(() => null) !== mark) throw new Refused('There is no reliable way to find that element again. Pick another one.');
            return { t, loc, e: n.e };
          };
          if (/\$\{secret\./.test(move.value)) throw new Refused('Use fill_secret for passwords and tokens.');
          let line = '';
          switch (move.move) {
            case 'expect': {
              line = await addCheck(move);
              break;
            }
            case 'wait': {
              // Not recorded: a replay waits for what the next step needs anyway.
              await new Promise((r) => setTimeout(r, 1500));
              await settle();
              line = 'waited';
              break;
            }
            case 'open': {
              let url: URL;
              try { url = new URL(move.value, seen.url); } catch { throw new Refused(`"${move.value}" is not an address.`); }
              if (url.origin !== home) throw new Refused(`Only pages on ${home} may be opened.`);
              await open(url.href);
              line = `opened ${url.pathname}`;
              break;
            }
            case 'press': {
              if (!/^[\w+ -]{1,40}$/.test(move.value)) throw new Refused(`"${move.value}" is not a key.`);
              const word = move.elementIndex >= 0 ? uncalledFor(need().e, c) : undefined;
              if (word) throw new Refused(`The case says nothing about "${word}", so this control may not be used.`);
              const on = move.elementIndex >= 0 ? await target() : undefined;
              await act({ ...base(), type: 'press', key: move.value, ...(on ? { target: on.t } : {}) } as Action, () => (on ? on.loc.press(move.value, { timeout }) : session.page.keyboard.press(move.value)));
              line = `pressed ${move.value}`;
              break;
            }
            default: {
              const kind = move.move === 'fill_secret' ? 'fill' : move.move;
              const bad = incompatibility(kind, need().e);
              if (bad) throw new Refused(`${bad[0].toUpperCase()}${bad.slice(1)}.`);
              const risky = kind === 'hover' || kind === 'fill' ? undefined : uncalledFor(need().e, c);
              if (risky) { note(`The agent wanted to use a "${risky}" control the case does not mention, and was not allowed to.`); throw new Refused(`The case says nothing about "${risky}", so this control may not be used.`); }
              const { t, loc } = await target();
              const b = { ...base(), target: t };
              let a: Action;
              let run: () => Promise<unknown>;
              switch (move.move) {
                case 'fill': {
                  if (t.inputType === 'password') throw new Refused('Use fill_secret for a password field. If no secret fits, answer blocked and say which one is missing.');
                  const v = value(move.value);
                  a = { ...b, type: 'fill', value: move.value } as Action; run = () => loc.fill(v, { timeout });
                  break;
                }
                case 'fill_secret': {
                  const v = o.secrets && Object.hasOwn(o.secrets, move.value) ? o.secrets[move.value] : undefined;
                  if (v === undefined) throw new Refused(`There is no secret called "${move.value}".`);
                  if (!URL.canParse(need().picked.frame.url()) || new URL(need().picked.frame.url()).origin !== home) throw new Refused(`Secrets are only typed into pages of ${home}.`);
                  a = { ...b, type: 'fill', value: '', secretVariable: move.value } as Action; run = () => loc.fill(v, { timeout });
                  break;
                }
                case 'select': {
                  const v = value(move.value);
                  const act = { ...b, type: 'select', values: [move.value], labels: [move.value] };
                  a = act as Action;
                  run = async () => { const chosen = await loc.selectOption(v, { timeout }); if (v === move.value) act.values = chosen; };
                  break;
                }
                case 'check': a = { ...b, type: 'check' } as Action; run = () => loc.check({ timeout }); break;
                case 'uncheck': a = { ...b, type: 'uncheck' } as Action; run = () => loc.uncheck({ timeout }); break;
                case 'hover': a = { ...b, type: 'hover' } as Action; run = () => loc.hover({ timeout }); break;
                case 'dblclick': a = { ...b, type: 'dblclick' } as Action; run = () => loc.dblclick({ timeout }); break;
                default: a = { ...b, type: 'click' } as Action; run = () => loc.click({ timeout }); break;
              }
              await act(a, run);
              line = describeAction(a);
            }
          }
          if (move.move !== 'expect' && move.move !== 'wait') acted = true;
          done.push(`step ${step.number}: ${session.vault.mask(line).slice(0, 200)}`);
          o.onProgress?.({ phase: 'writing', step: step.number, of: c.steps.length, last: done.at(-1) });
          problem = undefined; problems = 0;

          async function addCheck(m: WriterMove): Promise<string> {
            const want = value(m.value).trim();
            if (m.check === 'none') throw new Refused('Say what to check in "check".');
            if (!want && ['contains_text', 'has_text', 'text_gone', 'value', 'url_contains', 'title'].includes(m.check)) throw new Refused(`"${m.check}" needs a value.`);
            const expected = m.value.trim();
            let as: Assertion;
            let t: ElementTarget | undefined;
            let loc: Locator | undefined;
            if (m.check === 'url_contains') as = { kind: 'url', expected: escapeRe(want), regex: true };
            else if (m.check === 'title') as = { kind: 'title', expected };
            else if (m.check === 'text_gone') {
              if (![...everSeen].some((s) => s.includes(want))) throw new Refused(`"${want}" was never on the page, so its absence shows nothing.`);
              as = { kind: 'hidden' };
              t = { tagName: '*', text: want, selectors: [{ strategy: 'text', value: want, score: 60, verified: false }] };
              loc = buildLocator(frameRoot(seen.page, undefined), t.selectors[0]);
            } else {
              const { e: el } = need();
              if (m.check === 'visible' && el.text) throw new Refused('That element has words. Check them with contains_text, so the test notices when they are wrong.');
              ({ t, loc } = await target(true));
              as = m.check === 'contains_text' ? { kind: 'containsText', expected } : m.check === 'has_text' ? { kind: 'hasText', expected } : m.check === 'value' ? { kind: 'value', expected } : { kind: m.check };
            }
            if (acted && !warned && alreadyTrue(m, want, e, before)) { warned = true; throw new Refused('That was already so before this step, so it does not show that the step worked. Check something the step changed.'); }
            try {
              if (!(await checkPage(seen.page, as, value, 3000))) await checkElement(loc!, as, value, 3000);
            } catch (err) { throw new Refused(`That is not true on the page now: ${session.vault.mask(firstLine(err))}. If the app is wrong, answer mismatch.`); }
            if (acted && alreadyTrue(m, want, e, before)) note(`Step ${step.number}: a check ("${want || m.check}") was already true before the step, so it may not prove much.`);
            const a = { ...base(), type: 'assert', assertion: as, ...(t ? { target: t } : {}) } as Action;
            session.addAction(a);
            const text = describeAction(a);
            checked.push(want || text);
            mine.checks.push(session.vault.mask(text));
            return text;
          }
        } catch (err) {
          if (!(err instanceof Refused)) throw err;
          problems++; problem = err.message;
        }
        seen = await look(session.page);
      }
    }
  } catch (e) {
    if (o.signal?.aborted) { status = 'stopped'; summary = 'Stopped before the test was finished.'; }
    else if (e instanceof Halt || e instanceof AiUnavailableError) {
      const at = result.find((s) => !s.done)?.number ?? 1;
      if (status === 'mismatch') summary = `Step ${at}: the app does not do what the plan expects. ${e.message}`;
      else { status = 'partial'; summary = `Stopped at step ${at} of ${c.steps.length}: ${e.message}`; }
    } else { status = 'partial'; summary = `Stopped by an error: ${session.vault.mask(firstLine(e))}`; }
  } finally {
    o.signal?.removeEventListener('abort', stop);
    await session.stop();
  }

  const actions = session.actions;
  const out = (s: WriterStatus, text: string, replays = { runs: 0, passed: 0 }): WriteResult => ({ status: s, actions, summary: text.slice(0, 600), notes, steps: result, moves, replays });
  if (status === 'stopped') return out(status, summary);
  if (actions.length < 2) return out(status === 'mismatch' ? 'mismatch' : 'failed', summary || 'No step could be recorded.');
  if (!status) {
    status = unproven.length ? 'partial' : 'ready';
    const all = c.steps.length === 1 ? 'The step was' : `All ${c.steps.length} steps were`;
    summary = unproven.length ? `${all} carried out, but what the plan expects of step ${unproven.join(', ')} is not fully checked.` : `${all} carried out and checked.`;
  }

  // The test has to stand on its own: a new browser, new data, and once with a slower server.
  let runs = 0; let passed = 0;
  for (const slow of o.replay ? REPLAYS : []) {
    if (o.signal?.aborted) return out('stopped', 'Stopped before the test was finished.', { runs, passed });
    o.onProgress?.({ phase: 'replaying', step: runs + 1, of: REPLAYS.length });
    const r = await o.replay!(actions, slow);
    runs++;
    if (r.passed) passed++;
    else note(`Replay ${runs}${slow ? ' (slower server)' : ''} failed: ${session.vault.mask(r.error ?? 'unknown reason').split('\n')[0].slice(0, 300)}`);
  }
  if (runs) summary += passed === runs ? ` It passed all ${runs} replays.` : ` It failed ${runs - passed} of ${runs} replays.`;
  if (passed < runs && status === 'ready') status = 'unstable';
  return out(status, summary, { runs, passed });
}
