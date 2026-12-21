import type { AiModel } from './types.js';
import { PromptedModel } from './model.js';
import { AnthropicProvider, ANTHROPIC_DEFAULT_MODEL } from './providers/anthropic.js';
import { OpenAiProvider } from './providers/openai.js';
import { GeminiProvider } from './providers/gemini.js';
import { BedrockProvider } from './providers/bedrock.js';
import { PROVIDER_IDS, type FetchLike, type JsonMode, type Provider, type ProviderId } from './providers/types.js';

/**
 * Which model healwright talks to. The studio has a default (from the
 * environment, set by whoever runs it) and each workspace may choose its own
 * provider, model and key (src/ai/resolver.ts), so teams that standardised on
 * OpenAI, Azure, Gemini, Bedrock or a model they host themselves can use it.
 */
export interface AiSettings {
  provider: ProviderId;
  /** Model id (deployment name for Azure OpenAI, model or inference profile id for Bedrock). */
  model: string;
  /** Endpoint: required for azure-openai and openai-compatible; optional for openai, anthropic and gemini (gateways, Vertex AI). */
  baseUrl?: string;
  /** Azure OpenAI: a dated api-version. Left out, the v1 API is used. */
  apiVersion?: string;
  /** Bedrock: AWS region. */
  region?: string;
  jsonMode?: JsonMode;
  /** Override: can the model read images (visual review)? */
  vision?: boolean;
}

/** Secret half of the settings. Never sent back to the browser. */
export interface AiSecrets {
  apiKey?: string;
  /** Azure Entra ID or Vertex AI OAuth token. */
  bearerToken?: string;
  awsAccessKeyId?: string;
  awsSecretAccessKey?: string;
  awsSessionToken?: string;
}
export const SECRET_FIELDS: Array<keyof AiSecrets> = ['apiKey', 'bearerToken', 'awsAccessKeyId', 'awsSecretAccessKey', 'awsSessionToken'];

/** What the settings page shows for each provider. */
export const PROVIDER_INFO: Record<ProviderId, { label: string; needsBaseUrl: boolean; baseUrlHint: string; modelHint: string; keyLabel: string; keyRequired: boolean; fields: Array<'apiVersion' | 'region' | 'bearerToken' | 'aws'>; docs: string }> = {
  anthropic: { label: 'Anthropic (Claude)', needsBaseUrl: false, baseUrlHint: 'https://api.anthropic.com (leave empty)', modelHint: ANTHROPIC_DEFAULT_MODEL, keyLabel: 'Anthropic API key', keyRequired: true, fields: [], docs: 'https://docs.claude.com' },
  openai: { label: 'OpenAI', needsBaseUrl: false, baseUrlHint: 'https://api.openai.com/v1 (leave empty)', modelHint: 'a GPT model id', keyLabel: 'OpenAI API key', keyRequired: true, fields: [], docs: 'https://platform.openai.com/docs' },
  'azure-openai': { label: 'Azure OpenAI / AI Foundry', needsBaseUrl: true, baseUrlHint: 'https://YOUR-RESOURCE.openai.azure.com', modelHint: 'your deployment name', keyLabel: 'Azure OpenAI key', keyRequired: false, fields: ['apiVersion', 'bearerToken'], docs: 'https://learn.microsoft.com/azure/ai-foundry/openai/' },
  gemini: { label: 'Google Gemini', needsBaseUrl: false, baseUrlHint: 'https://generativelanguage.googleapis.com/v1beta (leave empty), or a Vertex AI publisher URL', modelHint: 'a gemini-* model id', keyLabel: 'Gemini API key', keyRequired: false, fields: ['bearerToken'], docs: 'https://ai.google.dev/gemini-api/docs' },
  bedrock: { label: 'Amazon Bedrock', needsBaseUrl: false, baseUrlHint: '', modelHint: 'model or inference profile id, e.g. us.anthropic.… or amazon.nova-pro-v1:0', keyLabel: 'Bedrock API key (or use AWS keys)', keyRequired: false, fields: ['region', 'aws'], docs: 'https://docs.aws.amazon.com/bedrock/' },
  'openai-compatible': { label: 'OpenAI-compatible (Ollama, vLLM, LM Studio, LiteLLM, OpenRouter, Mistral, Groq…)', needsBaseUrl: true, baseUrlHint: 'http://localhost:11434/v1 (Ollama), http://vllm:8000/v1', modelHint: 'the model name the server knows', keyLabel: 'API key (if the server needs one)', keyRequired: false, fields: [], docs: '' },
};

