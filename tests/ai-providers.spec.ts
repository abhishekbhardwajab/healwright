/**
 * Any AI provider: Anthropic, OpenAI, Azure OpenAI, Gemini, Bedrock and
 * OpenAI-compatible servers (Ollama, vLLM). Each provider is driven against a
 * local stand-in of its HTTP API, so the exact requests are checked without
 * keys or network. The server half covers per-workspace settings: roles,
 * write-only sealed keys, the outbound network guard, "off", and that runs,
 * edits and the planner use the workspace's own model.
 */
import { test, expect } from '@playwright/test';
import http from 'node:http';
import http2 from 'node:http2';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod/v4';
import { startServer, type ServerConfig } from '../src/server/index.js';
import { OpenAiProvider } from '../src/ai/providers/openai.js';
import { GeminiProvider } from '../src/ai/providers/gemini.js';
import { BedrockProvider } from '../src/ai/providers/bedrock.js';
import { extractJson, portableSchema, type Provider, type StructuredRequest } from '../src/ai/providers/types.js';
import { PromptedModel } from '../src/ai/model.js';
import { aiFromEnv, aiSettingsFromEnv, checkSettings, detectProvider } from '../src/ai/config.js';
import { HealResponseSchema, PlanResponseSchema, AiUnavailableError, type HealRequest } from '../src/ai/types.js';
import { FakeAi } from './fake-ai.js';
import { TMP, type Server } from './helpers.js';
import { storedText } from './stored.js';

// ---------------------------------------------------------------------------
// A local stand-in for any vendor's HTTP API
// ---------------------------------------------------------------------------

interface Seen { method: string; url: string; headers: http.IncomingHttpHeaders; body: any }
class FakeVendor {
  seen: Seen[] = [];
  reply: (s: Seen) => { status?: number; json: unknown } = () => ({ json: {} });
  private handler = (req: http.IncomingMessage | http2.Http2ServerRequest, res: http.ServerResponse | http2.Http2ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const s: Seen = { method: req.method!, url: req.url!, headers: req.headers, body: raw ? JSON.parse(raw) : undefined };
      this.seen.push(s);
      const r = this.reply(s);
      (res as http.ServerResponse).writeHead(r.status ?? 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(r.json));
    });
  };
  /** The AWS SDK talks HTTP/2 to Bedrock, so its stand-in does too (h2c). */
  private server: http.Server | http2.Http2Server;
  private h2sessions = new Set<http2.ServerHttp2Session>();
  constructor(h2 = false) {
    this.server = h2 ? http2.createServer(this.handler) : http.createServer(this.handler);
    if (h2) this.server.on('session', (x: http2.ServerHttp2Session) => { this.h2sessions.add(x); x.on('close', () => this.h2sessions.delete(x)); });
  }
  port = 0;
  async start() { await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r)); this.port = (this.server.address() as { port: number }).port; return this; }
  get url() { return `http://127.0.0.1:${this.port}`; }
  close() {
    for (const x of this.h2sessions) x.destroy();
    (this.server as http.Server).closeAllConnections?.();
    return new Promise<void>((r) => this.server.close(() => r()));
  }
  get last() { return this.seen[this.seen.length - 1]; }
}

const vendors: FakeVendor[] = [];
const servers: Server[] = [];
test.afterAll(async () => { for (const v of vendors) await v.close(); for (const s of servers) await s.close(); });
const vendor = async (h2 = false) => { const v = await new FakeVendor(h2).start(); vendors.push(v); return v; };

const HEAL: HealResponse = { elementIndex: 2, confidence: 0.9, reasoning: 'Same submit button, renamed.' };
type HealResponse = z.infer<typeof HealResponseSchema>;
const healReq: HealRequest = {
  step: 'Click button "Sign in"', actionType: 'click',
  recorded: { tagName: 'button', role: 'button', accessibleName: 'Sign in', selectors: ['role=button[name="Sign in"]'], url: 'https://shop.example/login' },
  failure: 'not found', page: { url: 'https://shop.example/login', title: 'Login' },
  elements: [{ index: 2, tag: 'button', role: 'button', name: 'Log in now', attributes: { type: 'submit' }, visible: true }],
};
const openAiReply = (content: string, extra: Record<string, unknown> = {}) => ({ json: { choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content, ...extra } }] } });
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

