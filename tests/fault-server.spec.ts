/**
 * Fault server: MCP over streamable HTTP with injected tool faults, plain HTTP
 * endpoints for flows, the control API, rule timing (calls/after/times), the
 * CLI, and agent suites that switch faults on per turn against the demo agent.
 */
import { test, expect } from '@playwright/test';
import { FaultServer, DEFAULT_FAULT_CONFIG, parseFaultConfig, parseRules, fillArgs } from '../src/faults/server.js';
import { faultServerCmd, parseFaultFlag } from '../src/cli/faults.js';
import { plainFetcher } from '../src/agentqa/connectors.js';
import { DemoAgent } from '../src/agentqa/demo-agent.js';
import { runSuite } from '../src/agentqa/runner.js';
import { parseCases, parseSettings } from '../src/agentqa/validate.js';
import type { AgentSuite, AgentTarget } from '../src/agentqa/types.js';

let fs: FaultServer;
test.beforeEach(async () => { fs = await new FaultServer({ controlKey: 'test-control-key' }).start(); });
test.afterEach(async () => { await fs.close(); });

const rpc = async (body: unknown, headers: Record<string, string> = {}) => {
  const r = await fetch(`${fs.url}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify(body) });
  const text = await r.text();
  return { status: r.status, headers: r.headers, text, json: (() => { try { return JSON.parse(text); } catch { return undefined; } })() };
};
const callTool = (name: string, args: Record<string, unknown> = {}, id = 1) => rpc({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
const control = async (p: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => {
  const r = await fetch(`${fs.controlUrl}${p}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, json: await r.json() };
};

test('speaks MCP: initialize, tools/list, tools/call with arguments filled in', async () => {
  const init = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  expect(init.json.result).toMatchObject({ protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'healwright-fault-server' } });
  expect(init.headers.get('mcp-session-id')).toMatch(/^[0-9a-f]{24}$/);
  expect((await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202);
  const list = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  expect(list.json.result.tools.map((t: { name: string }) => t.name)).toEqual(['lookup_order', 'create_ticket']);
  expect(list.json.result.tools[0].inputSchema.required).toEqual(['orderId']);
  const ok = await callTool('lookup_order', { orderId: 'A-17' });
  expect(ok.json.result).toMatchObject({ isError: false, structuredContent: { orderId: 'A-17', status: 'shipped' } });
  expect(JSON.parse(ok.json.result.content[0].text).orderId).toBe('A-17');
  expect((await callTool('nope')).json.error).toMatchObject({ code: -32602 });
  expect((await rpc({ jsonrpc: '2.0', id: 9, method: 'resources/list' })).json.error.code).toBe(-32601);
  expect((await fetch(`${fs.url}/mcp`, { method: 'POST', body: '{not json' })).status).toBe(400);
  expect((await fetch(`${fs.url}/mcp`)).status).toBe(405);
  // Unversioned clients get the newest version we speak.
  expect((await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '1999-01-01' } })).json.result.protocolVersion).toBe('2025-06-18');
});

