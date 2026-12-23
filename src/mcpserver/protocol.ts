import type { Readable, Writable } from 'node:stream';
import { createInterface } from 'node:readline';
import { z } from 'zod/v4';
import { PROTOCOL_VERSION, PROTOCOL_VERSIONS } from '../mcp/client.js';

/**
 * A small Model Context Protocol server over stdio: one JSON-RPC message per
 * line in, one per line out. It serves tools only, which is all a coding agent
 * needs from healwright.
 */

export type ToolContent = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };
export interface ToolResult { content: ToolContent[]; isError?: boolean }

export interface ServerTool<T = any> {
  name: string;
  title: string;
  description: string;
  input: z.ZodType<T>;
  annotations: { readOnlyHint: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  call: (args: T, ctx: { progress: (message: string, done: number, total?: number) => void }) => Promise<ToolResult>;
}

/** A mistake in the call that the agent can correct; its message is the tool's answer. */
export class ToolInputError extends Error {}

export const text = (s: string): ToolContent => ({ type: 'text', text: s });

const MAX_LINE = 2_000_000;

interface Message { jsonrpc?: string; id?: string | number | null; method?: string; params?: any }

export class StdioMcpServer {
  constructor(private info: { name: string; version: string; instructions: string }, private tools: ServerTool[], private log: (s: string) => void = () => {}) {}

  /** Serves until the client closes the input. Running calls finish first. */
  async serve(input: Readable, output: Writable): Promise<void> {
    const send = (m: object) => { output.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n'); };
    const running = new Set<Promise<void>>();
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      if (!line.trim()) continue;
      let msg: Message;
      try {
        if (line.length > MAX_LINE) throw new Error('message too long');
        msg = JSON.parse(line);
        if (!msg || typeof msg !== 'object' || Array.isArray(msg)) throw new Error('not a JSON-RPC message');
      } catch (e) { send({ id: null, error: { code: -32700, message: `Parse error: ${(e as Error).message}` } }); continue; }
      // Notifications (initialized, cancelled) need no answer; a run that already started is left to finish.
      if (msg.id === undefined || msg.id === null || typeof msg.method !== 'string') continue;
      const id = msg.id;
      const p = this.handle(msg, (params) => send({ method: 'notifications/progress', params }))
        .then((r) => send({ id, ...r }))
        .catch((e) => { this.log(`error: ${(e as Error).stack ?? e}`); send({ id, error: { code: -32603, message: 'Internal error' } }); });
      running.add(p);
      void p.finally(() => running.delete(p));
    }
    await Promise.all(running);
  }

  private async handle(m: Message, progress: (params: object) => void): Promise<{ result: object } | { error: { code: number; message: string } }> {
    switch (m.method) {
      case 'initialize': {
        const asked = m.params?.protocolVersion;
        return { result: {
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: this.info.name, version: this.info.version },
          instructions: this.info.instructions,
        } };
      }
      case 'ping': return { result: {} };
      case 'tools/list': return { result: { tools: this.tools.map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: jsonSchema(t.input), annotations: t.annotations })) } };
      case 'tools/call': {
        const tool = this.tools.find((t) => t.name === m.params?.name);
        if (!tool) return { error: { code: -32602, message: `Unknown tool: ${String(m.params?.name).slice(0, 80)}` } };
        const args = tool.input.safeParse(m.params?.arguments ?? {});
        if (!args.success) return { result: failure(`Invalid arguments: ${args.error.issues.map((i) => `${i.path.join('.') || 'arguments'}: ${i.message}`).join('; ')}`) };
        const token = m.params?._meta?.progressToken;
        try {
          return { result: await tool.call(args.data, { progress: (message, done, total) => { if (token !== undefined) progress({ progressToken: token, progress: done, ...(total ? { total } : {}), message }); } }) };
        } catch (e) {
          if (!(e instanceof ToolInputError)) this.log(`${tool.name}: ${(e as Error).stack ?? e}`);
          return { result: failure((e as Error).message) };
        }
      }
      default: return { error: { code: -32601, message: `Method not found: ${m.method}` } };
    }
  }
}

const failure = (message: string): ToolResult => ({ content: [text(message)], isError: true });

function jsonSchema(s: z.ZodType) {
  const { $schema, ...rest } = z.toJSONSchema(s, { io: 'input' }) as Record<string, unknown>;
  return rest;
}
