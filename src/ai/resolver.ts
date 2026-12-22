import type { HttpClient } from '../integrations/http.js';
import { seal, unseal, type KeyProvider, type Sealed } from '../store/crypto.js';
import type { AiSettingsStore } from '../store/Store.js';
import type { AiModel } from './types.js';
import { createModel, envSecrets, SECRET_FIELDS, type AiSecrets, type AiSettings } from './config.js';
import { PROVIDER_IDS, type FetchLike, type ProviderId } from './providers/types.js';
import type { JudgingMember, WorkspaceAi } from './workspace.js';
import type { JuryOptions } from '../agentqa/jury.js';

/**
 * What the operator lets workspaces choose. A hosted deployment can pin the
 * providers its contracts allow, or turn workspace choices off entirely.
 */
export interface AiPolicy {
  /** Workspace owners may pick their own provider and model. Default true (AI_WORKSPACE_SETTINGS=off turns it off). */
  workspaceSettings: boolean;
  /** Providers a workspace may pick. Default all (AI_ALLOWED_PROVIDERS=openai,azure-openai,...). */
  providers: ProviderId[];
  /**
   * A workspace that picks a provider without its own key uses the studio's
   * key for that provider. Default false: on a shared server that would let
   * any workspace spend the operator's key (AI_WORKSPACE_SHARED_CREDENTIALS=on).
   */
  sharedCredentials: boolean;
  /** Private hosts ("host" or "host:port") a workspace endpoint may use, also over http: an Ollama or vLLM box on the company network (AI_ALLOWED_HOSTS). */
  allowedHosts: string[];
}

export function aiPolicyFromEnv(env: Record<string, string | undefined> = process.env): AiPolicy {
  const list = (v?: string) => (v ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  const providers = list(env.AI_ALLOWED_PROVIDERS).map((p) => p.toLowerCase()) as ProviderId[];
  const bad = providers.filter((p) => !PROVIDER_IDS.includes(p));
  if (bad.length) throw new Error(`AI_ALLOWED_PROVIDERS: unknown provider(s) ${bad.join(', ')}. Use: ${PROVIDER_IDS.join(', ')}`);
  return {
    workspaceSettings: env.AI_WORKSPACE_SETTINGS !== 'off' && env.AI_WORKSPACE_SETTINGS !== 'false',
    providers: providers.length ? providers : [...PROVIDER_IDS],
    sharedCredentials: env.AI_WORKSPACE_SHARED_CREDENTIALS === 'on' || env.AI_WORKSPACE_SHARED_CREDENTIALS === 'true',
    allowedHosts: list(env.AI_ALLOWED_HOSTS).map((h) => h.toLowerCase()),
  };
}

// ---------------------------------------------------------------------------
// Secrets: sealed per tenant, bound to the workspace
// ---------------------------------------------------------------------------

export function sealAiSecrets(keys: KeyProvider, tenant: string, workspaceId: string, secrets: AiSecrets): Sealed | undefined {
  const clean = Object.fromEntries(SECRET_FIELDS.filter((k) => typeof secrets[k] === 'string' && secrets[k] !== '').map((k) => [k, secrets[k]]));
  if (!Object.keys(clean).length) return undefined;
  return seal(JSON.stringify({ v: 1, kind: 'workspace-ai', workspaceId, secrets: clean }), keys, tenant);
}

export function openAiSecrets(keys: KeyProvider, tenant: string, a: Pick<WorkspaceAi, 'workspaceId' | 'secrets'>): AiSecrets {
  if (!a.secrets) return {};
  const o = JSON.parse(unseal(a.secrets, keys, tenant)) as { kind: string; workspaceId: string; secrets: AiSecrets };
  if (o.kind !== 'workspace-ai' || o.workspaceId !== a.workspaceId) throw new Error('AI secrets do not belong to this workspace');
  return o.secrets;
}

/** A jury seat's key: sealed like the workspace key, and bound to the seat so it cannot be moved to another endpoint. */
export function sealJudgeSecrets(keys: KeyProvider, tenant: string, workspaceId: string, seat: string, secrets: AiSecrets): Sealed | undefined {
  const clean = Object.fromEntries(SECRET_FIELDS.filter((k) => typeof secrets[k] === 'string' && secrets[k] !== '').map((k) => [k, secrets[k]]));
  if (!Object.keys(clean).length) return undefined;
  return seal(JSON.stringify({ v: 1, kind: 'workspace-judge', workspaceId, seat, secrets: clean }), keys, tenant);
}

export function openJudgeSecrets(keys: KeyProvider, tenant: string, workspaceId: string, seat: string, sealed: Sealed | undefined): AiSecrets {
  if (!sealed) return {};
  const o = JSON.parse(unseal(sealed, keys, tenant)) as { kind: string; workspaceId: string; seat: string; secrets: AiSecrets };
  if (o.kind !== 'workspace-judge' || o.workspaceId !== workspaceId || o.seat !== seat) throw new Error('Jury key does not belong to this seat');
  return o.secrets;
}

export const seatName = (role: 'juror' | 'chair', index = 0) => (role === 'chair' ? 'chair' : `juror-${index}`);

// ---------------------------------------------------------------------------
// Workspace endpoints go through the outbound network guard
// ---------------------------------------------------------------------------

/**
 * fetch on top of the guarded HTTP client: https to public addresses only
 * (checked at connect time), no redirects, unless an operator allow-listed the
 * host. A workspace owner types the endpoint, so it must not reach the
 * studio's own network (cloud metadata, internal services).
 */
export function guardedFetch(http: HttpClient, maxBytes = 32 * 1024 * 1024): FetchLike & typeof fetch {
  const f = async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const headers: Record<string, string> = {};
    new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined)).forEach((v, k) => { headers[k] = v; });
    const method = (init.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'POST' && method !== 'PUT') throw new TypeError(`method ${method} is not allowed`);
    const body = init.body === undefined || init.body === null ? undefined : typeof init.body === 'string' ? init.body : Buffer.from(await new Response(init.body).arrayBuffer());
    const r = await http.request(url, { method, headers, body, maxBytes });
    const h = new Headers();
    for (const [k, v] of Object.entries(r.headers)) if (v !== undefined) h.set(k, Array.isArray(v) ? v.join(', ') : String(v));
    h.delete('content-encoding'); h.delete('content-length');
    return new Response(r.status === 204 || r.status === 304 ? null : r.text, { status: r.status, headers: h });
  };
  return f as FetchLike & typeof fetch;
}