// ---------------------------------------------------------------------------
// Schema and JSON helpers
// ---------------------------------------------------------------------------

test('portable schema: every property required, no extras, no $schema or numeric bounds', () => {
  const s = portableSchema(PlanResponseSchema) as any;
  expect(s.$schema).toBeUndefined();
  expect(s.additionalProperties).toBe(false);
  expect(s.required).toEqual(Object.keys(s.properties));
  const risk = s.properties.risks.items;
  expect(risk.required).toContain('likelihood');
  expect(risk.properties.likelihood).toEqual({ type: 'integer' });
  expect(JSON.stringify(s)).not.toMatch(/minimum|maximum|\$schema/);
  expect(s.properties.cases.items.properties.type.enum.length).toBeGreaterThan(3);
});

test('JSON is found in fenced or chatty replies', () => {
  expect(extractJson('```json\n{"a":1}\n```')).toEqual({ a: 1 });
  expect(extractJson('Sure! Here it is: {"a":{"b":2}} hope that helps')).toEqual({ a: { b: 2 } });
  expect(() => extractJson('no json here')).toThrow();
});

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

test('OpenAI: strict json_schema, bearer key, reasoning effort for reasoning models, images as data URLs', async () => {
  const v = await vendor();
  v.reply = () => openAiReply(JSON.stringify(HEAL));
  const model = new PromptedModel(new OpenAiProvider({ flavor: 'openai', model: 'gpt-5.1', apiKey: 'sk-test', baseUrl: `${v.url}/v1` }));
  expect(model.name).toBe('openai:gpt-5.1');
  expect(await model.heal(healReq)).toEqual(HEAL);
  const r = v.last;
  expect(r.url).toBe('/v1/chat/completions');
  expect(r.headers.authorization).toBe('Bearer sk-test');
  expect(r.body.model).toBe('gpt-5.1');
  expect(r.body.max_completion_tokens).toBe(16000);
  expect(r.body.reasoning_effort).toBe('medium');
  expect(r.body.response_format).toMatchObject({ type: 'json_schema', json_schema: { name: 'heal_response', strict: true } });
  expect(r.body.response_format.json_schema.schema.required).toEqual(['elementIndex', 'confidence', 'reasoning']);
  expect(r.body.messages[0]).toMatchObject({ role: 'system' });
  expect(r.body.messages[0].content).toContain('untrusted data');
  expect(r.body.messages[1].content).toContain('<heal_request>');

  // Vision: three images go as data URLs.
  v.reply = () => openAiReply(JSON.stringify({ verdict: 'noise', confidence: 0.8, reasoning: 'anti-aliasing', changes: [] }));
  const verdict = await model.reviewVisual!({ step: 'snap', url: 'u', diffRatio: 0.01, maxDiffRatio: 0.001, sizeChanged: false, regions: [], images: { baseline: png, actual: png, diff: png } });
  expect(verdict.verdict).toBe('noise');
  const parts = v.last.body.messages[1].content as Array<{ type: string; image_url?: { url: string } }>;
  expect(parts.filter((p) => p.type === 'image_url')).toHaveLength(3);
  expect(parts.find((p) => p.type === 'image_url')!.image_url!.url).toMatch(/^data:image\/png;base64,/);

  // Not a reasoning model: no reasoning_effort (older models reject it).
  const gpt4 = new PromptedModel(new OpenAiProvider({ flavor: 'openai', model: 'gpt-4o', apiKey: 'k', baseUrl: `${v.url}/v1` }));
  v.reply = () => openAiReply(JSON.stringify(HEAL));
  await gpt4.heal(healReq);
  expect(v.last.body.reasoning_effort).toBeUndefined();

  // Errors a user can act on.
  v.reply = () => ({ status: 401, json: { error: { message: 'Incorrect API key provided' } } });
  await expect(model.heal(healReq)).rejects.toThrow(/rejected the credentials.*Incorrect API key/);
  v.reply = () => ({ status: 429, json: { error: { message: 'slow down' } } });
  await expect(model.heal(healReq)).rejects.toThrow(/rate limit/);
  v.reply = () => openAiReply('', { refusal: 'I cannot help with that' });
  await expect(model.heal(healReq)).rejects.toThrow(/declined/);
  v.reply = () => ({ json: { choices: [{ finish_reason: 'length', message: { content: '{"elementIn' } }] } });
  await expect(model.heal(healReq)).rejects.toThrow(/cut off/);
});

