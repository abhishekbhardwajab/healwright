import type { BugReport } from '../bugs/report.js';
import { fingerprint, CORRECTION_WEIGHT } from './learn.js';
import type { DefectDraft, DefectFingerprint, DefectStyle, DraftFields, FailureKind, HeadingFormat, ListStyle, Markup, SectionKind, TitleCasing } from './types.js';

/**
 * Writes a defect in the team's learned style from a healwright bug report.
 * The template writer here is deterministic and always available; the AI
 * writer (when configured) returns the same shape and is checked against the
 * team's real field values before it is used. Pure: no I/O.
 */

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);
const SMALL = new Set(['a', 'an', 'the', 'and', 'or', 'of', 'in', 'on', 'to', 'for', 'at', 'by', 'with', 'from', 'is', 'not', 'vs', 'as']);

/** What kind of problem the run found. */
export function failureKindOf(b: Pick<BugReport, 'actual' | 'error' | 'evidence'>): FailureKind {
  const err = `${b.error ?? ''}\n${b.actual}`;
  if (/snapshot|visual|pixels? differ/i.test(err)) return 'visual';
  if (/accessib|wcag|axe/i.test(err)) return 'accessibility';
  if (/\b5\d\d\b/.test(b.evidence.failedRequests.join('\n')) || /\b(status|HTTP)\s*5\d\d\b|server error/i.test(err)) return 'server-error';
  if (/did not load|net::ERR_|ECONNREFUSED/i.test(err)) return 'page-load';
  if (/could not be found|Element not found|No recorded locator/i.test(err)) return 'missing-element';
  if (b.evidence.pageErrors.length && !/Expected|Received/.test(err)) return 'script-error';
  if (/Expected|Received|should/i.test(err)) return 'assertion';
  if (/timeout|timed out/i.test(err)) return 'timeout';
  return 'other';
}

