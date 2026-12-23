import type express from 'express';
import type { Store } from '../store/Store.js';
import type { Access } from '../team/access.js';
import { HttpError, notFound } from '../team/access.js';
import type { Principal } from '../team/auth.js';
import type { AiModel } from '../ai/types.js';
import type { HttpClient } from '../integrations/http.js';
import { newId } from '../model/actions.js';
import { BUILTIN_DOMAINS, suggestDomains } from '../planner/domains.js';
import { generatePlan } from '../planner/plan.js';
import { cleanText, extractLimits, extractRequirements } from '../planner/text.js';
import { awaitsReview, notRecorded } from './writer.js';
import { DocumentError, pdfToText } from '../planner/pdf.js';
import { fetchConfluencePage } from '../planner/confluence.js';
import { caseChecklist, caseToTest, planToCsv, planToMarkdown, planToPlaywright } from '../planner/export.js';
import {
  CASE_TYPES, DOC_KINDS, PRIORITIES,
  type CaseCoverage, type CaseType, type DocKind, type DomainPack, type PlanCase, type SourceDoc, type SourceDocSummary, type TestPlan, type TestPlanSummary,
} from '../planner/types.js';

type Handler = (req: express.Request, res: express.Response) => unknown;
type Wrap = (fn: Handler) => express.RequestHandler;

export interface PlannerRouteDeps {
  store: Store;
  access: Access;
  wrap: Wrap;
  who: (req: express.Request) => Principal;
  /** The AI model of a workspace (its own choice, or the studio default). */
  aiFor: (workspaceId: string) => AiModel | undefined;
  /** Outbound client for Confluence (SSRF-guarded). Undefined turns Confluence import off. */
  http?: HttpClient;
  broadcastTo: (workspaceId: string, msg: object) => void;
}

/** Text kept per document. Longer documents are refused rather than silently cut. */
export const MAX_DOC_CHARS = 1_500_000;
export const MAX_DOCS_PER_WORKSPACE = 200;
export const MAX_PLANS_PER_WORKSPACE = 200;

const str = (v: unknown, field: string, max: number, required = false): string | undefined => {
  if (v === undefined || v === null || v === '') { if (required) throw new HttpError(400, `${field} is required`); return undefined; }
  if (typeof v !== 'string') throw new HttpError(400, `${field} must be text`);
  const s = v.trim();
  if (s.length > max) throw new HttpError(400, `${field} is too long (max ${max} characters)`);
  if (required && !s) throw new HttpError(400, `${field} is required`);
  return s;
};
const strList = (v: unknown, field: string, maxItems = 50, maxLen = 500): string[] => {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > maxItems || v.some((x) => typeof x !== 'string' || x.length > maxLen)) throw new HttpError(400, `${field} must be a list of up to ${maxItems} short texts`);
  return (v as string[]).map((x) => x.trim()).filter(Boolean);
};
const kindOf = (v: unknown): DocKind => {
  if (v === undefined || v === '') return 'requirements';
  if (typeof v === 'string' && v in DOC_KINDS) return v as DocKind;
  throw new HttpError(400, `kind must be one of ${Object.keys(DOC_KINDS).join(', ')}`);
};
const appUrlOf = (v: unknown): string | undefined => {
  const s = str(v, 'appUrl', 2000);
  if (!s) return undefined;
  try { const u = new URL(s); if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(); return u.toString(); } catch { throw new HttpError(400, 'appUrl must be an http(s) address'); }
};

export function docSummary(d: SourceDoc): SourceDocSummary {
  const { text, ...rest } = d;
  return { ...rest, preview: text.slice(0, 280), requirementCount: extractRequirements(d, 'D').length, limitCount: extractLimits(d).length };
}

