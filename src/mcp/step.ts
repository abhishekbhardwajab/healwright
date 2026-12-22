import { clip, evaluate, extractValue, type ApiResponseView } from '../api/checks.js';
import type { McpAction, McpStepResult } from '../model/actions.js';
import type { McpStepRunner } from './service.js';
import { buildArguments, missingArguments } from './tools.js';

/**
 * Runs one MCP tool step. Shared by every engine: the step needs no browser,
 * only the runner the studio or CLI hands over, the run's variable filling and
 * secret masking.
 */
export async function runMcpStep(a: McpAction, o: {
  runner?: McpStepRunner;
  /** ${variables} and ${secret.NAME} filled in. */
  fill: (s: string) => string;
  mask: (s: string) => string;
  /** Saved values go here (usable as ${name} later). */
  vars: Record<string, string>;
  timeoutMs: number;
  log?: (line: string) => void;
  /** The step's result record: filled as soon as the call is known, so a failed step still shows what was sent. */
  step: { mcp?: McpStepResult };
}): Promise<McpStepResult> {
  if (!o.runner) throw new Error('MCP tool steps need MCP servers: connect them on the MCP servers page, or pass --mcp healwright.mcp.json to the CLI');
  const args = buildArguments(a.arguments, o.fill);
  const result: McpStepResult = { server: a.server, tool: a.tool, arguments: o.mask(clip(JSON.stringify(args), 2000)), checks: [] };
  o.step.mcp = result;
  const def = o.runner.tool?.(a.server, a.tool);
  if (def) {
    const missing = missingArguments(def, args);
    if (missing.length) throw new Error(`${a.tool} needs ${missing.join(', ')} (missing from the arguments)`);
  }
  // MCP calls are often slower than a click: give them at least 30 s unless the step says otherwise.
  const r = await o.runner.call(a.server, a.tool, args, { timeoutMs: Math.max(o.timeoutMs, a.timeoutMs ?? 30_000) }).catch((e: Error) => { throw new Error(o.mask(e.message)); });
  const shown = r.json !== undefined ? JSON.stringify(r.json, null, 1) : r.text;
  Object.assign(result, {
    serverName: r.server, isError: r.isError, durationMs: r.durationMs,
    result: o.mask(clip(shown, 4096)), ...(shown.length > 4096 ? { resultTruncated: true } : {}),
  });
  const view: ApiResponseView = { status: r.isError ? 500 : 200, headers: {}, body: r.text, json: r.json, isJson: r.json !== undefined, durationMs: r.durationMs };
  if (r.isError !== !!a.expectError) {
    result.checks.push({ label: a.expectError ? 'the tool answers with an error' : 'the tool succeeds', ok: false, actual: r.isError ? `error: ${o.mask(clip(r.text, 300))}` : 'it succeeded' });
  } else if (a.expectError) result.checks.push({ label: 'the tool answers with an error', ok: true, actual: o.mask(clip(r.text, 300)) });
  for (const c of a.asserts) {
    const e = evaluate(c, view, c.expected === undefined ? undefined : o.fill(c.expected));
    result.checks.push({ label: o.mask(e.label.replace(/^body /, 'text ')), ok: e.ok, actual: o.mask(e.actual) });
  }
  for (const x of a.extract ?? []) {
    const v = extractValue(x, view);
    if (v === undefined) { result.checks.push({ label: `save ${x.variable}`, ok: false, actual: `nothing at ${x.from}${x.path ? ` ${x.path}` : ''}` }); continue; }
    o.vars[x.variable] = v;
    (result.extracted ??= {})[x.variable] = o.mask(clip(v, 200));
  }
  o.log?.(`MCP ${a.server}/${a.tool} -> ${r.isError ? 'error' : 'ok'} in ${r.durationMs}ms`);
  const failed = result.checks.filter((c) => !c.ok);
  if (failed.length) throw new Error(`MCP check${failed.length > 1 ? 's' : ''} failed: ${failed.map((c) => `${c.label} (got ${c.actual})`).join('; ')}`);
  return result;
}