export class AiConfigError extends Error {}

const REGION = /^[a-z]{2}(-gov)?-[a-z]+-\d$/;
const MODEL = /^[\w.:/@+-]{1,200}$/;

/** Checks settings typed into a form or the environment. Throws AiConfigError with a message for the user. */
export function checkSettings(s: AiSettings, secrets: AiSecrets = {}, opts: { requireKey?: boolean } = {}): AiSettings {
  if (!PROVIDER_IDS.includes(s.provider)) throw new AiConfigError(`Unknown provider "${s.provider}". Use one of: ${PROVIDER_IDS.join(', ')}`);
  const info = PROVIDER_INFO[s.provider];
  const model = String(s.model ?? '').trim() || (s.provider === 'anthropic' ? ANTHROPIC_DEFAULT_MODEL : '');
  if (!model) throw new AiConfigError(`${info.label}: choose a model (${info.modelHint}).`);
  if (!MODEL.test(model)) throw new AiConfigError('The model id has characters it cannot have.');
  const out: AiSettings = { provider: s.provider, model };
  const baseUrl = String(s.baseUrl ?? '').trim();
  if (baseUrl) {
    if (s.provider === 'bedrock') throw new AiConfigError('Bedrock does not take an endpoint URL; set the region.');
    let u: URL;
    try { u = new URL(baseUrl); } catch { throw new AiConfigError('The endpoint is not a valid URL.'); }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new AiConfigError('The endpoint must be an http(s) URL.');
    if (u.username || u.password || u.search || u.hash) throw new AiConfigError('Put credentials in the key field, not in the endpoint URL (and leave out ?query and #parts).');
    out.baseUrl = baseUrl.replace(/\/+$/, '');
  } else if (info.needsBaseUrl) throw new AiConfigError(`${info.label}: set the endpoint (${info.baseUrlHint}).`);
  if (s.apiVersion) {
    if (s.provider !== 'azure-openai') throw new AiConfigError('apiVersion is only for Azure OpenAI.');
    if (!/^\d{4}-\d{2}-\d{2}(-preview)?$/.test(s.apiVersion)) throw new AiConfigError('apiVersion looks like 2024-10-21 (or leave it empty for the v1 API).');
    out.apiVersion = s.apiVersion;
  }
  if (s.region) {
    if (s.provider !== 'bedrock') throw new AiConfigError('region is only for Bedrock.');
    if (!REGION.test(s.region)) throw new AiConfigError('That is not an AWS region (e.g. us-east-1).');
    out.region = s.region;
  }
  if (s.jsonMode !== undefined) {
    if (!['schema', 'json', 'prompt'].includes(s.jsonMode)) throw new AiConfigError('jsonMode is schema, json or prompt.');
    if (s.jsonMode !== 'schema') out.jsonMode = s.jsonMode;
  }
  if (typeof s.vision === 'boolean') out.vision = s.vision;
  if (opts.requireKey) {
    const aws = !!(secrets.awsAccessKeyId && secrets.awsSecretAccessKey);
    if ((secrets.awsAccessKeyId || secrets.awsSecretAccessKey) && !aws) throw new AiConfigError('Set both the AWS access key id and the secret access key.');
    const has = !!(secrets.apiKey || secrets.bearerToken || aws);
    if (s.provider !== 'openai-compatible' && !has) throw new AiConfigError(`${info.label}: add the ${s.provider === 'bedrock' ? 'Bedrock API key or AWS access keys' : s.provider === 'azure-openai' ? 'API key or Entra ID token' : 'API key'}.`);
  }
  return out;
}

