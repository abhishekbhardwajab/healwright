import type { HttpClient, HttpResponse } from '../../integrations/http.js';
import { NetworkError } from '../../integrations/http.js';
import { redact } from '../../integrations/format.js';
import { levelRank, LogSourceError, type LogEntry, type LogLevel, type LogQuery } from '../types.js';
import { parseLevel, parseTime } from '../fingerprint.js';

/** Replies from log tools can be large; read up to 2 MB. */
export const MAX_REPLY = 2 * 1024 * 1024;

/** Value at a dot path ("a.b.0.c"); a key that itself has dots ("log.level") is tried whole first. */
export function at(o: unknown, path: string): unknown {
  if (!path) return o;
  if (o && typeof o === 'object' && path in (o as object)) return (o as Record<string, unknown>)[path];
  let cur: unknown = o;
  const parts = path.split('.');
  for (let i = 0; i < parts.length; i++) {
    if (!cur || typeof cur !== 'object') return undefined;
    const rest = parts.slice(i).join('.');
    if (rest in (cur as object)) return (cur as Record<string, unknown>)[rest];
    cur = (cur as Record<string, unknown>)[parts[i]];
  }
  return cur;
}

export const firstOf = (o: unknown, paths: string[]) => {
  for (const p of paths) { const v = at(o, p); if (v !== undefined && v !== null && v !== '') return v; }
  return undefined;
};

const text = (v: unknown) => (v === undefined || v === null ? undefined : typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v) : String(v));

/** Builds an entry from loose fields; undefined when it has no time or message. */
export function entry(f: { ts: unknown; message: unknown; level?: unknown; service?: unknown; host?: unknown; traceId?: unknown }): LogEntry | undefined {
  const ts = parseTime(f.ts);
  const message = text(f.message);
  if (ts === undefined || !message) return undefined;
  const e: LogEntry = { ts, level: parseLevel(f.level, message), message };
  const service = text(f.service), host = text(f.host), traceId = text(f.traceId);
  if (service) e.service = service.slice(0, 120);
  if (host) e.host = host.slice(0, 120);
  if (traceId) e.traceId = traceId.slice(0, 120);
  return e;
}

/** Keeps entries at or above the level and inside the window, oldest first, capped. */
export function keep(entries: Array<LogEntry | undefined>, q: LogQuery): LogEntry[] {
  const min = levelRank(q.minLevel);
  return entries.filter((e): e is LogEntry => !!e && levelRank(e.level) >= min && e.ts >= q.from && e.ts <= q.to)
    .sort((a, b) => a.ts - b.ts).slice(0, q.limit);
}

/** Calls a log tool; a non-2xx reply or bad JSON becomes a LogSourceError with a secret-free reason. */
export async function call(http: HttpClient, url: string, init: Parameters<HttpClient['request']>[1], secrets: Record<string, string>, what: string): Promise<HttpResponse> {
  let res: HttpResponse;
  try { res = await http.request(url, { maxBytes: MAX_REPLY, ...init }); } catch (e) {
    throw new LogSourceError(redact(e instanceof NetworkError ? e.message : `Could not reach ${what}: ${(e as Error).message}`, secrets));
  }
  if (res.status === 401 || res.status === 403) throw new LogSourceError(`${what} refused the credentials (HTTP ${res.status})`);
  if (res.status < 200 || res.status >= 300) {
    const why = res.text.replace(/\s+/g, ' ').slice(0, 160);
    throw new LogSourceError(redact(`${what} answered HTTP ${res.status}${why ? `: ${why}` : ''}`, secrets));
  }
  return res;
}

export function json(res: HttpResponse, what: string): unknown {
  try { return JSON.parse(res.text); } catch { throw new LogSourceError(`${what} did not answer with JSON (or the reply was over 2 MB; narrow the query)`); }
}

export function baseUrl(config: Record<string, unknown>, http: HttpClient, key = 'baseUrl', label = 'URL'): string {
  const raw = String(config[key] ?? '').trim();
  if (!raw) throw new LogSourceError(`${label} is required`);
  try { http.checkUrl(raw); } catch (e) { throw new LogSourceError(`${label}: ${(e as Error).message}`); }
  return raw.replace(/\/+$/, '');
}

export const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;

/** Level names at or above `min`, for tools that can filter on the server. */
export const levelsFrom = (min: LogLevel): LogLevel[] => (['debug', 'info', 'warn', 'error', 'fatal'] as LogLevel[]).filter((l) => levelRank(l) >= levelRank(min));