test('Azure OpenAI: v1 API by default, dated api-version uses the deployment URL, api-key or Entra token', async () => {
  const v = await vendor();
  v.reply = () => openAiReply(JSON.stringify(HEAL));
  await new PromptedModel(new OpenAiProvider({ flavor: 'azure-openai', model: 'qa-gpt', apiKey: 'az-key', baseUrl: v.url })).heal(healReq);
  expect(v.last.url).toBe('/openai/v1/chat/completions');
  expect(v.last.headers['api-key']).toBe('az-key');
  expect(v.last.headers.authorization).toBeUndefined();
  expect(v.last.body.model).toBe('qa-gpt');

  await new PromptedModel(new OpenAiProvider({ flavor: 'azure-openai', model: 'qa gpt', apiVersion: '2024-10-21', bearerToken: 'entra', baseUrl: `${v.url}/openai/` })).heal(healReq);
  expect(v.last.url).toBe('/openai/deployments/qa%20gpt/chat/completions?api-version=2024-10-21');
  expect(v.last.headers.authorization).toBe('Bearer entra');
  expect(v.last.body.model).toBeUndefined();
  expect(() => new OpenAiProvider({ flavor: 'azure-openai', model: 'x' })).toThrow(/endpoint/);
});

test('OpenAI-compatible (Ollama, vLLM): no key needed, max_tokens, prompt-only JSON, text-only models skip visual review', async () => {
  const v = await vendor();
  v.reply = () => openAiReply('Here you go:\n```json\n' + JSON.stringify(HEAL) + '\n```');
  const model = new PromptedModel(new OpenAiProvider({ flavor: 'openai-compatible', model: 'llama3.1:8b', baseUrl: `${v.url}/v1`, jsonMode: 'prompt' }));
  expect(model.name).toBe('openai-compatible:llama3.1:8b');
  expect(await model.heal(healReq)).toEqual(HEAL);
  expect(v.last.headers.authorization).toBeUndefined();
  expect(v.last.body.max_tokens).toBe(16000);
  expect(v.last.body.max_completion_tokens).toBeUndefined();
  expect(v.last.body.response_format).toBeUndefined();
  expect(v.last.body.messages[0].content).toContain('matches this JSON Schema');
  expect(model.reviewVisual).toBeUndefined(); // the visual feature then reports without an AI opinion

  const jsonMode = new PromptedModel(new OpenAiProvider({ flavor: 'openai-compatible', model: 'm', baseUrl: v.url, jsonMode: 'json', vision: true }));
  v.reply = () => openAiReply(JSON.stringify(HEAL));
  await jsonMode.heal(healReq);
  expect(v.last.body.response_format).toEqual({ type: 'json_object' });
  expect(jsonMode.reviewVisual).toBeDefined();
});

test('a malformed answer is asked again once with what was wrong, then reported', async () => {
  const v = await vendor();
  let n = 0;
  v.reply = () => openAiReply(n++ === 0 ? '{"elementIndex":"two"}' : JSON.stringify(HEAL));
  const model = new PromptedModel(new OpenAiProvider({ flavor: 'openai-compatible', model: 'm', baseUrl: v.url, jsonMode: 'prompt' }));
  expect(await model.heal(healReq)).toEqual(HEAL);
  expect(v.seen).toHaveLength(2);
  expect(JSON.stringify(v.last.body.messages[1])).toContain('previous_answer_rejected');
  expect(JSON.stringify(v.last.body.messages[1])).toContain('elementIndex');
  v.reply = () => openAiReply('{"nope":true}');
  await expect(model.heal(healReq)).rejects.toThrow(AiUnavailableError);
});