// ---------------------------------------------------------------------------
// The model for a workspace
// ---------------------------------------------------------------------------

export interface AiResolverOptions {
  /** false: the workspace switched AI off (Features page). */
  allowed?: (workspaceId: string) => boolean;
  /** false: the workspace switched the jury off, so one judge scores. */
  juryAllowed?: (workspaceId: string) => boolean;
  store: AiSettingsStore;
  keys: KeyProvider;
  tenant: string;
  /** The studio default (from the environment, or a test double). */
  fallback?: AiModel;
  policy: AiPolicy;
  /** Guarded client for workspace endpoints. */
  http: HttpClient;
  warn?: (m: string) => void;
  /** Tests: build a model differently. */
  build?: (s: AiSettings, secrets: AiSecrets, fetch: FetchLike) => AiModel;
  /** The studio's jury (AI_JUDGING…), used by workspaces on the studio default model that have no jury of their own. */
  studioJury?: Omit<JuryOptions, 'random'>;
}

export type JudgingSource = 'workspace' | 'studio' | 'single' | 'off';

export type AiSource = 'workspace' | 'studio' | 'off';

/**
 * Picks the model for each workspace: its own settings when it has them (and
 * the policy allows them), else the studio default. Models are cached per
 * workspace and rebuilt when the settings change.
 */
export class AiResolver {
  private cache = new Map<string, { at: number; model?: AiModel; error?: string }>();
  private juryCache = new Map<string, { key: string; options?: Omit<JuryOptions, 'random'>; error?: string }>();

  constructor(private o: AiResolverOptions) {}

  get fallback() { return this.o.fallback; }
  get policy() { return this.o.policy; }

  /** The model to use for this workspace, or undefined when AI is off for it. */
  forWorkspace(workspaceId: string | undefined): AiModel | undefined {
    return this.describe(workspaceId).model;
  }

  describe(workspaceId: string | undefined): { model?: AiModel; source: AiSource; error?: string } {
    if (workspaceId && this.o.allowed?.(workspaceId) === false) return { source: 'off' };
    const a = workspaceId ? this.o.store.getWorkspaceAi(workspaceId) : undefined;
    if (!a || !this.o.policy.workspaceSettings) return { model: this.o.fallback, source: this.o.fallback ? 'studio' : 'off' };
    if (a.mode === 'off') return { source: 'off' };
    const hit = this.cache.get(a.workspaceId);
    if (hit && hit.at === a.updatedAt) return { model: hit.model, source: 'workspace', error: hit.error };
    let entry: { at: number; model?: AiModel; error?: string };
    try {
      entry = { at: a.updatedAt, model: this.build(a.workspaceId, a.settings!, openAiSecrets(this.o.keys, this.o.tenant, a)) };
    } catch (e) {
      // A broken saved setting turns AI off for that workspace only; the settings page shows why.
      entry = { at: a.updatedAt, error: (e as Error).message };
      this.o.warn?.(`AI settings of workspace ${a.workspaceId} cannot be used: ${entry.error}`);
    }
    this.cache.set(a.workspaceId, entry);
    return { model: entry.model, source: 'workspace', error: entry.error };
  }

