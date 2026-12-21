import path from 'node:path';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { ConfigError } from '../ci/sources.js';
import { DEFAULT_FAULT_CONFIG, FaultServer, parseFaultConfig, parseRules } from '../faults/server.js';
import { FAULT_KINDS, FaultConfigError, type FaultConfig } from '../faults/types.js';

interface Io { out: (s: string) => void; err: (s: string) => void; cwd: string; env: NodeJS.ProcessEnv }

export const FAULT_SERVER_HELP = `healwright fault-server: a test MCP server and HTTP API that fail on purpose

Point an agent's MCP tool, or a Power Automate HTTP action / custom connector,
at it; then switch faults on while tests run to see how the agent copes.

Usage:
  healwright fault-server [--port 4010] [--host 127.0.0.1] [--config faults.json] [--fault <rule>]…

Options:
  --port <n>            Port (default 4010; 0 picks a free one)
  --host <addr>         Address to listen on (default 127.0.0.1). Use 0.0.0.0 only behind a tunnel or
                        firewall you control: cloud agents (Copilot Studio) need a public https URL
  --config <file>       Tools, endpoints and starting rules (JSON): {"tools":[…],"endpoints":[…],"rules":[…]}
  --fault <rule>        A starting rule as target:fault[:option=value,…], e.g.
                          lookup_order:isError
                          submit-leave:http500:after=2
                          '*:timeout:delayMs=30000,times=1'
  --control-key <key>   Fixed key for the control URL (default: random; or FAULT_CONTROL_KEY)

Serves:
  POST /mcp                  MCP (streamable HTTP): tools/list, tools/call
  ANY  /http/<endpoint>      JSON endpoints for flows and connectors
  /_faults/<key>             control API: GET state and call log, POST set {"rules":[…]},
                             POST rules (add), DELETE rules/<id>, POST reset

Faults: ${FAULT_KINDS.join(', ')}
Rule options: message, delayMs, calls (e.g. calls=2+4: the 2nd and 4th calls), after, times
`;

/** Parses "target:fault[:k=v,k=v]". */
export function parseFaultFlag(s: string) {
  const a = s.indexOf(':');
  if (a < 1) throw new ConfigError(`--fault ${s}: use target:fault, e.g. lookup_order:isError`);
  const b = s.indexOf(':', a + 1);
  const target = s.slice(0, a), fault = s.slice(a + 1, b < 0 ? undefined : b), opts = b < 0 ? '' : s.slice(b + 1);
  const rule: Record<string, unknown> = { target, fault };
  for (const kv of (opts ?? '').split(',').filter(Boolean)) {
    const i = kv.indexOf('=');
    if (i < 1) throw new ConfigError(`--fault ${s}: options are name=value`);
    const k = kv.slice(0, i).trim(), v = kv.slice(i + 1).trim();
    rule[k] = k === 'message' ? v : k === 'calls' ? v.split('+').map(Number) : Number(v);
  }
  return rule;
}

export async function faultServerCmd(argv: string[], io: Io, hooks: { signal?: AbortSignal; onStart?: (s: FaultServer) => void } = {}): Promise<number> {
  const { values } = parseArgs({
    args: argv, strict: true,
    options: { port: { type: 'string' }, host: { type: 'string' }, config: { type: 'string' }, fault: { type: 'string', multiple: true }, 'control-key': { type: 'string' }, help: { type: 'boolean', short: 'h' } },
  });
  if (values.help) { io.out(FAULT_SERVER_HELP); return 0; }
  const port = Number(values.port ?? 4010);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new ConfigError('--port must be 0-65535');
  let config: FaultConfig = DEFAULT_FAULT_CONFIG;
  try {
    if (values.config) {
      const file = path.resolve(io.cwd, values.config);
      let raw: unknown;
      try { raw = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { throw new ConfigError(`--config: cannot read ${values.config}: ${(e as Error).message}`); }
      config = parseFaultConfig(raw);
    }
    if (values.fault?.length) config = { ...config, rules: [...config.rules, ...parseRules(values.fault.map(parseFaultFlag))] };
  } catch (e) {
    if (e instanceof FaultConfigError) throw new ConfigError(e.message);
    throw e;
  }
  const host = values.host ?? '127.0.0.1';
  let server: FaultServer;
  try {
    server = await new FaultServer({ port, host, config, controlKey: values['control-key'] ?? io.env.FAULT_CONTROL_KEY, log: (l) => io.out(`[${new Date().toISOString()}] ${l}`) }).start();
  } catch (e) {
    if (e instanceof FaultConfigError) throw new ConfigError(e.message);
    throw e;
  }
  io.out(`Fault server on ${server.url}`);
  io.out(`  MCP:      ${server.url}/mcp  (tools: ${config.tools.map((t) => t.name).join(', ') || 'none'})`);
  io.out(`  HTTP:     ${config.endpoints.map((e) => `${server.url}/http/${e.name}`).join(', ') || 'none'}`);
  io.out(`  Control:  ${server.controlUrl}  (keep this private; use it as the suite's faultControlUrl)`);
  if (config.rules.length) io.out(`  Faults:   ${config.rules.map((r) => `${r.target} → ${r.fault}`).join(', ')}`);
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') io.err('Warning: listening beyond this machine. Anyone who can reach it can call the test tools; the control API still needs the key.');
  hooks.onStart?.(server);
  await new Promise<void>((resolve) => {
    const stop = () => resolve();
    if (hooks.signal) { if (hooks.signal.aborted) resolve(); else hooks.signal.addEventListener('abort', stop, { once: true }); return; }
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
  await server.close();
  return 0;
}