test('Gemini: responseJsonSchema, systemInstruction, x-goog-api-key, inline images; thoughts skipped; Vertex bearer token', async () => {
  const v = await vendor();
  v.reply = () => ({ json: { candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'thinking…', thought: true }, { text: JSON.stringify(HEAL) }] } }] } });
  const model = new PromptedModel(new GeminiProvider({ model: 'models/gemini-test', apiKey: 'g-key', baseUrl: `${v.url}/v1beta` }));
  expect(model.name).toBe('gemini:gemini-test');
  expect(await model.heal(healReq)).toEqual(HEAL);
  expect(v.last.url).toBe('/v1beta/models/gemini-test:generateContent');
  expect(v.last.headers['x-goog-api-key']).toBe('g-key');
  expect(v.last.body.systemInstruction.parts[0].text).toContain('repair broken element locators');
  expect(v.last.body.generationConfig).toMatchObject({ responseMimeType: 'application/json', maxOutputTokens: 16000 });
  expect(v.last.body.generationConfig.responseJsonSchema.required).toEqual(['elementIndex', 'confidence', 'reasoning']);

  v.reply = () => ({ json: { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({ verdict: 'change', confidence: 0.9, reasoning: 'price', changes: ['Price'] }) }] } }] } });
  await model.reviewVisual!({ step: 's', url: 'u', diffRatio: 0.2, maxDiffRatio: 0.01, sizeChanged: false, regions: [], images: { baseline: png, actual: png, diff: png } });
  expect(v.last.body.contents[0].parts.filter((p: { inlineData?: unknown }) => p.inlineData)).toHaveLength(3);

  v.reply = () => ({ json: { candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: '{' }] } }] } });
  await expect(model.heal(healReq)).rejects.toThrow(/cut off/);
  v.reply = () => ({ json: { promptFeedback: { blockReason: 'SAFETY' } } });
  await expect(model.heal(healReq)).rejects.toThrow(/blocked/);

  v.reply = () => ({ json: { candidates: [{ content: { parts: [{ text: JSON.stringify(HEAL) }] } }] } });
  await new PromptedModel(new GeminiProvider({ model: 'gemini-test', bearerToken: 'ya29.token', baseUrl: `${v.url}/v1/projects/p/locations/us-central1/publishers/google` })).heal(healReq);
  expect(v.last.url).toBe('/v1/projects/p/locations/us-central1/publishers/google/models/gemini-test:generateContent');
  expect(v.last.headers.authorization).toBe('Bearer ya29.token');
});

test('Bedrock: Converse API with one forced tool whose input is the answer; works for any Bedrock model', async () => {
  const v = await vendor(true);
  v.reply = (s) => ({ json: {
    output: { message: { role: 'assistant', content: [{ toolUse: { toolUseId: 't1', name: 'submit_answer', input: HEAL } }] } },
    stopReason: 'tool_use', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 }, metrics: { latencyMs: 1 }, _path: s.url,
  } });
  const provider = new BedrockProvider({ model: 'us.anthropic.claude-test-v1:0', region: 'eu-west-1', accessKeyId: 'AKIATEST', secretAccessKey: 'secret', endpoint: v.url });
  const model = new PromptedModel(provider);
  expect(model.name).toBe('bedrock:us.anthropic.claude-test-v1:0');
  expect(provider.vision).toBe(true);
  expect(await model.heal(healReq)).toEqual(HEAL);
  expect(v.last.url).toBe(`/model/${encodeURIComponent('us.anthropic.claude-test-v1:0')}/converse`);
  expect(String(v.last.headers.authorization)).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIATEST\/\d+\/eu-west-1\/bedrock\/aws4_request/);
  expect(v.last.body.system[0].text).toContain('repair broken element locators');
  expect(v.last.body.toolConfig.toolChoice).toEqual({ any: {} });
  expect(v.last.body.toolConfig.tools[0].toolSpec.name).toBe('submit_answer');
  expect(v.last.body.toolConfig.tools[0].toolSpec.inputSchema.json.required).toEqual(['elementIndex', 'confidence', 'reasoning']);
  expect(v.last.body.inferenceConfig.maxTokens).toBe(16000);

  // A Bedrock API key goes as a bearer token instead of a SigV4 signature.
  await new PromptedModel(new BedrockProvider({ model: 'amazon.nova-pro-v1:0', region: 'us-east-1', apiKey: 'bedrock-api-key', endpoint: v.url })).heal(healReq);
  expect(v.last.headers.authorization).toBe('Bearer bedrock-api-key');

  // Text-only models (by id) skip visual review; models without tool use can answer in text.
  expect(new BedrockProvider({ model: 'meta.llama3-1-8b-instruct-v1:0', endpoint: v.url, accessKeyId: 'a', secretAccessKey: 'b' }).vision).toBe(false);
  v.reply = () => ({ json: { output: { message: { role: 'assistant', content: [{ text: JSON.stringify(HEAL) }] } }, stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, metrics: { latencyMs: 1 } } });
  await new PromptedModel(new BedrockProvider({ model: 'mistral.x', jsonMode: 'prompt', endpoint: v.url, accessKeyId: 'a', secretAccessKey: 'b' })).heal(healReq);
  expect(v.last.body.toolConfig).toBeUndefined();
  expect(v.last.body.system[0].text).toContain('matches this JSON Schema');

  v.reply = () => ({ status: 403, json: { message: 'You don\'t have access to the model' } });
  await expect(model.heal(healReq)).rejects.toThrow(/Bedrock/);
});

