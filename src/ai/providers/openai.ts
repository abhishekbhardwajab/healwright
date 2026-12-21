import { AiUnavailableError } from '../types.js';
import { joinUrl, postJson } from './http.js';
import { extractJson, portableSchema, schemaInstructions, type FetchLike, type JsonMode, type Provider, type StructuredRequest } from './types.js';

/**
 * Every model behind the OpenAI Chat Completions API:
 *   openai             api.openai.com
 *   azure-openai       Azure OpenAI / Azure AI Foundry (v1 API, or a dated api-version)
 *   openai-compatible  anything that speaks the same API: Ollama, vLLM, LM Studio,
 *                      LiteLLM, OpenRouter, Groq, Together, Mistral, DeepSeek, xAI,
 *                      Vertex AI's OpenAI endpoint, a company's own gateway...
 */
export interface OpenAiOptions {
  flavor: 'openai' | 'azure-openai' | 'openai-compatible';
  /** Model id; for Azure the deployment name. */
  model: string;
  apiKey?: string;
  /** openai: default https://api.openai.com/v1. azure-openai: the resource endpoint, https://NAME.openai.azure.com. openai-compatible: required, e.g. http://localhost:11434/v1. */
  baseUrl?: string;
  /** Azure only: a dated api-version (e.g. 2024-10-21) uses the deployments URL. Left out, the v1 API is used. */
  apiVersion?: string;
  /** Azure only: a Microsoft Entra ID bearer token instead of an API key. */
  bearerToken?: string;
  jsonMode?: JsonMode;
  /** Send reasoning_effort. Default: on for OpenAI reasoning models (o-series, gpt-5), off elsewhere. */
  reasoningEffort?: boolean;
  /** Can the model read images? Default true for OpenAI and Azure, false for other servers (set it for vision models). */
  vision?: boolean;
  /** Extra headers, e.g. a gateway's tenant header. */
  headers?: Record<string, string>;
  fetch?: FetchLike;
  timeoutMs?: number;
}

const LABEL = { openai: 'OpenAI', 'azure-openai': 'Azure OpenAI', 'openai-compatible': 'The model server' } as const;

export class OpenAiProvider implements Provider {
  readonly id: OpenAiOptions['flavor'];
  readonly model: string;
  readonly vision: boolean;

  constructor(private o: OpenAiOptions) {
    if (!o.model) throw new AiUnavailableError(`${LABEL[o.flavor]}: set a model${o.flavor === 'azure-openai' ? ' (the deployment name)' : ''}.`);
    if (o.flavor !== 'openai' && !o.baseUrl) throw new AiUnavailableError(`${LABEL[o.flavor]}: set the endpoint URL.`);
    this.id = o.flavor;
    this.model = o.model;
    this.vision = o.vision ?? o.flavor !== 'openai-compatible';
  }

  private url(): string {
    const o = this.o;
    if (o.flavor === 'openai') return joinUrl(o.baseUrl || 'https://api.openai.com/v1', 'chat/completions');
    if (o.flavor === 'openai-compatible') return joinUrl(o.baseUrl!, 'chat/completions');
    const base = o.baseUrl!.replace(/\/openai(\/v1)?\/?$/, '');
    return o.apiVersion
      ? `${joinUrl(base, `openai/deployments/${encodeURIComponent(o.model)}/chat/completions`)}?api-version=${encodeURIComponent(o.apiVersion)}`
      : joinUrl(base, 'openai/v1/chat/completions');
  }

  private auth(): Record<string, string> {
    const o = this.o;
    if (o.flavor === 'azure-openai') return o.bearerToken ? { authorization: `Bearer ${o.bearerToken}` } : o.apiKey ? { 'api-key': o.apiKey } : {};
    return o.apiKey ? { authorization: `Bearer ${o.apiKey}` } : {};
  }

  async generate(req: StructuredRequest): Promise<unknown> {
    const o = this.o;
    const mode = o.jsonMode ?? 'schema';
    const schema = portableSchema(req.schema);
    const system = mode === 'schema' ? req.system : req.system + schemaInstructions(schema);
    const content = req.parts.map((p) => p.type === 'text'
      ? { type: 'text', text: p.text }
      : { type: 'image_url', image_url: { url: `data:${p.mediaType};base64,${p.data}` } });
    const userContent = content.length === 1 && content[0].type === 'text' ? (content[0] as { text: string }).text : content;
    const reasoning = o.reasoningEffort ?? (o.flavor !== 'openai-compatible' && /^(o\d|gpt-5)/i.test(o.model));
    const body: Record<string, unknown> = {
      ...(o.flavor === 'azure-openai' && o.apiVersion ? {} : { model: o.model }),
      messages: [{ role: 'system', content: system }, { role: 'user', content: userContent }],
      // OpenAI and Azure renamed max_tokens; other servers mostly know only the old name.
      ...(o.flavor === 'openai-compatible' ? { max_tokens: req.maxTokens } : { max_completion_tokens: req.maxTokens }),
      ...(reasoning ? { reasoning_effort: req.effort } : {}),
      ...(mode === 'schema' ? { response_format: { type: 'json_schema', json_schema: { name: req.schemaName, strict: true, schema } } } : {}),
      ...(mode === 'json' ? { response_format: { type: 'json_object' } } : {}),
    };
    const json = await postJson(o.fetch ?? (fetch as unknown as FetchLike), this.url(), { ...this.auth(), ...o.headers }, body, LABEL[o.flavor], o.timeoutMs);
    const choice = json?.choices?.[0];
    if (!choice) throw new AiUnavailableError(`${LABEL[o.flavor]} returned no answer.`);
    if (choice.message?.refusal) throw new AiUnavailableError('The model declined this request.');
    if (choice.finish_reason === 'length') throw new AiUnavailableError('The model response was cut off (max tokens).');
    if (choice.finish_reason === 'content_filter') throw new AiUnavailableError('The provider\'s content filter blocked the answer.');
    const text = typeof choice.message?.content === 'string' ? choice.message.content : Array.isArray(choice.message?.content) ? choice.message.content.map((c: { text?: string }) => c.text ?? '').join('') : '';
    try { return extractJson(text); } catch { throw new AiUnavailableError('The model returned an unparseable response.'); }
  }
}
