import { newId } from '../model/actions.js';
import type { Store } from '../store/Store.js';
import { seal, unseal, type KeyProvider, type Sealed } from '../store/crypto.js';
import type { HttpClient } from '../integrations/http.js';
import type { Fetcher } from './connectors.js';
import { runSuite, runPassed, summarize, type Judge } from './runner.js';
import { AGENT_LIMITS, AgentConfigError, type AgentRun, type AgentSuite, type AgentTarget } from './types.js';

/**
 * Runs agent test suites for the studio: one run per request, a few at once,
 * progress saved as each conversation finishes so the page can show it live.
 */

export interface AgentServiceOptions {
  store: Store;
  keys: KeyProvider;
  tenant: string;
  /** Outbound HTTP with the studio's policy (no private addresses unless allow-listed). */
  http: HttpClient;
  /** The judge for a workspace's AI-scored checks, when there is one. */
  judgeFor?: (workspaceId: string) => { judge: Judge; name: string } | undefined;
  /** Called when a run finishes (alerts, readiness). */
  onFinished?: (run: AgentRun) => void;
  maxRunning?: number;
  /** Direct Line poll interval (tests make it faster). */
  pollMs?: number;
}

export function sealTargetSecret(keys: KeyProvider, tenant: string, t: Pick<AgentTarget, 'id' | 'workspaceId'>, secret: string): Sealed {
  return seal(JSON.stringify({ v: 1, targetId: t.id, workspaceId: t.workspaceId, secret }), keys, tenant);
}

export function openTargetSecret(keys: KeyProvider, tenant: string, t: Pick<AgentTarget, 'id' | 'workspaceId' | 'secrets'>): string | undefined {
  if (!t.secrets) return undefined;
  const o = JSON.parse(unseal(t.secrets, keys, tenant)) as { targetId: string; workspaceId: string; secret: string };
  // Bound to the target: a sealed blob copied onto another target (or workspace) does not open.
  if (o.targetId !== t.id || o.workspaceId !== t.workspaceId) throw new AgentConfigError('The agent\'s secret does not belong to it; enter it again');
  return o.secret;
}

/** The studio's HttpClient as a connector Fetcher: same SSRF rules as alerts, bigger replies. */
export function fetcherFrom(http: HttpClient): Fetcher {
  return async (url, init) => {
    const r = await http.request(url, { method: init.method, headers: init.headers, body: init.body, maxBytes: 2 * 1024 * 1024 });
    return { status: r.status, text: r.text };
  };
}

export class AgentTestService {
  private running = new Map<string, AbortController>();
  private queue: Array<() => void> = [];
  private active = 0;
  private closed = false;

  constructor(private o: AgentServiceOptions) {
    // Runs cut short by a restart are marked as such instead of "running" forever.
    for (const s of o.store.listAgentSuites()) for (const r of o.store.listAgentRuns({ workspaceId: s.workspaceId, suiteId: s.id, limit: 5 })) {
      if (r.status === 'running') o.store.saveAgentRun({ ...r, status: 'error', error: 'The studio restarted during this run', finishedAt: Date.now() });
    }
  }

  get maxRunning() { return this.o.maxRunning ?? AGENT_LIMITS.runningPerStudio; }

  /** Starts a run and returns it at once (status "running"). */
  start(suite: AgentSuite, target: AgentTarget, by: string, opts: { trigger?: AgentRun['trigger']; only?: string[]; release?: string; build?: string } = {}): AgentRun {
    if (this.closed) throw new AgentConfigError('The studio is shutting down');
    if (target.workspaceId !== suite.workspaceId) throw new AgentConfigError('The agent belongs to another workspace');
    const run: AgentRun = {
      id: newId('arun'), workspaceId: suite.workspaceId, suiteId: suite.id, suiteName: suite.name, targetId: target.id, targetName: target.name, targetKind: target.kind,
      status: 'running', trigger: opts.trigger ?? 'studio', by, startedAt: Date.now(), release: opts.release, build: opts.build, cases: [],
      summary: summarize([], suite),
    };
    this.o.store.saveAgentRun(run);
    const ctrl = new AbortController();
    this.running.set(run.id, ctrl);
    const go = () => { this.active++; void this.execute(run, suite, target, ctrl, opts.only).finally(() => { this.active--; this.running.delete(run.id); this.queue.shift()?.(); }); };
    if (this.active < this.maxRunning) go(); else this.queue.push(go);
    return run;
  }

  cancel(runId: string): boolean {
    const c = this.running.get(runId);
    if (!c) return false;
    c.abort();
    return true;
  }

  private async execute(run: AgentRun, suite: AgentSuite, target: AgentTarget, ctrl: AbortController, only?: string[]) {
    try {
      const secret = openTargetSecret(this.o.keys, this.o.tenant, target);
      const j = this.o.judgeFor?.(suite.workspaceId);
      const res = await runSuite(suite, {
        target, secret, fetcher: fetcherFrom(this.o.http), judge: j?.judge, judgeName: j?.name, only, signal: ctrl.signal, pollMs: this.o.pollMs,
        // Progress: finished cases show up while the rest still run.
        onCase: (c) => { run.cases = [...run.cases, c]; run.summary = summarize(run.cases, suite, j?.name); this.o.store.saveAgentRun(run); },
      });
      Object.assign(run, { cases: res.cases, summary: res.summary, finishedAt: Date.now() });
      run.status = ctrl.signal.aborted ? 'cancelled' : res.cases.length && res.cases.every((c) => c.outcome === 'error') ? 'error' : runPassed(res.summary) ? 'passed' : 'failed';
      if (run.status === 'error') run.error = res.cases[0]?.attempts[0]?.error;
    } catch (e) {
      Object.assign(run, { status: 'error', error: (e as Error).message.slice(0, 1000), finishedAt: Date.now() });
    }
    this.o.store.saveAgentRun(run);
    try { this.o.onFinished?.(run); } catch { /* a listener must not fail the run */ }
  }

  async close() {
    this.closed = true;
    for (const c of this.running.values()) c.abort();
    const t0 = Date.now();
    while (this.active && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 50));
  }
}