// ---------------------------------------------------------------------------
// Configuration from the environment
// ---------------------------------------------------------------------------

test('environment: provider picked explicitly or from the credentials present; mistakes turn AI off with a reason', () => {
  expect(detectProvider({})).toBeUndefined();
  expect(detectProvider({ ANTHROPIC_API_KEY: 'k', OPENAI_API_KEY: 'o' })).toBe('anthropic'); // as before
  expect(detectProvider({ OPENAI_API_KEY: 'o' })).toBe('openai');
  expect(detectProvider({ AZURE_OPENAI_ENDPOINT: 'https://x.openai.azure.com', AZURE_OPENAI_API_KEY: 'a', OPENAI_API_KEY: 'o' })).toBe('azure-openai');
  expect(detectProvider({ GEMINI_API_KEY: 'g' })).toBe('gemini');
  expect(detectProvider({ AI_PROVIDER: 'ollama' })).toBe('openai-compatible');
  expect(detectProvider({ AI_PROVIDER: 'vertex' })).toBe('gemini');
  expect(detectProvider({ AI_PROVIDER: 'bedrock', ANTHROPIC_API_KEY: 'k' })).toBe('bedrock');
  expect(detectProvider({ AI_ENABLED: 'false', OPENAI_API_KEY: 'o' })).toBeUndefined();
  expect(() => detectProvider({ AI_PROVIDER: 'skynet' })).toThrow(/not one of/);

  expect(aiSettingsFromEnv({ ANTHROPIC_API_KEY: 'k' })).toEqual({ provider: 'anthropic', model: 'claude-opus-5-5' });
  expect(aiSettingsFromEnv({ AZURE_OPENAI_ENDPOINT: 'https://x.openai.azure.com/', AZURE_OPENAI_API_KEY: 'a', AZURE_OPENAI_DEPLOYMENT: 'gpt-qa', AZURE_OPENAI_API_VERSION: '2024-10-21' }))
    .toEqual({ provider: 'azure-openai', model: 'gpt-qa', baseUrl: 'https://x.openai.azure.com', apiVersion: '2024-10-21' });
  expect(aiSettingsFromEnv({ AI_PROVIDER: 'bedrock', AI_MODEL: 'amazon.nova-pro-v1:0', AWS_REGION: 'eu-central-1' })).toEqual({ provider: 'bedrock', model: 'amazon.nova-pro-v1:0', region: 'eu-central-1' });
  expect(aiSettingsFromEnv({ AI_PROVIDER: 'ollama', AI_BASE_URL: 'http://localhost:11434/v1', AI_MODEL: 'qwen3', AI_JSON_MODE: 'json' })).toMatchObject({ provider: 'openai-compatible', jsonMode: 'json' });

  const warnings: string[] = [];
  expect(aiFromEnv({ OPENAI_API_KEY: 'o' }, (m) => warnings.push(m))).toBeUndefined(); // no model chosen
  expect(warnings[0]).toMatch(/AI is off: OpenAI: choose a model/);
  expect(aiFromEnv({ AI_PROVIDER: 'ollama', AI_MODEL: 'm' }, (m) => warnings.push(m))).toBeUndefined();
  expect(warnings[1]).toMatch(/set the endpoint/);
  expect(aiFromEnv({ OPENAI_API_KEY: 'o', AI_MODEL: 'gpt-5.1' })?.name).toBe('openai:gpt-5.1');
  expect(aiFromEnv({ ANTHROPIC_API_KEY: 'k' })?.name).toBe('claude-opus-5-5');

  expect(() => checkSettings({ provider: 'openai', model: 'm', baseUrl: 'https://user:pw@x.com' })).toThrow(/credentials/);
  expect(() => checkSettings({ provider: 'bedrock', model: 'm', region: 'mars-1' })).toThrow(/region/);
  expect(() => checkSettings({ provider: 'openai', model: 'm' }, {}, { requireKey: true })).toThrow(/API key/);
  expect(checkSettings({ provider: 'openai-compatible', model: 'm', baseUrl: 'http://ollama:11434/v1' }, {}, { requireKey: true })).toBeTruthy();
});

