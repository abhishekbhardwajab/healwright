import type express from 'express';
import type { Store } from '../store/Store.js';
import type { Access } from '../team/access.js';
import { HttpError, notFound } from '../team/access.js';
import type { Principal } from '../team/auth.js';
import { atLeast, type Role } from '../team/types.js';
import { newId } from '../model/actions.js';
import { auditCsv, verifyAudit } from '../readiness/audit.js';
import { DEFAULT_DAYS, evaluate, evaluationHash, thresholdText, type ReadinessData } from '../readiness/evaluate.js';
import { defaultCriteria, defaultSlots, parseCriteria, parseSlots, releaseText } from '../readiness/validate.js';
import {
  READINESS_LIMITS, READINESS_METRICS, ReadinessError,
  type AuditEntry, type Decision, type Evaluation, type ReadinessTemplate, type Release, type ReleaseStatus, type SignoffSlot,
} from '../readiness/types.js';

type Handler = (req: express.Request, res: express.Response) => unknown;
type Wrap = (fn: Handler) => express.RequestHandler;

export interface ReadinessRouteDeps {
  store: Store;
  access: Access;
  wrap: Wrap;
  who: (req: express.Request) => Principal;
  now?: () => number;
}

const DAY = 86_400_000;

/** Builds what evaluate() needs from the store. */
export function readinessData(store: Store, workspaceId: string, release: Pick<Release, 'criteria'>, now: number): ReadinessData {
  const days = Math.max(DEFAULT_DAYS, ...release.criteria.map((c) => c.days ?? DEFAULT_DAYS));
  const need = (m: string[]) => release.criteria.some((c) => m.includes(c.metric));
  return {
    now,
    runs: need(['testPassRate', 'failingTests', 'flakyTests', 'a11yBlocking', 'visualChanges']) ? store.listRuns({ workspaceId, since: now - days * DAY, limit: 20_000 }) : [],
    quarantined: store.listTests(workspaceId).filter((t) => t.quarantine).map((t) => ({ id: t.id, name: t.name })),
    agentRuns: need(['agentPassRate', 'agentScore', 'agentGatesMissed', 'agentNeedsReview']) ? store.listAgentRuns({ workspaceId, limit: 2000 }).filter((r) => r.finishedAt) : [],
    scriptRuns: need(['scriptPassRate']) ? store.listScriptRuns({ workspaceId, limit: 2000 }).filter((r) => r.finishedAt) : [],
    monitorRuns: need(['monitorSuccess', 'monitorP95Ms']) ? store.listMonitorRuns({ workspaceId, limit: 2000 }).filter((r) => r.finishedAt) : [],
  };
}

/** The latest decision per sign-off slot. */
export function latestDecisions(r: Release) {
  const m = new Map<string, Release['signoffs'][number]>();
  for (const s of r.signoffs) m.set(s.slotId, s);
  return m;
}

/** Live evaluation of a release, and its frozen snapshot when approved. */
export function releaseView(store: Store, r: Release, now: number) {
  const live = evaluate(r, readinessData(store, r.workspaceId, r, now));
  const latest = latestDecisions(r);
  return {
    ...r,
    evaluation: live,
    /** The data changed since approval (shown as drift to the approvers). */
    changedSinceApproval: r.snapshot ? evaluationHash(live) !== r.snapshot.hash : false,
    slots: r.signoffSlots.map((s) => ({ ...s, users: s.userIds.map((u) => ({ id: u, name: store.getUser(u)?.name ?? u })), decision: latest.get(s.id) ?? null })),
    criteria: r.criteria.map((c) => ({ ...c, thresholdText: thresholdText(c) })),
  };
}

/**
 * Release readiness: definition of done, sign-offs, waivers and the audit trail.
 *
 *   viewer   see releases, scorecards, the audit trail and evidence packs
 *            (and sign off or confirm a criterion when named in a sign-off)
 *   editor   create releases, confirm manual criteria, sign off unnamed sign-offs
 *   owner    change the template and a release's criteria, waive criteria,
 *            mark released / cancelled
 */
