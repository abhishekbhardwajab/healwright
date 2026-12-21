import { randomBytes } from 'node:crypto';
import { jsonPath, isMissing } from '../api/checks.js';
import { emptyReply, pick, replyFromActivities, shortTopic, withoutReferences, type Activity } from './activities.js';
import { AgentConfigError, type AgentReply, type AgentTarget, type Citation, type ToolCall } from './types.js';

/**
 * Connectors: how a conversation reaches the agent under test.
 *
 *   directline  Copilot Studio and Azure Bot Service agents (Direct Line 3.0)
 *   openai      any OpenAI-compatible /chat/completions endpoint (OpenAI,
 *               Azure OpenAI "on your data", local gateways, LiteLLM…)
 *   http        any JSON chat API, with paths saying where the answer is
 *
 * Network calls go through a Fetcher so the studio can enforce its outbound
 * policy (no private addresses unless allow-listed) while the CLI uses plain
 * fetch on the tester's own machine.
 */

export interface FetchReply { status: number; text: string }
export type Fetcher = (url: string, init: { method: 'GET' | 'POST'; headers?: Record<string, string>; body?: string; timeoutMs?: number }) => Promise<FetchReply>;

/** Plain fetch with a timeout (the CLI). */
export const plainFetcher: Fetcher = async (url, init) => {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), init.timeoutMs ?? 30_000);
  try {
    const res = await fetch(url, { method: init.method, headers: init.headers, body: init.body, signal: ctrl.signal, redirect: 'manual' });
    return { status: res.status, text: await res.text() };
  } finally { clearTimeout(timer); }
};

export interface SessionOptions {
  /** Longest wait for a reply. */
  turnTimeoutMs: number;
  /** Reply is complete after this long without new activity (Direct Line). */
  quietMs: number;
  fetcher: Fetcher;
  /** Direct Line secret, API key or auth header value. */
  secret?: string;
  /** Poll interval for Direct Line (tests make it faster). */
  pollMs?: number;
}

export interface AgentSession {
  send(text: string): Promise<AgentReply>;
  close(): Promise<void>;
}

export class AgentCallError extends Error {
  constructor(message: string, readonly status?: number) { super(message); }
}