  /** Builds a model from settings (saved, or about to be saved and tested). */
  build(workspaceId: string, s: AiSettings, secrets: AiSecrets): AiModel {
    if (!this.o.policy.providers.includes(s.provider)) throw new Error(`The ${s.provider} provider is not allowed on this server.`);
    const own = Object.values(secrets).some(Boolean);
    const creds = own ? secrets : this.o.policy.sharedCredentials ? envSecrets(s.provider) : secrets;
    // Endpoint checks happen up front too, so a bad URL fails on save, not on first use.
    if (s.baseUrl) this.o.http.checkUrl(s.baseUrl);
    const fetchFn = guardedFetch(this.o.http);
    void workspaceId;
    if (this.o.build) return this.o.build(s, creds, fetchFn);
    // Bedrock talks to AWS's own regional endpoints through the AWS SDK; a workspace cannot point it elsewhere.
    if (s.provider === 'bedrock' && !own && !this.o.policy.sharedCredentials) throw new Error('Bedrock needs an API key or AWS access keys for this workspace.');
    if (s.provider === 'anthropic' && !own && !this.o.policy.sharedCredentials) throw new Error('Add an Anthropic API key for this workspace.');
    return createModel(s, creds, { fetch: fetchFn });
  }

  /**
   * How this workspace judges AI agent tests: its own jury, the studio's jury,
   * or one judge (options undefined: use forWorkspace()). A jury seat that
   * cannot be built drops the workspace back to one judge and reports why.
   */
  judging(workspaceId: string | undefined): { options?: Omit<JuryOptions, 'random'>; source: JudgingSource; error?: string } {
    const eff = this.describe(workspaceId);
    if (!eff.model) return { source: 'off' };
    if (workspaceId && this.o.juryAllowed?.(workspaceId) === false) return { source: 'single' };
    const rec = workspaceId && this.o.policy.workspaceSettings ? this.o.store.getWorkspaceJudging(workspaceId) : undefined;
    if (!rec) return this.o.studioJury && eff.source === 'studio' ? { options: this.o.studioJury, source: 'studio' } : { source: 'single' };
    if (rec.mode === 'single') return { source: 'single' };
    const key = `${rec.updatedAt}|${this.o.store.getWorkspaceAi(rec.workspaceId)?.updatedAt ?? 0}`;
    const hit = this.juryCache.get(rec.workspaceId);
    if (hit && hit.key === key) return hit.options ? { options: hit.options, source: 'workspace' } : { source: 'single', error: hit.error };
    let entry: { key: string; options?: Omit<JuryOptions, 'random'>; error?: string };
    try {
      const seat = (m: JudgingMember, name: string): AiModel => (m.kind === 'workspace' ? eff.model! : this.build(rec.workspaceId, m.settings, openJudgeSecrets(this.o.keys, this.o.tenant, rec.workspaceId, name, m.secrets)));
      entry = {
        key,
        options: {
          mode: rec.mode,
          jurors: rec.jurors.map((m, k) => seat(m, seatName('juror', k))),
          chair: rec.mode === 'jury+escalate' && rec.chair ? seat(rec.chair, seatName('chair')) : undefined,
          margin: rec.margin, chairConfidence: rec.chairConfidence, safetyVeto: rec.safetyVeto,
          maxCalls: rec.maxCallsPerRun > 0 ? rec.maxCallsPerRun : undefined,
        },
      };
    } catch (e) {
      entry = { key, error: `The jury cannot be used, so one judge scores instead: ${(e as Error).message}` };
      this.o.warn?.(`Jury of workspace ${rec.workspaceId}: ${(e as Error).message}`);
    }
    this.juryCache.set(rec.workspaceId, entry);
    return entry.options ? { options: entry.options, source: 'workspace' } : { source: 'single', error: entry.error };
  }

  get studioJury() { return this.o.studioJury; }

  invalidate(workspaceId: string) { this.cache.delete(workspaceId); this.juryCache.delete(workspaceId); }
}