export function mountReadinessRoutes(app: express.Express, d: ReadinessRouteDeps) {
  const { store, access, wrap, who } = d;
  const now = d.now ?? Date.now;
  const workspace = (req: express.Request, need: Role) => {
    access.require(who(req), req.params.id, need);
    if (!store.getWorkspace(req.params.id)) throw notFound('workspace');
    return req.params.id;
  };
  const release = (ws: string, id: unknown) => {
    const r = typeof id === 'string' ? store.getRelease(id) : undefined;
    if (!r || r.workspaceId !== ws) throw notFound('release');
    return r;
  };
  const bad = <T>(fn: () => T): T => { try { return fn(); } catch (e) { if (e instanceof ReadinessError) throw new HttpError(400, e.message); throw e; } };
  const isMember = (ws: string) => (u: string) => !!store.getMembership(ws, u) || !!store.getUser(u)?.admin || (ws === 'default' && !!store.getUser(u));
  const template = (ws: string): ReadinessTemplate => store.getReadinessTemplate(ws) ?? { workspaceId: ws, criteria: defaultCriteria(), signoffs: defaultSlots(), updatedAt: 0, updatedBy: '' };
  const audit = (p: Principal, ws: string, action: string, targetType: AuditEntry['targetType'], targetId: string, summary: string, details?: Record<string, unknown>) => {
    store.appendAudit({ workspaceId: ws, at: now(), actorId: p.user.id, actorName: p.user.name, action, targetType, targetId, summary, details });
    access.log(p, { workspaceId: ws, action: `readiness.${action}`, targetType: 'release', targetId, details: { summary: summary.slice(0, 300) } });
  };
  const open = (r: Release) => { if (r.status !== 'open' && r.status !== 'rejected') throw new HttpError(409, `This release is ${r.status}; reopen it first`); };
  const touch = (r: Release) => { r.updatedAt = now(); return store.saveRelease(r); };
  /** May this person act on this sign-off slot? Named people may (even viewers); otherwise editors and owners. */
  const maySign = (p: Principal, ws: string, s: SignoffSlot) => (s.userIds.length ? s.userIds.includes(p.user.id) : atLeast(access.roleIn(p, ws) ?? 'viewer', 'editor'));

  app.get('/api/readiness/info', wrap(() => ({ metrics: READINESS_METRICS, defaults: { criteria: defaultCriteria(), signoffs: defaultSlots(), days: DEFAULT_DAYS }, limits: READINESS_LIMITS })));

  app.get('/api/workspaces/:id/readiness', wrap((req) => {
    const ws = workspace(req, 'viewer');
    const t = now();
    const role = access.roleIn(who(req), ws);
    return {
      role,
      template: template(ws),
      members: store.listMembers(ws).map((m) => ({ id: m.userId, name: store.getUser(m.userId)?.name ?? m.userId, role: m.role })),
      releases: store.listReleases(ws).slice(0, 100).map((r) => {
        const done = r.status === 'released' || r.status === 'cancelled';
        const e: Evaluation | undefined = done ? r.snapshot : evaluate(r, readinessData(store, ws, r, t));
        const latest = latestDecisions(r);
        return {
          id: r.id, name: r.name, status: r.status, targetDate: r.targetDate, environment: r.environment, createdAt: r.createdAt, updatedAt: r.updatedAt,
          verdict: e?.verdict ?? null, headline: e?.headline ?? (r.status === 'cancelled' ? 'Cancelled' : ''), counts: e?.counts ?? null,
          signoffs: r.signoffSlots.map((s) => ({ role: s.role, decision: latest.get(s.id)?.decision ?? null, by: latest.get(s.id)?.userName ?? null })),
        };
      }),
    };
  }));

  app.put('/api/workspaces/:id/readiness/template', wrap((req) => {
    const ws = workspace(req, 'owner');
    const p = who(req);
    const b = req.body ?? {};
    const t: ReadinessTemplate = bad(() => ({ workspaceId: ws, criteria: parseCriteria(b.criteria), signoffs: parseSlots(b.signoffs ?? [], isMember(ws)), updatedAt: now(), updatedBy: p.user.id }));
    store.saveReadinessTemplate(t);
    audit(p, ws, 'template.changed', 'template', ws, `${p.user.name} changed the definition of done: ${t.criteria.length} criteria (${t.criteria.filter((c) => c.blocking).length} blocking), sign-offs by ${t.signoffs.map((s) => s.role).join(', ') || 'nobody'}.`, { criteria: t.criteria, signoffs: t.signoffs });
    return t;
  }));

  app.post('/api/workspaces/:id/releases', wrap((req) => {
    const ws = workspace(req, 'editor');
    const p = who(req);
    const b = req.body ?? {};
    if (store.listReleases(ws).length >= READINESS_LIMITS.releasesPerWorkspace) throw new HttpError(409, `At most ${READINESS_LIMITS.releasesPerWorkspace} releases per workspace`);
    const t = template(ws);
    const r: Release = bad(() => {
      const targetDate = releaseText(b.targetDate, 'targetDate', 10);
      if (targetDate && !/^\d{4}-\d{2}-\d{2}$/.test(targetDate)) throw new ReadinessError('targetDate must be yyyy-mm-dd');
      const custom = b.criteria !== undefined || b.signoffs !== undefined;
      if (custom && !atLeast(access.roleIn(p, ws) ?? 'viewer', 'owner')) throw new HttpError(403, 'Only owners can change the criteria or sign-offs; the release uses the workspace\'s definition of done');
      return {
        id: newId('rel'), workspaceId: ws, name: releaseText(b.name, 'name', 120, true)!, description: releaseText(b.description, 'description', READINESS_LIMITS.text),
        environment: releaseText(b.environment, 'environment', 80), targetDate,
        criteria: b.criteria !== undefined ? parseCriteria(b.criteria) : t.criteria.map((c) => ({ ...c, ...(releaseText(b.environment, 'environment', 80) && !c.environment && c.metric !== 'manual' ? { environment: b.environment.trim() } : {}) })),
        signoffSlots: b.signoffs !== undefined ? parseSlots(b.signoffs, isMember(ws)) : t.signoffs,
        signoffs: [], waivers: {}, attestations: {}, status: 'open' as ReleaseStatus,
        createdAt: now(), createdBy: p.user.id, updatedAt: now(),
      };
    });
    store.saveRelease(r);
    audit(p, ws, 'release.created', 'release', r.id, `${p.user.name} opened release "${r.name}"${r.targetDate ? ` for ${r.targetDate}` : ''} with ${r.criteria.length} criteria and sign-offs by ${r.signoffSlots.map((s) => s.role).join(', ') || 'nobody'}.`, { criteria: r.criteria.map((c) => c.id), slots: r.signoffSlots.map((s) => s.role) });
    return releaseView(store, r, now());
  }));

  app.get('/api/workspaces/:id/releases/:rid', wrap((req) => {
    const ws = workspace(req, 'viewer');
    const p = who(req);
    const r = release(ws, req.params.rid);
    return { ...releaseView(store, r, now()), canSign: r.signoffSlots.filter((s) => maySign(p, ws, s)).map((s) => s.id), audit: store.listAudit({ workspaceId: ws, targetId: r.id }) };
  }));

  app.put('/api/workspaces/:id/releases/:rid', wrap((req) => {
    const ws = workspace(req, 'owner');
    const p = who(req);
    const r = release(ws, req.params.rid);
    open(r);
    const b = req.body ?? {};
    const changes: string[] = [];
    bad(() => {
      if (b.name !== undefined) { r.name = releaseText(b.name, 'name', 120, true)!; changes.push('name'); }
      if (b.description !== undefined) { r.description = releaseText(b.description, 'description', READINESS_LIMITS.text); changes.push('description'); }
      if (b.targetDate !== undefined) { const t = releaseText(b.targetDate, 'targetDate', 10); if (t && !/^\d{4}-\d{2}-\d{2}$/.test(t)) throw new ReadinessError('targetDate must be yyyy-mm-dd'); r.targetDate = t; changes.push('target date'); }
      if (b.criteria !== undefined) { r.criteria = parseCriteria(b.criteria); changes.push('criteria'); }
      if (b.signoffs !== undefined) { r.signoffSlots = parseSlots(b.signoffs, isMember(ws)); changes.push('sign-offs'); }
    });
    // Approvals were given against the old criteria: they no longer count.
    const reset = (changes.includes('criteria') || changes.includes('sign-offs')) && r.signoffs.length > 0;
    if (reset) { r.signoffs = []; r.status = 'open'; }
    touch(r);
    audit(p, ws, 'release.changed', 'release', r.id, `${p.user.name} changed ${changes.join(', ') || 'nothing'} on "${r.name}"${reset ? '; earlier sign-offs were cleared and must be given again' : ''}.`, { changes, criteria: changes.includes('criteria') ? r.criteria : undefined });
    return releaseView(store, r, now());
  }));

  app.post('/api/workspaces/:id/releases/:rid/waivers', wrap((req) => {
    const ws = workspace(req, 'owner');
    const p = who(req);
    const r = release(ws, req.params.rid);
    open(r);
    const c = r.criteria.find((x) => x.id === req.body?.criterionId);
    if (!c) throw new HttpError(400, 'Unknown criterion');
    const reason = bad(() => releaseText(req.body?.reason, 'reason', READINESS_LIMITS.text, true)!);
    if (reason.length < 10) throw new HttpError(400, 'Say why it is acceptable to ship without it (at least 10 characters)');
    r.waivers[c.id] = { by: p.user.id, byName: p.user.name, at: now(), reason };
    touch(r);
    audit(p, ws, 'criterion.waived', 'release', r.id, `${p.user.name} waived "${c.label}" on "${r.name}": ${reason}`, { criterionId: c.id, blocking: c.blocking });
    return releaseView(store, r, now());
  }));

  app.delete('/api/workspaces/:id/releases/:rid/waivers/:cid', wrap((req) => {
    const ws = workspace(req, 'owner');
    const p = who(req);
    const r = release(ws, req.params.rid);
    open(r);
    const c = r.criteria.find((x) => x.id === req.params.cid);
    if (!c || !r.waivers[c.id]) throw notFound('waiver');
    delete r.waivers[c.id];
    touch(r);
    audit(p, ws, 'criterion.unwaived', 'release', r.id, `${p.user.name} removed the waiver on "${c.label}" for "${r.name}".`, { criterionId: c.id });
    return releaseView(store, r, now());
  }));

  app.post('/api/workspaces/:id/releases/:rid/attestations', wrap((req) => {
    const ws = workspace(req, 'viewer');
    const p = who(req);
    const r = release(ws, req.params.rid);
    open(r);
    const c = r.criteria.find((x) => x.id === req.body?.criterionId);
    if (!c || c.metric !== 'manual') throw new HttpError(400, 'Only "confirmed by a person" criteria can be confirmed');
    const named = r.signoffSlots.some((s) => s.userIds.includes(p.user.id));
    if (!named && !atLeast(access.roleIn(p, ws) ?? 'viewer', 'editor')) throw new HttpError(403, 'Editors, owners and people named in a sign-off can confirm criteria');
    const note = bad(() => releaseText(req.body?.note, 'note', READINESS_LIMITS.text, true)!);
    const link = bad(() => releaseText(req.body?.link, 'link', 500));
    if (link && !/^https:\/\/\S+$/.test(link)) throw new HttpError(400, 'link must be an https address');
    r.attestations[c.id] = { by: p.user.id, byName: p.user.name, at: now(), note, link };
    touch(r);
    audit(p, ws, 'criterion.confirmed', 'release', r.id, `${p.user.name} confirmed "${c.label}" on "${r.name}": ${note}${link ? ` (${link})` : ''}`, { criterionId: c.id, link });
    return releaseView(store, r, now());
  }));

  app.delete('/api/workspaces/:id/releases/:rid/attestations/:cid', wrap((req) => {
    const ws = workspace(req, 'viewer');
    const p = who(req);
    const r = release(ws, req.params.rid);
    open(r);
    const a = r.attestations[req.params.cid];
    if (!a) throw notFound('confirmation');
    if (a.by !== p.user.id && !atLeast(access.roleIn(p, ws) ?? 'viewer', 'owner')) throw new HttpError(403, 'Only the person who confirmed it, or an owner, can withdraw it');
    delete r.attestations[req.params.cid];
    touch(r);
    const c = r.criteria.find((x) => x.id === req.params.cid);
    audit(p, ws, 'criterion.unconfirmed', 'release', r.id, `${p.user.name} withdrew the confirmation of "${c?.label ?? req.params.cid}" on "${r.name}".`, { criterionId: req.params.cid });
    return releaseView(store, r, now());
  }));

  app.post('/api/workspaces/:id/releases/:rid/signoffs', wrap((req) => {
    const ws = workspace(req, 'viewer');
    const p = who(req);
    const r = release(ws, req.params.rid);
    open(r);
    const b = req.body ?? {};
    const slot = r.signoffSlots.find((s) => s.id === b.slotId);
    if (!slot) throw new HttpError(400, 'Unknown sign-off');
    if (!maySign(p, ws, slot)) throw new HttpError(403, slot.userIds.length ? `Only ${slot.userIds.map((u) => store.getUser(u)?.name ?? u).join(' or ')} can sign off as ${slot.role}` : `Editors and owners can sign off as ${slot.role}`);
    const decision = b.decision as Decision;
    if (decision !== 'approve' && decision !== 'reject') throw new HttpError(400, 'decision must be approve or reject');
    const comment = bad(() => releaseText(b.comment, 'comment', READINESS_LIMITS.text) ?? '');
    const e = evaluate(r, readinessData(store, ws, r, now()));
    const acceptedRisk = decision === 'approve' && e.verdict === 'not-ready';
    if (acceptedRisk && b.acceptRisk !== true) throw new HttpError(409, `${e.headline} To approve anyway, accept the risk and say why.`);
    if ((acceptedRisk || decision === 'reject') && comment.length < 10) throw new HttpError(400, acceptedRisk ? 'Say why it is acceptable to ship with blocking criteria unmet (at least 10 characters)' : 'Say why you are rejecting it (at least 10 characters)');
    const hash = evaluationHash(e);
    r.signoffs.push({ slotId: slot.id, role: slot.role, userId: p.user.id, userName: p.user.name, decision, comment, acceptedRisk: acceptedRisk || undefined, at: now(), verdict: e.verdict, evaluationHash: hash });
    const latest = latestDecisions(r);
    const before = r.status;
    if ([...latest.values()].some((s) => s.decision === 'reject')) r.status = 'rejected';
    else if (r.signoffSlots.every((s) => latest.get(s.id)?.decision === 'approve')) { r.status = 'approved'; r.snapshot = { ...e, hash }; }
    else r.status = 'open';
    touch(r);
    const verb = decision === 'approve' ? 'approved' : 'rejected';
    audit(p, ws, `signoff.${verb}`, 'release', r.id, `${p.user.name} (${slot.role}) ${verb} "${r.name}"${acceptedRisk ? ' with a known risk' : ''} while it was ${e.verdict.replace('-', ' ')}${comment ? `: ${comment}` : '.'}`, { slot: slot.role, verdict: e.verdict, evaluationHash: hash, acceptedRisk });
    if (r.status !== before && r.status === 'approved') audit(p, ws, 'release.approved', 'release', r.id, `"${r.name}" was approved by every sign-off (${r.signoffSlots.map((s) => `${s.role}: ${latest.get(s.id)!.userName}`).join(', ')}). Scorecard frozen: ${e.headline}`, { snapshotHash: hash });
    return releaseView(store, r, now());
  }));

  app.post('/api/workspaces/:id/releases/:rid/status', wrap((req) => {
    const ws = workspace(req, 'owner');
    const p = who(req);
    const r = release(ws, req.params.rid);
    const to = req.body?.status as ReleaseStatus;
    const reason = bad(() => releaseText(req.body?.reason, 'reason', READINESS_LIMITS.text) ?? '');
    if (to === 'released') { if (r.status !== 'approved') throw new HttpError(409, 'Only an approved release can be marked released'); }
    else if (to === 'cancelled') { if (r.status === 'released') throw new HttpError(409, 'This release has shipped'); }
    else if (to === 'open') {
      if (r.status === 'released') throw new HttpError(409, 'This release has shipped');
      // Reopening asks for fresh sign-offs against current data.
      r.signoffs = []; r.snapshot = undefined;
    } else throw new HttpError(400, 'status must be released, cancelled or open');
    const from = r.status;
    r.status = to;
    touch(r);
    audit(p, ws, `release.${to === 'open' ? 'reopened' : to}`, 'release', r.id, `${p.user.name} marked "${r.name}" ${to === 'open' ? 'open again (sign-offs cleared)' : to}${reason ? `: ${reason}` : '.'}`, { from, to });
    return releaseView(store, r, now());
  }));

  /** Everything an auditor needs for one release, in one file. */
  app.get('/api/workspaces/:id/releases/:rid/evidence', wrap((req, res) => {
    const ws = workspace(req, 'viewer');
    const r = release(ws, req.params.rid);
    const all = store.listAudit({ workspaceId: ws });
    const view = releaseView(store, r, now());
    res.setHeader('content-disposition', `attachment; filename="release-${r.name.replace(/[^\w.-]+/g, '-').slice(0, 60)}-evidence.json"`);
    return {
      generatedAt: new Date(now()).toISOString(),
      workspace: store.getWorkspace(ws)?.name ?? ws,
      release: view,
      auditTrail: all.filter((e) => e.targetId === r.id),
      auditVerification: verifyAudit(all),
      howToVerify: 'Each audit entry hash = sha256 of the canonical JSON (keys sorted) of the entry without "hash"; prevHash is the previous entry\'s hash. See docs/READINESS.md.',
    };
  }));

  app.get('/api/workspaces/:id/audit', wrap((req, res) => {
    const ws = workspace(req, 'viewer');
    const since = req.query.since ? Number(req.query.since) : undefined;
    const entries = store.listAudit({ workspaceId: ws, targetId: typeof req.query.targetId === 'string' ? req.query.targetId : undefined, since: Number.isFinite(since) ? since : undefined });
    const format = req.query.format;
    if (format === 'csv' || format === 'jsonl') {
      res.setHeader('content-type', format === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson');
      res.setHeader('content-disposition', `attachment; filename="audit-${ws}.${format}"`);
      res.send(format === 'csv' ? auditCsv(entries) : entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
      return undefined;
    }
    return { entries: entries.slice(-1000), total: entries.length };
  }));

  app.get('/api/workspaces/:id/audit/verify', wrap((req) => {
    const ws = workspace(req, 'viewer');
    return verifyAudit(store.listAudit({ workspaceId: ws }));
  }));
}
