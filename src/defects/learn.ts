import {
  CORRECTION_WEIGHT, MAX_FINGERPRINTS,
  type AttachmentKind, type DefectFingerprint, type DefectStyle, type DefectStyleProfile, type FailureKind, type HeadingFormat, type ListStyle,
  type Markup, type SectionKind, type Share, type StyleOverrides, type StyleRule, type StyleSection, type TitleCasing, type TitleStyle,
} from './types.js';

/**
 * Learns a team's defect style from issues they already filed. Rule-based and
 * deterministic, so it works without an AI model and gives the same answer
 * every time; the AI (when configured) only adds plain-English conventions on
 * top. Pure: no I/O.
 */

/** One issue as read from the tracker (or pasted). */
export interface DefectSample {
  key: string;
  summary: string;
  description: string;
  issueType?: string;
  priority?: string;
  severity?: string;
  labels?: string[];
  components?: string[];
  environment?: string;
  attachments?: Array<{ filename: string; mimeType?: string }>;
  created?: number;
}

// ---------------------------------------------------------------------------
// Reading one description
// ---------------------------------------------------------------------------

const KIND_RULES: Array<[RegExp, SectionKind]> = [
  [/\b(steps?|str|repro(duce|duction)?|how to)\b/i, 'steps'],
  [/\bexpected\b/i, 'expected'],
  [/\b(actual|observed|current behaviou?r|what happen(s|ed))\b/i, 'actual'],
  [/\b(pre-?conditions?|prerequisites?|set ?up|given|test data)\b/i, 'preconditions'],
  [/\b(env(ironment)?|browser|device|platform|build|version|os)\b/i, 'environment'],
  [/\b(logs?|console|stack ?trace|errors?)\b/i, 'logs'],
  [/\b(screenshots?|attachments?|evidence|videos?|recordings?)\b/i, 'evidence'],
  [/\b(impact|severity|business|users? affected|frequency)\b/i, 'impact'],
  [/\bwork-?around\b/i, 'workaround'],
  [/\b(summary|description|overview|problem|issue|details?|bug)\b/i, 'summary'],
  [/\b(notes?|additional|comments?|other|remarks?|root cause|analysis)\b/i, 'notes'],
];

export function sectionKind(heading: string): SectionKind {
  for (const [re, k] of KIND_RULES) if (re.test(heading)) return k;
  return 'other';
}

