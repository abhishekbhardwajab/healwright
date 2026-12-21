import type express from 'express';
import { z } from 'zod/v4';
import type { Store } from '../store/Store.js';
import type { KeyProvider } from '../store/crypto.js';
import type { Access } from '../team/access.js';
import { HttpError, notFound } from '../team/access.js';
import type { Principal } from '../team/auth.js';
import type { Role } from '../team/types.js';
import { secretHint } from '../integrations/secrets.js';
import { NetworkError } from '../integrations/http.js';
import { AiConfigError, checkSettings, PROVIDER_INFO, SECRET_FIELDS, type AiSecrets, type AiSettings } from '../ai/config.js';
import { openAiSecrets, sealAiSecrets, type AiResolver } from '../ai/resolver.js';
import { PromptedModel } from '../ai/model.js';
import { AiUnavailableError } from '../ai/types.js';
import type { WorkspaceAi } from '../ai/workspace.js';
import type { ProviderId } from '../ai/providers/types.js';

type Handler = (req: express.Request, res: express.Response) => unknown;
type Wrap = (fn: Handler) => express.RequestHandler;

export interface AiRouteDeps {
  store: Store;
  access: Access;
  wrap: Wrap;
  who: (req: express.Request) => Principal;
  keys: KeyProvider;
  tenant: string;
  ai: AiResolver;
  broadcastTo: (workspaceId: string, msg: object) => void;
}

const PingSchema = z.object({ ok: z.boolean(), reply: z.string() });

/**
 * The AI model of a workspace.
 *
 *   viewer  see whether AI is on and which provider and model answer
 *   owner   pick the provider, model, endpoint and key; test them; turn AI off
 * Keys are write-only: sealed with the tenant key, shown only as a hint.
 */