export function planSummary(p: TestPlan): TestPlanSummary {
  const byType: Partial<Record<CaseType, number>> = {};
  for (const c of p.cases) byType[c.type] = (byType[c.type] ?? 0) + 1;
  return {
    id: p.id, workspaceId: p.workspaceId, name: p.name, createdAt: p.createdAt, createdBy: p.createdBy, updatedAt: p.updatedAt, generator: p.generator, inputs: p.inputs, summary: p.summary,
    caseCount: p.cases.length, riskCount: p.risks.length, highRisks: p.risks.filter((r) => r.level === 'high').length, linkedTests: p.cases.filter((c) => c.testId).length, byType,
  };
}

/** Validates a custom domain pack. */
function packFrom(body: Record<string, unknown>, workspaceId: string, userId: string, existing?: DomainPack): DomainPack {
  const risks = Array.isArray(body.risks) ? (body.risks as unknown[]).slice(0, 30).map((r, i) => {
    const o = (r ?? {}) as Record<string, unknown>;
    const n = (v: unknown) => Math.min(5, Math.max(1, Math.round(Number(v) || 3)));
    return { area: str(o.area, `risks[${i}].area`, 120, true)!, description: str(o.description, `risks[${i}].description`, 500, true)!, likelihood: n(o.likelihood), impact: n(o.impact), mitigation: str(o.mitigation, `risks[${i}].mitigation`, 500) };
  }) : existing?.risks ?? [];
  const cases = Array.isArray(body.cases) ? (body.cases as unknown[]).slice(0, 50).map((c, i) => {
    const o = (c ?? {}) as Record<string, unknown>;
    const type = CASE_TYPES.includes(o.type as CaseType) ? o.type as CaseType : 'functional';
    const priority = PRIORITIES.includes(o.priority as never) ? o.priority as PlanCase['priority'] : undefined;
    return { type, title: str(o.title, `cases[${i}].title`, 200, true)!, steps: strList(o.steps, `cases[${i}].steps`, 20), expected: str(o.expected, `cases[${i}].expected`, 500), priority };
  }) : existing?.cases ?? [];
  return {
    id: existing?.id ?? newId('domain'), workspaceId, builtIn: false,
    name: str(body.name, 'name', 80, !existing) ?? existing!.name,
    icon: str(body.icon, 'icon', 8) ?? existing?.icon ?? '📘',
    summary: str(body.summary, 'summary', 600) ?? existing?.summary ?? '',
    entities: body.entities !== undefined ? strList(body.entities, 'entities') : existing?.entities ?? [],
    workflows: body.workflows !== undefined ? strList(body.workflows, 'workflows') : existing?.workflows ?? [],
    rules: body.rules !== undefined ? strList(body.rules, 'rules') : existing?.rules ?? [],
    regulations: body.regulations !== undefined ? strList(body.regulations, 'regulations') : existing?.regulations ?? [],
    boundaries: body.boundaries !== undefined ? strList(body.boundaries, 'boundaries') : existing?.boundaries ?? [],
    keywords: body.keywords !== undefined ? strList(body.keywords, 'keywords', 50, 60).map((k) => k.toLowerCase()) : existing?.keywords ?? [],
    risks, cases,
    createdAt: existing?.createdAt ?? Date.now(), createdBy: existing?.createdBy ?? userId,
  };
}

/**
 * QA planner: documents in, risk-based test plans out.
 *
 *   viewer  read documents, knowledge packs, plans and exports
 *   editor  add documents, write knowledge packs, generate and edit plans, make tests from cases
 */