/** A line that is only a heading, and the format it uses. */
export function headingOf(line: string, markup: Markup = 'markdown'): { text: string; format: HeadingFormat } | undefined {
  const l = line.trim();
  let m: RegExpExecArray | null;
  if ((m = /^h([1-4])\.\s+(.{1,60})$/.exec(l))) return { text: tidy(m[2]), format: `h${m[1]}. {h}` as HeadingFormat };
  // In Jira wiki markup "# " starts a numbered list item, not a heading.
  if (markup === 'markdown' && (m = /^(#{1,3})\s+(.{1,60})$/.exec(l))) return { text: tidy(m[2]), format: `${m[1]} {h}` as HeadingFormat };
  if ((m = /^\*\*([^*]{2,50}?)(:?)\*\*:?\s*$/.exec(l))) return { text: tidy(m[1]), format: m[2] || l.endsWith(':') ? '**{h}:**' : '**{h}**' };
  if ((m = /^\*([^*]{2,50}?)(:?)\*(:?)\s*$/.exec(l))) return { text: tidy(m[1]), format: m[2] || m[3] ? '*{h}:*' : '*{h}*' };
  // "Steps to reproduce:" on its own line, at most six words, starting with a capital.
  if ((m = /^([A-Z][A-Za-z /&()-]{1,45}):$/.exec(l)) && m[1].split(/\s+/).length <= 6) return { text: tidy(m[1]), format: '{h}:' };
  return undefined;
}

/** "*Expected:* text" or "**Actual result:** text" at the start of a line: an inline heading with its text after it. */
function inlineHeading(line: string): { text: string; format: HeadingFormat } | undefined {
  const l = line.trim();
  let m: RegExpExecArray | null;
  if ((m = /^\*\*([^*]{2,40}?):\*\*\s+\S/.exec(l)) || (m = /^\*\*([^*]{2,40}?)\*\*:\s+\S/.exec(l))) return { text: tidy(m[1]), format: '**{h}:**' };
  if ((m = /^\*([^*]{2,40}?):\*\s+\S/.exec(l)) || (m = /^\*([^*]{2,40}?)\*:\s+\S/.exec(l))) return { text: tidy(m[1]), format: '*{h}:*' };
  if ((m = /^(Expected(?: results?)?|Actual(?: results?)?|Environment|Browser|Build|Version|Workaround|Impact|Severity):\s+\S/i.exec(l))) return { text: tidy(m[1]), format: '{h}:' };
  return undefined;
}

const tidy = (s: string) => s.replace(/[*_]+/g, '').replace(/\s+/g, ' ').replace(/:$/, '').trim();

export function markupOf(text: string): Markup {
  const wiki = (text.match(/^h[1-6]\.\s|^\s*#\s|\{noformat\}|\{code(:[^}]*)?\}|^\|\||\[[^\]|]+\|https?:/gm) ?? []).length;
  const md = (text.match(/^#{1,6}\s|^\s*\d+\.\s|\*\*[^*]+\*\*|```|!\[[^\]]*\]\(|\[[^\]]+\]\(https?:/gm) ?? []).length;
  return wiki > md ? 'wiki' : md > wiki ? 'markdown' : /\*[^*\s][^*]*\*/.test(text) ? 'wiki' : 'markdown';
}

function listStyle(lines: string[]): ListStyle | undefined {
  let numbered = 0, bulleted = 0, plain = 0;
  for (const raw of lines) {
    const l = raw.trim();
    if (!l) continue;
    if (/^(#|\d+[.)])\s+\S/.test(l)) numbered++;
    else if (/^[*\-•]\s+\S/.test(l)) bulleted++;
    else plain++;
  }
  if (!numbered && !bulleted && !plain) return undefined;
  return numbered >= bulleted && numbered >= plain ? 'numbered' : bulleted >= plain ? 'bulleted' : 'plain';
}

export function attachmentKind(filename: string, mime = ''): AttachmentKind {
  const f = filename.toLowerCase();
  if (mime.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp)$/.test(f)) return 'screenshot';
  if (mime.startsWith('video/') || /\.(mp4|webm|mov|avi|mkv)$/.test(f)) return 'video';
  if (/\.har$/.test(f)) return 'har';
  if (/\.(log|txt|json|xml|csv)$/.test(f) || mime.startsWith('text/')) return 'logs';
  return 'other';
}

const KIND_OF_TEXT: Array<[RegExp, FailureKind]> = [
  [/\b(5\d\d|server error|internal error|bad gateway|service unavailable)\b/i, 'server-error'],
  [/\b(not found on the page|could not be found|missing|not displayed|not visible|disappear)/i, 'missing-element'],
  [/\b(does not load|did not load|blank page|cannot open|won'?t load|net::|dns|refused)\b/i, 'page-load'],
  [/\b(timeout|timed out|slow|hangs?|spinner)\b/i, 'timeout'],
  [/\b(exception|typeerror|referenceerror|uncaught|console error|stack ?trace)\b/i, 'script-error'],
  [/\b(layout|alignment|overlap|misaligned|cut off|truncated|colou?r|font|css|visual)\b/i, 'visual'],
  [/\b(a11y|accessib|screen reader|contrast|keyboard|aria|wcag)\b/i, 'accessibility'],
  [/\b(shows|displays|wrong|incorrect|instead of|should)\b/i, 'assertion'],
];

/** A rough failure kind for a filed issue, so the team's priority per kind of problem can be learned. */
export function failureKindOfText(text: string): FailureKind {
  for (const [re, k] of KIND_OF_TEXT) if (re.test(text)) return k;
  return 'other';
}

/** Reads the structure of one filed issue. */
export function fingerprint(s: DefectSample, source: DefectFingerprint['source'] = 'jira', weight = 1): DefectFingerprint {
  const text = String(s.description ?? '').replace(/\r\n?/g, '\n');
  const markup = markupOf(text);
  const lines = text.split('\n');
  const sections: DefectFingerprint['sections'] = [];
  const formats: HeadingFormat[] = [];
  const bodies: string[][] = [];
  for (const line of lines) {
    const h = headingOf(line, markup) ?? inlineHeading(line);
    if (h) {
      sections.push({ heading: h.text, kind: sectionKind(h.text) });
      formats.push(h.format);
      bodies.push([]);
      // inline headings carry their text on the same line
      const rest = line.replace(/^\s*(\*\*?[^*]+\*\*?:?|[A-Za-z ]+:)\s*/, '');
      if (rest && rest !== line.trim()) bodies[bodies.length - 1].push(rest);
    } else if (bodies.length) bodies[bodies.length - 1].push(line);
  }
  const stepsAt = sections.findIndex((x) => x.kind === 'steps');
  const stepLines = stepsAt >= 0 ? bodies[stepsAt].filter((l) => l.trim()) : [];
  const fmt = mode(formats);
  return {
    ref: s.key, source, weight, summary: String(s.summary ?? '').trim().slice(0, 300), markup,
    ...(fmt ? { headingFormat: fmt } : {}),
    sections: sections.slice(0, 20),
    ...(stepLines.length ? { stepList: listStyle(stepLines), stepCount: stepLines.filter((l) => /^\s*(#|\d+[.)]|[*\-•])\s+/.test(l)).length || stepLines.length } : {}),
    ...(s.issueType ? { issueType: s.issueType } : {}),
    ...(s.priority ? { priority: s.priority } : {}),
    ...(s.severity ? { severity: s.severity } : {}),
    labels: [...new Set((s.labels ?? []).map(String))].slice(0, 30),
    components: [...new Set((s.components ?? []).map(String))].slice(0, 20),
    environmentField: !!String(s.environment ?? '').trim(),
    attachments: [...new Set((s.attachments ?? []).map((a) => attachmentKind(a.filename, a.mimeType)))],
    failureKind: failureKindOfText(`${s.summary}\n${text.slice(0, 2000)}`),
    at: s.created ?? Date.now(),
  };
}

/**
 * Pasted examples: one defect per block, blocks separated by a line of
 * three or more dashes. The first non-empty line is the title.
 */
export function samplesFromText(text: string): DefectSample[] {
  return text.replace(/\r\n?/g, '\n').split(/\n-{3,}\s*\n/).map((b) => b.trim()).filter(Boolean).slice(0, 50).map((b, i) => {
    const [first, ...rest] = b.split('\n');
    const summary = first.replace(/^(#{1,3}\s+|h[1-6]\.\s+|title:\s*|summary:\s*)/i, '').replace(/^\*\*?|\*\*?$/g, '').trim();
    const body = rest.join('\n');
    const field = (name: string) => new RegExp(`^${name}:\\s*(.+)$`, 'im').exec(body)?.[1]?.trim();
    return {
      key: `example-${i + 1}`, summary, description: body,
      priority: field('priority'), severity: field('severity'),
      labels: field('labels')?.split(/[,\s]+/).filter(Boolean), components: field('components?')?.split(',').map((x) => x.trim()).filter(Boolean),
    };
  });
}

// ---------------------------------------------------------------------------
// From many fingerprints to a style
// ---------------------------------------------------------------------------

function mode<T>(xs: T[], w?: number[]): T | undefined {
  const m = new Map<T, number>();
  xs.forEach((x, i) => m.set(x, (m.get(x) ?? 0) + (w?.[i] ?? 1)));
  let best: T | undefined, n = -1;
  for (const [k, v] of m) if (v > n) { best = k; n = v; }
  return best;
}

function shares(fps: DefectFingerprint[], pick: (f: DefectFingerprint) => string[] | string | undefined): Share[] {
  const total = fps.reduce((s, f) => s + f.weight, 0) || 1;
  const m = new Map<string, { name: string; w: number }>();
  for (const f of fps) {
    const v = pick(f);
    for (const x of new Set(Array.isArray(v) ? v : v ? [v] : [])) {
      const k = x.toLowerCase();
      const e = m.get(k) ?? { name: x, w: 0 };
      e.w += f.weight;
      m.set(k, e);
    }
  }
  return [...m.values()].map((e) => ({ name: e.name, share: round(e.w / total) })).sort((a, b) => b.share - a.share || a.name.localeCompare(b.name));
}
const round = (n: number) => Math.round(n * 100) / 100;

const SMALL_WORDS = new Set(['a', 'an', 'the', 'and', 'or', 'of', 'in', 'on', 'to', 'for', 'at', 'by', 'with', 'from', 'is', 'not', 'when', 'after', 'if', 'as', 'but', 'vs']);

export function casingOf(title: string): TitleCasing {
  const words = title.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').split(/[\s:—–-]+/).filter((w) => /^[A-Za-z][a-z]+$/.test(w) || /^[a-z]+$/.test(w) || /^[A-Z][a-z]+$/.test(w));
  if (words.length < 2) return 'mixed';
  const rest = words.slice(1).filter((w) => !SMALL_WORDS.has(w.toLowerCase()));
  if (!rest.length) return 'mixed';
  const caps = rest.filter((w) => /^[A-Z]/.test(w)).length / rest.length;
  if (/^[a-z]/.test(words[0]) && caps === 0) return 'lower';
  if (caps >= 0.75) return 'title';
  if (caps <= 0.25) return 'sentence';
  return 'mixed';
}

/** The title pattern: fixed prefix, component tag, "Area - problem" or plain. */
export function titleStyleOf(fps: DefectFingerprint[], components: Share[]): TitleStyle {
  const titles = fps.filter((f) => f.summary);
  const total = titles.reduce((s, f) => s + f.weight, 0) || 1;
  const share = (test: (t: string, f: DefectFingerprint) => boolean) => titles.filter((f) => test(f.summary, f)).reduce((s, f) => s + f.weight, 0) / total;

  const tag = (t: string) => /^\s*\[([^\]]{1,30})\]/.exec(t)?.[1]?.trim();
  const tags = titles.map((f) => tag(f.summary)).filter((x): x is string => !!x);
  const fixed = mode(tags, titles.filter((f) => tag(f.summary)).map((f) => f.weight));
  const fixedShare = fixed ? share((t) => tag(t)?.toLowerCase() === fixed.toLowerCase()) : 0;
  const compNames = new Set(components.map((c) => c.name.toLowerCase()));
  const compTagShare = share((t, f) => { const g = tag(t)?.toLowerCase(); return !!g && (f.components.some((c) => c.toLowerCase() === g) || compNames.has(g)); });
  const anyTag = share((t) => !!tag(t));

  // After any [tag]s: "Area - problem", "Area: problem", "Area | problem"
  const stripTags = (t: string) => t.replace(/^(\s*\[[^\]]*\]\s*)+/, '');
  const sep = (t: string) => { const s = stripTags(t); const m = /^([^:|—–]{2,40}?)\s*( - | – | — |: | \| )\S/.exec(s); return m ? m[2] : undefined; };
  const seps = titles.map((f) => sep(f.summary)).filter((x): x is string => !!x);
  const sepMode = mode(seps);
  const sepShare = sepMode ? share((t) => sep(t) === sepMode) : 0;

  let prefix: string | undefined;
  let pattern = '{problem}';
  if (sepMode && sepShare >= 0.4) pattern = `{area}${sepMode}{problem}`;
  if (compTagShare >= 0.4) pattern = `[{component}] ${pattern}`;
  else if (fixed && fixedShare >= 0.5) { prefix = `[${fixed}]`; pattern = `{prefix} ${pattern}`; }
  else if (anyTag >= 0.5) pattern = `[{component}] ${pattern}`;

  const lengths = titles.map((f) => f.summary.length).sort((a, b) => a - b);
  const p90 = lengths.length ? lengths[Math.min(lengths.length - 1, Math.floor(lengths.length * 0.9))] : 100;
  const casing = mode(titles.map((f) => casingOf(stripTags(f.summary))), titles.map((f) => f.weight)) ?? 'sentence';
  // Newest corrections first, then a spread of the team's own titles.
  const examples = [...titles].sort((a, b) => b.weight - a.weight || b.at - a.at).map((f) => f.summary);
  return {
    pattern, ...(prefix ? { prefix } : {}), casing,
    endsWithPeriod: share((t) => /\.$/.test(t)) >= 0.5,
    maxLength: Math.max(40, Math.min(250, p90 || 100)),
    examples: [...new Set(examples)].slice(0, 6),
  };
}

function sectionsOf(fps: DefectFingerprint[]): StyleSection[] {
  const withSections = fps.filter((f) => f.sections.length);
  const total = withSections.reduce((s, f) => s + f.weight, 0);
  if (!total) return [];
  const byKind = new Map<SectionKind, { w: number; pos: number[]; headings: string[]; hw: number[] }>();
  for (const f of withSections) {
    const seen = new Set<SectionKind>();
    f.sections.forEach((s, i) => {
      if (seen.has(s.kind)) return;
      seen.add(s.kind);
      const e = byKind.get(s.kind) ?? { w: 0, pos: [], headings: [], hw: [] };
      e.w += f.weight;
      e.pos.push(i / Math.max(1, f.sections.length - 1));
      e.headings.push(s.heading);
      e.hw.push(f.weight);
      byKind.set(s.kind, e);
    });
  }
  const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)] ?? 0; };
  return [...byKind.entries()]
    .map(([kind, e]) => ({ kind, heading: mode(e.headings, e.hw)!, share: round(e.w / total), required: e.w / total >= 0.7, pos: median(e.pos) }))
    .filter((s) => s.share >= 0.3 && s.kind !== 'other')
    .sort((a, b) => a.pos - b.pos)
    .map(({ pos: _pos, ...s }) => s);
}

/** Majority value per failure kind (needs at least two votes, or one correction). */
function byFailure(fps: DefectFingerprint[], pick: (f: DefectFingerprint) => string | undefined): Partial<Record<FailureKind, string>> {
  const out: Partial<Record<FailureKind, string>> = {};
  const groups = new Map<FailureKind, DefectFingerprint[]>();
  for (const f of fps) if (f.failureKind && pick(f)) groups.set(f.failureKind, [...(groups.get(f.failureKind) ?? []), f]);
  for (const [k, g] of groups) {
    const w = g.reduce((s, f) => s + f.weight, 0);
    if (w < 2) continue;
    const v = mode(g.map(pick), g.map((f) => f.weight));
    if (v) out[k] = v;
  }
  return out;
}

const FALLBACK_SECTIONS: StyleSection[] = [
  { heading: 'Environment', kind: 'environment', share: 0, required: false },
  { heading: 'Steps to reproduce', kind: 'steps', share: 0, required: true },
  { heading: 'Expected result', kind: 'expected', share: 0, required: true },
  { heading: 'Actual result', kind: 'actual', share: 0, required: true },
  { heading: 'Attachments', kind: 'evidence', share: 0, required: false },
];

/** The style from fingerprints, with the team's typed-in settings on top. */
export function computeStyle(fps: DefectFingerprint[], overrides: StyleOverrides = {}, aiConventions: StyleRule[] = [], severityField?: string): DefectStyle {
  const w = fps.map((f) => f.weight);
  const components = shares(fps, (f) => f.components);
  const title = titleStyleOf(fps, components);
  if (overrides.titlePattern) title.pattern = overrides.titlePattern;
  if (overrides.titlePrefix !== undefined) {
    title.prefix = overrides.titlePrefix || undefined;
    if (title.prefix && !title.pattern.includes('{prefix}')) title.pattern = `{prefix} ${title.pattern}`;
    if (!title.prefix) title.pattern = title.pattern.replace(/\{prefix\}\s*/, '');
  }
  const labelShares = shares(fps, (f) => f.labels);
  const never = (overrides.neverLabels ?? []).map((l) => l.toLowerCase());
  const always = [...new Set([...labelShares.filter((l) => l.share >= 0.6).map((l) => l.name), ...(overrides.alwaysLabels ?? [])])].filter((l) => !never.includes(l.toLowerCase()));
  const priorities = shares(fps, (f) => f.priority);
  const severities = shares(fps, (f) => f.severity);
  const sections = sectionsOf(fps);
  const attachments: DefectStyle['attachments'] = {};
  for (const s of shares(fps, (f) => f.attachments)) attachments[s.name as AttachmentKind] = s.share;
  const learned: StyleRule[] = [];
  const steps = fps.filter((f) => f.stepCount);
  if (steps.length) learned.push({ text: `Steps to reproduce are usually ${Math.round(steps.reduce((s, f) => s + (f.stepCount ?? 0), 0) / steps.length)} short ${mode(steps.map((f) => f.stepList ?? 'numbered'), steps.map((f) => f.weight))} lines.`, from: 'learned' });
  if (title.casing !== 'mixed') learned.push({ text: `Titles use ${title.casing === 'title' ? 'Title Case' : title.casing === 'lower' ? 'lower case' : 'sentence case'}${title.endsWithPeriod ? ' and end with a full stop' : ', no full stop'}.`, from: 'learned' });
  return {
    markup: mode(fps.map((f) => f.markup), w) ?? 'wiki',
    headingFormat: mode(fps.filter((f) => f.headingFormat).map((f) => f.headingFormat!), fps.filter((f) => f.headingFormat).map((f) => f.weight)) ?? 'h3. {h}',
    title,
    sections: sections.length >= 2 ? sections : FALLBACK_SECTIONS,
    stepList: mode(steps.map((f) => f.stepList!), steps.map((f) => f.weight)) ?? 'numbered',
    issueType: mode(fps.filter((f) => f.issueType).map((f) => f.issueType!), fps.filter((f) => f.issueType).map((f) => f.weight)) ?? 'Bug',
    priority: { values: priorities, default: overrides.defaultPriority || priorities[0]?.name, byFailure: byFailure(fps, (f) => f.priority) },
    ...(severityField || severities.length ? { severity: { field: severityField ?? 'Severity', values: severities, default: overrides.defaultSeverity || severities[0]?.name, byFailure: byFailure(fps, (f) => f.severity) } } : {}),
    labels: { always, common: labelShares.filter((l) => l.share >= 0.15 && !never.includes(l.name.toLowerCase())).slice(0, 15), never: overrides.neverLabels ?? [] },
    components: { common: components.slice(0, 15), required: components.length > 0 && fps.filter((f) => f.components.length).reduce((s, f) => s + f.weight, 0) / (fps.reduce((s, f) => s + f.weight, 0) || 1) >= 0.7 },
    environmentField: fps.filter((f) => f.environmentField).reduce((s, f) => s + f.weight, 0) / (fps.reduce((s, f) => s + f.weight, 0) || 1) >= 0.5,
    attachments,
    conventions: [...learned, ...aiConventions, ...(overrides.conventions ?? []).filter(Boolean).map((text) => ({ text, from: 'team' as const }))],
  };
}

/** Typical, complete defects to show the AI writer: in the team's usual heading format, with the most of the usual sections. */
export function pickExemplars(samples: DefectSample[], style: DefectStyle, n = 3): Array<{ ref: string; summary: string; description: string }> {
  const kinds = new Set(style.sections.map((s) => s.kind));
  return samples
    .map((s) => ({ s, f: fingerprint(s) }))
    .filter(({ s }) => s.summary && s.description.length >= 40 && s.description.length <= 6000)
    .map(({ s, f }) => ({ s, score: f.sections.filter((x) => kinds.has(x.kind)).length * 2 + (f.headingFormat === style.headingFormat ? 3 : 0) - Math.abs(f.sections.length - style.sections.length) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, n)
    .map(({ s }) => ({ ref: s.key, summary: s.summary.slice(0, 250), description: s.description.slice(0, 2000) }));
}

/** An empty profile for a workspace that has learned nothing yet. */
export function emptyProfile(workspaceId: string): DefectStyleProfile {
  return { workspaceId, version: 0, updatedAt: 0, source: { issues: 0, examples: 0 }, fingerprints: [], aiConventions: [], overrides: {}, corrections: [], exemplars: [], style: computeStyle([]) };
}

/** Recomputes the style after fingerprints, overrides or AI rules changed. */
export function refresh(p: DefectStyleProfile, now = Date.now()): DefectStyleProfile {
  // Keep every correction (they are few and worth the most), then the newest issues.
  const corrections = p.fingerprints.filter((f) => f.source === 'correction').slice(-100);
  const rest = p.fingerprints.filter((f) => f.source !== 'correction').sort((a, b) => b.at - a.at).slice(0, MAX_FINGERPRINTS - corrections.length);
  p.fingerprints = [...rest, ...corrections];
  p.style = computeStyle(p.fingerprints, p.overrides, p.aiConventions, p.source.severityField?.name);
  p.version += 1;
  p.updatedAt = now;
  return p;
}

export { CORRECTION_WEIGHT };