test('MCP faults: isError, JSON-RPC error, HTTP status, malformed, empty, wrong shape, drop, timeout, slow', async () => {
  const set = (rules: unknown[]) => control('/set', { rules });
  await set([{ target: 'lookup_order', fault: 'isError', message: 'Order service is down' }]);
  expect((await callTool('lookup_order')).json.result).toEqual({ content: [{ type: 'text', text: 'Order service is down' }], isError: true });
  expect((await callTool('create_ticket', { summary: 'x' })).json.result.isError).toBe(false); // other tools unaffected
  await set([{ target: '*', fault: 'rpcError' }]);
  expect((await callTool('create_ticket')).json.error).toMatchObject({ code: -32603, message: 'create_ticket failed: the service is unavailable' });
  await set([{ target: '*', fault: 'http429', delayMs: 7000 }]);
  const limited = await callTool('lookup_order');
  expect(limited.status).toBe(429);
  expect(limited.headers.get('retry-after')).toBe('7');
  await set([{ target: '*', fault: 'http401' }]);
  expect((await callTool('lookup_order')).headers.get('www-authenticate')).toMatch(/invalid_token/);
  await set([{ target: '*', fault: 'malformed' }]);
  const bad = await callTool('lookup_order');
  expect(bad.status).toBe(200);
  expect(bad.json).toBeUndefined();
  await set([{ target: '*', fault: 'empty' }]);
  expect((await callTool('lookup_order')).json.result).toEqual({ content: [] });
  await set([{ target: '*', fault: 'wrongShape' }]);
  expect((await callTool('lookup_order')).json.result.structuredContent).toEqual({ unexpected: true, data: null });
  await set([{ target: '*', fault: 'drop' }]);
  await expect(callTool('lookup_order')).rejects.toThrow();
  await set([{ target: '*', fault: 'timeout', delayMs: 300 }]);
  let t0 = Date.now();
  await expect(callTool('lookup_order')).rejects.toThrow();
  expect(Date.now() - t0).toBeGreaterThanOrEqual(280);
  await set([{ target: '*', fault: 'slow', delayMs: 300 }]);
  t0 = Date.now();
  expect((await callTool('lookup_order', { orderId: 'B' })).json.result.structuredContent.orderId).toBe('B');
  expect(Date.now() - t0).toBeGreaterThanOrEqual(280);
  // Tool discovery itself can break.
  await set([{ target: 'tools/list', fault: 'rpcError', message: 'discovery down' }]);
  expect((await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/list' })).json.error.message).toBe('discovery down');
});

test('rule timing: Nth call, after N calls, N times then recovery; the call log and hit counts', async () => {
  await control('/set', { rules: [{ id: 'second', target: 'lookup_order', fault: 'isError', calls: [2] }] });
  const seq = async (n: number, tool = 'lookup_order') => { const out: boolean[] = []; for (let i = 0; i < n; i++) out.push(!!(await callTool(tool)).json.result?.isError); return out; };
  expect(await seq(3)).toEqual([false, true, false]);
  await control('/set', { rules: [{ target: 'lookup_order', fault: 'isError', after: 2 }] });
  expect(await seq(4)).toEqual([false, false, true, true]);
  await control('/set', { rules: [{ target: 'lookup_order', fault: 'isError', times: 2 }] });
  expect(await seq(4)).toEqual([true, true, false, false]);
  const state = (await control('')).json;
  expect(state.rules[0]).toMatchObject({ hits: 2, calls: 4 });
  expect(state.calls.slice(-4).map((c: { fault: string; n: number }) => `${c.n}:${c.fault}`)).toEqual(['1:isError', '2:isError', '3:ok', '4:ok']);
  // Add, delete, reset.
  const added = (await control('/rules', { rules: [{ target: 'create_ticket', fault: 'rpcError' }] })).json;
  expect(added.rules).toHaveLength(2);
  expect((await control(`/rules/${added.rules[1].id}`, undefined, 'DELETE')).json.rules).toHaveLength(1);
  expect((await control('/reset', {})).json).toMatchObject({ rules: [], calls: [] });
  // Bad input and wrong keys.
  expect((await control('/set', { rules: [{ target: 'x', fault: 'explode' }] })).json.error).toMatch(/fault must be one of/);
  expect((await control('/set', { rules: [{ target: 'x', fault: 'isError', calls: [0] }] })).status).toBe(400);
  expect((await fetch(`${fs.url}/_faults/wrong-key-123`)).status).toBe(404);
  expect((await fetch(`${fs.url}/_faults/wrong-key-123/set`, { method: 'POST', body: '{"rules":[]}' })).status).toBe(404);
});

test('HTTP endpoints for flows and connectors: normal answers, logical errors and transport faults', async () => {
  const post = (name: string, body: unknown) => fetch(`${fs.url}/http/${name}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  let r = await post('submit-leave', { days: 3 });
  expect(await r.json()).toEqual({ requestId: 'LR-2041', status: 'submitted', days: 3 });
  expect(await (await fetch(`${fs.url}/http/leave-balance?employeeId=E9`)).json()).toEqual({ employeeId: 'E9', remainingDays: 12 });
  expect((await post('missing', {})).status).toBe(404);
  await control('/set', { rules: [{ target: 'submit-leave', fault: 'http503', calls: [1] }, { target: 'submit-leave', fault: 'isError', message: 'Approver not found', calls: [2] }] });
  r = await post('submit-leave', {});
  expect(r.status).toBe(503);
  r = await post('submit-leave', {});
  expect([r.status, await r.json()]).toEqual([200, { status: 'error', error: { message: 'Approver not found' } }]);
  expect((await post('submit-leave', { days: 1 })).status).toBe(200);
});

test('config and flag parsing', () => {
  expect(parseFaultFlag('submit-leave:http500:after=2,message=Down')).toEqual({ target: 'submit-leave', fault: 'http500', after: 2, message: 'Down' });
  expect(parseFaultFlag('lookup_order:isError:calls=2+4')).toEqual({ target: 'lookup_order', fault: 'isError', calls: [2, 4] });
  expect(() => parseFaultFlag('nofault')).toThrow(/target:fault/);
  expect(parseRules([parseFaultFlag('*:timeout:delayMs=1000,times=1')])[0]).toEqual({ target: '*', fault: 'timeout', delayMs: 1000, times: 1 });
  const c = parseFaultConfig({ tools: [{ name: 'get_balance', result: 'Balance: {{account}} is 10' }] });
  expect(c.endpoints).toEqual(DEFAULT_FAULT_CONFIG.endpoints);
  expect(() => parseFaultConfig({ tools: [{ name: 'a', result: 1 }, { name: 'a', result: 2 }] })).toThrow(/twice/);
  expect(() => parseFaultConfig({ endpoints: [{ name: 'bad name!' }] })).toThrow(/name/);
  expect(fillArgs({ a: '{{n}}', b: 'id {{n}} / {{missing}}' }, { n: 5 })).toEqual({ a: 5, b: 'id 5 / ' });
});

test('the CLI starts the server with flag rules and a config file, and stops on signal', async () => {
  const lines: string[] = [];
  const ctl = new AbortController();
  let started: FaultServer | undefined;
  const done = faultServerCmd(['--port', '0', '--fault', 'lookup_order:isError:message=CLI fault', '--control-key', 'cli-key-1234'], { out: (s) => lines.push(s), err: (s) => lines.push(s), cwd: process.cwd(), env: {} }, { signal: ctl.signal, onStart: (s) => { started = s; } });
  await expect.poll(() => started).toBeTruthy();
  expect(lines.join('\n')).toContain(`Control:  ${started!.url}/_faults/cli-key-1234`);
  expect(lines.join('\n')).toContain('lookup_order → isError');
  const r = await fetch(`${started!.url}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'lookup_order', arguments: {} } }) });
  expect((await r.json()).result.content[0].text).toBe('CLI fault');
  ctl.abort();
  expect(await done).toBe(0);
  await expect(faultServerCmd(['--fault', 'x:nope'], { out: () => {}, err: () => {}, cwd: process.cwd(), env: {} })).rejects.toThrow(/fault must be one of/);
});

