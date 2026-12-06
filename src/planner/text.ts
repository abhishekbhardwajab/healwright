import type { Limit, Requirement, SourceDoc } from './types.js';

/**
 * Reading documents the way a tester does: find the testable statements, the
 * limits worth probing at their edges, and the wording too vague to test.
 * Plain functions with no I/O, used by both the rule-based and the AI planner.
 */

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', hellip: '…' };
const decode = (s: string) => s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
  if (e[0] === '#') { const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(n) ? String.fromCodePoint(n) : m; }
  return ENTITIES[e.toLowerCase()] ?? m;
});

/**
 * HTML (a Confluence page's storage format, or any page) to readable text.
 * Headings become "# Heading" lines, list items "- item", table rows
 * "a | b | c". Scripts, styles and Confluence macro parameters are dropped.
 */
export function htmlToText(html: string): string {
  let s = html
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_m, c: string) => c.replace(/</g, '&lt;'))
    .replace(/<(script|style|ac:parameter)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<h([1-6])[^>]*>/gi, (_m, n: string) => `\n\n${'#'.repeat(Math.min(Number(n), 3))} `)
    .replace(/<\/h[1-6]>/gi, '\n')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<\/(td|th)>/gi, ' | ')
    .replace(/<(br|hr)\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|ul|ol|table|blockquote|pre|section|ac:structured-macro|ac:rich-text-body)>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  s = decode(s);
  return s.split('\n').map((l) => l.replace(/[ \t ]+/g, ' ').replace(/\s*\|\s*$/, '').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Normalises extracted text: joins hyphenated line breaks, trims, keeps paragraphs. */
export function cleanText(t: string): string {
  return t.replace(/\r\n?/g, '\n').replace(/(\w)-\n(\w)/g, '$1$2').replace(/[ \t ]+/g, ' ').split('\n').map((l) => l.trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export interface Section { heading?: string; lines: string[] }

/** Splits text into sections under "# Heading" lines (or short title-like lines in PDFs). */
export function sections(text: string): Section[] {
  const out: Section[] = [{ lines: [] }];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const md = line.match(/^#{1,6}\s+(.+)/);
    const numbered = line.match(/^(\d+(?:\.\d+)*)\.?\s+([A-Z][^.!?:]{2,70})$/); // "3.2 Refunds" in PDFs
    if (md || numbered) { out.push({ heading: md ? md[1].trim() : `${numbered![1]} ${numbered![2]}`, lines: [] }); continue; }
    out[out.length - 1].lines.push(line);
  }
  return out.filter((s) => s.lines.length || s.heading);
}

/** Sentences of a block of lines; list items stay one sentence each. */
function sentences(lines: string[]): string[] {
  const out: string[] = [];
  let para = '';
  const flush = () => { if (para.trim()) out.push(...para.split(/(?<=[.!?])\s+(?=[A-Z0-9"(])/)); para = ''; };
  for (const l of lines) {
    if (/^([-*•▪◦]|\d+[.)]|[a-z][.)]|\(?[ivx]+\))\s+/i.test(l) || /^(REQ|FR|NFR|BR|US|AC)[-_ ]?\d+/i.test(l) || l.includes(' | ')) { flush(); out.push(l.replace(/^([-*•▪◦]|\d+[.)]|[a-z][.)]|\(?[ivx]+\))\s+/i, '')); }
    else para += (para ? ' ' : '') + l;
  }
  flush();
  return out.map((s) => s.trim()).filter((s) => s.length >= 12 && s.length <= 600);
}

// "shall", "must", "should", "will" in a statement about the system; acceptance-criteria shapes; explicit IDs.
const MODAL = /\b(shall|must|should|will|is required to|are required to|needs? to|has to|have to|cannot|can't|may not|must not|is not allowed|are not allowed|only)\b/i;
const GWT = /^(given|when|then|and)\b.+\b(then|should|must|is|are|shows?|displays?)\b/i;
const STORY = /^as an? .+,? i (want|need|can)\b/i;
const EXPLICIT_ID = /^((REQ|FR|NFR|BR|US|AC|SR|CR)[-_ ]?\d+[a-z]?)\s*[:.)-]?\s*/i;
const NOT_A_REQ = /^(note|example|e\.g\.|figure|table|see |page \d|copyright|confidential|version|revision|author|date:)/i;

/** Words that make a requirement untestable until someone puts a number or a rule on them. */
const VAGUE: Array<[RegExp, string]> = [
  [/\b(fast|quick(ly)?|responsive|performant|in a timely manner|real[- ]time|instantly)\b/i, 'no measurable time limit'],
  [/\b(user[- ]friendly|intuitive|easy to use|simple|seamless(ly)?|nice|clean)\b/i, 'subjective wording'],
  [/\b(appropriate|reasonable|adequate|sufficient|suitable|as needed|if necessary|where applicable|as required)\b/i, 'no rule for when it applies'],
  [/\b(etc\.?|and so on|and\/or|such as)\b/i, 'open-ended list'],
  [/\b(TBD|TBC|to be (decided|confirmed|defined)|later phase|\?\?)\b/i, 'not decided yet'],
  [/\b(secure(ly)?|robust|reliable|scalable)\b(?![^.]*\b(\d|aes|tls|oauth|mfa|sso|role))/i, 'no measurable criterion'],
  [/\b(large|small|many|few|several|some|most)\b(?![^.]*\d)/i, 'no number given'],
];

export function vagueness(s: string): string | undefined {
  for (const [re, why] of VAGUE) { const m = s.match(re); if (m) return `"${m[0]}": ${why}`; }
  return undefined;
}

/**
 * Testable statements in a document, in order, with stable ids per document
 * ("D1-R004"). Explicit ids in the text (REQ-12, AC-3) are kept in the title.
 */
export function extractRequirements(doc: Pick<SourceDoc, 'id' | 'title' | 'text' | 'kind'>, prefix: string, max = 400): Requirement[] {
  const out: Requirement[] = [];
  const seen = new Set<string>();
  for (const sec of sections(doc.text)) {
    for (const s of sentences(sec.lines)) {
      if (NOT_A_REQ.test(s)) continue;
      const explicit = EXPLICIT_ID.test(s);
      if (!explicit && !MODAL.test(s) && !GWT.test(s) && !STORY.test(s)) continue;
      // Implementation notes: keep behaviour statements, skip "we use library X" chatter without a modal verb.
      const key = s.toLowerCase().replace(/\W+/g, ' ').trim();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ id: `${prefix}-R${String(out.length + 1).padStart(3, '0')}`, text: s, docId: doc.id, docTitle: doc.title, section: sec.heading, vague: vagueness(s) });
      if (out.length >= max) return out;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Limits (boundary value analysis)
// ---------------------------------------------------------------------------
const NUM = '(-?\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?|-?\\d+(?:\\.\\d+)?)';
const UNIT = '(characters?|chars?|digits?|letters?|words?|items?|units?|lines?|products?|records?|rows?|files?|attempts?|times|users?|seats?|days?|hours?|minutes?|mins?|seconds?|secs?|weeks?|months?|years?|kb|mb|gb|%|percent|usd|eur|gbp|inr|\\$|€|£|₹|decimal places?)';
const num = (s: string) => Number(s.replace(/,/g, ''));
const CURRENCY_PREFIX = /[$€£₹]\s*$/;

/** The thing a limit applies to: the words before the verb ("The password must ..."). */
function subjectOf(sentence: string, at: number): string {
  const before = sentence.slice(0, at);
  const m = before.match(/([A-Za-z][\w '’/()-]{1,60}?)\s+(?:must|shall|should|will|can|cannot|may|is|are|has to|have to|needs? to|field|value)\b[^.]*$/i);
  let s = (m ? m[1] : before.split(/[,;:]/).pop() ?? '').trim().replace(EXPLICIT_ID, '');
  s = s.replace(/^(the|a|an|each|every|any|all|user'?s?|customer'?s?)\s+/i, '').replace(/^(the|a|an)\s+/i, '');
  s = s.split(/\s+/).slice(-5).join(' ');
  return s || 'value';
}

const unitOf = (u?: string, prefix?: string): string | undefined => {
  if (prefix && CURRENCY_PREFIX.test(prefix)) return prefix.trim().slice(-1);
  if (!u) return undefined;
  const l = u.toLowerCase();
  if (/^chars?|characters?|letters?$/.test(l)) return 'characters';
  if (l === 'percent') return '%';
  if (/^mins?$/.test(l)) return 'minutes';
  if (/^secs?$/.test(l)) return 'seconds';
  return l;
};

const isWhole = (unit: string | undefined, ...ns: Array<number | undefined>) =>
  ns.every((n) => n === undefined || Number.isInteger(n)) && !(unit && /^(usd|eur|gbp|inr|\$|€|£|₹)$/i.test(unit)); // money has cents

/** Limits stated in a document: ranges, minimums, maximums, lengths. Merges a field's min and max. */
export function extractLimits(doc: Pick<SourceDoc, 'id' | 'text'>, max = 200): Limit[] {
  const found: Limit[] = [];
  const add = (l: Omit<Limit, 'docId' | 'integer'>) => {
    if (l.min !== undefined && l.max !== undefined && l.min > l.max) return;
    found.push({ ...l, docId: doc.id, integer: isWhole(l.unit, l.min, l.max) });
  };
  for (const sec of sections(doc.text)) {
    for (const s of sentences(sec.lines)) {
      if (/\b(version|v\d|page|section|figure|table|step|phase|iso|rfc|wcag|pci|sox|gdpr|hipaa|article)\s*\d/i.test(s) && !/\b(between|at least|at most|maximum|minimum|up to|no more than)\b/i.test(s)) continue;
      let m: RegExpExecArray | null;
      const range = new RegExp(`\\bbetween\\s+([$€£₹]?\\s?)${NUM}\\s*${UNIT}?\\s+and\\s+[$€£₹]?\\s?${NUM}\\s*${UNIT}?`, 'gi');
      let matched = false;
      while ((m = range.exec(s))) { matched = true; const unit = unitOf(m[3] ?? m[5], m[1]); add({ field: subjectOf(s, m.index), min: num(m[2]), max: num(m[4]), minInclusive: true, maxInclusive: true, unit, sentence: s }); }
      const dash = new RegExp(`(?<![\\w.])([$€£₹]?\\s?)${NUM}\\s*(?:-|–|to)\\s*[$€£₹]?\\s?${NUM}\\s*${UNIT}`, 'gi');
      if (!matched) while ((m = dash.exec(s))) { matched = true; add({ field: subjectOf(s, m.index), min: num(m[2]), max: num(m[3]), minInclusive: true, maxInclusive: true, unit: unitOf(m[4], m[1]), sentence: s }); }
      if (matched) continue;
      const lower = new RegExp(`\\b(at least|a minimum of|minimum of|min(?:imum)?\\.?|no fewer than|not less than|greater than or equal to|more than|greater than|over|above|exceeds?)\\s+([$€£₹]?\\s?)${NUM}\\s*${UNIT}?`, 'gi');
      const upper = new RegExp(`\\b(at most|a maximum of|maximum of|max(?:imum)?\\.?|up to|no more than|not more than|must not exceed|cannot exceed|can't exceed|may not exceed|not exceed|less than or equal to|less than|fewer than|under|below|limited to|capped at)\\s+([$€£₹]?\\s?)${NUM}\\s*${UNIT}?`, 'gi');
      const negated = (at: number) => /\b(not|never|cannot|can't|no)\s+((be|go|fall|drop|get)\s+)?$/i.test(s.slice(Math.max(0, at - 18), at));
      while ((m = lower.exec(s))) {
        const excl = /^(more than|greater than|over|above|exceeds?)$/i.test(m[1]);
        if (m[4] === undefined && !m[2].trim() && /^(over|above)$/i.test(m[1])) continue; // "over 3" without a unit is too often prose
        // "not more than 5" / "cannot exceed 20" are maximums.
        if (negated(m.index)) add({ field: subjectOf(s, m.index), max: num(m[3]), minInclusive: true, maxInclusive: excl, unit: unitOf(m[4], m[2]), sentence: s });
        else add({ field: subjectOf(s, m.index), min: num(m[3]), minInclusive: !excl, maxInclusive: true, unit: unitOf(m[4], m[2]), sentence: s });
      }
      while ((m = upper.exec(s))) {
        const excl = /^(less than|fewer than|under|below)$/i.test(m[1]);
        if (/^(under|below)$/i.test(m[1]) && m[4] === undefined && !m[2].trim()) continue;
        // "not less than 0" is a minimum.
        if (negated(m.index) && excl) add({ field: subjectOf(s, m.index), min: num(m[3]), minInclusive: true, maxInclusive: true, unit: unitOf(m[4], m[2]), sentence: s });
        else add({ field: subjectOf(s, m.index), max: num(m[3]), minInclusive: true, maxInclusive: !excl, unit: unitOf(m[4], m[2]), sentence: s });
      }
      const age = new RegExp(`\\b(older|younger)\\s+than\\s+${NUM}\\s*${UNIT}?`, 'gi');
      while ((m = age.exec(s))) {
        if (m[1].toLowerCase() === 'older') add({ field: subjectOf(s, m.index), min: num(m[2]), minInclusive: false, maxInclusive: true, unit: unitOf(m[3]) ?? 'years', sentence: s });
        else add({ field: subjectOf(s, m.index), max: num(m[2]), minInclusive: true, maxInclusive: false, unit: unitOf(m[3]) ?? 'years', sentence: s });
      }
    }
  }
  // Merge "at least 8 characters" and "at most 64 characters" for the same field.
  const merged: Limit[] = [];
  for (const l of found) {
    const same = merged.find((x) => x.field.toLowerCase() === l.field.toLowerCase() && x.unit === l.unit && ((x.min === undefined) !== (l.min === undefined)) && ((x.max === undefined) !== (l.max === undefined)));
    if (same) {
      if (l.min !== undefined) { same.min = l.min; same.minInclusive = l.minInclusive; }
      if (l.max !== undefined) { same.max = l.max; same.maxInclusive = l.maxInclusive; }
      if (!same.sentence.includes(l.sentence)) same.sentence += ` / ${l.sentence}`;
      same.integer = same.integer && l.integer;
      continue;
    }
    // Already covered ("between 8 and 64" plus "no more than 64" in the same sentence).
    if (merged.some((x) => x.field.toLowerCase() === l.field.toLowerCase() && x.unit === l.unit && (l.min === undefined || x.min === l.min) && (l.max === undefined || x.max === l.max))) continue;
    merged.push({ ...l });
    if (merged.length >= max) break;
  }
  return merged;
}

export interface BoundaryValue { value: number; valid: boolean; label: string }

/**
 * Classic boundary values for a limit: just below, at and just above each end,
 * plus a nominal value inside. The step is 1 for whole numbers, else 0.01.
 */
export function boundaryValues(l: Limit): BoundaryValue[] {
  const step = l.integer ? 1 : 0.01;
  const r = (n: number) => Math.round(n * 100) / 100;
  const out: BoundaryValue[] = [];
  const lowOk = (v: number) => l.min === undefined || (l.minInclusive ? v >= l.min : v > l.min);
  const highOk = (v: number) => l.max === undefined || (l.maxInclusive ? v <= l.max : v < l.max);
  const push = (v: number, label: string) => { v = r(v); if (!out.some((o) => o.value === v)) out.push({ value: v, valid: lowOk(v) && highOk(v), label }); };
  if (l.min !== undefined) { push(l.min - step, 'just below the minimum'); push(l.min, 'the minimum'); push(l.min + step, 'just above the minimum'); }
  if (l.min !== undefined && l.max !== undefined && l.max - l.min > 4 * step) push(l.integer ? Math.round((l.min + l.max) / 2) : (l.min + l.max) / 2, 'a typical value inside the range');
  if (l.max !== undefined) { push(l.max - step, 'just below the maximum'); push(l.max, 'the maximum'); push(l.max + step, 'just above the maximum'); }
  // A length or a size cannot be negative, so there is nothing to type below zero.
  const length = !!l.unit && /^(characters|digits?|letters?|words?|lines?|files?|kb|mb|gb)$/i.test(l.unit);
  return out.filter((o) => !(length && o.value < 0)).sort((a, b) => a.value - b.value);
}

export const describeLimit = (l: Limit) => {
  const u = l.unit ? (l.unit.length === 1 && /[$€£₹]/.test(l.unit) ? '' : ` ${l.unit}`) : '';
  const cur = l.unit && /^[$€£₹]$/.test(l.unit) ? l.unit : '';
  const lo = l.min !== undefined ? `${l.minInclusive ? '≥' : '>'} ${cur}${l.min}` : '';
  const hi = l.max !== undefined ? `${l.maxInclusive ? '≤' : '<'} ${cur}${l.max}` : '';
  return `${l.field}: ${[lo, hi].filter(Boolean).join(' and ')}${u}`;
};
