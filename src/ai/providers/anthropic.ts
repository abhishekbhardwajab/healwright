import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { AiUnavailableError } from '../types.js';
import type { Provider, StructuredRequest } from './types.js';

export const ANTHROPIC_DEFAULT_MODEL = 'claude-opus-5-5';

export interface AnthropicOptions {
  model?: string;
  /** A ready client (tests). Otherwise one is made from apiKey/baseUrl, or from the environment. */
  client?: Anthropic;
  apiKey?: string;
  baseUrl?: string;
  /** Used for workspace-configured endpoints, so they go through the outbound network guard. */
  fetch?: typeof fetch;
}

/** Claude through the Anthropic API, with native structured outputs. */
export class AnthropicProvider implements Provider {
  readonly id = 'anthropic' as const;
  readonly model: string;
  readonly vision = true;
  private client: Anthropic;

  constructor(opts: AnthropicOptions = {}) {
    this.model = opts.model || ANTHROPIC_DEFAULT_MODEL;
    // Without an explicit key, credentials resolve from the environment (ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, or an `ant auth login` profile).
    this.client = opts.client ?? new Anthropic({
      ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
      ...(opts.baseUrl ? { baseURL: opts.baseUrl } : {}),
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
    });
  }

  async generate(req: StructuredRequest): Promise<unknown> {
    const content = req.parts.map((p) => p.type === 'text'
      ? { type: 'text' as const, text: p.text }
      : { type: 'image' as const, source: { type: 'base64' as const, media_type: p.mediaType, data: p.data } });
    // A single text part is sent as a plain string, as before.
    const message = content.length === 1 && content[0].type === 'text' ? content[0].text : content;
    let response;
    try {
      const params = {
        model: this.model,
        max_tokens: req.maxTokens,
        // If a safety classifier declines, retry server-side on a fallback model.
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default' as const,
        output_config: { effort: req.effort, format: betaZodOutputFormat(req.schema) },
        system: req.system,
        messages: [{ role: 'user' as const, content: message }],
      };
      response = req.long ? await this.client.beta.messages.stream(params).finalMessage() : await this.client.beta.messages.parse(params);
    } catch (e) {
      if (e instanceof Anthropic.AuthenticationError) throw new AiUnavailableError('Claude API credentials are missing or invalid. Set ANTHROPIC_API_KEY or the workspace API key.');
      if (e instanceof Anthropic.RateLimitError) throw new AiUnavailableError('Claude API rate limit reached; try again shortly.');
      if (e instanceof Anthropic.APIError) throw new AiUnavailableError(`Claude API error ${e.status}: ${e.message}`);
      throw e;
    }
    if (response.stop_reason === 'refusal') throw new AiUnavailableError('The model declined this request.');
    if (response.stop_reason === 'max_tokens') throw new AiUnavailableError('The model response was cut off (max_tokens).');
    if (!response.parsed_output) throw new AiUnavailableError('The model returned an unparseable response.');
    return response.parsed_output;
  }
}
