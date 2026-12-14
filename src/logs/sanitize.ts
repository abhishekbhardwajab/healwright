import { LOG_LEVELS, LOG_LIMITS, type FindingStatus, type LogFinding, type LogLevel, type RunLogs } from './types.js';

const FP = /^lf_[0-9a-f]{16}$/;
const STATUSES: FindingStatus[] = ['new', 'linked', 'ignored', 'passed'];
const str = (v: unknown, n: number) => (typeof v === 'string' && v ? v.slice(0, n) : undefined);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** Server logs from an uploaded results.json (untrusted): known shape only, capped and clipped. */
export function cleanRunLogs(raw: unknown): RunLogs | undefined {
  const r = raw as Partial<RunLogs> | null;
  if (!r || typeof r !== 'object' || !Array.isArray(r.findings)) return undefined;
  const findings: LogFinding[] = [];
  for (const f of r.findings.slice(0, LOG_LIMITS.findingsPerRun) as Array<Partial<LogFinding>>) {
    if (!f || typeof f !== 'object' || typeof f.fingerprint !== 'string' || !FP.test(f.fingerprint)) continue;
    const message = str(f.message, LOG_LIMITS.messageChars);
    const ts = num(f.ts);
    if (!message || ts === undefined) continue;
    const step = num(f.step);
    findings.push({
      fingerprint: f.fingerprint, ts, message, count: Math.max(1, Math.min(100_000, Math.floor(num(f.count) ?? 1))),
      level: LOG_LEVELS.includes(f.level as LogLevel) ? f.level as LogLevel : 'error',
      status: STATUSES.includes(f.status as FindingStatus) ? f.status as FindingStatus : 'new',
      sourceId: str(f.sourceId, 80) ?? 'ci', sourceName: str(f.sourceName, 80) ?? 'CI',
      ...(step !== undefined && step >= 0 && step < 10_000 ? { step: Math.floor(step) } : {}),
      ...(str(f.service, 120) ? { service: str(f.service, 120) } : {}),
      ...(str(f.host, 120) ? { host: str(f.host, 120) } : {}),
      ...(str(f.traceId, 120) ? { traceId: str(f.traceId, 120) } : {}),
      ...(typeof f.issueKey === 'string' && /^[A-Z][A-Z0-9_]{0,49}-\d{1,9}$/.test(f.issueKey) ? { issueKey: f.issueKey } : {}),
    });
  }
  const from = num(r.window?.from) ?? 0, to = num(r.window?.to) ?? 0;
  return {
    checkedAt: num(r.checkedAt) ?? 0,
    window: { from, to },
    sources: (Array.isArray(r.sources) ? r.sources : []).slice(0, LOG_LIMITS.sourcesPerWorkspace).map((s) => ({
      id: str(s?.id, 80) ?? '', name: str(s?.name, 80) ?? '', kind: str(s?.kind, 40) ?? '', ok: s?.ok === true, entries: Math.max(0, Math.floor(num(s?.entries) ?? 0)),
      ...(str(s?.detail, 300) ? { detail: str(s?.detail, 300) } : {}),
    })),
    findings,
    ignored: Math.max(0, Math.floor(num(r.ignored) ?? 0)),
  };
}
