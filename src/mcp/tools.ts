import { createHash } from 'node:crypto';
import type { RawCallResult } from './client.js';
import { MCP_LIMITS, type McpCallResult, type McpServer, type McpToolInfo, type McpToolPolicy, type McpToolState } from './types.js';

/**
 * Tool permissions, pinning and results: pure functions, shared by the
 * studio, the CLI and tests.
 */

/** JSON with sorted keys, so the same definition always hashes the same. */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}

/**
 * Fingerprint of everything a model or a person reads to decide how to use a
 * tool: its name, title, description, inputs and hints. Approving a tool pins
 * this; if the server later changes any of it, the tool is blocked.
 */
export function toolPin(t: McpToolInfo): string {
  return 'tp_' + createHash('sha256').update(stable({ name: t.name, title: t.title ?? '', description: t.description, inputSchema: t.inputSchema, outputSchema: t.outputSchema ?? null, annotations: t.annotations ?? {} })).digest('hex').slice(0, 24);
}

/** The server says the tool only reads, or the owner says so. */
export const isReadOnly = (t: McpToolInfo, p?: Pick<McpToolPolicy, 'readOnly'>) => t.annotations?.readOnlyHint === true || p?.readOnly === true;

export function toolState(s: Pick<McpServer, 'tools' | 'policies'>, name: string): McpToolState {
  const t = s.tools.find((x) => x.name === name);
  const p = s.policies[name];
  if (!t) return p ? 'gone' : 'off';
  if (!p) return 'new';
  if (p.pin !== toolPin(t)) return 'changed';
  return p.tests || p.ai ? 'allowed' : 'off';
}

/** Why a tool cannot be used for this purpose right now, or undefined when it can. */
export function toolBlocked(s: Pick<McpServer, 'tools' | 'policies' | 'enabled' | 'name'>, name: string, use: 'tests' | 'ai'): string | undefined {
  if (!s.enabled) return `${s.name} is turned off`;
  const t = s.tools.find((x) => x.name === name);
  const p = s.policies[name];
  if (!t) return `${s.name} has no tool "${name}"${p ? ' any more' : ''} (refresh its tools if it was added recently)`;
  if (!p) return `"${name}" on ${s.name} has not been approved yet: an owner allows it on the MCP servers page`;
  if (p.pin !== toolPin(t)) return `"${name}" on ${s.name} changed since an owner approved it (description or inputs): an owner must look at it again`;
  if (use === 'tests' && !p.tests) return `"${name}" on ${s.name} is not allowed in tests`;
  if (use === 'ai') {
    if (!p.ai) return `"${name}" on ${s.name} is not allowed for the AI`;
    if (!isReadOnly(t, p)) return `"${name}" on ${s.name} may change data; the AI only uses read-only tools`;
  }
  return undefined;
}

/** First listing: read-only tools are allowed in tests; nothing is allowed for the AI until an owner says so. */
export function defaultPolicy(t: McpToolInfo, by: string): McpToolPolicy | undefined {
  if (t.annotations?.readOnlyHint !== true) return undefined;
  return { tests: true, ai: false, pin: toolPin(t), approved: t, by, at: Date.now() };
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

/** A tool's answer as healwright keeps it: text, JSON (structured content or text that parses), the kinds of other parts. */
export function toCallResult(r: RawCallResult, durationMs: number): McpCallResult {
  const parts = Array.isArray(r.content) ? r.content : [];
  const texts: string[] = [];
  const other: string[] = [];
  for (const p of parts) {
    if (p && p.type === 'text' && typeof p.text === 'string') texts.push(p.text);
    else if (p && typeof p.type === 'string') {
      // An embedded text resource is text too.
      const res = (p as { resource?: { text?: unknown } }).resource;
      if (p.type === 'resource' && res && typeof res.text === 'string') texts.push(res.text);
      else other.push(p.type);
    }
  }
  const text = clip(texts.join('\n'), MCP_LIMITS.resultChars);
  let json: unknown = r.structuredContent !== undefined && r.structuredContent !== null ? r.structuredContent : undefined;
  if (json === undefined && texts.length === 1) {
    const t = texts[0].trim();
    if (/^[[{]/.test(t)) { try { json = JSON.parse(t); } catch { /* not JSON */ } }
  }
  return { isError: r.isError === true, text, ...(json !== undefined ? { json } : {}), other, durationMs };
}

/** The result as text for a model or a document: JSON pretty-printed when there is JSON, else the text. */
export function resultText(r: McpCallResult, max = MCP_LIMITS.resultChars): string {
  const body = r.json !== undefined ? JSON.stringify(r.json, null, 1) : r.text;
  const extra = r.other.length ? `\n(${r.other.length} non-text part(s): ${[...new Set(r.other)].join(', ')})` : '';
  return clip(body, max) + extra;
}

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

export class McpArgumentError extends Error {}

/**
 * Parses a step's arguments (JSON text) and fills ${variables} inside string
 * values only. Filling happens after parsing, so a value cannot break out of
 * its string and add arguments. A string that is exactly "${name}" stays a
 * string; write a number or boolean literally in the JSON.
 */
export function buildArguments(json: string | undefined, fill: (s: string) => string): Record<string, unknown> {
  const raw = (json ?? '').trim();
  if (!raw) return {};
  let v: unknown;
  try { v = JSON.parse(raw); } catch (e) { throw new McpArgumentError(`Arguments are not valid JSON: ${(e as Error).message}`); }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new McpArgumentError('Arguments must be a JSON object, like {"orderId": "${orderId}"}');
  const walk = (x: unknown, depth: number): unknown => {
    if (depth > 20) throw new McpArgumentError('Arguments are nested too deeply');
    if (typeof x === 'string') return fill(x);
    if (Array.isArray(x)) return x.map((y) => walk(y, depth + 1));
    if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([k, y]) => [k, walk(y, depth + 1)]));
    return x;
  };
  return walk(v, 0) as Record<string, unknown>;
}

/** Missing required arguments, by the tool's input schema (the server checks types itself). */
export function missingArguments(t: McpToolInfo, args: Record<string, unknown>): string[] {
  const req = Array.isArray(t.inputSchema.required) ? t.inputSchema.required.filter((x): x is string => typeof x === 'string') : [];
  return req.filter((k) => args[k] === undefined);
}

/** A short example argument object from the tool's schema, for the step editor and the AI. */
export function exampleArguments(t: McpToolInfo): Record<string, unknown> {
  const props = (t.inputSchema.properties && typeof t.inputSchema.properties === 'object' ? t.inputSchema.properties : {}) as Record<string, { type?: string | string[]; enum?: unknown[]; default?: unknown }>;
  const req = new Set(Array.isArray(t.inputSchema.required) ? t.inputSchema.required as string[] : []);
  const out: Record<string, unknown> = {};
  for (const [k, p] of Object.entries(props).slice(0, 20)) {
    if (!req.has(k) && Object.keys(props).length > 4) continue;
    const type = Array.isArray(p?.type) ? p.type[0] : p?.type;
    out[k] = p?.default !== undefined ? p.default : p?.enum?.length ? p.enum[0] : type === 'number' || type === 'integer' ? 0 : type === 'boolean' ? false : type === 'array' ? [] : type === 'object' ? {} : '';
  }
  return out;
}