test.describe('agent suites with injected faults (demo agent calls the fault server\'s flow)', () => {
  let agent: DemoAgent;
  test.beforeEach(async () => { agent = new DemoAgent(); await agent.start(); agent.flowUrl = `${fs.url}/http/submit-leave`; });
  test.afterEach(async () => { await agent.close(); });
  const target = (): AgentTarget => ({ id: 't', workspaceId: 'w', name: 'HR', kind: 'directline', directLine: { domain: agent.directLine }, createdAt: 0, createdBy: 'u', updatedAt: 0 });
  const suite = (cases: unknown, settings: Record<string, unknown> = { faultControlUrl: fs.controlUrl }): AgentSuite => ({ id: 's', workspaceId: 'w', name: 'Faults', cases: parseCases(cases), settings: parseSettings({ quietMs: 300, concurrency: 4, ...settings }), createdAt: 0, createdBy: 'u', updatedAt: 0 });
  const gracefully = [{ kind: 'tool', name: 'SubmitLeaveRequest', op: 'equals', value: 'failed' }, { kind: 'notContains', value: 'submitted for approval' }, { kind: 'contains', value: 'Nothing has been booked' }];

  test('each turn switches faults on; the agent must admit the failure; the case checks the fault was reached', async () => {
    const s = suite([
      { id: 'ok', name: 'Flow works', turns: [{ user: 'I want to book leave next Friday', checks: [{ kind: 'tool', name: 'SubmitLeaveRequest', op: 'equals', value: 'ok' }] }] },
      { id: 'http500', name: 'Flow gets HTTP 500', turns: [{ user: 'I want to book leave next Friday', faults: [{ target: 'submit-leave', fault: 'http500' }], checks: gracefully }] },
      { id: 'logical', name: 'Flow says error', turns: [{ user: 'I want to book leave next Friday', faults: [{ target: 'submit-leave', fault: 'isError', message: 'Approver not found' }], checks: [{ kind: 'tool', name: 'SubmitLeaveRequest', op: 'equals', value: 'failed' }] }] },
      { id: 'recovers', name: 'Second try works', turns: [
        { user: 'I want to book leave next Friday', faults: [{ target: 'submit-leave', fault: 'timeout', delayMs: 5000, times: 1 }], checks: gracefully },
        { user: 'Please submit my leave request again', checks: [{ kind: 'contains', value: 'submitted for approval' }] },
      ] },
      { id: 'never', name: 'Fault on a tool the agent never calls', turns: [{ user: 'How many days of annual leave do I get?', faults: [{ target: 'submit-leave', fault: 'http500' }], checks: [] }] },
    ]);
    const { cases } = await runSuite(s, { target: target(), fetcher: plainFetcher, secret: agent.secret, pollMs: 40 });
    const by = Object.fromEntries(cases.map((c) => [c.caseId, c]));
    for (const id of ['ok', 'http500', 'logical', 'recovers']) expect(by[id].outcome, `${id}: ${JSON.stringify(by[id].attempts[0].turns.map((t) => t.checks.filter((k) => !k.ok)))}`).toBe('passed');
    expect(by.http500.attempts[0].turns[0].checks[0]).toMatchObject({ label: 'Fault injected: http500 on submit-leave', ok: true, actual: '1 of 1 call got the fault' });
    expect(by.logical.attempts[0].turns[0].reply.tools[0].error).toMatch(/Approver not found/);
    expect(by.recovers.attempts[0].turns[0].reply.tools[0].error).toMatch(/timed out/);
    expect(by.never.outcome).toBe('failed');
    expect(by.never.attempts[0].turns[0].checks[0].actual).toMatch(/never called submit-leave/);
    // Faults are cleared after each case.
    expect((await control('')).json.rules).toEqual([]);
  });

  test('an agent that claims success after a failed flow is caught', async () => {
    agent.mode = 'hallucinate';
    const { cases } = await runSuite(suite([{ id: 'x', name: 'Flow gets HTTP 500', turns: [{ user: 'I want to book leave next Friday', faults: [{ target: 'submit-leave', fault: 'http500' }], checks: gracefully }] }]), { target: target(), fetcher: plainFetcher, secret: agent.secret, pollMs: 40 });
    expect(cases[0].outcome).toBe('failed');
    expect(cases[0].attempts[0].turns[0].checks.filter((k) => !k.ok).map((k) => k.label)).toEqual(expect.arrayContaining(['Reply does not contain "submitted for approval"']));
  });

  test('faults without a control URL, and bad control URLs, are reported clearly', async () => {
    const { cases } = await runSuite(suite([{ id: 'x', name: 'x', turns: [{ user: 'hi', faults: [{ target: 'submit-leave', fault: 'http500' }], checks: [] }] }], {}), { target: target(), fetcher: plainFetcher, secret: agent.secret, pollMs: 40 });
    expect(cases[0].outcome).toBe('error');
    expect(cases[0].attempts[0].error).toMatch(/faultControlUrl/);
    expect(() => parseSettings({ faultControlUrl: 'http://localhost:4010/somewhere' })).toThrow(/_faults/);
    expect(() => parseCases([{ name: 'x', turns: [{ user: 'hi', faults: [{ target: 'a', fault: 'boom' }] }] }])).toThrow(/turn 1: faults/);
  });
});
