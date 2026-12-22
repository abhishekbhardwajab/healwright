import type express from 'express';
import type { IncomingMessage } from 'node:http';
import { randomBytes } from 'node:crypto';
import type { Store } from '../store/Store.js';
import type { FeatureService } from '../features/service.js';
import type { Access } from '../team/access.js';
import { HttpError, notFound } from '../team/access.js';
import type { Principal } from '../team/auth.js';
import type { Role } from '../team/types.js';
import { newId } from '../model/actions.js';
import type { AlertService } from '../integrations/alerts.js';
import type { RateLimiter } from './rateLimit.js';
import { computeInsights } from '../insights/analytics.js';
import { sha256, verifyAudit } from '../readiness/audit.js';
import { readinessData, releaseView, latestDecisions } from './readiness.js';
import { buildDigest, digestLines, type DigestInput, type DigestRelease } from '../reports/build.js';
import { digestHtml, goneHtml, releaseHtml } from '../reports/render.js';
import { AUDIENCES, AUDIENCE_KEYS, REPORT_LIMITS, type Audience, type DigestSchedule, type ShareLink } from '../reports/types.js';
import { describeCron, isValidTimeZone, nextRun, parseCron } from '../scripts/cron.js';

type Handler = (req: express.Request, res: express.Response) => unknown;
type Wrap = (fn: Handler) => express.RequestHandler;
const DAY = 86_400_000;

/** Everything a digest needs, read from the store for one workspace. */
export function gatherDigest(store: Store, workspaceId: string, days: number, now: number, minutesPerHeal: number): DigestInput {
  const since = now - days * DAY;
  const runs = store.listRuns({ workspaceId, since: now - 2 * days * DAY, limit: 50_000 });
  const insights = computeInsights(runs, store.listBatches(workspaceId, 50), { days, now, minutesPerHeal });
  const q = new Map(store.listTests(workspaceId).filter((t) => t.quarantine).map((t) => [t.id, t]));
  insights.flaky = insights.flaky.map((f) => { const t = q.get(f.testId.split('#')[0]); return t ? { ...f, quarantined: t.quarantine } : f; });
  const releases: DigestRelease[] = store.listReleases(workspaceId)
    .filter((r) => r.status === 'open' || r.status === 'rejected' || ((r.status === 'approved' || r.status === 'released') && r.updatedAt >= since))
    .slice(0, 10)
    .map((r) => {
      const v = releaseView(store, r, now);
      const latest = latestDecisions(r);
      return { id: r.id, name: r.name, status: r.status, targetDate: r.targetDate, evaluation: v.evaluation, snapshot: r.snapshot, changedSinceApproval: v.changedSinceApproval, slots: r.signoffSlots.map((s) => ({ role: s.role, decision: latest.get(s.id) ?? null })) };
    });
  const latestBy = <T>(xs: T[], key: (x: T) => string) => { const m = new Map<string, T>(); for (const x of xs) if (!m.has(key(x))) m.set(key(x), x); return [...m.values()]; };
  const agentRuns = latestBy(store.listAgentRuns({ workspaceId, limit: 1000 }).filter((r) => (r.finishedAt ?? 0) >= since && (r.status === 'passed' || r.status === 'failed')), (r) => r.suiteId);
  const monitorRuns = latestBy(store.listMonitorRuns({ workspaceId, limit: 1000 }).filter((r) => (r.finishedAt ?? 0) >= since), (r) => r.monitorId);
  const all = store.listAudit({ workspaceId });
  return {
    workspace: { id: workspaceId, name: store.getWorkspace(workspaceId)?.name ?? workspaceId }, now, days, insights, releases, agentRuns, monitorRuns,
    audit: all.filter((e) => e.at >= since), auditCheck: verifyAudit(all),
  };
}

