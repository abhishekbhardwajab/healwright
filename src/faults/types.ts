/**
 * Fault server: a stand-in MCP server and HTTP API that fails on purpose.
 *
 * Point an agent's MCP tool (Copilot Studio, Claude, any MCP client) or a
 * Power Automate HTTP action / custom connector at it, then switch faults on
 * and off while tests run to see how the agent copes when a tool errors,
 * hangs, rate-limits or returns rubbish.
 */

export const FAULT_KINDS = [
  'ok', // behave normally (useful to count calls)
  'isError', // MCP: tool result with isError true. HTTP: 200 with {"status":"error"} (a "logical" failure)
  'rpcError', // MCP: JSON-RPC error object. HTTP: 500 with a JSON error
  'http500', 'http502', 'http503', 'http429', 'http401', 'http403', 'http404',
  'slow', // answer normally after delayMs
  'timeout', // never answer; the connection is dropped after delayMs (default 120 s)
  'drop', // close the connection without answering
  'malformed', // truncated JSON
  'empty', // MCP: result with no content. HTTP: 200 with an empty body
  'wrongShape', // valid JSON, but not what the caller expects
] as const;
export type FaultKind = (typeof FAULT_KINDS)[number];

export interface FaultRule {
  /** Set by the server when missing. */
  id?: string;
  /** Tool or endpoint name, or "*" for every one. */
  target: string;
  fault: FaultKind;
  /** Error text, for isError / rpcError / HTTP errors. */
  message?: string;
  /** slow: wait this long, then answer. timeout: drop the connection after this long. */
  delayMs?: number;
  /** Only these calls to the target, counted from 1 since the rule was set (e.g. [2] fails the 2nd call). */
  calls?: number[];
  /** Only calls after the first n (e.g. 3: calls 1-3 work, then it fails). */
  after?: number;
  /** At most this many faults, then the target works again (e.g. 2 failures, then recovery). */
  times?: number;
}

export interface FaultTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  /** What a normal call returns: text, or any JSON (sent as text content and structuredContent). `{{arg}}` is replaced by the call's arguments. */
  result: unknown;
}

export interface FaultEndpoint {
  /** Served at /http/<name>, any method. */
  name: string;
  status?: number;
  /** JSON body of a normal answer; `{{arg}}` is replaced by query or JSON body fields. */
  response: unknown;
}

export interface FaultConfig {
  tools: FaultTool[];
  endpoints: FaultEndpoint[];
  rules: FaultRule[];
}

export interface FaultCall {
  at: number;
  /** "mcp" tool call or "http" endpoint. */
  via: 'mcp' | 'http';
  target: string;
  /** Call number for this target since the rules last changed. */
  n: number;
  fault: FaultKind;
  ruleId?: string;
  args?: unknown;
}

export const FAULT_LIMITS = { rules: 100, tools: 100, endpoints: 100, log: 500, bodyBytes: 1_000_000, delayMs: 600_000 };

export class FaultConfigError extends Error {}