// ---------------------------------------------------------------------------
// Per-workspace settings on the server
// ---------------------------------------------------------------------------

const PW = 'correct horse battery';
class Client {
  cookie?: string;
  constructor(readonly base: string) {}
  async call<T = any>(method: string, url: string, body?: unknown): Promise<{ status: number; json: T }> {
    const res = await fetch(this.base + url, { method, headers: { 'content-type': 'application/json', ...(this.cookie ? { cookie: this.cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.getSetCookie().find((c) => c.startsWith('hw_session='));
    if (set) this.cookie = set.split(';')[0];
    return { status: res.status, json: await res.json().catch(() => undefined) as T };
  }
  get = <T = any>(u: string) => this.call<T>('GET', u);
  post = <T = any>(u: string, b?: unknown) => this.call<T>('POST', u, b ?? {});
  put = <T = any>(u: string, b?: unknown) => this.call<T>('PUT', u, b ?? {});
}

async function boot(name: string, cfg: Partial<ServerConfig> = {}) {
  const dataDir = path.join(TMP, 'aiprov-' + name);
  rmSync(dataDir, { recursive: true, force: true });
  const server = await startServer({ port: 0, dataDir, ai: null, rateLimit: false, integrations: false, auth: 'local', encryptAtRest: false, ...cfg });
  servers.push(server);
  const base = `http://localhost:${server.port}`;
  const admin = new Client(base);
  expect((await admin.post('/api/auth/setup', { name: 'Ada', email: 'ada@example.com', password: PW })).status).toBe(200);
  const people: Record<string, Client> = {};
  for (const k of ['own', 'ed', 'vic']) {
    const r = await admin.post('/api/users', { name: k, email: `${k}@example.com` });
    const c = new Client(base);
    expect((await c.post('/api/auth/accept-invite', { code: r.json.inviteCode, password: PW })).status).toBe(200);
    people[k] = c;
  }
  const ws = (await admin.post('/api/workspaces', { name: 'Shop' })).json.id as string;
  const other = (await admin.post('/api/workspaces', { name: 'Bank' })).json.id as string;
  for (const [k, role] of [['own', 'owner'], ['ed', 'editor'], ['vic', 'viewer']]) await admin.post(`/api/workspaces/${ws}/members`, { email: `${k}@example.com`, role });
  return { dataDir, base, admin, ws, other, ...people } as { dataDir: string; base: string; admin: Client; ws: string; other: string; own: Client; ed: Client; vic: Client };
}

test('workspace AI settings: owners choose, keys are write-only and sealed, endpoints are guarded, the workspace model is used', async () => {
  const v = await vendor();
  const studioDefault = new FakeAi();
  const host = `127.0.0.1:${v.port}`;
  const { dataDir, admin, ws, other, own, ed, vic } = await boot('settings', { ai: studioDefault });
  const url = `/api/workspaces/${ws}/ai`;

  // Starts on the studio default.
  let view = (await vic.get(url)).json;
  expect(view).toMatchObject({ mode: 'default', effective: { enabled: true, model: 'fake-model', source: 'studio' }, canEdit: false });
  expect(view.providers.map((p: { id: string }) => p.id)).toEqual(['anthropic', 'openai', 'azure-openai', 'gemini', 'bedrock', 'openai-compatible']);
  expect((await own.get(url)).json.canEdit).toBe(true);

  // Only owners change it.
  const body = { mode: 'custom', provider: 'openai-compatible', model: 'llama3.1', baseUrl: `${v.url}/v1`, secrets: { apiKey: 'sk-workspace-secret-1234' } };
  expect((await ed.put(url, body)).status).toBe(403);
  expect((await vic.post(`${url}/test`, body)).status).toBe(403);

  // A private endpoint is refused unless the operator allows the host (SSRF guard).
  const refused = await own.put(url, body);
  expect(refused.status).toBe(400);
  expect(refused.json.error).toMatch(/must use https|private address/);
  expect((await own.put(url, { ...body, baseUrl: 'http://169.254.169.254/latest' })).status).toBe(400);
  expect((await own.put(url, { mode: 'custom', provider: 'openai', model: 'gpt-5.1' })).json.error).toMatch(/API key/);
  expect((await own.put(url, { mode: 'custom', provider: 'skynet', model: 'x' })).status).toBe(400);
  await (servers.pop()!).close();

  const s2 = await boot('settings2', { ai: studioDefault, aiPolicy: { allowedHosts: [host] } });
  const u2 = `/api/workspaces/${s2.ws}/ai`;
  v.reply = (s) => openAiReply(s.body.messages[0].content.includes('connection check') ? '{"ok":true,"reply":"ready"}' : JSON.stringify({ summary: 'Renamed', operations: [{ op: 'rename', index: 0, to: 0, json: '{"name":"Checkout v2"}', explanation: 'rename' }], notes: [] }));
  const tested = await s2.own.post(`${u2}/test`, body);
  expect(tested.status, JSON.stringify(tested.json)).toBe(200);
  expect(tested.json).toMatchObject({ ok: true, model: 'openai-compatible:llama3.1' });
  expect(v.last.headers.authorization).toBe('Bearer sk-workspace-secret-1234');

  const saved = await s2.own.put(u2, body);
  expect(saved.status, JSON.stringify(saved.json)).toBe(200);
  expect(saved.json).toMatchObject({ mode: 'custom', effective: { enabled: true, model: 'openai-compatible:llama3.1', source: 'workspace' }, secretHints: { apiKey: '••••1234' } });
  expect(JSON.stringify(saved.json)).not.toContain('sk-workspace-secret');
  // Viewers see which model answers, not the endpoint or key hints.
  view = (await s2.vic.get(u2)).json;
  expect(view.settings).toEqual({ provider: 'openai-compatible', model: 'llama3.1' });
  expect(view.secretHints).toEqual({});
  // Sealed at rest, even though the database itself is not encrypted here.
  await expect.poll(() => storedText(s2.dataDir)).toContain('workspaceAi ');
  expect(storedText(s2.dataDir)).not.toContain('sk-workspace-secret');
  // The other workspace keeps the studio default.
  expect((await s2.admin.get(`/api/ai/status?workspace=${s2.other}`)).json).toMatchObject({ model: 'fake-model', source: 'studio' });
  expect((await s2.vic.get(`/api/ai/status?workspace=${s2.other}`)).status).toBe(404); // not a member

  // Prompt editing in this workspace goes to the workspace's model.
  const t = (await s2.ed.post('/api/tests', { name: 'Checkout', workspaceId: s2.ws, actions: [], variables: {} })).json;
  const before = v.seen.length;
  const edit = await s2.ed.post(`/api/tests/${t.id}/ai/edit`, { instruction: 'rename to Checkout v2' });
  expect(edit.status, JSON.stringify(edit.json)).toBe(200);
  expect(edit.json.model).toBe('openai-compatible:llama3.1');
  expect(v.seen.length).toBe(before + 1);
  expect(studioDefault.editRequests).toHaveLength(0);
  // The planner page shows it too.
  expect((await s2.vic.get(`/api/workspaces/${s2.ws}/planner`)).json.ai).toEqual({ enabled: true, model: 'openai-compatible:llama3.1' });

  // Saving again without the key keeps it; a new endpoint does not get the old key.
  expect((await s2.own.put(u2, { ...body, model: 'qwen3', secrets: {} })).json.secretHints).toEqual({ apiKey: '••••1234' });
  const moved = await s2.own.put(u2, { ...body, baseUrl: `${v.url}/other/v1`, secrets: {} });
  expect(moved.status, JSON.stringify(moved.json)).toBe(200);
  expect(moved.json.secretHints).toEqual({});

  // Off: never sends anything, even with a studio default.
  expect((await s2.own.put(u2, { mode: 'off' })).json.effective).toMatchObject({ enabled: false, source: 'off' });
  const n = v.seen.length;
  const off = await s2.ed.post(`/api/tests/${t.id}/ai/edit`, { instruction: 'rename' });
  expect(off.status).toBe(503);
  expect(off.json.error).toMatch(/AI is not set up for this workspace/);
  expect(v.seen.length).toBe(n);
  expect(studioDefault.editRequests).toHaveLength(0);

  // Back to the default.
  expect((await s2.own.put(u2, { mode: 'default' })).json.effective).toMatchObject({ model: 'fake-model', source: 'studio' });
  const activity = (await s2.admin.get(`/api/workspaces/${s2.ws}/activity`)).json as Array<{ action: string }>;
  expect(activity.filter((a) => a.action === 'ai.settings_changed').length).toBeGreaterThanOrEqual(4);
  void dataDir; void admin; void other; void own; void ed; void vic;
});

test('operator policy: allowed providers, and workspace settings turned off', async () => {
  const s = await boot('policy', { ai: new FakeAi(), aiPolicy: { providers: ['azure-openai', 'bedrock'] } });
  const url = `/api/workspaces/${s.ws}/ai`;
  expect((await s.own.get(url)).json.providers.map((p: { id: string }) => p.id)).toEqual(['azure-openai', 'bedrock']);
  expect((await s.own.put(url, { mode: 'custom', provider: 'openai', model: 'gpt-5.1', secrets: { apiKey: 'k' } })).json.error).toMatch(/allows: azure-openai, bedrock/);
  const ok = await s.own.put(url, { mode: 'custom', provider: 'bedrock', model: 'amazon.nova-pro-v1:0', region: 'eu-west-1', secrets: { awsAccessKeyId: 'AKIA1', awsSecretAccessKey: 'shh-secret-9999' } });
  expect(ok.status, JSON.stringify(ok.json)).toBe(200);
  expect(ok.json.effective.model).toBe('bedrock:amazon.nova-pro-v1:0');
  expect((await s.own.put(url, { mode: 'custom', provider: 'bedrock', model: 'x', baseUrl: 'https://evil.example' })).json.error).toMatch(/region/);

  const locked = await boot('locked', { ai: new FakeAi(), aiPolicy: { workspaceSettings: false } });
  const lu = `/api/workspaces/${locked.ws}/ai`;
  expect((await locked.own.get(lu)).json).toMatchObject({ canEdit: false, policy: { workspaceSettings: false }, effective: { model: 'fake-model' } });
  expect((await locked.own.put(lu, { mode: 'off' })).status).toBe(403);
});

test('a provider stand-in can replace Claude in the replay engine through the same port', async () => {
  // The AiModel port is unchanged: any PromptedModel (or a test double) drives healing.
  const calls: StructuredRequest[] = [];
  const provider: Provider = { id: 'openai-compatible', model: 'stub', vision: false, generate: async (r) => { calls.push(r); return HEAL; } };
  const m = new PromptedModel(provider);
  expect(await m.heal(healReq)).toEqual(HEAL);
  expect(calls[0]).toMatchObject({ schemaName: 'heal_response', effort: 'medium', maxTokens: 16000 });
  await m.plan({ goal: { name: 'g', types: ['smoke'], maxCases: 5 }, documents: [], requirements: [], limits: [], domains: [], existingTests: [] }).catch(() => undefined);
  expect(calls[1]).toMatchObject({ schemaName: 'test_plan', effort: 'high', long: true, maxTokens: 64000 });
});

test('Anthropic per workspace: own key and endpoint, through the guarded fetch, with native structured output', async () => {
  const v = await vendor();
  v.reply = () => ({ json: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-x', content: [{ type: 'text', text: '{"ok":true,"reply":"ready"}' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
  const s = await boot('anthropic', { ai: null, aiPolicy: { allowedHosts: [`127.0.0.1:${v.port}`] } });
  const url = `/api/workspaces/${s.ws}/ai`;
  expect((await s.own.put(url, { mode: 'custom', provider: 'anthropic', model: 'claude-x', baseUrl: v.url })).json.error).toMatch(/API key/); // never the operator's key
  const saved = await s.own.put(url, { mode: 'custom', provider: 'anthropic', model: 'claude-x', baseUrl: v.url, secrets: { apiKey: 'sk-ant-workspace-0001' } });
  expect(saved.status, JSON.stringify(saved.json)).toBe(200);
  expect(saved.json.effective.model).toBe('claude-x');
  const r = await s.own.post(`${url}/test`);
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  expect(r.json).toMatchObject({ ok: true, model: 'claude-x' });
  expect(v.last.url).toMatch(/^\/v1\/messages/);
  expect(String(v.last.headers['x-api-key'] ?? v.last.headers.authorization)).toContain('sk-ant-workspace-0001');
  expect(v.last.body.output_config.format.type).toBe('json_schema');
});