export interface BuildOptions {
  /** Used for every HTTP call (workspace-typed endpoints go through the outbound guard). */
  fetch?: FetchLike;
  /** Operators only: Bedrock endpoint override (VPC endpoint, tests). */
  bedrockEndpoint?: string;
  /** Operators only: extra headers for a gateway. */
  headers?: Record<string, string>;
  reasoningEffort?: boolean;
}

/** The provider for these settings. Throws AiUnavailableError/AiConfigError when it cannot be built. */
export function createProvider(s: AiSettings, secrets: AiSecrets = {}, o: BuildOptions = {}): Provider {
  switch (s.provider) {
    case 'anthropic':
      return new AnthropicProvider({ model: s.model, apiKey: secrets.apiKey, baseUrl: s.baseUrl, fetch: o.fetch as typeof fetch | undefined });
    case 'openai': case 'azure-openai': case 'openai-compatible':
      return new OpenAiProvider({ flavor: s.provider, model: s.model, apiKey: secrets.apiKey, bearerToken: secrets.bearerToken, baseUrl: s.baseUrl, apiVersion: s.apiVersion, jsonMode: s.jsonMode, vision: s.vision, headers: o.headers, fetch: o.fetch, reasoningEffort: o.reasoningEffort });
    case 'gemini':
      return new GeminiProvider({ model: s.model, apiKey: secrets.apiKey, bearerToken: secrets.bearerToken, baseUrl: s.baseUrl, jsonMode: s.jsonMode, fetch: o.fetch });
    case 'bedrock':
      return new BedrockProvider({ model: s.model, region: s.region, apiKey: secrets.apiKey, accessKeyId: secrets.awsAccessKeyId, secretAccessKey: secrets.awsSecretAccessKey, sessionToken: secrets.awsSessionToken, jsonMode: s.jsonMode, vision: s.vision, endpoint: o.bedrockEndpoint });
  }
}

export function createModel(s: AiSettings, secrets: AiSecrets = {}, o: BuildOptions = {}): PromptedModel {
  return new PromptedModel(createProvider(s, secrets, o));
}

// ---------------------------------------------------------------------------
// The studio default, from the environment
// ---------------------------------------------------------------------------

type Env = Record<string, string | undefined>;
const first = (...v: Array<string | undefined>) => v.find((x) => x !== undefined && x !== '');

/** Which provider the environment points at, or undefined when AI is not set up. */
export function detectProvider(env: Env = process.env): ProviderId | undefined {
  if (env.AI_ENABLED === 'false') return undefined;
  const explicit = env.AI_PROVIDER?.trim().toLowerCase();
  if (explicit) {
    const aliases: Record<string, ProviderId> = { claude: 'anthropic', azure: 'azure-openai', google: 'gemini', vertex: 'gemini', aws: 'bedrock', ollama: 'openai-compatible', vllm: 'openai-compatible', lmstudio: 'openai-compatible', litellm: 'openai-compatible', openrouter: 'openai-compatible', compatible: 'openai-compatible' };
    const id = (aliases[explicit] ?? explicit) as ProviderId;
    if (!PROVIDER_IDS.includes(id)) throw new AiConfigError(`AI_PROVIDER="${env.AI_PROVIDER}" is not one of: ${PROVIDER_IDS.join(', ')} (or ollama, vllm, azure, vertex)`);
    return id;
  }
  // No AI_PROVIDER: pick by which credentials exist. Anthropic first, as before.
  if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_PROFILE) return 'anthropic';
  if (env.AZURE_OPENAI_ENDPOINT && (env.AZURE_OPENAI_API_KEY || env.AZURE_OPENAI_AD_TOKEN)) return 'azure-openai';
  if (env.OPENAI_API_KEY) return 'openai';
  if (env.GEMINI_API_KEY || env.GOOGLE_API_KEY) return 'gemini';
  if (env.AI_BASE_URL) return 'openai-compatible';
  if (env.AI_ENABLED === 'true') return 'anthropic';
  return undefined;
}

