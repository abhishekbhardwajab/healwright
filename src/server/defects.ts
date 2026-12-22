import type express from 'express';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Store } from '../store/Store.js';
import type { KeyProvider } from '../store/crypto.js';
import type { Access } from '../team/access.js';
import { HttpError, notFound } from '../team/access.js';
import type { Principal } from '../team/auth.js';
import type { AiModel } from '../ai/types.js';
import type { HttpClient } from '../integrations/http.js';
import type { Integration } from '../integrations/types.js';
import { openSecrets } from '../integrations/secrets.js';
import { newId } from '../model/actions.js';
import type { BugReport } from '../bugs/report.js';
import { bugReportLoader, type BugRouteDeps } from './bugs.js';
import { emptyProfile, fingerprint, pickExemplars, refresh, samplesFromText, type DefectSample } from '../defects/learn.js';
import { allowedValues, correctionOf, mergeAiDraft, templateDraft, type FinalDraft } from '../defects/draft.js';
import { attachFile, createDefect, DEFAULT_LEARN_LIMIT, defaultJql, fetchDefects, findSeverityField, JiraError, jiraConn, MAX_LEARN_LIMIT } from '../defects/jira.js';
import { MAX_CORRECTIONS, type DefectDraft, type DefectStyleProfile, type DraftFields, type StyleOverrides } from '../defects/types.js';

type Handler = (req: express.Request, res: express.Response) => unknown;
type Wrap = (fn: Handler) => express.RequestHandler;

export interface DefectRouteDeps extends Pick<BugRouteDeps, 'publicUrl' | 'finishedRun' | 'features'> {
  store: Store;
  access: Access;
  wrap: Wrap;
  who: (req: express.Request) => Principal;
  keys: KeyProvider;
  tenant: string;
  /** The AI model of a workspace (its own choice, or the studio default). */
  aiFor: (workspaceId: string) => AiModel | undefined;
  /** Outbound client for Jira (unset when integrations are off: pasted examples still work). */
  http?: HttpClient;
  /** Where run screenshots live, for attaching them to filed defects. */
  artifactsDir: string;
}

const str = (v: unknown, field: string, max: number): string => {
  if (typeof v !== 'string') throw new HttpError(400, `${field} must be text`);
  if (v.length > max) throw new HttpError(400, `${field} is too long (max ${max} characters)`);
  return v;
};
const optStr = (v: unknown, field: string, max: number) => (v === undefined || v === null || v === '' ? undefined : str(v, field, max).trim() || undefined);
const list = (v: unknown, field: string, maxItems = 30, maxLen = 100): string[] => {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > maxItems || v.some((x) => typeof x !== 'string' || x.length > maxLen)) throw new HttpError(400, `${field} must be a list of up to ${maxItems} short texts`);
  return [...new Set((v as string[]).map((x) => x.trim()).filter(Boolean))];
};

function finalOf(body: Record<string, unknown>, draft: DefectDraft): FinalDraft {
  const f = (body.fields ?? {}) as Record<string, unknown>;
  if (typeof f !== 'object' || Array.isArray(f)) throw new HttpError(400, 'fields must be an object');
  const summary = str(body.summary ?? draft.summary, 'summary', 250).replace(/[\r\n]+/g, ' ').trim();
  if (!summary) throw new HttpError(400, 'The title is empty');
  const fields: DraftFields = {
    issueType: optStr(f.issueType, 'issueType', 60) ?? draft.fields.issueType,
    priority: f.priority === undefined ? draft.fields.priority : optStr(f.priority, 'priority', 60),
    severity: f.severity === undefined ? draft.fields.severity : optStr(f.severity, 'severity', 60),
    labels: f.labels === undefined ? draft.fields.labels : list(f.labels, 'labels'),
    components: f.components === undefined ? draft.fields.components : list(f.components, 'components', 10),
    environment: f.environment === undefined ? draft.fields.environment : optStr(f.environment, 'environment', 4000),
  };
  return { summary, description: str(body.description ?? draft.description, 'description', 30_000), fields, attachScreenshot: body.attachScreenshot === undefined ? draft.attachScreenshot : !!body.attachScreenshot };
}

