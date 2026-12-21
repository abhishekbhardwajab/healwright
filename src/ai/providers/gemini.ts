import { AiUnavailableError } from '../types.js';
import { joinUrl, postJson } from './http.js';
import { extractJson, portableSchema, schemaInstructions, type FetchLike, type JsonMode, type Provider, type StructuredRequest } from './types.js';

export interface GeminiOptions {
  model: string;
  /** Gemini API key (Google AI Studio). */
  apiKey?: string;
  /**
   * Default https://generativelanguage.googleapis.com/v1beta. For Vertex AI use
   * https://LOCATION-aiplatform.googleapis.com/v1/projects/PROJECT/locations/LOCATION/publishers/google
   * with bearerToken (an OAuth access token), or Vertex express mode with an API key.
   */
  baseUrl?: string;
  bearerToken?: string;
  /** schema (default): responseJsonSchema. json/prompt: JSON mime type only, schema in the prompt (older models). */
  jsonMode?: JsonMode;
  fetch?: FetchLike;
  timeoutMs?: number;
}

/** Google Gemini through the Gemini API (or Vertex AI), with JSON-schema output. */
export class GeminiProvider implements Provider {
  readonly id = 'gemini' as const;
  readonly model: string;
  readonly vision = true;

  constructor(private o: GeminiOptions) {
    if (!o.model) throw new AiUnavailableError('Gemini: set a model, e.g. a gemini-* model id.');
    this.model = o.model.replace(/^models\//, '');
  }

  async generate(req: StructuredRequest): Promise<unknown> {
    const o = this.o;
    const schema = portableSchema(req.schema);
    const native = (o.jsonMode ?? 'schema') === 'schema';
    const body = {
      systemInstruction: { parts: [{ text: native ? req.system : req.system + schemaInstructions(schema) }] },
      contents: [{ role: 'user', parts: req.parts.map((p) => p.type === 'text' ? { text: p.text } : { inlineData: { mimeType: p.mediaType, data: p.data } }) }],
      generationConfig: {
        responseMimeType: 'application/json',
        ...(native ? { responseJsonSchema: schema } : {}),
        maxOutputTokens: req.maxTokens,
      },
    };
    const url = joinUrl(o.baseUrl || 'https://generativelanguage.googleapis.com/v1beta', `models/${encodeURIComponent(this.model)}:generateContent`);
    const headers: Record<string, string> = o.bearerToken ? { authorization: `Bearer ${o.bearerToken}` } : o.apiKey ? { 'x-goog-api-key': o.apiKey } : {};
    const json = await postJson(o.fetch ?? (fetch as unknown as FetchLike), url, headers, body, 'Gemini', o.timeoutMs);
    if (json?.promptFeedback?.blockReason) throw new AiUnavailableError(`Gemini blocked the request (${json.promptFeedback.blockReason}).`);
    const cand = json?.candidates?.[0];
    if (!cand) throw new AiUnavailableError('Gemini returned no answer.');
    if (cand.finishReason === 'MAX_TOKENS') throw new AiUnavailableError('The model response was cut off (max tokens).');
    if (['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII'].includes(cand.finishReason)) throw new AiUnavailableError(`The model declined this request (${cand.finishReason}).`);
    // Thinking models can return thought parts first; the answer is the non-thought text.
    const text = (cand.content?.parts ?? []).filter((p: { thought?: boolean; text?: string }) => !p.thought && typeof p.text === 'string').map((p: { text: string }) => p.text).join('');
    try { return extractJson(text); } catch { throw new AiUnavailableError('The model returned an unparseable response.'); }
  }
}
