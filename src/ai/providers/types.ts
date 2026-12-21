import { z } from 'zod/v4';

/**
 * The provider port. A provider turns one structured request (a system prompt,
 * text and images, and the JSON shape the answer must have) into one JSON
 * value. Everything healwright asks a model is built on this, so adding a
 * model vendor means adding one small class here, not touching the prompts.
 */

export type ProviderId = 'anthropic' | 'openai' | 'azure-openai' | 'gemini' | 'bedrock' | 'openai-compatible';
export const PROVIDER_IDS: ProviderId[] = ['anthropic', 'openai', 'azure-openai', 'gemini', 'bedrock', 'openai-compatible'];

export type Part = { type: 'text'; text: string } | { type: 'image'; mediaType: 'image/png'; data: string };

export interface StructuredRequest<T = unknown> {
  system: string;
  parts: Part[];
  /** The answer's shape. Providers send it as JSON Schema; the answer is checked against it again here. */
  schema: z.ZodType<T>;
  /** Short name of the shape, for providers that need one (e.g. "heal_response"). */
  schemaName: string;
  /** How hard the model should think, where the provider has such a setting. */
  effort: 'medium' | 'high';
  maxTokens: number;
  /** Long answer (a test plan): stream where the provider can, so HTTP timeouts do not cut it off. */
  long?: boolean;
}

export interface Provider {
  readonly id: ProviderId;
  /** Model id as the provider knows it (deployment name for Azure). */
  readonly model: string;
  /** Can it read images? Without it, visual review is skipped. */
  readonly vision: boolean;
  /** Returns the parsed JSON answer (not yet checked against the schema). */
  generate(req: StructuredRequest): Promise<unknown>;
}

/**
 * How an OpenAI-style endpoint is asked for JSON:
 *   schema  response_format json_schema (strict). OpenAI, Azure, vLLM, Ollama 0.5+, LM Studio.
 *   json    response_format json_object, with the schema in the prompt. Older servers.
 *   prompt  nothing in the request; the schema is in the prompt. Any chat endpoint.
 */
export type JsonMode = 'schema' | 'json' | 'prompt';

/** fetch, or a guarded stand-in for URLs that a workspace typed in. */
export type FetchLike = (url: string, init: { method: 'POST'; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

/**
 * The schema as plain JSON Schema that every provider accepts: no $schema,
 * no numeric bounds, every property required, no extra properties (what
 * OpenAI strict mode asks for, and harmless elsewhere).
 */
export function portableSchema(schema: z.ZodType): Record<string, unknown> {
  const raw = z.toJSONSchema(schema) as Record<string, unknown>;
  const clean = (n: unknown): unknown => {
    if (!n || typeof n !== 'object') return n;
    if (Array.isArray(n)) return n.map(clean);
    const o = n as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of ['type', 'description', 'enum', 'const', 'anyOf']) if (o[k] !== undefined) out[k] = clean(o[k]);
    if (o.items !== undefined) out.items = clean(o.items);
    if (o.properties && typeof o.properties === 'object') {
      const props = o.properties as Record<string, unknown>;
      out.properties = Object.fromEntries(Object.entries(props).map(([k, v]) => [k, clean(v)]));
      out.required = Object.keys(props);
      out.additionalProperties = false;
    }
    return out;
  };
  return clean(raw) as Record<string, unknown>;
}

/** Instructions for providers that are not given the schema natively. */
export function schemaInstructions(schema: Record<string, unknown>): string {
  return `\n\nAnswer with one JSON object only (no prose, no code fences) that matches this JSON Schema:\n${JSON.stringify(schema)}`;
}

/** The first JSON object in a reply, tolerating code fences and text around it. */
export function extractJson(text: string): unknown {
  const t = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try { return JSON.parse(t); } catch { /* look for an object inside */ }
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(t.slice(start, end + 1)); } catch { /* fall through */ }
  }
  throw new SyntaxError('no JSON object in the reply');
}