export function mountAiRoutes(app: express.Express, d: AiRouteDeps) {
  const { store, access, wrap, who, ai } = d;
  const workspace = (req: express.Request, need: Role) => {
    access.require(who(req), req.params.id, need);
    if (!store.getWorkspace(req.params.id)) throw notFound('workspace');
    return req.params.id;
  };
  const bad = <T>(fn: () => T): T => {
    try { return fn(); } catch (e) { if (e instanceof AiConfigError || e instanceof NetworkError) throw new HttpError(400, e.message); throw e; }
  };

  const view = (ws: string, owner: boolean) => {
    const a = store.getWorkspaceAi(ws);
    const eff = ai.describe(ws);
    return {
      effective: { enabled: !!eff.model, model: eff.model?.name ?? null, source: eff.source, error: eff.error ?? null },
      studioDefault: ai.fallback ? { model: ai.fallback.name } : null,
      mode: a?.mode ?? 'default',
      // Non-owners see which provider answers, not the endpoint or key hints.
      settings: a?.settings ? (owner ? a.settings : { provider: a.settings.provider, model: a.settings.model }) : null,
      secretHints: owner ? a?.secretHints ?? {} : {},
      updatedAt: a?.updatedAt ?? null,
      canEdit: owner && ai.policy.workspaceSettings,
      policy: { workspaceSettings: ai.policy.workspaceSettings, providers: ai.policy.providers, sharedCredentials: ai.policy.sharedCredentials },
      providers: ai.policy.providers.map((id) => ({ id, ...PROVIDER_INFO[id] })),
    };
  };

  /** Settings and secrets from a request body, merged with what is saved (keys left empty are kept while the provider stays the same). */
  const fromBody = (ws: string, body: Record<string, unknown>): { settings: AiSettings; secrets: AiSecrets; hints: Record<string, string> } => bad(() => {
    const provider = String(body.provider ?? '') as ProviderId;
    if (!ai.policy.providers.includes(provider)) throw new HttpError(400, `Pick one of the providers this server allows: ${ai.policy.providers.join(', ')}`);
    const raw: AiSettings = {
      provider,
      model: String(body.model ?? ''),
      baseUrl: body.baseUrl ? String(body.baseUrl) : undefined,
      apiVersion: body.apiVersion ? String(body.apiVersion) : undefined,
      region: body.region ? String(body.region) : undefined,
      jsonMode: body.jsonMode ? (String(body.jsonMode) as AiSettings['jsonMode']) : undefined,
      vision: typeof body.vision === 'boolean' ? body.vision : undefined,
    };
    const cur = store.getWorkspaceAi(ws);
    let secrets: AiSecrets = {};
    let hints: Record<string, string> = {};
    // A saved key is only reused for the same provider and endpoint, so it cannot be replayed to another host.
    if (cur?.settings && cur.settings.provider === provider && (cur.settings.baseUrl ?? '') === (raw.baseUrl?.trim().replace(/\/+$/, '') ?? '')) {
      try { secrets = openAiSecrets(d.keys, d.tenant, cur); hints = { ...cur.secretHints }; } catch { /* key rotated: ask again */ }
    }
    const patch = body.secrets && typeof body.secrets === 'object' && !Array.isArray(body.secrets) ? body.secrets as Record<string, unknown> : {};
    for (const k of SECRET_FIELDS) {
      const v = patch[k];
      if (v === null || v === '') { delete secrets[k]; delete hints[k]; }
      else if (typeof v === 'string') {
        if (v.length > 8000) throw new HttpError(400, `${k} is too long`);
        secrets[k] = v.trim(); hints[k] = secretHint(v.trim());
      }
    }
    const settings = checkSettings(raw, secrets, { requireKey: !ai.policy.sharedCredentials });
    return { settings, secrets, hints };
  });

  app.get('/api/workspaces/:id/ai', wrap((req) => {
    const ws = workspace(req, 'viewer');
    return view(ws, access.can(who(req), ws, 'owner'));
  }));

  app.put('/api/workspaces/:id/ai', wrap((req) => {
    const p = who(req);
    const ws = workspace(req, 'owner');
    if (!ai.policy.workspaceSettings) throw new HttpError(403, 'This server does not let workspaces choose their own AI model (AI_WORKSPACE_SETTINGS=off).');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const mode = String(body.mode ?? 'custom');
    if (mode === 'default') {
      store.deleteWorkspaceAi(ws);
    } else if (mode === 'off') {
      store.saveWorkspaceAi({ workspaceId: ws, mode: 'off', updatedAt: Date.now(), updatedBy: p.user.id });
    } else if (mode === 'custom') {
      const { settings, secrets, hints } = fromBody(ws, body);
      bad(() => ai.build(ws, settings, secrets)); // fails now, with a message, rather than on the first heal
      const rec: WorkspaceAi = { workspaceId: ws, mode: 'custom', settings, secrets: sealAiSecrets(d.keys, d.tenant, ws, secrets), secretHints: hints, updatedAt: Date.now(), updatedBy: p.user.id };
      store.saveWorkspaceAi(rec);
    } else throw new HttpError(400, 'mode is default, custom or off');
    ai.invalidate(ws);
    const a = store.getWorkspaceAi(ws);
    access.log(p, { workspaceId: ws, action: 'ai.settings_changed', targetType: 'workspace', targetId: ws, details: { mode, provider: a?.settings?.provider ?? '', model: a?.settings?.model ?? '' } });
    d.broadcastTo(ws, { t: 'aiChanged', workspaceId: ws });
    return view(ws, true);
  }));

  /** Sends one tiny question with the given (or saved) settings, so an owner knows the key and model work before saving. */
  app.post('/api/workspaces/:id/ai/test', wrap(async (req) => {
    const ws = workspace(req, 'owner');
    const body = (req.body ?? {}) as Record<string, unknown>;
    let model;
    if (body.provider) {
      if (!ai.policy.workspaceSettings) throw new HttpError(403, 'This server does not let workspaces choose their own AI model.');
      const { settings, secrets } = fromBody(ws, body);
      model = bad(() => ai.build(ws, settings, secrets));
    } else {
      const eff = ai.describe(ws);
      if (eff.error) throw new AiUnavailableError(eff.error);
      model = eff.model;
    }
    if (!model) throw new AiUnavailableError('AI is off for this workspace.');
    if (!(model instanceof PromptedModel)) return { ok: true, model: model.name, ms: 0, reply: 'test model' };
    const t0 = Date.now();
    const r = await model.structured({
      system: 'You are a connection check for a test tool. Answer with ok true and reply "ready".',
      content: 'Connection check.', schema: PingSchema, schemaName: 'connection_check', maxTokens: 2000,
    });
    return { ok: r.ok, model: model.name, ms: Date.now() - t0, reply: r.reply.slice(0, 100) };
  }));
}
