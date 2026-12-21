import type { BedrockRuntimeClientConfig } from '@aws-sdk/client-bedrock-runtime';
import { AiUnavailableError } from '../types.js';
import { extractJson, portableSchema, schemaInstructions, type JsonMode, type Provider, type StructuredRequest } from './types.js';

export interface BedrockOptions {
  /** Model id or inference profile: anthropic.*, us.anthropic.*, amazon.nova-*, meta.llama*, mistral.*, cohere.*, ... */
  model: string;
  /** AWS region. Default AWS_REGION / AWS_DEFAULT_REGION, else us-east-1. */
  region?: string;
  /** Static keys. Left out, the AWS default chain is used (env, profile, SSO, instance or task role). */
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
  /** A Bedrock API key (bearer token) instead of IAM credentials. */
  apiKey?: string;
  /** Endpoint override (VPC endpoint, or a test server). Operators only: never taken from workspace settings. */
  endpoint?: string;
  /** schema (default): a single tool the model must call, whose input is the answer. prompt: plain text with the schema in the prompt, for models without tool use. */
  jsonMode?: JsonMode;
  /** Can the model read images? Default: guessed from the model id (Claude, Nova Pro/Lite/Premier, Llama 3.2 vision, Pixtral). */
  vision?: boolean;
  timeoutMs?: number;
}

const TOOL = 'submit_answer';
const visionGuess = (m: string) => /anthropic\.claude|nova-(pro|lite|premier)|llama3-2-(11|90)b|llama4|pixtral/i.test(m);

/** Any model on Amazon Bedrock through the Converse API. */
export class BedrockProvider implements Provider {
  readonly id = 'bedrock' as const;
  readonly model: string;
  readonly vision: boolean;
  private client?: Promise<{ send: (cmd: unknown) => Promise<any>; Cmd: new (input: unknown) => unknown }>;

  constructor(private o: BedrockOptions) {
    if (!o.model) throw new AiUnavailableError('Bedrock: set a model id or inference profile.');
    this.model = o.model;
    this.vision = o.vision ?? visionGuess(o.model);
  }

  private getClient() {
    // Loaded on first use, so installs that never pick Bedrock do not pay for the AWS SDK.
    this.client ??= import('@aws-sdk/client-bedrock-runtime').then(({ BedrockRuntimeClient, ConverseCommand }: typeof import('@aws-sdk/client-bedrock-runtime')) => {
      const o = this.o;
      const client = new BedrockRuntimeClient({
        region: o.region || process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1',
        ...(o.endpoint ? { endpoint: o.endpoint } : {}),
        ...(o.accessKeyId && o.secretAccessKey ? { credentials: { accessKeyId: o.accessKeyId, secretAccessKey: o.secretAccessKey, ...(o.sessionToken ? { sessionToken: o.sessionToken } : {}) } } : {}),
        ...(o.apiKey ? { token: { token: o.apiKey }, authSchemePreference: ['httpBearerAuth'] } : {}),
        requestHandler: { requestTimeout: o.timeoutMs ?? 10 * 60_000 },
      } as BedrockRuntimeClientConfig);
      return { send: (cmd: unknown) => client.send(cmd as never), Cmd: ConverseCommand as unknown as new (input: unknown) => unknown };
    });
    return this.client;
  }

  async generate(req: StructuredRequest): Promise<unknown> {
    const schema = portableSchema(req.schema);
    const tools = (this.o.jsonMode ?? 'schema') === 'schema';
    const input = {
      modelId: this.model,
      system: [{ text: tools ? req.system : req.system + schemaInstructions(schema) }],
      messages: [{
        role: 'user',
        content: req.parts.map((p) => p.type === 'text' ? { text: p.text } : { image: { format: 'png', source: { bytes: Buffer.from(p.data, 'base64') } } }),
      }],
      inferenceConfig: { maxTokens: req.maxTokens },
      ...(tools ? {
        toolConfig: {
          tools: [{ toolSpec: { name: TOOL, description: 'Submit the answer. Always call this exactly once with the complete answer.', inputSchema: { json: schema } } }],
          toolChoice: { any: {} },
        },
      } : {}),
    };
    let out;
    try {
      const { send, Cmd } = await this.getClient();
      out = await send(new Cmd(input));
    } catch (e) {
      const err = e as { name?: string; message?: string; $metadata?: { httpStatusCode?: number } };
      const name = err.name ?? '';
      if (/AccessDenied|UnrecognizedClient|InvalidSignature|ExpiredToken|CredentialsProviderError/.test(name)) throw new AiUnavailableError(`Bedrock rejected the AWS credentials or model access (${name}). Check the keys and that the model is enabled in this region.`);
      if (/Throttling|ServiceQuota/.test(name)) throw new AiUnavailableError('Bedrock rate limit reached; try again shortly.');
      if (/ResourceNotFound|ModelNotReady/.test(name)) throw new AiUnavailableError(`Bedrock has no such model in this region: ${err.message ?? name}`);
      if (err.$metadata || /Exception$/.test(name)) throw new AiUnavailableError(`Bedrock error${err.$metadata?.httpStatusCode ? ` ${err.$metadata.httpStatusCode}` : ''}: ${(err.message ?? name).slice(0, 300)}`);
      throw e;
    }
    if (out?.stopReason === 'max_tokens') throw new AiUnavailableError('The model response was cut off (max tokens).');
    if (out?.stopReason === 'guardrail_intervened' || out?.stopReason === 'content_filtered') throw new AiUnavailableError('The model declined this request (Bedrock guardrail or content filter).');
    const content: Array<{ text?: string; toolUse?: { name: string; input: unknown } }> = out?.output?.message?.content ?? [];
    const call = content.find((c) => c.toolUse?.name === TOOL);
    if (call) return call.toolUse!.input;
    const text = content.map((c) => c.text ?? '').join('');
    try { return extractJson(text); } catch { throw new AiUnavailableError('The model returned an unparseable response.'); }
  }
}