export function applyCasing(s: string, casing: TitleCasing): string {
  if (casing === 'title') return s.replace(/[A-Za-z][\w'’]*/g, (w, i: number) => (i > 0 && SMALL.has(w.toLowerCase()) ? w.toLowerCase() : /^[a-z]/.test(w) ? w[0].toUpperCase() + w.slice(1) : w));
  if (casing === 'lower') return s.replace(/[A-Za-z][a-z'’]*/g, (w) => w.toLowerCase());
  if (casing === 'sentence') return s.replace(/^[a-z]/, (c) => c.toUpperCase());
  return s;
}

/** The component this test most likely belongs to: a known component named in the test name or page address. */
export function pickComponent(style: DefectStyle, b: Pick<BugReport, 'testName' | 'environment'>, defaults: string[] = []): string | undefined {
  const page = b.environment.find((e) => e.label === 'Page')?.value ?? '';
  const hay = `${b.testName} ${page}`.toLowerCase();
  const hit = style.components.common.find((c) => c.name.length > 1 && hay.includes(c.name.toLowerCase()));
  return hit?.name ?? defaults[0] ?? (style.components.required ? style.components.common[0]?.name : undefined);
}

export function buildTitle(style: DefectStyle, b: Pick<BugReport, 'title' | 'testName'>, component?: string): string {
  const t = style.title;
  const problem = b.title.startsWith(`${b.testName}: `) ? b.title.slice(b.testName.length + 2) : b.title;
  let s = t.pattern;
  // No component known: drop "[{component}] " rather than leave an empty tag.
  if (!component) s = s.replace(/\[\{component\}\]\s*|\{component\}\s*[-:|]?\s*/g, '');
  s = s.replace('{prefix}', t.prefix ?? '').replace('{component}', component ?? '').replace('{area}', applyCasing(b.testName, t.casing)).replace('{problem}', applyCasing(problem, t.casing === 'title' ? 'title' : t.casing === 'lower' ? 'lower' : 'mixed'));
  s = s.replace(/\s+/g, ' ').trim();
  if (!s.includes(b.testName) && t.pattern === '{problem}') s = applyCasing(problem, t.casing);
  s = applyCasing(s, t.casing === 'title' ? 'mixed' : t.casing === 'sentence' ? 'sentence' : 'mixed');
  s = s.replace(/[.\s]+$/, '');
  s = clip(s, Math.max(40, t.maxLength - (t.endsWithPeriod ? 1 : 0)));
  return t.endsWithPeriod ? `${s}.` : s;
}

// ---------------------------------------------------------------------------
// Description
// ---------------------------------------------------------------------------

export interface DraftSection { heading: string; kind: SectionKind; lines: string[]; list?: boolean; code?: boolean }

const wikiEsc = (s: string) => s.replace(/([{}[\]|*_^~+#!\\])/g, '\\$1').replace(/(^|\s)-(?=\S)/g, '$1\\-');
const mdEsc = (s: string) => s.replace(/([\\`*_[\]<>|])/g, '\\$1');

const INLINE: HeadingFormat[] = ['*{h}:*', '**{h}:**', '{h}:'];

/** Renders sections with the team's heading format, list style and markup. */
export function renderDescription(sections: DraftSection[], o: { markup: Markup; headingFormat: HeadingFormat; stepList: ListStyle; footer?: string; links?: boolean }): string {
  const wiki = o.markup === 'wiki';
  const esc = (s: string) => {
    // keep bare links clickable
    if (/^https?:\/\/\S+$/.test(s)) return wiki ? `[${s}]` : s;
    return wiki ? wikiEsc(s) : mdEsc(s);
  };
  const fmt = (h: string) => o.headingFormat.replace('{h}', wiki ? wikiEsc(h) : mdEsc(h));
  const out: string[] = [];
  for (const s of sections) {
    const lines = s.lines.filter((l) => l.trim());
    if (!lines.length) continue;
    if (INLINE.includes(o.headingFormat) && lines.length === 1 && !s.list && !s.code) { out.push(`${fmt(s.heading)} ${esc(lines[0])}`, ''); continue; }
    out.push(fmt(s.heading));
    if (s.code) out.push(wiki ? '{noformat}' : '```', ...lines.map((l) => (wiki ? l.replace(/\{noformat\}/gi, '{ noformat }') : l.replace(/```/g, "'''"))), wiki ? '{noformat}' : '```');
    else if (s.list) {
      const style = s.kind === 'steps' ? o.stepList : 'bulleted';
      lines.forEach((l, i) => out.push(style === 'numbered' ? `${wiki ? '#' : `${i + 1}.`} ${esc(l)}` : style === 'bulleted' ? `${wiki ? '*' : '-'} ${esc(l)}` : esc(l)));
    } else out.push(...lines.map(esc));
    out.push('');
  }
  if (o.footer) out.push(wiki ? `_${wikiEsc(o.footer)}_` : `_${mdEsc(o.footer)}_`);
  return out.join('\n').trim() + '\n';
}

/** The content for each kind of section, from the bug report. */
export function sectionContent(kind: SectionKind, b: BugReport, o: { environmentField: boolean; attachScreenshot: boolean; shotUrl?: (p: string) => string; hasLogsSection: boolean }): Omit<DraftSection, 'heading' | 'kind'> {
  const envLines = b.environment.filter((e) => e.label !== 'Run in healwright').map((e) => `${e.label}: ${e.value}`);
  const errs = [...b.evidence.consoleErrors.map((x) => `console: ${x}`), ...b.evidence.pageErrors.map((x) => `page error: ${x}`), ...b.evidence.failedRequests.map((x) => `request failed: ${x}`)];
  switch (kind) {
    case 'summary': return { lines: [b.summary] };
    case 'environment': return { lines: o.environmentField ? [] : envLines, list: true };
    case 'preconditions': return { lines: [`Automated test “${b.testName}”.`, ...b.environment.filter((e) => e.label === 'Test data').map((e) => `Test data: ${e.value}`)] };
    case 'steps': return { lines: b.steps.map((s, i) => (b.failedStep === i + 1 ? `${s} (fails here)` : s)), list: true };
    case 'expected': return { lines: [b.expected] };
    case 'actual': return { lines: [b.actual] };
    case 'evidence': {
      const l: string[] = [];
      if (b.evidence.screenshot) l.push(o.attachScreenshot ? 'Screenshot of the failure is attached.' : o.shotUrl ? `Screenshot: ${o.shotUrl(b.evidence.screenshot)}` : `Screenshot: ${b.evidence.screenshot}`);
      if (!o.hasLogsSection) l.push(...errs);
      return { lines: l, list: l.length > 1 };
    }
    case 'logs': return { lines: [...errs, ...(b.error ? b.error.split('\n').slice(0, 12) : [])], code: true };
    case 'impact': return { lines: b.history.filter((h) => /Failed \d+ of|Has not passed/.test(h)) };
    case 'notes': return { lines: b.history, list: b.history.length > 1 };
    case 'workaround': return { lines: [] };
    case 'other': return { lines: [] };
  }
}

export interface DraftInput {
  report: BugReport;
  style: DefectStyle;
  styleVersion: number;
  defaultComponents?: string[];
  attachScreenshot?: boolean;
  shotUrl?: (p: string) => string;
  /** Link back to the run, added as a one-line footer. */
  link?: string;
  id: string;
  workspaceId: string;
  now?: number;
}

/** The deterministic, template-based draft. */
export function templateDraft(i: DraftInput): DefectDraft {
  const { report: b, style } = i;
  const kind = failureKindOf(b);
  const notes: string[] = [];
  const component = pickComponent(style, b, i.defaultComponents);
  const attach = !!b.evidence.screenshot && (i.attachScreenshot ?? (style.attachments.screenshot ?? 0) >= 0.3);
  const hasLogs = style.sections.some((s) => s.kind === 'logs');
  const sections: DraftSection[] = style.sections.map((s) => ({ heading: s.heading, kind: s.kind, ...sectionContent(s.kind, b, { environmentField: style.environmentField, attachScreenshot: attach, shotUrl: i.shotUrl, hasLogsSection: hasLogs }) }));
  // The report's essentials always go in, even when the team's template has no place for them.
  for (const k of ['steps', 'expected', 'actual'] as const) {
    if (!sections.some((s) => s.kind === k)) { sections.push({ heading: { steps: 'Steps to reproduce', expected: 'Expected result', actual: 'Actual result' }[k], kind: k, ...sectionContent(k, b, { environmentField: style.environmentField, attachScreenshot: attach, hasLogsSection: hasLogs }) }); notes.push(`Added “${k}”: the team's template has no such section, but a developer needs it.`); }
  }
  if (!hasLogs && b.error && !style.sections.some((s) => s.kind === 'evidence')) sections.push({ heading: 'Logs', kind: 'logs', ...sectionContent('logs', b, { environmentField: false, attachScreenshot: attach, hasLogsSection: true }) });

  const priority = style.priority.byFailure[kind] ?? style.priority.default;
  if (style.priority.byFailure[kind]) notes.push(`Priority ${priority}: the team usually files ${kind.replace('-', ' ')} problems as ${priority}.`);
  else if (priority) notes.push(`Priority ${priority}: the team's most common priority.`);
  const severity = style.severity ? style.severity.byFailure[kind] ?? style.severity.default : undefined;
  const labels = [...style.labels.always];
  if (component) notes.push(`Component ${component}${style.components.common.some((c) => c.name === component && `${b.testName}`.toLowerCase().includes(c.name.toLowerCase())) ? ': named in the test' : ''}.`);
  const environment = style.environmentField ? b.environment.filter((e) => e.label !== 'Run in healwright').map((e) => `${e.label}: ${e.value}`).join('\n') : undefined;
  return {
    id: i.id, workspaceId: i.workspaceId, runId: b.runId, testId: b.testId, createdAt: i.now ?? Date.now(), writer: 'template', styleVersion: i.styleVersion, failureKind: kind,
    summary: buildTitle(style, b, component),
    description: renderDescription(sections, { markup: style.markup, headingFormat: style.headingFormat, stepList: style.stepList, footer: i.link ? `Found by healwright: ${i.link}` : `Found by healwright, run ${b.runId}.` }),
    markup: style.markup,
    fields: { issueType: style.issueType, ...(priority ? { priority } : {}), ...(severity ? { severity } : {}), labels, components: component ? [component] : [], ...(environment ? { environment } : {}) },
    attachScreenshot: attach, ...(b.evidence.screenshot ? { screenshot: b.evidence.screenshot } : {}),
    notes,
  };
}

// ---------------------------------------------------------------------------
// The AI writer's answer, checked
// ---------------------------------------------------------------------------

export interface AiDraftAnswer {
  summary: string;
  sections: Array<{ heading: string; lines: string[] }>;
  priority: string;
  severity: string;
  labels: string[];
  components: string[];
  notes: string[];
}

/** Values the AI may choose from: the team's own. Anything else falls back to the template's choice. */
export function allowedValues(style: DefectStyle, fps: DefectFingerprint[]) {
  const all = (pick: (f: DefectFingerprint) => string[]) => [...new Set(fps.flatMap(pick))];
  return {
    priorities: style.priority.values.map((v) => v.name),
    severities: style.severity?.values.map((v) => v.name) ?? [],
    labels: [...new Set([...style.labels.always, ...style.labels.common.map((l) => l.name), ...all((f) => f.labels)])].filter((l) => !style.labels.never.some((n) => n.toLowerCase() === l.toLowerCase())).slice(0, 200),
    components: [...new Set([...style.components.common.map((c) => c.name), ...all((f) => f.components)])].slice(0, 200),
  };
}

export function mergeAiDraft(base: DefectDraft, ai: AiDraftAnswer, style: DefectStyle, allowed: ReturnType<typeof allowedValues>): DefectDraft {
  const pickOne = (v: string, list: string[], fallback?: string) => list.find((x) => x.toLowerCase() === v.trim().toLowerCase()) ?? fallback;
  const pickMany = (vs: string[], list: string[]) => [...new Set(vs.map((v) => list.find((x) => x.toLowerCase() === v.trim().toLowerCase())).filter((x): x is string => !!x))];
  const notes = ai.notes.filter(Boolean).slice(0, 8).map((n) => clip(n, 300));
  const dropped = [...ai.labels, ...ai.components].filter((v) => ![...allowed.labels, ...allowed.components].some((x) => x.toLowerCase() === v.trim().toLowerCase()));
  if (dropped.length) notes.push(`Left out values the team has never used: ${dropped.slice(0, 5).join(', ')}.`);
  const sections: DraftSection[] = ai.sections.slice(0, 15).map((s) => {
    const known = style.sections.find((x) => x.heading.toLowerCase() === s.heading.trim().toLowerCase());
    const kind = known?.kind ?? 'other';
    return { heading: clip(s.heading.trim(), 60), kind, lines: s.lines.slice(0, 40).map((l) => clip(String(l).replace(/[\r\n]+/g, ' '), 1000)), list: kind === 'steps' || kind === 'environment' || (kind !== 'logs' && s.lines.length > 2), code: kind === 'logs' };
  });
  const summary = clip(ai.summary.replace(/[\r\n]+/g, ' ').trim(), 250);
  const footer = /Found by healwright[^\n]*$/.exec(base.description.trim())?.[0]?.replace(/^_|_$/g, '').replace(/\\(.)/g, '$1');
  return {
    ...base, writer: 'ai',
    summary: summary || base.summary,
    description: sections.length ? renderDescription(sections, { markup: style.markup, headingFormat: style.headingFormat, stepList: style.stepList, footer }) : base.description,
    fields: {
      ...base.fields,
      priority: pickOne(ai.priority, allowed.priorities, base.fields.priority),
      severity: allowed.severities.length ? pickOne(ai.severity, allowed.severities, base.fields.severity) : base.fields.severity,
      labels: [...new Set([...style.labels.always, ...pickMany(ai.labels, allowed.labels)])],
      components: pickMany(ai.components, allowed.components).length ? pickMany(ai.components, allowed.components) : base.fields.components,
    },
    notes: notes.length ? notes : base.notes,
  };
}

// ---------------------------------------------------------------------------
// Learning from the reviewer's changes
// ---------------------------------------------------------------------------

export interface FinalDraft { summary: string; description: string; fields: DraftFields; attachScreenshot?: boolean }

const norm = (xs: string[]) => xs.map((x) => x.toLowerCase()).sort().join('|');

/** What the reviewer changed, in plain words, and the fingerprint of what they filed. */
export function correctionOf(draft: DefectDraft, final: FinalDraft, at = Date.now()): { changes: string[]; fingerprint: DefectFingerprint } {
  const changes: string[] = [];
  if (final.summary.trim() !== draft.summary.trim()) changes.push(`Title: “${clip(draft.summary, 80)}” → “${clip(final.summary.trim(), 80)}”`);
  const f0 = draft.fields, f1 = final.fields;
  if ((f1.priority ?? '') !== (f0.priority ?? '')) changes.push(`Priority ${f0.priority ?? 'none'} → ${f1.priority ?? 'none'} for a ${draft.failureKind.replace('-', ' ')} problem`);
  if ((f1.severity ?? '') !== (f0.severity ?? '')) changes.push(`Severity ${f0.severity ?? 'none'} → ${f1.severity ?? 'none'}`);
  const added = (a: string[], b: string[]) => b.filter((x) => !a.some((y) => y.toLowerCase() === x.toLowerCase()));
  if (norm(f0.labels) !== norm(f1.labels)) {
    const plus = added(f0.labels, f1.labels), minus = added(f1.labels, f0.labels);
    changes.push(`Labels${plus.length ? ` +${plus.join(', +')}` : ''}${minus.length ? ` −${minus.join(', −')}` : ''}`);
  }
  if (norm(f0.components) !== norm(f1.components)) changes.push(`Components ${f0.components.join(', ') || 'none'} → ${f1.components.join(', ') || 'none'}`);
  if ((f1.issueType || '') !== (f0.issueType || '')) changes.push(`Issue type ${f0.issueType} → ${f1.issueType}`);
  const before = fingerprint({ key: 'x', summary: '', description: draft.description }).sections.map((s) => s.heading);
  const fp = fingerprint({ key: `draft-${draft.id}`, summary: final.summary, description: final.description, issueType: f1.issueType, priority: f1.priority, severity: f1.severity, labels: f1.labels, components: f1.components, environment: f1.environment, attachments: final.attachScreenshot ?? draft.attachScreenshot ? [{ filename: 'screenshot.png' }] : [] }, 'correction', 1);
  const after = fp.sections.map((s) => s.heading);
  const plusS = after.filter((h) => !before.includes(h)), minusS = before.filter((h) => !after.includes(h));
  if (plusS.length || minusS.length) changes.push(`Sections${plusS.length ? ` +${plusS.join(', +')}` : ''}${minusS.length ? ` −${minusS.join(', −')}` : ''}`);
  else if (final.description.trim() !== draft.description.trim()) changes.push('Reworded the description');
  // An accepted draft confirms the style a little; an edited one teaches it a lot.
  fp.weight = changes.length ? CORRECTION_WEIGHT : 1;
  fp.failureKind = draft.failureKind;
  fp.at = at;
  return { changes, fingerprint: fp };
}
