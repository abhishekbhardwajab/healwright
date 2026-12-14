import { LOG_LIMITS, type LogLevel } from './types.js';

/**
 * Error fingerprints: the same error, logged again with a different order id,
 * user, time or host, must land on the same fingerprint, while two different
 * errors must not. Browser-safe (no node imports) so the studio UI can show
 * which pattern a line matched.
 */

const RULES: Array<[RegExp, string]> = [
  // Leading timestamps and level words that some loggers put in the message itself.
  [/^\s*\[?\d{4}-\d{2}-\d{2}[T ][\d:.,]+(?:Z|[+-]\d{2}:?\d{2})?\]?\s*/, ''],
  [/^\s*\[?(?:TRACE|DEBUG|INFO|WARN(?:ING)?|ERROR|ERR|FATAL|CRITICAL|SEVERE)\]?[:\s-]+/i, ''],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>'],
  [/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, '<time>'],
  [/\b\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?\b/g, '<time>'],
  [/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, '<jwt>'],
  [/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '<email>'],
  [/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '<ip>'],
  [/\b0x[0-9a-f]+\b/gi, '<hex>'],
  [/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{8,}\b/gi, '<hex>'],
  // Quoted values: user input, ids and names that vary from run to run.
  [/"[^"\n]{0,200}"/g, '"<str>"'],
  [/'[^'\n]{0,200}'/g, "'<str>'"],
  // Ids inside paths and words (order/12345, user_778, ORD-2024-001).
  [/\b[A-Z]{2,}-\d[\d-]*\b/g, '<id>'],
  [/\d+/g, '<n>'],
  [/\s+/g, ' '],
];

/** The message with everything that varies between occurrences replaced. */
export function normalizeMessage(message: string): string {
  // The first line carries the error; stack frames below it vary with line numbers and builds.
  const lines = message.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let head = lines[0] ?? '';
  // "Traceback (most recent call last):" puts the error on the last line.
  if (/^Traceback \(most recent call last\)/.test(head)) head = [...lines].reverse().find((l) => /^\w[\w.]*(Error|Exception|Exit)\b/.test(l)) ?? head;
  let s = head;
  for (const [re, to] of RULES) s = s.replace(re, to);
  return s.trim().slice(0, 300);
}

/** 64-bit FNV-1a as 16 hex characters (two 32-bit halves), stable across processes and platforms. */
export function hash64(s: string): string {
  let h1 = 0x811c9dc5, h2 = 0x01000193 ^ 0x5bd1e995;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x5bd1e995) >>> 0;
    h2 = (h2 ^ (h2 >>> 15)) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

/** Same service + same normalized message = same error. */
export function fingerprint(message: string, service?: string): { fingerprint: string; pattern: string } {
  const pattern = normalizeMessage(message);
  return { fingerprint: `lf_${hash64(`${(service ?? '').toLowerCase()}|${pattern}`)}`, pattern };
}

const tokens = (p: string) => new Set(p.toLowerCase().split(/[^a-z0-9<>_.]+/).filter((t) => t.length > 1));

/** Jaccard similarity of the words of two patterns (0..1). */
export function similarity(a: string, b: string): number {
  const ta = tokens(a), tb = tokens(b);
  if (!ta.size || !tb.size) return 0;
  let both = 0;
  for (const t of ta) if (tb.has(t)) both++;
  return both / (ta.size + tb.size - both);
}

/** Patterns this close (and from the same service) get the other's decision as a suggestion. */
export const SIMILAR_AT = 0.75;

const SECRET_RULES: Array<[RegExp, string]> = [
  [/\b(authorization|cookie|set-cookie)\s*[:=]\s*[^\s,;]+(?:\s+[^\s,;]+)?/gi, '$1: ••••'],
  [/\b(bearer|basic)\s+[\w\-.~+/=]{8,}/gi, '$1 ••••'],
  [/\b(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret|session(?:id)?)\b(["']?\s*[:=]\s*["']?)[^\s"',;&]+/gi, '$1$2••••'],
  [/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, '••••(jwt)'],
  [/\b\d{13,19}\b/g, '••••(number)'],
];

/** Masks credentials, tokens, card-like numbers and the run's own secret values in a log line, and clips it. */
export function maskLogMessage(message: string, secretValues: string[] = []): string {
  let s = message;
  for (const v of secretValues) if (v && v.length >= 4) s = s.split(v).join('••••');
  for (const [re, to] of SECRET_RULES) s = s.replace(re, to);
  return s.length > LOG_LIMITS.messageChars ? s.slice(0, LOG_LIMITS.messageChars) + '…' : s;
}

/** A level from free text: loggers spell it many ways. */
export function parseLevel(v: unknown, message = ''): LogLevel {
  const s = String(v ?? '').trim().toLowerCase();
  if (s) {
    if (/^(fatal|crit|critical|emerg|emergency|alert|panic|severe)/.test(s)) return 'fatal';
    if (/^(err|error|e)$|^error/.test(s)) return 'error';
    if (/^(warn|warning|w)/.test(s)) return 'warn';
    if (/^(info|information|notice|i|ok)/.test(s)) return 'info';
    if (/^(debug|trace|verbose|d|t)/.test(s)) return 'debug';
    const n = Number(s);
    // syslog severities (0 emergency .. 7 debug) and bunyan/pino numbers (10..60).
    if (Number.isFinite(n)) {
      if (n >= 10) return n >= 60 ? 'fatal' : n >= 50 ? 'error' : n >= 40 ? 'warn' : n >= 30 ? 'info' : 'debug';
      return n <= 2 ? 'fatal' : n === 3 ? 'error' : n === 4 ? 'warn' : n <= 6 ? 'info' : 'debug';
    }
  }
  const head = message.slice(0, 300);
  if (/\b(FATAL|CRITICAL|panic:)/.test(head)) return 'fatal';
  if (/\b(ERROR|ERR|Exception|Traceback|Unhandled|Uncaught)\b|\bstatus[=: ]5\d\d\b|\b5\d\d (Internal|Bad Gateway|Service Unavailable)/.test(head)) return 'error';
  if (/\bWARN(ING)?\b/.test(head)) return 'warn';
  if (/\bDEBUG\b|\bTRACE\b/.test(head)) return 'debug';
  return 'info';
}

/** Epoch ms from what log tools send: ms, s, µs or ns numbers, numeric strings, or ISO text. */
export function parseTime(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return scale(v);
  if (typeof v === 'string' && v.trim()) {
    const t = v.trim();
    if (/^\d+(\.\d+)?$/.test(t)) return scale(Number(t));
    const ms = Date.parse(t);
    return Number.isFinite(ms) ? ms : undefined;
  }
  return undefined;
}
function scale(n: number) {
  if (n > 1e17) return Math.floor(n / 1e6); // ns
  if (n > 1e14) return Math.floor(n / 1e3); // µs
  if (n > 1e11) return Math.floor(n); // ms
  return Math.floor(n * 1000); // s
}
