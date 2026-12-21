import type Anthropic from '@anthropic-ai/sdk';
import { PromptedModel } from './model.js';
import { AnthropicProvider, ANTHROPIC_DEFAULT_MODEL } from './providers/anthropic.js';

/**
 * Kept for compatibility: Claude is now one provider among several (see
 * src/ai/config.ts and src/ai/providers). The prompts live in model.ts.
 */
export const DEFAULT_MODEL = ANTHROPIC_DEFAULT_MODEL;

export interface ClaudeOptions {
  model?: string;
  client?: Anthropic;
}

/** Claude via the Anthropic SDK with structured outputs, so replies always parse. */
export class ClaudeModel extends PromptedModel {
  constructor(opts: ClaudeOptions = {}) {
    super(new AnthropicProvider({ model: opts.model ?? process.env.AI_MODEL ?? DEFAULT_MODEL, client: opts.client }));
  }
}

export { aiFromEnv } from './config.js';
