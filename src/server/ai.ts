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
import type { JudgingMember, WorkspaceAi, WorkspaceJudging } from '../ai/workspace.js';
import { openJudgeSecrets, sealJudgeSecrets, seatName } from '../ai/resolver.js';
import { JURY_PRESETS } from '../ai/jury-config.js';
import { JUDGING_MODES, JURY_DEFAULTS, JURY_LIMITS, juryName, makeJuryJudge, type JudgingMode } from '../agentqa/jury.js';
import { makeJudge } from '../agentqa/judge.js';
import { calibrate, parseLabelledSet, type CalibrationReport, type Setup } from '../agentqa/calibrate.js';
import { CALIBRATION_SET } from '../agentqa/calibration-set.js';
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

  // -------------------------------------------------------------------------
  // Judging: one judge or a jury for AI agent tests (docs/AI-JURY.md)
  // -------------------------------------------------------------------------

  const calibrations = new Map<string, { running: boolean; startedAt: number; report?: CalibrationReport; error?: string }>();

  const memberView = (m: JudgingMember | undefined, owner: boolean) => {
    if (!m) return null;
    if (m.kind === 'workspace') return { kind: 'workspace' as const };
    return { kind: 'custom' as const, settings: owner ? m.settings : { provider: m.settings.provider, model: m.settings.model }, secretHints: owner ? m.secretHints ?? {} : {} };
  };
  const judgingView = (ws: string, owner: boolean) => {
    const rec = store.getWorkspaceJudging(ws);
    const j = ai.judging(ws);
    const eff = ai.describe(ws);
    const effectiveName = j.options ? juryName(j.options) : eff.model ? `ai:${eff.model.name}` : 'rules';
    const cal = calibrations.get(ws);
    return {
      mode: rec?.mode ?? 'single',
      preset: rec?.preset ?? null,
      jurors: (rec?.jurors ?? []).map((m) => memberView(m, owner)),
      chair: memberView(rec?.chair, owner),
      margin: rec?.margin ?? JURY_DEFAULTS.margin,
      chairConfidence: rec?.chairConfidence ?? JURY_DEFAULTS.chairConfidence,
      safetyVeto: rec?.safetyVeto ?? JURY_DEFAULTS.safetyVeto,
      maxCallsPerRun: rec?.maxCallsPerRun ?? 0,
      effective: { judge: effectiveName, source: j.source, error: j.error ?? null, workspaceModel: eff.model?.name ?? null },
      studioJury: ai.studioJury ? juryName(ai.studioJury) : null,
      presets: JURY_PRESETS,
      limits: JURY_LIMITS,
      calibration: rec?.calibration ?? cal?.report ?? null,
      calibrating: cal?.running ? { startedAt: cal.startedAt } : null,
      calibrationError: cal?.error ?? null,
      builtInSet: { items: CALIBRATION_SET.length, hard: CALIBRATION_SET.filter((t) => t.tags.includes('hard')).length },
      canEdit: owner && ai.policy.workspaceSettings,
      updatedAt: rec?.updatedAt ?? null,
    };
  };

  /** One seat from the request, keeping its saved key when provider and endpoint stay the same. */
  const seatFromBody = (ws: string, raw: unknown, name: string, saved: JudgingMember | undefined): JudgingMember => bad(() => {
    const b = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
    if (b.kind === 'workspace') return { kind: 'workspace' };
    if (b.kind !== 'custom') throw new HttpError(400, `${name}: kind is "workspace" or "custom"`);
    const provider = String(b.provider ?? '') as ProviderId;
    if (!ai.policy.providers.includes(provider)) throw new HttpError(400, `${name}: pick one of the providers this server allows: ${ai.policy.providers.join(', ')}`);
    const settingsIn: AiSettings = {
      provider, model: String(b.model ?? ''),
      baseUrl: b.baseUrl ? String(b.baseUrl) : undefined, apiVersion: b.apiVersion ? String(b.apiVersion) : undefined,
      region: b.region ? String(b.region) : undefined, jsonMode: b.jsonMode ? (String(b.jsonMode) as AiSettings['jsonMode']) : undefined,
    };
    let secrets: AiSecrets = {};
    let hints: Record<string, string> = {};
    if (saved?.kind === 'custom' && saved.settings.provider === provider && (saved.settings.baseUrl ?? '') === (settingsIn.baseUrl?.trim().replace(/\/+$/, '') ?? '')) {
      try { secrets = openJudgeSecrets(d.keys, d.tenant, ws, name, saved.secrets); hints = { ...saved.secretHints }; } catch { /* key rotated: ask again */ }
    }
    const patch = b.secrets && typeof b.secrets === 'object' && !Array.isArray(b.secrets) ? b.secrets as Record<string, unknown> : {};
    for (const k of SECRET_FIELDS) {
      const v = patch[k];
      if (v === null || v === '') { delete secrets[k]; delete hints[k]; }
      else if (typeof v === 'string') {
        if (v.length > 8000) throw new HttpError(400, `${name}: ${k} is too long`);
        secrets[k] = v.trim(); hints[k] = secretHint(v.trim());
      }
    }
    let settings: AiSettings;
    try { settings = checkSettings(settingsIn, secrets, { requireKey: !ai.policy.sharedCredentials }); } catch (e) { if (e instanceof AiConfigError) throw new AiConfigError(`${name}: ${e.message}`); throw e; }
    try { ai.build(ws, settings, secrets); } catch (e) { throw new HttpError(400, `${name}: ${(e as Error).message}`); }
    return { kind: 'custom', settings, secrets: sealJudgeSecrets(d.keys, d.tenant, ws, name, secrets), secretHints: hints };
  });

  app.get('/api/workspaces/:id/ai/judging', wrap((req) => {
    const ws = workspace(req, 'viewer');
    return judgingView(ws, access.can(who(req), ws, 'owner'));
  }));

  app.put('/api/workspaces/:id/ai/judging', wrap((req) => {
    const p = who(req);
    const ws = workspace(req, 'owner');
    if (!ai.policy.workspaceSettings) throw new HttpError(403, 'This server does not let workspaces choose their own AI judging (AI_WORKSPACE_SETTINGS=off).');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const mode = String(body.mode ?? 'single') as JudgingMode;
    if (!(JUDGING_MODES as readonly string[]).includes(mode)) throw new HttpError(400, `mode is one of: ${JUDGING_MODES.join(', ')}`);
    const cur = store.getWorkspaceJudging(ws);
    const jurorsIn = Array.isArray(body.jurors) ? body.jurors : [];
    if (jurorsIn.length > JURY_LIMITS.maxJurors) throw new HttpError(400, `At most ${JURY_LIMITS.maxJurors} jurors.`);
    if (mode !== 'single' && jurorsIn.length < JURY_LIMITS.minJurors) throw new HttpError(400, `A jury needs at least ${JURY_LIMITS.minJurors} jurors (3 from different vendors is best).`);
    const jurors = jurorsIn.map((m, k) => seatFromBody(ws, m, seatName('juror', k), cur?.jurors[k]));
    if (jurors.filter((m) => m.kind === 'workspace').length > 1) throw new HttpError(400, 'The workspace model can sit on the jury once; add other models for the other seats.');
    const sameTwice = new Set<string>();
    for (const m of jurors) if (m.kind === 'custom') { const k = `${m.settings.provider}|${m.settings.model}|${m.settings.baseUrl ?? ''}`; if (sameTwice.has(k)) throw new HttpError(400, `${m.settings.model} sits on the jury twice; a jury needs different models.`); sameTwice.add(k); }
    if (mode === 'jury+escalate' && !body.chair) throw new HttpError(400, 'Jury with escalation needs a chair: the strongest model you have.');
    const chair = body.chair ? seatFromBody(ws, body.chair, seatName('chair'), cur?.chair) : undefined;
    const num = (v: unknown, name: string, min: number, max: number, fallback: number) => {
      if (v === undefined || v === null || v === '') return fallback;
      const n = Number(v);
      if (!Number.isFinite(n) || n < min || n > max) throw new HttpError(400, `${name} must be from ${min} to ${max}.`);
      return n;
    };
    const rec: WorkspaceJudging = {
      workspaceId: ws, mode, jurors, chair,
      preset: typeof body.preset === 'string' && JURY_PRESETS.some((x) => x.id === body.preset) ? body.preset : undefined,
      margin: num(body.margin, 'margin', 0, 0.5, JURY_DEFAULTS.margin),
      chairConfidence: num(body.chairConfidence, 'chairConfidence', 0, 1, JURY_DEFAULTS.chairConfidence),
      safetyVeto: body.safetyVeto === undefined ? JURY_DEFAULTS.safetyVeto : body.safetyVeto === true,
      maxCallsPerRun: Math.round(num(body.maxCallsPerRun, 'maxCallsPerRun', 0, 1_000_000, 0)),
      calibration: cur?.calibration,
      updatedAt: Date.now(), updatedBy: p.user.id,
    };
    store.saveWorkspaceJudging(rec);
    ai.invalidate(ws);
    access.log(p, { workspaceId: ws, action: 'ai.judging_changed', targetType: 'workspace', targetId: ws, details: { mode, jurors: jurors.map((m) => (m.kind === 'workspace' ? 'workspace' : `${m.settings.provider}:${m.settings.model}`)).join(','), chair: chair ? (chair.kind === 'workspace' ? 'workspace' : `${chair.settings.provider}:${chair.settings.model}`) : '' } });
    d.broadcastTo(ws, { t: 'aiChanged', workspaceId: ws });
    return judgingView(ws, true);
  }));

  /**
   * Compares one judge, the jury and the jury with its chair on labelled
   * transcripts (the built-in 100, or an uploaded set). Runs in the
   * background: it makes a few hundred model calls.
   */
  app.post('/api/workspaces/:id/ai/judging/calibrate', wrap((req) => {
    const p = who(req);
    const ws = workspace(req, 'owner');
    const cur = calibrations.get(ws);
    if (cur?.running) throw new HttpError(409, 'A comparison is already running for this workspace.');
    const body = (req.body ?? {}) as Record<string, unknown>;
    let set: ReturnType<typeof parseLabelledSet> | undefined;
    try { set = body.set === undefined ? undefined : parseLabelledSet(body.set); } catch (e) { throw new HttpError(400, (e as Error).message); }
    const eff = ai.describe(ws);
    const j = ai.judging(ws);
    const setups: Setup[] = [{ name: 'rules only (no AI)', make: () => makeJudge(undefined) }];
    if (eff.model) setups.push({ name: 'single judge', make: (count) => makeJudge(count(eff.model!)) });
    if (j.options) {
      const o = j.options;
      setups.push({ name: `jury of ${o.jurors.length} (majority)`, make: (count) => makeJuryJudge({ ...o, mode: 'jury', jurors: o.jurors.map(count), chair: undefined, maxCalls: undefined }) });
      if (o.chair) setups.push({ name: `jury of ${o.jurors.length} + chair`, make: (count) => makeJuryJudge({ ...o, mode: 'jury+escalate', jurors: o.jurors.map(count), chair: count(o.chair!), maxCalls: undefined }) });
    }
    const state = { running: true, startedAt: Date.now() } as { running: boolean; startedAt: number; report?: CalibrationReport; error?: string };
    calibrations.set(ws, state);
    void calibrate(setups, { set, setName: set ? `uploaded (${set.length})` : undefined }).then((report) => {
      state.report = report;
      const rec = store.getWorkspaceJudging(ws);
      if (rec) store.saveWorkspaceJudging({ ...rec, calibration: report });
      access.log(p, { workspaceId: ws, action: 'ai.judging_calibrated', targetType: 'workspace', targetId: ws, details: { runs: report.runs.map((r) => `${r.setup}: ${Math.round(r.agreement * 100)}%`).join('; ').slice(0, 500) } });
    }).catch((e) => { state.error = (e as Error).message; }).finally(() => { state.running = false; d.broadcastTo(ws, { t: 'aiChanged', workspaceId: ws }); });
    return { started: true, setups: setups.map((s) => s.name), items: set?.length ?? CALIBRATION_SET.length };
  }));

  /** The built-in labelled set, to download, relabel and upload. */
  app.get('/api/workspaces/:id/ai/judging/labelled-set', wrap((req) => {
    workspace(req, 'viewer');
    return CALIBRATION_SET;
  }));
}