export function mountPlannerRoutes(app: express.Express, d: PlannerRouteDeps) {
  const { store, access, wrap, who } = d;
  const workspace = (req: express.Request, need: 'viewer' | 'editor') => {
    access.require(who(req), req.params.id, need);
    if (!store.getWorkspace(req.params.id)) throw notFound('workspace');
    return req.params.id;
  };
  const doc = (ws: string, id: string) => { const x = store.getDoc(id); if (!x || x.workspaceId !== ws) throw notFound('document'); return x; };
  const plan = (ws: string, id: string) => { const x = store.getPlan(id); if (!x || x.workspaceId !== ws) throw notFound('test plan'); return x; };
  const packs = (ws: string) => [...BUILTIN_DOMAINS, ...store.listDomainPacks(ws)];
  const coverage = (p: TestPlan): CaseCoverage[] => p.cases.filter((c) => c.testId).map((c) => {
    const t = store.getTest(c.testId!);
    if (!t || t.projectId !== p.workspaceId) return { caseId: c.id, testId: c.testId!, missing: true };
    const last = store.listRuns({ workspaceId: p.workspaceId, testId: t.id, limit: 1 })[0];
    return { caseId: c.id, testId: t.id, testName: t.name, outcome: last?.outcome as CaseCoverage['outcome'], at: last?.startedAt, ...(awaitsReview(t) ? { review: awaitsReview(t) } : {}), ...(notRecorded(t) ? { empty: true } : {}) };
  });
  const addDoc = (req: express.Request, ws: string, fields: Omit<SourceDoc, 'id' | 'workspaceId' | 'createdAt' | 'createdBy' | 'updatedAt' | 'chars'>) => {
    if (store.listDocs(ws).length >= MAX_DOCS_PER_WORKSPACE) throw new HttpError(400, `A workspace holds up to ${MAX_DOCS_PER_WORKSPACE} documents; delete some first`);
    if (fields.text.length > MAX_DOC_CHARS) throw new HttpError(413, `Document is too long (${Math.round(fields.text.length / 1000)}k characters; max ${MAX_DOC_CHARS / 1000}k). Split it into parts.`);
    const p = who(req);
    const now = Date.now();
    const saved = store.saveDoc({ ...fields, id: newId('doc'), workspaceId: ws, chars: fields.text.length, createdAt: now, createdBy: p.user.id, updatedAt: now });
    access.log(p, { workspaceId: ws, action: 'planner.doc_added', targetType: 'workspace', targetId: ws, details: { title: saved.title, origin: saved.origin } });
    return docSummary(saved);
  };
  const docErr = <T>(fn: () => Promise<T>) => fn().catch((e) => { throw e instanceof DocumentError ? new HttpError(400, e.message) : e; });

  // One call for the page: documents, knowledge packs, plans, AI status.
  app.get('/api/workspaces/:id/planner', wrap((req) => {
    const ws = workspace(req, 'viewer');
    return {
      docs: store.listDocs(ws).map(docSummary),
      domains: packs(ws),
      plans: store.listPlans(ws).map(planSummary),
      ai: (() => { const m = d.aiFor(ws); return { enabled: !!m?.plan, model: m?.plan ? m.name : null }; })(),
      confluence: !!d.http,
    };
  }));

  // --- documents ------------------------------------------------------------------------
  app.post('/api/workspaces/:id/planner/docs', wrap((req) => docErr(async () => {
    const ws = workspace(req, 'editor');
    const b = req.body as Record<string, unknown>;
    const kind = kindOf(b.kind);
    if (b.pdfBase64 !== undefined) {
      if (typeof b.pdfBase64 !== 'string') throw new HttpError(400, 'pdfBase64 must be text');
      const fileName = str(b.fileName, 'fileName', 200) ?? 'document.pdf';
      const { text, pages } = await pdfToText(Buffer.from(b.pdfBase64, 'base64'));
      return addDoc(req, ws, { title: str(b.title, 'title', 200) ?? fileName.replace(/\.pdf$/i, ''), kind, origin: 'pdf', fileName, pages, text });
    }
    const text = cleanText(str(b.text, 'text', MAX_DOC_CHARS, true)!);
    return addDoc(req, ws, { title: str(b.title, 'title', 200, true)!, kind, origin: 'text', fileName: str(b.fileName, 'fileName', 200), text });
  })));

  app.post('/api/workspaces/:id/planner/docs/confluence', wrap((req) => docErr(async () => {
    const ws = workspace(req, 'editor');
    if (!d.http) throw new HttpError(400, 'Confluence import is turned off on this server');
    const b = req.body as Record<string, unknown>;
    const page = await fetchConfluencePage(d.http, { url: str(b.url, 'url', 2000, true)!, email: str(b.email, 'email', 200), token: str(b.token, 'token', 2000) });
    return addDoc(req, ws, { title: str(b.title, 'title', 200) ?? page.title, kind: kindOf(b.kind), origin: 'confluence', sourceUrl: page.url, text: page.text });
  })));

  app.get('/api/workspaces/:id/planner/docs/:docId', wrap((req) => {
    const ws = workspace(req, 'viewer');
    const x = doc(ws, req.params.docId);
    return { ...x, requirements: extractRequirements(x, 'D'), limits: extractLimits(x) };
  }));
  app.patch('/api/workspaces/:id/planner/docs/:docId', wrap((req) => {
    const ws = workspace(req, 'editor');
    const x = doc(ws, req.params.docId);
    const b = req.body as Record<string, unknown>;
    if (b.title !== undefined) x.title = str(b.title, 'title', 200, true)!;
    if (b.kind !== undefined) x.kind = kindOf(b.kind);
    return docSummary(store.saveDoc(x));
  }));
  app.delete('/api/workspaces/:id/planner/docs/:docId', wrap((req) => {
    const ws = workspace(req, 'editor');
    const x = doc(ws, req.params.docId);
    store.deleteDoc(x.id);
    access.log(who(req), { workspaceId: ws, action: 'planner.doc_deleted', targetType: 'workspace', targetId: ws, details: { title: x.title } });
    return { deleted: true };
  }));
  app.post('/api/workspaces/:id/planner/suggest-domains', wrap((req) => {
    const ws = workspace(req, 'viewer');
    const ids = strList((req.body as { docIds?: unknown }).docIds, 'docIds', 100, 100);
    const text = ids.map((id) => doc(ws, id).text).join('\n');
    return suggestDomains(text, packs(ws), 3);
  }));

  // --- knowledge packs ---------------------------------------------------------------------
  app.post('/api/workspaces/:id/planner/domains', wrap((req) => {
    const ws = workspace(req, 'editor');
    if (store.listDomainPacks(ws).length >= 50) throw new HttpError(400, 'A workspace holds up to 50 custom knowledge packs');
    const p = store.saveDomainPack(packFrom(req.body ?? {}, ws, who(req).user.id));
    access.log(who(req), { workspaceId: ws, action: 'planner.domain_saved', targetType: 'workspace', targetId: ws, details: { name: p.name } });
    return p;
  }));
  app.put('/api/workspaces/:id/planner/domains/:packId', wrap((req) => {
    const ws = workspace(req, 'editor');
    const existing = store.getDomainPack(req.params.packId);
    if (!existing || existing.workspaceId !== ws) throw new HttpError(existing || BUILTIN_DOMAINS.some((b) => b.id === req.params.packId) ? 400 : 404, existing ? 'Not this workspace\'s pack' : BUILTIN_DOMAINS.some((b) => b.id === req.params.packId) ? 'Built-in packs are read-only; copy it to make your own' : 'knowledge pack not found');
    return store.saveDomainPack(packFrom(req.body ?? {}, ws, who(req).user.id, existing));
  }));
  app.delete('/api/workspaces/:id/planner/domains/:packId', wrap((req) => {
    const ws = workspace(req, 'editor');
    const existing = store.getDomainPack(req.params.packId);
    if (!existing || existing.workspaceId !== ws) throw notFound('knowledge pack');
    store.deleteDomainPack(existing.id);
    return { deleted: true };
  }));

  // --- plans ----------------------------------------------------------------------------------
  app.post('/api/workspaces/:id/planner/plans', wrap(async (req) => {
    const ws = workspace(req, 'editor');
    if (store.listPlans(ws).length >= MAX_PLANS_PER_WORKSPACE) throw new HttpError(400, `A workspace holds up to ${MAX_PLANS_PER_WORKSPACE} plans; delete some first`);
    const b = req.body as Record<string, unknown>;
    const docIds = strList(b.docIds, 'docIds', 50, 100);
    const domainIds = strList(b.domainIds, 'domainIds', 20, 100);
    const types = strList(b.types, 'types', 20, 30);
    const bad = types.find((t) => !CASE_TYPES.includes(t as CaseType));
    if (bad) throw new HttpError(400, `Unknown test type "${bad}"`);
    const all = packs(ws);
    const unknownPack = domainIds.find((id) => !all.some((p) => p.id === id));
    if (unknownPack) throw new HttpError(400, `Unknown knowledge pack "${unknownPack}"`);
    const docs = docIds.map((id) => doc(ws, id));
    const focus = str(b.focus, 'focus', 2000);
    if (!docs.length && !focus && !domainIds.length) throw new HttpError(400, 'Choose at least one document or knowledge pack, or describe what to test');
    const maxCases = b.maxCases === undefined ? undefined : Number(b.maxCases);
    if (maxCases !== undefined && !Number.isFinite(maxCases)) throw new HttpError(400, 'maxCases must be a number');
    const p = who(req);
    const name = str(b.name, 'name', 160) ?? (focus ? focus.slice(0, 80) : docs[0]?.title ? `Test plan: ${docs[0].title}` : 'Test plan');
    const out = await generatePlan(
      { docs, packs: all, name, existingTests: store.listTests(ws).map((t) => ({ id: t.id, name: t.name })), inputs: { docIds, domainIds, types: types as CaseType[], focus, release: str(b.release, 'release', 120), appUrl: appUrlOf(b.appUrl), maxCases } },
      { ai: d.aiFor(ws), useAi: b.useAi !== false, workspaceId: ws, userId: p.user.id },
    );
    store.savePlan(out);
    access.log(p, { workspaceId: ws, action: 'planner.plan_created', targetType: 'workspace', targetId: ws, details: { name: out.name, cases: out.cases.length, generator: out.generator.kind } });
    d.broadcastTo(ws, { t: 'planCreated', plan: planSummary(out) });
    return { ...out, coverage: coverage(out) };
  }));
  app.get('/api/workspaces/:id/planner/plans/:planId', wrap((req) => {
    const ws = workspace(req, 'viewer');
    const p = plan(ws, req.params.planId);
    return { ...p, coverage: coverage(p) };
  }));
  app.patch('/api/workspaces/:id/planner/plans/:planId', wrap((req) => {
    const ws = workspace(req, 'editor');
    const p = plan(ws, req.params.planId);
    const b = req.body as Record<string, unknown>;
    if (b.name !== undefined) p.name = str(b.name, 'name', 160, true)!;
    if (b.questions !== undefined) p.questions = strList(b.questions, 'questions', 200, 1000);
    return planSummary(store.savePlan(p));
  }));
  app.delete('/api/workspaces/:id/planner/plans/:planId', wrap((req) => {
    const ws = workspace(req, 'editor');
    const p = plan(ws, req.params.planId);
    store.deletePlan(p.id);
    access.log(who(req), { workspaceId: ws, action: 'planner.plan_deleted', targetType: 'workspace', targetId: ws, details: { name: p.name } });
    return { deleted: true };
  }));
  app.patch('/api/workspaces/:id/planner/plans/:planId/cases/:caseId', wrap((req) => {
    const ws = workspace(req, 'editor');
    const p = plan(ws, req.params.planId);
    const c = p.cases.find((x) => x.id === req.params.caseId);
    if (!c) throw notFound('test case');
    const b = req.body as Record<string, unknown>;
    if (b.status !== undefined) { if (!['draft', 'approved', 'rejected'].includes(b.status as string)) throw new HttpError(400, 'status must be draft, approved or rejected'); c.status = b.status as PlanCase['status']; }
    if (b.priority !== undefined) { if (!PRIORITIES.includes(b.priority as never)) throw new HttpError(400, 'priority must be P0 to P3'); c.priority = b.priority as PlanCase['priority']; }
    if (b.automation !== undefined) { if (b.automation !== 'automate' && b.automation !== 'manual') throw new HttpError(400, 'automation must be automate or manual'); c.automation = b.automation; }
    if (b.title !== undefined) c.title = str(b.title, 'title', 300, true)!;
    if (b.testData !== undefined) c.testData = str(b.testData, 'testData', 4000) ?? '';
    if (b.preconditions !== undefined) c.preconditions = strList(b.preconditions, 'preconditions', 30, 1000);
    if (b.steps !== undefined) {
      if (!Array.isArray(b.steps) || b.steps.length > 50) throw new HttpError(400, 'steps must be a list of up to 50 steps');
      c.steps = (b.steps as unknown[]).map((s, i) => { const o = (s ?? {}) as Record<string, unknown>; return { action: str(o.action, `steps[${i}].action`, 1000, true)!, expected: str(o.expected, `steps[${i}].expected`, 1000) ?? '' }; });
    }
    store.savePlan(p);
    return c;
  }));

  /** Makes healwright tests from cases (one, or every automatable case without a test). */
  const makeTests = (req: express.Request, ws: string, p: TestPlan, cases: PlanCase[]) => {
    const who_ = who(req);
    const made = [];
    for (const c of cases) {
      if (c.testId && store.getTest(c.testId)?.projectId === ws) continue;
      const t = store.saveTest(caseToTest(p, c, ws, who_.user.id));
      store.saveComment({ id: newId('cmt'), workspaceId: ws, testId: t.id, authorId: who_.user.id, body: caseChecklist(p, c), createdAt: Date.now() });
      c.testId = t.id;
      if (c.status === 'draft') c.status = 'approved';
      access.log(who_, { workspaceId: ws, action: 'test.created', targetType: 'test', targetId: t.id, testId: t.id, details: { name: t.name, via: 'planner' } });
      d.broadcastTo(ws, { t: 'testUpdated', test: t });
      made.push({ caseId: c.id, test: t });
    }
    store.savePlan(p);
    return made;
  };
  app.post('/api/workspaces/:id/planner/plans/:planId/cases/:caseId/test', wrap((req) => {
    const ws = workspace(req, 'editor');
    const p = plan(ws, req.params.planId);
    const c = p.cases.find((x) => x.id === req.params.caseId);
    if (!c) throw notFound('test case');
    const made = makeTests(req, ws, p, [c]);
    const test = made[0]?.test ?? store.getTest(c.testId!);
    return { test, case: c };
  }));
  app.post('/api/workspaces/:id/planner/plans/:planId/tests', wrap((req) => {
    const ws = workspace(req, 'editor');
    const p = plan(ws, req.params.planId);
    const ids = (req.body as { caseIds?: unknown }).caseIds;
    const pick = ids !== undefined ? strList(ids, 'caseIds', 500, 100) : undefined;
    const cases = p.cases.filter((c) => (pick ? pick.includes(c.id) : c.automation === 'automate' && c.status !== 'rejected'));
    const made = makeTests(req, ws, p, cases.slice(0, 200));
    return { created: made.length, tests: made.map((m) => ({ caseId: m.caseId, testId: m.test.id, name: m.test.name })) };
  }));

  app.get('/api/workspaces/:id/planner/plans/:planId/export', (req, res) => {
    try {
      const ws = workspace(req, 'viewer');
      const p = plan(ws, req.params.planId);
      const format = String(req.query.format ?? 'md');
      const base = p.name.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'test-plan';
      const send = (body: string, type: string, ext: string) => {
        res.setHeader('Content-Type', `${type}; charset=utf-8`);
        res.setHeader('Content-Disposition', `attachment; filename="${base}.${ext}"`);
        res.send(body);
      };
      if (format === 'csv') return send(planToCsv(p), 'text/csv', 'csv');
      if (format === 'md') return send(planToMarkdown(p), 'text/markdown', 'md');
      if (format === 'spec') return send(planToPlaywright(p), 'text/plain', 'spec.ts');
      if (format === 'json') return send(JSON.stringify(p, null, 2), 'application/json', 'json');
      throw new HttpError(400, 'format must be csv, md, spec or json');
    } catch (e) {
      res.status(e instanceof HttpError ? e.status : 400).json({ error: (e as Error).message });
    }
  });
}