/** What the page shows about a profile (fingerprints stay on the server). */
function view(p: DefectStyleProfile) {
  return {
    version: p.version, updatedAt: p.updatedAt, source: p.source, overrides: p.overrides, style: p.style,
    corrections: p.corrections.slice(-20).reverse(),
    counts: { issues: p.fingerprints.filter((f) => f.source === 'jira').length, examples: p.fingerprints.filter((f) => f.source === 'example').length, corrections: p.fingerprints.filter((f) => f.source === 'correction').length },
    exemplars: p.exemplars.map((e) => ({ ref: e.ref, summary: e.summary })),
    learned: p.version > 0 && p.fingerprints.length > 0,
  };
}

/**
 * Team defect style.
 *
 *   viewer  see the learned style and drafts
 *   editor  write a draft from a failed run, edit it, file it (the edits are learned)
 *   owner   learn from Jira or pasted examples, change the team's settings, reset
 */
export function mountDefectRoutes(app: express.Express, d: DefectRouteDeps) {
  const { store, access, wrap, who } = d;
  const { load, report, shotUrl, runLink } = bugReportLoader(d);
  const profileOf = (ws: string) => store.getDefectStyle(ws) ?? emptyProfile(ws);
  const jiraOf = (ws: string) => store.listIntegrations(ws).filter((i) => i.kind === 'jira' && i.enabled);
  const conn = (i: Integration) => {
    let secrets: Record<string, string>;
    try { secrets = openSecrets(d.keys, d.tenant, i); } catch { throw new HttpError(400, `${i.name}: its secrets cannot be opened; an owner should enter the API token again`); }
    return jiraConn(i.config as Record<string, unknown>, secrets);
  };
  const pickJira = (ws: string, id: unknown) => {
    const i = typeof id === 'string' ? store.getIntegration(id) : undefined;
    if (!i || i.workspaceId !== ws || i.kind !== 'jira') throw new HttpError(400, 'Pick a Jira integration of this workspace (🔔 Alerts)');
    if (!i.enabled) throw new HttpError(400, `${i.name} is turned off`);
    if (!d.http) throw new HttpError(400, 'Integrations are turned off on this studio');
    return i;
  };
  const jiraErr = (e: unknown): never => { if (e instanceof JiraError) throw new HttpError(502, e.message); throw e; };

  app.get('/api/workspaces/:id/defect-style', wrap((req) => {
    access.require(who(req), req.params.id, 'viewer');
    if (!store.getWorkspace(req.params.id)) throw notFound('workspace');
    const p = profileOf(req.params.id);
    return { ...view(p), jira: d.http ? jiraOf(req.params.id).map((i) => ({ id: i.id, name: i.name, projectKey: (i.config as Record<string, string>).projectKey })) : [], ai: (() => { const m = d.aiFor(req.params.id); return { enabled: !!m?.learnDefectStyle, model: m?.name ?? null }; })() };
  }));

  /** Learn (or re-learn) from the team's Jira defects and/or pasted examples. Reviewers' corrections are kept. */
  app.post('/api/workspaces/:id/defect-style/learn', wrap(async (req) => {
    const caller = who(req);
    const ws = req.params.id;
    access.require(caller, ws, 'owner');
    if (!store.getWorkspace(ws)) throw notFound('workspace');
    const b = (req.body ?? {}) as Record<string, unknown>;
    const examples = optStr(b.examples, 'examples', 200_000);
    const limit = b.limit === undefined ? DEFAULT_LEARN_LIMIT : Number(b.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LEARN_LIMIT) throw new HttpError(400, `limit must be 1 to ${MAX_LEARN_LIMIT}`);
    const jql = optStr(b.jql, 'jql', 1000);
    if (!b.integrationId && !examples) throw new HttpError(400, 'Pick a Jira integration to learn from, or paste a few of the team\'s defects');

    const p = profileOf(ws);
    const samples: DefectSample[] = [];
    if (b.integrationId) {
      const i = pickJira(ws, b.integrationId);
      const c = conn(i);
      const sev = await findSeverityField(d.http!, c).catch(() => undefined);
      const got = await fetchDefects(d.http!, c, { jql, limit, severityField: sev?.id }).catch(jiraErr);
      if (!got.length) throw new HttpError(400, `No defects matched ${jql ? 'that JQL' : `in project ${c.projectKey}`}. Try another JQL (default: ${defaultJql(c.projectKey)})`);
      samples.push(...got);
      p.source = { ...p.source, integrationId: i.id, integrationName: i.name, projectKey: c.projectKey, jql: jql ?? undefined, severityField: sev, issues: got.length };
    }
    const pasted = examples ? samplesFromText(examples) : [];
    if (examples && !pasted.length) throw new HttpError(400, 'No defects found in the pasted text: separate them with a line of three dashes (---)');
    samples.push(...pasted);
    if (pasted.length) p.source.examples = pasted.length;
    if (!b.integrationId && b.replace !== false) p.source.issues = p.fingerprints.filter((f) => f.source === 'jira').length;

    // A fresh read replaces earlier issues of the same kind; corrections always stay.
    const keepSources = new Set<string>(['correction']);
    if (!b.integrationId) keepSources.add('jira');
    if (!pasted.length) keepSources.add('example');
    p.fingerprints = [...p.fingerprints.filter((f) => keepSources.has(f.source) || b.replace === false), ...samples.map((s) => fingerprint(s, s.key.startsWith('example-') ? 'example' : 'jira'))];
    p.source.learnedAt = Date.now();
    refresh(p);

    const notes: string[] = [];
    const model = d.aiFor(req.params.id);
    if (b.useAi !== false && model?.learnDefectStyle) {
      try {
        const st = p.style;
        const r = await model.learnDefectStyle({
          samples: samples.slice(0, 25).map((s) => ({ key: s.key, summary: s.summary.slice(0, 250), description: s.description.slice(0, 1500), priority: s.priority, severity: s.severity, labels: s.labels ?? [], components: s.components ?? [] })),
          found: { titlePattern: st.title.pattern, titleExamples: st.title.examples, sections: st.sections.map((x) => x.heading), headingFormat: st.headingFormat, stepList: st.stepList, priorities: st.priority.values.map((v) => v.name), labels: st.labels.common.map((l) => l.name), components: st.components.common.map((c) => c.name) },
        });
        p.aiConventions = r.conventions.filter((c) => typeof c === 'string' && c.trim()).slice(0, 10).map((text) => ({ text: text.trim().slice(0, 300), from: 'ai' as const }));
        const byKey = new Map(samples.map((s) => [s.key, s]));
        const chosen = r.exemplars.map((k) => byKey.get(k)).filter((s): s is DefectSample => !!s);
        p.exemplars = (chosen.length ? chosen.slice(0, 3).map((s) => ({ ref: s.key, summary: s.summary.slice(0, 250), description: s.description.slice(0, 2000) })) : pickExemplars(samples, p.style));
        refresh(p);
      } catch (e) {
        notes.push(`The AI could not add conventions (${(e as Error).message}); the rule-based style is used.`);
        p.exemplars = pickExemplars(samples, p.style);
      }
    } else p.exemplars = pickExemplars(samples, p.style);
    store.saveDefectStyle(p);
    access.log(caller, { workspaceId: ws, action: 'defects.style_learned', targetType: 'workspace', targetId: ws, details: { issues: String(p.source.issues), examples: String(pasted.length), project: p.source.projectKey ?? '' } });
    return { ...view(p), notes };
  }));

  /** The team's own settings, which win over what was learned. */
  app.put('/api/workspaces/:id/defect-style/overrides', wrap((req) => {
    const caller = who(req);
    const ws = req.params.id;
    access.require(caller, ws, 'owner');
    if (!store.getWorkspace(ws)) throw notFound('workspace');
    const b = (req.body ?? {}) as Record<string, unknown>;
    const o: StyleOverrides = {};
    const pattern = optStr(b.titlePattern, 'titlePattern', 120);
    if (pattern) {
      if (!pattern.includes('{problem}')) throw new HttpError(400, 'The title pattern needs {problem} (what is wrong); it may also use {prefix}, {component} and {area}');
      if (/\{(?!prefix\}|component\}|area\}|problem\})[^}]*\}/.test(pattern)) throw new HttpError(400, 'The title pattern can only use {prefix}, {component}, {area} and {problem}');
      o.titlePattern = pattern;
    }
    if (b.titlePrefix !== undefined) o.titlePrefix = optStr(b.titlePrefix, 'titlePrefix', 40) ?? '';
    for (const k of ['defaultPriority', 'defaultSeverity'] as const) { const v = optStr(b[k], k, 60); if (v) o[k] = v; }
    for (const k of ['alwaysLabels', 'neverLabels', 'defaultComponents'] as const) { const v = list(b[k], k); if (v.length) o[k] = k === 'defaultComponents' ? v : v.map((l) => l.replace(/\s+/g, '-')); }
    const conv = list(b.conventions, 'conventions', 20, 300);
    if (conv.length) o.conventions = conv;
    if (b.useForAlerts !== undefined) o.useForAlerts = !!b.useForAlerts;
    if (b.attachScreenshot !== undefined && b.attachScreenshot !== null) o.attachScreenshot = !!b.attachScreenshot;
    const p = profileOf(ws);
    p.overrides = o;
    refresh(p);
    store.saveDefectStyle(p);
    access.log(caller, { workspaceId: ws, action: 'defects.style_changed', targetType: 'workspace', targetId: ws, details: {} });
    return view(p);
  }));

  app.delete('/api/workspaces/:id/defect-style', wrap((req) => {
    const caller = who(req);
    access.require(caller, req.params.id, 'owner');
    store.deleteDefectStyle(req.params.id);
    access.log(caller, { workspaceId: req.params.id, action: 'defects.style_reset', targetType: 'workspace', targetId: req.params.id, details: {} });
    return { ok: true };
  }));

  /** Writes a draft defect in the team's style from a failed run, for review. */
  app.post('/api/runs/:runId/defect-draft', wrap(async (req) => {
    const l = load(req, 'editor');
    d.features.require(l.ws, 'defects');
    const r: BugReport = report(req, l);
    const p = profileOf(l.ws);
    const base = templateDraft({
      report: r, style: p.style, styleVersion: p.version, defaultComponents: p.overrides.defaultComponents, attachScreenshot: p.overrides.attachScreenshot,
      shotUrl, link: runLink(l.ws, l.runId), id: newId('draft'), workspaceId: l.ws,
    });
    let draft = base;
    const useAi = (req.body as { useAi?: boolean } | undefined)?.useAi !== false;
    const model = d.aiFor(l.ws);
    if (useAi && model?.draftDefect && p.version > 0) {
      const allowed = allowedValues(p.style, p.fingerprints);
      try {
        const ans = await model.draftDefect({
          report: { testName: r.testName, title: r.title, summary: r.summary, steps: r.steps, failedStep: r.failedStep, expected: r.expected, actual: r.actual, error: r.error, environment: r.environment, evidence: { consoleErrors: r.evidence.consoleErrors, pageErrors: r.evidence.pageErrors, failedRequests: r.evidence.failedRequests, screenshot: !!r.evidence.screenshot }, history: r.history, failureKind: base.failureKind },
          style: { titlePattern: p.style.title.pattern, titlePrefix: p.style.title.prefix, titleCasing: p.style.title.casing, titleMaxLength: p.style.title.maxLength, titleExamples: p.style.title.examples, sections: p.style.sections.map((s) => ({ heading: s.heading, required: s.required })), stepList: p.style.stepList, conventions: p.style.conventions.map((c) => c.text), exemplars: p.exemplars.map((e) => ({ summary: e.summary, description: e.description })) },
          allowed,
          template: { summary: base.summary, priority: base.fields.priority, severity: base.fields.severity, labels: base.fields.labels, components: base.fields.components },
        });
        draft = mergeAiDraft(base, ans, p.style, allowed);
      } catch (e) {
        draft = { ...base, notes: [`The AI writer was not available (${(e as Error).message}); this draft follows the learned template.`, ...base.notes] };
      }
    }
    store.saveDefectDraft(draft);
    return { draft, learned: p.version > 0, jira: d.http ? jiraOf(l.ws).map((i) => ({ id: i.id, name: i.name })) : [] };
  }));

  const loadDraft = (req: express.Request, need: 'viewer' | 'editor') => {
    const draft = store.getDefectDraft(req.params.id);
    const p = who(req);
    if (!draft || !access.can(p, draft.workspaceId, 'viewer')) throw notFound('draft');
    access.require(p, draft.workspaceId, need, 'draft');
    d.features.require(draft.workspaceId, 'defects');
    return { draft, p };
  };

  app.get('/api/defect-drafts/:id', wrap((req) => loadDraft(req, 'viewer').draft));

  /** Records what the reviewer changed and folds it into the team's style. */
  const learnFrom = (draft: DefectDraft, final: FinalDraft, by: string) => {
    const p = profileOf(draft.workspaceId);
    const { changes, fingerprint: fp } = correctionOf(draft, final);
    p.fingerprints.push(fp);
    if (changes.length) {
      p.corrections.push({ at: Date.now(), by, draftId: draft.id, runId: draft.runId, changes });
      if (p.corrections.length > MAX_CORRECTIONS) p.corrections.splice(0, p.corrections.length - MAX_CORRECTIONS);
      // A reviewed draft is the best example of the team's style there is.
      p.exemplars = [{ ref: `draft-${draft.id}`, summary: final.summary, description: final.description.slice(0, 2000) }, ...p.exemplars.filter((e) => e.ref !== `draft-${draft.id}`)].slice(0, 3);
    }
    refresh(p);
    store.saveDefectStyle(p);
    return changes;
  };

  /** Copy/download path: the reviewer finished the draft without filing it here. */
  app.post('/api/defect-drafts/:id/feedback', wrap((req) => {
    const { draft, p } = loadDraft(req, 'editor');
    const final = finalOf((req.body ?? {}) as Record<string, unknown>, draft);
    return { learned: learnFrom(draft, final, p.user.id) };
  }));

  /** Files the reviewed draft in Jira, attaches the screenshot, and learns from the edits. */
  app.post('/api/defect-drafts/:id/file', wrap(async (req) => {
    const { draft, p: caller } = loadDraft(req, 'editor');
    if (draft.filed?.key) throw new HttpError(409, `Already filed as ${draft.filed.key}`);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const i = pickJira(draft.workspaceId, b.integrationId);
    const final = finalOf(b, draft);
    const c = conn(i);
    const profile = profileOf(draft.workspaceId);
    const sevField = profile.source.integrationId === i.id ? profile.source.severityField?.id : undefined;
    const out = await createDefect(d.http!, c, { ...final, severityField: sevField }).catch(jiraErr);
    const notes: string[] = [];
    if (out.key && final.attachScreenshot && draft.screenshot) {
      const root = path.resolve(d.artifactsDir);
      const file = path.resolve(root, draft.screenshot);
      if (file.startsWith(root + path.sep) && /\.(png|jpe?g)$/i.test(file)) {
        try {
          const data = await readFile(file);
          await attachFile(d.http!, c, out.key, { name: path.basename(file), type: /\.png$/i.test(file) ? 'image/png' : 'image/jpeg', data });
          notes.push('Screenshot attached.');
        } catch (e) { notes.push(`Filed, but the screenshot was not attached: ${(e as Error).message}`); }
      }
    }
    draft.filed = { key: out.key, url: out.url, at: Date.now() };
    store.saveDefectDraft(draft);
    if (out.key) store.setAlertState(i.id, `issue:${draft.testId}`, { at: Date.now(), issueKey: out.key });
    const learned = learnFrom(draft, final, caller.user.id);
    access.log(caller, { workspaceId: draft.workspaceId, action: 'bug.filed', targetType: 'test', targetId: draft.testId, testId: draft.testId, details: { issue: out.key ?? '', integration: i.name, styled: 'yes', edits: String(learned.length) } });
    return { ...out, learned, notes };
  }));
}