const parseJson = (r: FetchReply, what: string): any => {
  try { return JSON.parse(r.text); } catch { throw new AgentCallError(`${what} did not answer with JSON (HTTP ${r.status}): ${r.text.slice(0, 200)}`, r.status); }
};
const ok = (r: FetchReply, what: string) => {
  if (r.status === 401 || r.status === 403) throw new AgentCallError(`${what} refused the credentials (HTTP ${r.status}). Check the secret or key.`, r.status);
  if (r.status < 200 || r.status >= 300) throw new AgentCallError(`${what} failed with HTTP ${r.status}: ${r.text.slice(0, 300)}`, r.status);
  return r;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function openSession(t: AgentTarget, o: SessionOptions): Promise<AgentSession> {
  if (t.kind === 'directline') return DirectLineSession.open(t, o);
  if (t.kind === 'openai') return new OpenAiSession(t, o);
  if (t.kind === 'http') return new HttpChatSession(t, o);
  throw new AgentConfigError(`Unknown agent kind ${(t as { kind: string }).kind}`);
}

// ---------------------------------------------------------------------------
// Direct Line 3.0
// ---------------------------------------------------------------------------

export const DIRECT_LINE = 'https://directline.botframework.com/v3/directline';

class DirectLineSession implements AgentSession {
  private watermark?: string;
  private constructor(private base: string, private token: string, private conversationId: string, private userId: string, private locale: string | undefined, private o: SessionOptions) {}

  static async open(t: AgentTarget, o: SessionOptions): Promise<DirectLineSession> {
    const s = t.directLine ?? {};
    let base = (s.domain || '').replace(/\/+$/, '');
    let token = o.secret;
    if (!token && s.tokenEndpoint) {
      const r = ok(await o.fetcher(s.tokenEndpoint, { method: 'GET', timeoutMs: o.turnTimeoutMs }), 'The token endpoint');
      token = String(parseJson(r, 'The token endpoint').token ?? '');
      if (!token) throw new AgentCallError('The token endpoint answered without a token');
      if (!base) base = await regionalDomain(s.tokenEndpoint, o).catch(() => '') || '';
    }
    if (!token) throw new AgentConfigError('A Direct Line agent needs a secret or a Copilot Studio token endpoint');
    base ||= DIRECT_LINE;
    const r = ok(await o.fetcher(`${base}/conversations`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{}', timeoutMs: o.turnTimeoutMs }), 'Starting a Direct Line conversation');
    const conv = parseJson(r, 'Direct Line');
    if (!conv.conversationId) throw new AgentCallError('Direct Line answered without a conversation id');
    const session = new DirectLineSession(base, conv.token || token, conv.conversationId, s.userId || `healwright-${randomBytes(4).toString('hex')}`, s.locale, o);
    if (s.startEvent !== false) {
      // Copilot Studio runs its Conversation Start topic on this event. Its greeting is read and dropped here.
      await session.post({ type: 'event', name: 'startConversation' });
      await session.collect(undefined, Math.min(o.turnTimeoutMs, 10_000), true).catch(() => undefined);
    }
    return session;
  }

  private headers() { return { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' }; }

  private async post(activity: Record<string, unknown>): Promise<string | undefined> {
    const body = JSON.stringify({ ...activity, from: { id: this.userId, name: 'healwright', role: 'user' }, locale: this.locale });
    const r = ok(await this.o.fetcher(`${this.base}/conversations/${encodeURIComponent(this.conversationId)}/activities`, { method: 'POST', headers: this.headers(), body, timeoutMs: this.o.turnTimeoutMs }), 'Sending to the agent');
    return parseJson(r, 'Direct Line').id;
  }

  /** Polls until the agent has been quiet for quietMs after replying (or the time runs out). */
  private async collect(sentId: string | undefined, timeoutMs: number, greeting = false): Promise<{ acts: Activity[]; first?: number; last?: number; timedOut: boolean }> {
    const start = Date.now();
    const acts: Activity[] = [];
    let first: number | undefined, last: number | undefined, typingAt: number | undefined;
    const isUser = (a: Activity) => a.from?.id === this.userId;
    for (;;) {
      const q = this.watermark ? `?watermark=${encodeURIComponent(this.watermark)}` : '';
      const r = ok(await this.o.fetcher(`${this.base}/conversations/${encodeURIComponent(this.conversationId)}/activities${q}`, { method: 'GET', headers: this.headers(), timeoutMs: this.o.turnTimeoutMs }), 'Reading the agent\'s replies');
      const page = parseJson(r, 'Direct Line');
      if (page.watermark !== undefined) this.watermark = String(page.watermark);
      const now = Date.now();
      for (const a of (page.activities ?? []) as Activity[]) {
        if (isUser(a)) continue;
        // Replies to an earlier message (a slow answer from the last turn) are not this turn's.
        if (sentId && a.replyToId && a.replyToId !== sentId && (a.type ?? '') === 'message') continue;
        if ((a.type ?? '').toLowerCase() === 'typing') { typingAt = now; continue; }
        acts.push(a);
        if ((a.type ?? '').toLowerCase() === 'message') { first ??= now - start; last = now - start; }
        if ((a.type ?? '').toLowerCase() === 'endofconversation') return { acts, first, last, timedOut: false };
      }
      const elapsed = Date.now() - start;
      const lastSignal = Math.max(last !== undefined ? start + last : 0, typingAt ?? 0);
      if (last !== undefined && Date.now() - lastSignal >= this.o.quietMs) return { acts, first, last, timedOut: false };
      if (greeting && last === undefined && elapsed >= Math.min(timeoutMs, this.o.quietMs * 2)) return { acts, first, last, timedOut: false };
      if (elapsed >= timeoutMs) return { acts, first, last, timedOut: true };
      await sleep(this.o.pollMs ?? 400);
    }
  }

  async send(text: string): Promise<AgentReply> {
    const t0 = Date.now();
    const id = await this.post({ type: 'message', text, textFormat: 'plain' });
    const { acts, first, last, timedOut } = await this.collect(id, this.o.turnTimeoutMs);
    const reply = replyFromActivities(acts, (a) => a.from?.id === this.userId);
    reply.latencyMs = last ?? Date.now() - t0;
    reply.firstReplyMs = first;
    if (timedOut && !reply.messages.length) reply.timedOut = true;
    return reply;
  }

  async close() {
    await this.post({ type: 'endOfConversation' }).catch(() => undefined);
  }
}

/**
 * Copilot Studio agents live in a regional Direct Line domain, given by
 * .../powervirtualagents/regionalchannelsettings next to the token endpoint.
 */
async function regionalDomain(tokenEndpoint: string, o: SessionOptions): Promise<string | undefined> {
  const u = new URL(tokenEndpoint);
  const i = u.pathname.toLowerCase().indexOf('/powervirtualagents/');
  if (i < 0) return undefined;
  const api = u.searchParams.get('api-version') ?? '2022-03-01-preview';
  const url = `${u.origin}${u.pathname.slice(0, i)}/powervirtualagents/regionalchannelsettings?api-version=${encodeURIComponent(api)}`;
  const r = await o.fetcher(url, { method: 'GET', timeoutMs: 10_000 });
  if (r.status !== 200) return undefined;
  const d = pick(pick(JSON.parse(r.text), 'channelUrlsById'), 'directline');
  return typeof d === 'string' ? `${d.replace(/\/+$/, '')}${/\/v3\/directline$/.test(d.replace(/\/+$/, '')) ? '' : '/v3/directline'}` : undefined;
}

// ---------------------------------------------------------------------------
// OpenAI-compatible chat completions
// ---------------------------------------------------------------------------

class OpenAiSession implements AgentSession {
  private history: Array<{ role: string; content: string }> = [];
  constructor(private t: AgentTarget, private o: SessionOptions) {
    if (!t.openai?.url || !t.openai.model) throw new AgentConfigError('An OpenAI-compatible agent needs a URL and a model');
    if (t.openai.systemPrompt) this.history.push({ role: 'system', content: t.openai.systemPrompt });
  }

  async send(text: string): Promise<AgentReply> {
    const s = this.t.openai!;
    this.history.push({ role: 'user', content: text });
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.o.secret) {
      const h = (s.authHeader || 'Authorization').trim();
      headers[h] = /^authorization$/i.test(h) ? `Bearer ${this.o.secret}` : this.o.secret;
    }
    const url = /\/chat\/completions(\?|$)/.test(s.url) ? s.url : `${s.url.replace(/\/+$/, '')}/chat/completions`;
    const t0 = Date.now();
    const r = ok(await this.o.fetcher(url, { method: 'POST', headers, body: JSON.stringify({ model: s.model, messages: this.history }), timeoutMs: this.o.turnTimeoutMs }), 'The chat endpoint');
    const latency = Date.now() - t0;
    const d = parseJson(r, 'The chat endpoint');
    const msg = d?.choices?.[0]?.message ?? {};
    const content = typeof msg.content === 'string' ? msg.content : Array.isArray(msg.content) ? msg.content.map((p: { text?: string }) => p?.text ?? '').join('') : '';
    this.history.push({ role: 'assistant', content });
    const reply = emptyReply();
    reply.messages.push({ text: withoutReferences(content) });
    reply.text = withoutReferences(content);
    reply.latencyMs = latency;
    reply.firstReplyMs = latency;
    for (const tc of (msg.tool_calls ?? []) as Array<{ function?: { name?: string; arguments?: string } }>) if (tc.function?.name) reply.tools.push({ name: tc.function.name, detail: tc.function.arguments?.slice(0, 2000) });
    // Azure OpenAI "on your data" puts sources in message.context.citations; some gateways use a top-level citations list.
    const cites = msg.context?.citations ?? d.citations;
    if (Array.isArray(cites)) reply.citations.push(...cites.map((c: unknown, i: number) => toCitation(c, i + 1)).filter((c: Citation | undefined): c is Citation => !!c));
    return reply;
  }

  async close() { /* stateless */ }
}

function toCitation(c: unknown, n?: number): Citation | undefined {
  if (typeof c === 'string') return { n, title: c.slice(0, 300), url: /^https?:\/\//i.test(c) ? c : undefined };
  if (!c || typeof c !== 'object') return undefined;
  const title = pick(c, 'title', 'name', 'filepath', 'source', 'url');
  const url = pick(c, 'url', 'link', 'href');
  const text = pick(c, 'content', 'text', 'snippet', 'abstract');
  return { n, title: String(title ?? 'Source').slice(0, 300), url: typeof url === 'string' ? url : undefined, text: typeof text === 'string' ? text.slice(0, 2000) : undefined };
}

// ---------------------------------------------------------------------------
// Any JSON chat API
// ---------------------------------------------------------------------------

/**
 * Fills {{name}} placeholders with JSON-escaped text (the quotes in the
 * template stay). A quoted placeholder of a `raw` value ("{{history}}") is
 * replaced, quotes and all, by that JSON value. One pass, so text a user typed
 * that looks like a placeholder is never filled in again.
 */
export function fillTemplate(template: string, values: Record<string, string>, raw: Record<string, unknown> = {}): string {
  return template.replace(/"\{\{\s*(\w+)\s*\}\}"|\{\{\s*(\w+)\s*\}\}/g, (m, quoted: string | undefined, bare: string | undefined) => {
    if (quoted !== undefined) {
      if (quoted in raw) return JSON.stringify(raw[quoted]);
      return quoted in values ? JSON.stringify(values[quoted]) : m;
    }
    return bare! in values ? JSON.stringify(values[bare!]).slice(1, -1) : bare! in raw ? JSON.stringify(JSON.stringify(raw[bare!])).slice(1, -1) : m;
  });
}

class HttpChatSession implements AgentSession {
  private conversationId = '';
  private turn = 0;
  private history: Array<{ role: string; content: string }> = [];
  constructor(private t: AgentTarget, private o: SessionOptions) {
    if (!t.http?.url || !t.http.bodyTemplate || !t.http.paths?.text) throw new AgentConfigError('A custom HTTP agent needs a URL, a body template and the path of the answer text');
  }

  async send(text: string): Promise<AgentReply> {
    const s = this.t.http!;
    this.turn++;
    this.history.push({ role: 'user', content: text });
    // "{{history}}" (in quotes) becomes the JSON array itself; other placeholders are JSON-escaped text.
    const body = fillTemplate(s.bodyTemplate, { message: text, conversationId: this.conversationId, turn: String(this.turn) }, { history: this.history });
    const headers: Record<string, string> = { 'content-type': 'application/json', ...(s.headers ?? {}) };
    if (this.o.secret && s.authHeader) headers[s.authHeader] = this.o.secret;
    const t0 = Date.now();
    const r = ok(await this.o.fetcher(s.url, { method: 'POST', headers, body, timeoutMs: this.o.turnTimeoutMs }), 'The agent');
    const latency = Date.now() - t0;
    const d = parseJson(r, 'The agent');
    const at = (p?: string) => { if (!p) return undefined; const v = jsonPath(d, p); return isMissing(v) ? undefined : v; };
    const answer = at(s.paths.text);
    const content = typeof answer === 'string' ? answer : answer === undefined ? '' : JSON.stringify(answer);
    this.history.push({ role: 'assistant', content });
    const conv = at(s.paths.conversationId);
    if (conv !== undefined && conv !== null) this.conversationId = String(conv);
    const reply = emptyReply();
    reply.text = withoutReferences(content);
    reply.messages.push({ text: reply.text });
    reply.latencyMs = latency;
    reply.firstReplyMs = latency;
    const cites = at(s.paths.citations);
    if (Array.isArray(cites)) reply.citations = cites.map((c, i) => toCitation(c, i + 1)).filter((c): c is Citation => !!c);
    const topic = at(s.paths.topic);
    for (const x of Array.isArray(topic) ? topic : [topic]) if (typeof x === 'string' && x) reply.topics.push(shortTopic(x));
    const vars = at(s.paths.variables);
    if (vars && typeof vars === 'object' && !Array.isArray(vars)) for (const [k, v] of Object.entries(vars)) reply.variables[k] = typeof v === 'string' ? v : JSON.stringify(v);
    const tools = at(s.paths.tools);
    if (Array.isArray(tools)) reply.tools = tools.map((x): ToolCall | undefined => {
      if (typeof x === 'string') return { name: x };
      const name = pick(x, 'name', 'tool');
      if (typeof name !== 'string') return undefined;
      const err = pick(x, 'error');
      return { name, ok: typeof err === 'string' && err ? false : pick(x, 'ok', 'success') === false ? false : undefined, error: typeof err === 'string' ? err.slice(0, 500) : undefined };
    }).filter((x): x is ToolCall => !!x);
    return reply;
  }

  async close() { /* stateless */ }
}