/** Credentials the environment holds for a provider (for the studio default, and shared workspace credentials). */
export function envSecrets(provider: ProviderId, env: Env = process.env): AiSecrets {
  const s: AiSecrets = {};
  switch (provider) {
    case 'anthropic': s.apiKey = first(env.AI_API_KEY); break; // otherwise the SDK reads ANTHROPIC_* itself
    case 'openai': s.apiKey = first(env.AI_API_KEY, env.OPENAI_API_KEY); break;
    case 'azure-openai': s.apiKey = first(env.AI_API_KEY, env.AZURE_OPENAI_API_KEY); s.bearerToken = first(env.AZURE_OPENAI_AD_TOKEN); break;
    case 'gemini': s.apiKey = first(env.AI_API_KEY, env.GEMINI_API_KEY, env.GOOGLE_API_KEY); s.bearerToken = first(env.GOOGLE_VERTEX_ACCESS_TOKEN); break;
    case 'openai-compatible': s.apiKey = first(env.AI_API_KEY, env.OPENAI_API_KEY); break;
    case 'bedrock': s.apiKey = first(env.AI_API_KEY); break; // otherwise the AWS default chain (incl. AWS_BEARER_TOKEN_BEDROCK)
  }
  return Object.fromEntries(Object.entries(s).filter(([, v]) => v)) as AiSecrets;
}

/** The studio's default settings from AI_* and provider variables. See docs/AI-PROVIDERS.md. */
export function aiSettingsFromEnv(env: Env = process.env): AiSettings | undefined {
  const provider = detectProvider(env);
  if (!provider) return undefined;
  const vision = env.AI_VISION === undefined ? undefined : env.AI_VISION !== 'false';
  return checkSettings({
    provider,
    model: first(env.AI_MODEL, provider === 'azure-openai' ? env.AZURE_OPENAI_DEPLOYMENT : undefined, provider === 'bedrock' ? env.BEDROCK_MODEL_ID : undefined) ?? '',
    baseUrl: first(env.AI_BASE_URL, provider === 'openai' || provider === 'openai-compatible' ? env.OPENAI_BASE_URL : undefined, provider === 'azure-openai' ? env.AZURE_OPENAI_ENDPOINT : undefined, provider === 'gemini' ? env.GEMINI_BASE_URL : undefined, provider === 'anthropic' ? env.ANTHROPIC_BASE_URL : undefined),
    apiVersion: provider === 'azure-openai' ? first(env.AI_API_VERSION, env.AZURE_OPENAI_API_VERSION) : undefined,
    region: provider === 'bedrock' ? first(env.AI_REGION, env.AWS_REGION, env.AWS_DEFAULT_REGION) : undefined,
    jsonMode: first(env.AI_JSON_MODE) as JsonMode | undefined,
    vision,
  });
}

function envBuildOptions(env: Env): BuildOptions {
  let headers: Record<string, string> | undefined;
  if (env.AI_EXTRA_HEADERS) {
    try { headers = JSON.parse(env.AI_EXTRA_HEADERS); } catch { throw new AiConfigError('AI_EXTRA_HEADERS must be a JSON object, e.g. {"x-team":"qa"}'); }
  }
  return {
    headers,
    bedrockEndpoint: first(env.AI_BEDROCK_ENDPOINT),
    reasoningEffort: env.AI_REASONING_EFFORT === undefined ? undefined : env.AI_REASONING_EFFORT !== 'off' && env.AI_REASONING_EFFORT !== 'false',
  };
}

/**
 * The studio's default model, from the environment, or undefined when AI is
 * off or not set up. A configuration mistake is reported once and turns AI
 * off rather than stopping the studio.
 */
export function aiFromEnv(env: Env = process.env, warn: (m: string) => void = (m) => console.warn(m)): AiModel | undefined {
  try {
    const s = aiSettingsFromEnv(env);
    if (!s) return undefined;
    return createModel(s, envSecrets(s.provider, env), envBuildOptions(env));
  } catch (e) {
    warn(`AI is off: ${(e as Error).message}`);
    return undefined;
  }
}
