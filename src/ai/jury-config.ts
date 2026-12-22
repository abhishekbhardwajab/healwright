import type { AiModel } from './types.js';
import { AiConfigError, checkSettings, createModel, envSecrets, type AiSettings } from './config.js';
import { PROVIDER_IDS, type ProviderId } from './providers/types.js';
import { JUDGING_MODES, JURY_DEFAULTS, JURY_LIMITS, type JudgingMode, type JuryOptions } from '../agentqa/jury.js';

/**
 * Where a jury's models come from: the studio's environment (AI_JUDGING and
 * friends, for the CLI and workspaces without their own setting) and presets
 * the AI model page offers. See docs/AI-JURY.md.
 */

type Env = Record<string, string | undefined>;

/** Starting points the AI model page offers. Roles, not model names: each company picks the models its contracts allow. */
export const JURY_PRESETS = [
  {
    id: 'mixed-cloud',
    label: 'Mixed cloud (recommended)',
    description: 'Three judges from three different vendors, and the strongest model you have as chair. Different families have different blind spots, so together they agree with people more often.',
    mode: 'jury+escalate' as JudgingMode,
    seats: ['This workspace\'s AI model (mid tier, e.g. Claude Sonnet)', 'A fast model from a second vendor (OpenAI or Gemini)', 'A fast model from a third vendor, or an open-weight model'],
    chair: 'The strongest model available (e.g. Claude Opus or another vendor\'s top tier)',
  },
  {
    id: 'single-vendor',
    label: 'Single vendor',
    description: 'For companies tied to one provider (Azure OpenAI, Bedrock): different model sizes from that vendor, and its top tier as chair. Less independent than mixing vendors, still better than one judge.',
    mode: 'jury+escalate' as JudgingMode,
    seats: ['This workspace\'s AI model', 'A fast tier from the same vendor', 'A different model family on the same platform (e.g. Llama or Mistral on Bedrock)'],
    chair: 'The vendor\'s top tier',
  },
  {
    id: 'on-premises',
    label: 'On-premises',
    description: 'For data that cannot leave the company: three open-weight models from different families on your own Ollama or vLLM servers (allow their hosts with AI_ALLOWED_HOSTS).',
    mode: 'jury+escalate' as JudgingMode,
    seats: ['Open-weight model A (e.g. Llama)', 'Open-weight model B from another family (e.g. Qwen)', 'Open-weight model C (e.g. Mistral or Gemma)'],
    chair: 'Your largest local model',
  },
  {
    id: 'budget',
    label: 'Jury without chair',
    description: 'Three fast models and a majority vote, no chair. Cheapest jury; ties are held for a person and safety checks fail on one dissent.',
    mode: 'jury' as JudgingMode,
    seats: ['A fast model', 'A fast model from another vendor', 'A fast model from a third vendor'],
    chair: '',
  },
] as const;

/** "anthropic:claude-sonnet-4-5", "openai-compatible:llama3.1@http://ollama:11434/v1", or "default" (the studio's own model). */
export function parseMemberSpec(spec: string): AiSettings | 'default' {
  const s = spec.trim();
  if (s === 'default' || s === 'studio') return 'default';
  const m = /^([a-z-]+):([^@]+?)(?:@(\S+))?$/i.exec(s);
  if (!m) throw new AiConfigError(`"${spec}" should look like provider:model (or provider:model@endpoint, or "default").`);
  const aliases: Record<string, ProviderId> = { claude: 'anthropic', azure: 'azure-openai', google: 'gemini', aws: 'bedrock', ollama: 'openai-compatible', vllm: 'openai-compatible' };
  const provider = (aliases[m[1].toLowerCase()] ?? m[1].toLowerCase()) as ProviderId;
  if (!PROVIDER_IDS.includes(provider)) throw new AiConfigError(`"${m[1]}" is not a provider. Use one of: ${PROVIDER_IDS.join(', ')}`);
  return checkSettings({ provider, model: m[2], baseUrl: m[3] });
}

const num = (v: string | undefined, name: string, min: number, max: number, fallback: number) => {
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new AiConfigError(`${name} must be a number from ${min} to ${max}.`);
  return n;
};

/**
 * The studio's jury from the environment, or undefined when AI_JUDGING is
 * unset or "single". Each juror uses its provider's usual credentials
 * (ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY…); "default" is the
 * studio's own model.
 *
 *   AI_JUDGING=jury+escalate
 *   AI_JURORS=default,openai:gpt-…,gemini:gemini-…-flash
 *   AI_JURY_CHAIR=anthropic:claude-opus-…
 *   AI_JURY_MARGIN=0.1  AI_JURY_CHAIR_CONFIDENCE=0.6  AI_JURY_SAFETY_VETO=on  AI_JURY_MAX_CALLS=2000
 */
export function juryFromEnv(env: Env, studioModel: AiModel | undefined, build: (s: AiSettings) => AiModel = (s) => createModel(s, envSecrets(s.provider, env))): Omit<JuryOptions, 'random'> | undefined {
  const mode = (env.AI_JUDGING ?? '').trim().toLowerCase() || 'single';
  if (!(JUDGING_MODES as readonly string[]).includes(mode)) throw new AiConfigError(`AI_JUDGING must be one of: ${JUDGING_MODES.join(', ')}`);
  if (mode === 'single') return undefined;
  const specs = (env.AI_JURORS ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  if (specs.length < JURY_LIMITS.minJurors || specs.length > JURY_LIMITS.maxJurors) throw new AiConfigError(`AI_JURORS needs ${JURY_LIMITS.minJurors} to ${JURY_LIMITS.maxJurors} comma-separated models (provider:model or "default").`);
  const member = (spec: string): AiModel => {
    const p = parseMemberSpec(spec);
    if (p === 'default') { if (!studioModel) throw new AiConfigError('AI_JURORS uses "default" but the studio has no AI model set up.'); return studioModel; }
    return build(p);
  };
  const jurors = specs.map(member);
  const chairSpec = env.AI_JURY_CHAIR?.trim();
  if (mode === 'jury+escalate' && !chairSpec) throw new AiConfigError('AI_JUDGING=jury+escalate needs AI_JURY_CHAIR (provider:model or "default").');
  return {
    mode: mode as JudgingMode,
    jurors,
    chair: mode === 'jury+escalate' && chairSpec ? member(chairSpec) : undefined,
    margin: num(env.AI_JURY_MARGIN, 'AI_JURY_MARGIN', 0, 0.5, JURY_DEFAULTS.margin),
    chairConfidence: num(env.AI_JURY_CHAIR_CONFIDENCE, 'AI_JURY_CHAIR_CONFIDENCE', 0, 1, JURY_DEFAULTS.chairConfidence),
    safetyVeto: !['off', 'false', '0'].includes((env.AI_JURY_SAFETY_VETO ?? '').toLowerCase()),
    maxCalls: env.AI_JURY_MAX_CALLS ? num(env.AI_JURY_MAX_CALLS, 'AI_JURY_MAX_CALLS', 1, 10_000_000, 0) : undefined,
  };
}
