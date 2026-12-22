import type { Execution } from '../model/actions.js';
import type { Store } from '../store/Store.js';
import type { KeyProvider } from '../store/crypto.js';
import type { HttpClient } from '../integrations/http.js';
import type { RunRecord } from '../insights/types.js';
import { openSecrets } from '../integrations/secrets.js';
import { applyDecisions, learnLink, logsRecord, newAt, observe, statusOf, type DecisionBook } from './book.js';
import { collectRunLogs, triageWithLogs, type ReadySource } from './collect.js';
import { fingerprint } from './fingerprint.js';
import type { KnownLogError, LogConnector, LogFinding, LogSource } from './types.js';

export interface LogServiceDeps {
  /** false: the workspace switched server logs off, so its logging tools are not read. */
  allowed?: (workspaceId: string) => boolean;
  store: Store;
  keys: KeyProvider;
  tenant: string;
  http: HttpClient;
  connectors: Map<string, LogConnector>;
  /** Max wait for late log lines after a run. Default 10 s. */
  maxWaitMs?: number;
  warn?: (msg: string) => void;
}

/**
 * Server logs for studio runs and CI uploads, for one tenant's store:
 * reads the workspace's sources after each attempt, applies and learns the
 * team's decisions, and keeps the known-errors list up to date.
 */
export class LogService {
  constructor(private d: LogServiceDeps) {}

  get connectors() { return this.d.connectors; }

  /** Workspace decisions as a book. */
  book(workspaceId: string): DecisionBook {
    const all = this.d.store.listKnownErrors(workspaceId);
    const by = new Map(all.map((k) => [k.fingerprint, k]));
    return { get: (fp) => by.get(fp), decided: () => all.filter((k) => k.decision) };
  }

  /** Enabled sources of the workspace that apply to this environment, with their secrets opened. */
  ready(workspaceId: string, environment?: string): ReadySource[] {
    const out: ReadySource[] = [];
    if (this.d.allowed?.(workspaceId) === false) return out;
    for (const s of this.d.store.listLogSources(workspaceId)) {
      if (!s.enabled) continue;
      if (s.environments.length && !s.environments.some((e) => e.toLowerCase() === (environment ?? '').toLowerCase())) continue;
      const r = this.readyOne(s);
      if (r) out.push(r);
    }
    return out;
  }

  readyOne(s: LogSource): ReadySource | undefined {
    const connector = this.d.connectors.get(s.kind);
    if (!connector) return undefined;
    let secrets: Record<string, string> = {};
    try { secrets = openSecrets(this.d.keys, this.d.tenant, s); } catch { this.d.warn?.(`Log source ${s.name}: its secrets cannot be opened; an owner should enter them again`); return undefined; }
    return { id: s.id, name: s.name, kind: s.kind, connector, target: { config: s.config, secrets }, query: s.query, minLevel: s.minLevel, padBeforeMs: s.padBeforeSec * 1000, padAfterMs: s.padAfterSec * 1000 };
  }

  /**
   * Reads server logs for a finished attempt and puts them on it
   * (ex.serverLogs, triage, run log). Never throws.
   */
  async enrich(ex: Execution, workspaceId: string, stepNames: string[], mask?: (s: string) => string): Promise<void> {
    if (ex.status !== 'passed' && ex.status !== 'failed') return;
    if (ex.options?.onlyStep !== undefined) return;
    const sources = this.ready(workspaceId, ex.environment?.name);
    if (!sources.length) return;
    try {
      const logs = await collectRunLogs(ex, sources, { book: this.book(workspaceId), http: this.d.http, mask, maxWaitMs: this.d.maxWaitMs });
      if (!logs) return;
      ex.serverLogs = logs;
      for (const s of logs.sources) {
        const src = this.d.store.getLogSource(s.id);
        if (src) this.d.store.saveLogSource({ ...src, lastCheck: { at: Date.now(), ok: s.ok, detail: s.ok ? `${s.entries} entr${s.entries === 1 ? 'y' : 'ies'} for a run` : s.detail ?? 'failed' } });
        if (!s.ok) ex.logs.push({ ts: Date.now(), level: 'warn', message: `Server logs: ${s.detail}` });
      }
      const fresh = logs.findings.filter((f) => f.status === 'new').length;
      const linked = [...new Set(logs.findings.filter((f) => f.status === 'linked').map((f) => f.issueKey))];
      if (logs.findings.length || logs.ignored) {
        ex.logs.push({ ts: Date.now(), level: fresh ? 'warn' : 'info', message: `Server logs: ${logs.findings.length} error${logs.findings.length === 1 ? '' : 's'} (${fresh} new${linked.length ? `, known issue ${linked.join(', ')}` : ''}${logs.ignored ? `, ${logs.ignored} ignored` : ''})` });
      }
      if (ex.status === 'failed') ex.triage = triageWithLogs(ex.triage, logs, ex, stepNames);
    } catch (e) {
      this.d.warn?.(`Server logs for run ${ex.id} failed: ${(e as Error).message}`);
    }
  }

  /** CI uploads: the workspace's decisions win over what the CLI knew. */
  reapply(workspaceId: string, runs: RunRecord[]): void {
    const book = this.book(workspaceId);
    for (const r of runs) {
      if (!r.logs) continue;
      const fake = r.logs.errors.map((e) => ({ ...e, ts: 0, sourceId: '', sourceName: '', count: e.count } as LogFinding));
      applyDecisions(fake, book);
      r.logs = logsRecord({ checkedAt: 0, window: { from: 0, to: 0 }, sources: [], findings: fake.filter((f) => f.status !== 'ignored'), ignored: r.logs.ignored + fake.filter((f) => f.status === 'ignored').length }, r.failedStep);
    }
  }

  /** Counts each error of these runs into the workspace's known errors. */
  observe(workspaceId: string, runs: RunRecord[]): void {
    for (const r of runs) {
      for (const e of r.logs?.errors ?? []) {
        const cur = this.d.store.getKnownError(workspaceId, e.fingerprint);
        const next = observe(cur, { ...e, pattern: fingerprint(e.message, e.service).pattern }, { workspaceId, runId: r.id, testId: r.testId, testName: r.testName, outcome: r.outcome, at: r.finishedAt });
        if (next !== cur) this.d.store.saveKnownError(next);
      }
    }
  }

  /**
   * Learns from a bug filed for a run: the new errors at its failing step are
   * now known as that issue. Returns the fingerprints linked.
   */
  learnFromIssue(workspaceId: string, findings: Array<Pick<LogFinding, 'fingerprint' | 'status' | 'step' | 'message' | 'service' | 'level'>>, failedStep: number | undefined, issueKey: string, issueUrl: string | undefined, by: string, origin: 'bug-report' | 'jira-alert'): string[] {
    const linked: string[] = [];
    for (const f of newAt(findings, failedStep).slice(0, 3)) {
      const full = findings.find((x) => x.fingerprint === f.fingerprint)!;
      const cur: KnownLogError = this.d.store.getKnownError(workspaceId, f.fingerprint)
        ?? observe(undefined, { ...full, pattern: fingerprint(full.message, full.service).pattern }, { workspaceId, runId: '', testId: '', testName: '', outcome: 'failed', at: Date.now() });
      const next = learnLink({ ...cur, tests: cur.tests.filter((t) => t.id) }, issueKey, issueUrl, by, origin);
      if (next) { this.d.store.saveKnownError(next); linked.push(f.fingerprint); }
    }
    return linked;
  }
}

export { statusOf };