export interface ReportRouteDeps {
  features: FeatureService;
  store: Store;
  access: Access;
  wrap: Wrap;
  who: (req: express.Request) => Principal;
  alerts?: AlertService;
  /** Where people reach the studio (share links need it to be absolute). */
  publicUrl?: string;
  minutesPerHeal: number;
  limiter?: RateLimiter;
  limitKey: (req: IncomingMessage) => string;
  now?: () => number;
  /** Scheduler tick. Default 30 s; 0 = off (tests call tick()). */
  tickMs?: number;
  warn?: (m: string) => void;
}

/**
 * Stakeholder reports.
 *
 *   viewer   preview any audience's digest, print it, see a release report
 *   editor   create and revoke share links; send a digest now
 *   owner    digest schedules (they post to the workspace's integrations)
 *   anyone   with a valid share link: that one report, read-only, until it expires or is revoked
 */
export function mountReportRoutes(app: express.Express, d: ReportRouteDeps) {
  const { store, access, wrap, who } = d;
  const now = d.now ?? Date.now;
  const base = d.publicUrl?.replace(/\/+$/, '');
  const workspace = (req: express.Request, need: Role) => {
    access.require(who(req), req.params.id, need);
    if (!store.getWorkspace(req.params.id)) throw notFound('workspace');
    return req.params.id;
  };
  const audience = (v: unknown): Audience => { if (!AUDIENCE_KEYS.includes(v as Audience)) throw new HttpError(400, `audience must be one of: ${AUDIENCE_KEYS.join(', ')}`); return v as Audience; };
  const int = (v: unknown, name: string, min: number, max: number, dflt: number) => {
    if (v === undefined || v === null || v === '') return dflt;
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${name} must be a whole number from ${min} to ${max}`);
    return n;
  };
  const digestFor = (ws: string, a: Audience, days: number) => buildDigest(a, gatherDigest(store, ws, days, now(), d.minutesPerHeal));
  const audit = (p: Principal | { user: { id: string; name: string } }, ws: string, action: string, targetType: 'share-link' | 'digest', targetId: string, summary: string, details?: Record<string, unknown>) =>
    store.appendAudit({ workspaceId: ws, at: now(), actorId: p.user.id, actorName: p.user.name, action, targetType, targetId, summary, details });

  /** Creates a link; the token is returned once and only its hash is kept. */
  const createLink = (ws: string, by: { id: string; name: string }, l: Pick<ShareLink, 'kind' | 'targetId' | 'audience' | 'days' | 'label'>, expiresInDays: number) => {
    if (store.listShareLinks(ws).filter((x) => !x.revokedAt && x.expiresAt > now()).length >= REPORT_LIMITS.linksPerWorkspace) throw new HttpError(409, `At most ${REPORT_LIMITS.linksPerWorkspace} active links per workspace; revoke some first`);
    const token = randomBytes(24).toString('base64url');
    const link: ShareLink = { id: newId('share'), workspaceId: ws, tokenHash: sha256(token), ...l, expiresAt: now() + expiresInDays * DAY, createdAt: now(), createdBy: by.id, views: 0 };
    store.saveShareLink(link);
    return { link, token, url: `${base ?? ''}/r/${token}` };
  };

  // ----- digests -----

  app.get('/api/reports/info', wrap(() => ({ audiences: AUDIENCES, limits: REPORT_LIMITS, publicUrl: !!base })));

  app.get('/api/workspaces/:id/reports/digest', wrap((req, res) => {
    const ws = workspace(req, 'viewer');
    const g = digestFor(ws, audience(req.query.audience ?? 'exec'), int(req.query.days, 'days', 1, REPORT_LIMITS.maxDays, 7));
    if (req.query.format === 'html') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
      res.send(digestHtml(g, `${g.workspace.name} · printed from healwright`));
      return undefined;
    }
    return { ...g, text: digestLines(g) };
  }));

  const parseSchedule = (ws: string, b: Record<string, unknown>, old?: DigestSchedule): DigestSchedule => {
    const name = typeof b.name === 'string' && b.name.trim() ? b.name.trim().slice(0, 100) : old?.name;
    if (!name) throw new HttpError(400, 'name is required');
    const a = audience(b.audience ?? old?.audience);
    const cron = typeof b.cron === 'string' ? b.cron.trim() : old?.cron ?? '';
    const timezone = typeof b.timezone === 'string' && b.timezone ? b.timezone : old?.timezone ?? 'UTC';
    if (!isValidTimeZone(timezone)) throw new HttpError(400, `Unknown time zone "${timezone}"`);
    let next: number | undefined;
    try { next = nextRun(parseCron(cron), now(), timezone); } catch (e) { throw new HttpError(400, `cron: ${(e as Error).message}`); }
    if (next === undefined) throw new HttpError(400, `"${cron}" never runs`);
    const ids = b.integrationIds === undefined ? old?.integrationIds ?? [] : Array.isArray(b.integrationIds) ? b.integrationIds.map(String) : [];
    for (const i of ids) { const x = store.getIntegration(i); if (!x || x.workspaceId !== ws) throw new HttpError(400, `Unknown integration ${i}`); }
    if (!ids.length) throw new HttpError(400, 'Pick at least one integration (Slack, Teams, email…) to send it to');
    const enabled = b.enabled === undefined ? old?.enabled ?? true : !!b.enabled;
    return {
      id: old?.id ?? newId('digest'), workspaceId: ws, name, audience: a, cron, timezone,
      days: int(b.days ?? old?.days, 'days', 1, REPORT_LIMITS.maxDays, 7),
      integrationIds: [...new Set(ids)],
      includeLink: b.includeLink === undefined ? old?.includeLink ?? true : !!b.includeLink,
      linkDays: int(b.linkDays ?? old?.linkDays, 'linkDays', 1, REPORT_LIMITS.maxLinkDays, 14),
      enabled, nextRunAt: enabled ? next : undefined, lastSent: old?.lastSent,
      createdAt: old?.createdAt ?? now(), createdBy: old?.createdBy ?? '', updatedAt: now(),
    };
  };

  app.get('/api/workspaces/:id/digests', wrap((req) => {
    const ws = workspace(req, 'viewer');
    return store.listDigestSchedules(ws).map((s) => ({ ...s, when: describeCron(s.cron), integrations: s.integrationIds.map((i) => { const x = store.getIntegration(i); return { id: i, name: x?.name ?? '(removed)', kind: x?.kind ?? '' }; }) }));
  }));

  app.post('/api/workspaces/:id/digests', wrap((req) => {
    const ws = workspace(req, 'owner');
    const p = who(req);
    if (store.listDigestSchedules(ws).length >= REPORT_LIMITS.schedulesPerWorkspace) throw new HttpError(409, `At most ${REPORT_LIMITS.schedulesPerWorkspace} digests per workspace`);
    const s = parseSchedule(ws, req.body ?? {});
    s.createdBy = p.user.id;
    store.saveDigestSchedule(s);
    audit(p, ws, 'digest.created', 'digest', s.id, `${p.user.name} scheduled the ${AUDIENCES[s.audience].label.toLowerCase()} digest "${s.name}" (${describeCron(s.cron)}, ${s.timezone}) to ${s.integrationIds.length} channel(s)${s.includeLink ? `, with ${s.linkDays}-day read-only links` : ''}.`);
    return s;
  }));

  const schedule = (ws: string, id: string) => { const s = store.getDigestSchedule(id); if (!s || s.workspaceId !== ws) throw notFound('digest'); return s; };

  app.put('/api/workspaces/:id/digests/:did', wrap((req) => {
    const ws = workspace(req, 'owner');
    const s = parseSchedule(ws, req.body ?? {}, schedule(ws, req.params.did));
    store.saveDigestSchedule(s);
    return s;
  }));

  app.delete('/api/workspaces/:id/digests/:did', wrap((req) => {
    const ws = workspace(req, 'owner');
    const p = who(req);
    const s = schedule(ws, req.params.did);
    store.deleteDigestSchedule(s.id);
    audit(p, ws, 'digest.deleted', 'digest', s.id, `${p.user.name} removed the digest "${s.name}".`);
    return { ok: true };
  }));

  /** Builds and sends one digest; records the outcome on the schedule. */
  const send = async (s: DigestSchedule, by: { id: string; name: string }) => {
    if (!d.alerts) throw new HttpError(409, 'Integrations are turned off on this studio');
    const g = digestFor(s.workspaceId, s.audience, s.days);
    let url: string | undefined;
    if (s.includeLink && base) url = createLink(s.workspaceId, by, { kind: 'digest', audience: s.audience, days: s.days, label: `${s.name} (${new Date(now()).toISOString().slice(0, 10)})` }, s.linkDays).url;
    const results = await Promise.all(s.integrationIds.map((i) => d.alerts!.sendDigest(i, s.workspaceId, { audience: AUDIENCES[s.audience].label, title: g.title, lines: digestLines(g) }, url)));
    const ok = results.filter((r) => r?.ok).length;
    const detail = `${ok}/${s.integrationIds.length} delivered${results.some((r) => r && !r.ok) ? `: ${results.filter((r) => r && !r.ok).map((r) => r!.detail).join('; ').slice(0, 300)}` : ''}${results.some((r) => !r) ? ' (some integrations are off or removed)' : ''}`;
    const fresh = store.getDigestSchedule(s.id);
    if (fresh) store.saveDigestSchedule({ ...fresh, lastSent: { at: now(), ok: ok === s.integrationIds.length, detail } });
    return { ok: ok === s.integrationIds.length, detail, digest: g, link: url };
  };

  app.post('/api/workspaces/:id/digests/:did/send', wrap(async (req) => {
    const ws = workspace(req, 'editor');
    const p = who(req);
    const s = schedule(ws, req.params.did);
    const r = await send(s, p.user);
    return { ok: r.ok, detail: r.detail, link: r.link };
  }));

  // ----- share links -----

  app.post('/api/workspaces/:id/share-links', wrap((req) => {
    const ws = workspace(req, 'editor');
    const p = who(req);
    const b = req.body ?? {};
    const expires = int(b.expiresInDays, 'expiresInDays', 1, REPORT_LIMITS.maxLinkDays, 14);
    let l: Pick<ShareLink, 'kind' | 'targetId' | 'audience' | 'days' | 'label'>;
    if (b.kind === 'release') {
      const r = typeof b.targetId === 'string' ? store.getRelease(b.targetId) : undefined;
      if (!r || r.workspaceId !== ws) throw notFound('release');
      l = { kind: 'release', targetId: r.id, label: `Release ${r.name}` };
    } else if (b.kind === 'digest') {
      const a = audience(b.audience);
      l = { kind: 'digest', audience: a, days: int(b.days, 'days', 1, REPORT_LIMITS.maxDays, 7), label: `${AUDIENCES[a].label} digest` };
    } else throw new HttpError(400, 'kind must be release or digest');
    if (typeof b.label === 'string' && b.label.trim()) l.label = b.label.trim().slice(0, 120);
    const out = createLink(ws, p.user, l, expires);
    audit(p, ws, 'share-link.created', 'share-link', out.link.id, `${p.user.name} created a read-only link to ${l.label}, valid until ${new Date(out.link.expiresAt).toISOString().slice(0, 10)}.`, { kind: l.kind, targetId: l.targetId, audience: l.audience });
    const { tokenHash: _h, ...pub } = out.link;
    return { ...pub, url: out.url, relative: !base };
  }));

  app.get('/api/workspaces/:id/share-links', wrap((req) => {
    const ws = workspace(req, 'editor');
    return store.listShareLinks(ws).map(({ tokenHash: _h, ...l }) => ({ ...l, active: !l.revokedAt && l.expiresAt > now(), createdByName: store.getUser(l.createdBy)?.name ?? l.createdBy }));
  }));

  app.delete('/api/workspaces/:id/share-links/:lid', wrap((req) => {
    const ws = workspace(req, 'editor');
    const p = who(req);
    const l = store.getShareLink(req.params.lid);
    if (!l || l.workspaceId !== ws) throw notFound('link');
    if (!l.revokedAt) {
      store.saveShareLink({ ...l, revokedAt: now(), revokedBy: p.user.id });
      audit(p, ws, 'share-link.revoked', 'share-link', l.id, `${p.user.name} withdrew the read-only link to ${l.label} (opened ${l.views} time${l.views === 1 ? '' : 's'}).`);
    }
    return { ok: true };
  }));

  /** The public page behind a share link. Unknown, expired and revoked links look the same. */
  app.get('/r/:token', (req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (d.limiter && !d.limiter.take('api', d.limitKey(req)).ok) { res.status(429).send(goneHtml()); return; }
    const token = req.params.token;
    const l = /^[\w-]{20,64}$/.test(token) ? store.findShareLinkByHash(sha256(token)) : undefined;
    if (!l || l.revokedAt || l.expiresAt <= now() || !store.getWorkspace(l.workspaceId) || !d.features.on(l.workspaceId, 'digests')) { res.status(404).send(goneHtml()); return; }
    try {
      const footer = `Read-only link shared from healwright · expires ${new Date(l.expiresAt).toISOString().slice(0, 10)} · do not forward outside your organisation`;
      let html: string;
      if (l.kind === 'release') {
        const r = l.targetId ? store.getRelease(l.targetId) : undefined;
        if (!r || r.workspaceId !== l.workspaceId) { res.status(404).send(goneHtml()); return; }
        const v = releaseView(store, r, now());
        const all = store.listAudit({ workspaceId: r.workspaceId });
        html = releaseHtml({ workspaceName: store.getWorkspace(r.workspaceId)?.name ?? '', release: r, evaluation: v.evaluation, changedSinceApproval: v.changedSinceApproval, slots: v.slots.map((s) => ({ role: s.role, decision: s.decision })), audit: all.filter((e) => e.targetId === r.id), auditOk: verifyAudit(all).ok, now: now() }, footer);
      } else {
        html = digestHtml(digestFor(l.workspaceId, l.audience ?? 'exec', l.days ?? 7), footer);
      }
      store.saveShareLink({ ...l, views: l.views + 1, lastViewedAt: now() });
      res.status(200).send(html);
    } catch {
      res.status(500).send(goneHtml());
    }
  });

  // ----- scheduler -----

  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const t = now();
      for (const s of store.listDigestSchedules()) {
        if (!s.enabled || !s.nextRunAt || s.nextRunAt > t) continue;
        const next = nextRun(parseCron(s.cron), t, s.timezone);
        // Skip runs missed while the studio was down for more than an hour; send the rest.
        const late = t - s.nextRunAt > 60 * 60_000;
        store.saveDigestSchedule({ ...s, nextRunAt: next, ...(late ? { lastSent: { at: t, ok: false, detail: `Skipped the ${new Date(s.nextRunAt).toISOString()} send (the studio was not running)` } } : {}) });
        if (late || !d.features.on(s.workspaceId, 'digests')) continue;
        const owner = store.getUser(s.createdBy);
        try { await send(s, { id: s.createdBy, name: owner?.name ?? 'schedule' }); }
        catch (e) { (d.warn ?? console.warn)(`digests: "${s.name}" (${s.id}) not sent: ${(e as Error).message}`); }
      }
    } finally { busy = false; }
  };
  const tickMs = d.tickMs ?? 30_000;
  const timer = tickMs > 0 ? setInterval(() => void tick(), tickMs) : undefined;
  timer?.unref?.();
  return { tick, close: () => { if (timer) clearInterval(timer); } };
}

