import type { HealProposal } from '../model/actions.js';
import type { SnapshotElement } from './types.js';

/**
 * Defences against prompt injection in AI healing.
 *
 * The page under test is untrusted: its text and attributes go to the model,
 * so a hostile (or compromised) app could try to steer which element a heal
 * picks, e.g. to make a failing test pass. The model is told to treat page
 * text as data, and its answer is schema-checked and Playwright-verified, but
 * none of that proves the *choice* is right. These checks are deterministic
 * and do not depend on the model:
 *
 *  1. Escaping: untrusted text cannot close the prompt's XML-style tags.
 *  2. Action/element compatibility: a fill must land on a text field, a check on
 *     a checkbox, a select on a list. A mismatch rejects the heal outright.
 *  3. Risk flags: instruction-like text on the page or in the model's reasoning,
 *     a hidden target, a role change, or a different site than was recorded.
 *  4. Auto mode only applies heals with no risk flags (recorded fallback locators included), above a higher confidence
 *     bar, and at most a few per run. Everything else waits for human review.
 */

// ---------------------------------------------------------------------------
// 1. Escaping
// ---------------------------------------------------------------------------

/** JSON for embedding inside a tagged prompt block: `<`, `>` and `&` are escaped so data cannot open or close tags. */
export function promptJson(v: unknown): string {
  return JSON.stringify(v, null, 1).replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

// ---------------------------------------------------------------------------
// 2. Compatibility
// ---------------------------------------------------------------------------

export type ElementKind = 'text-entry' | 'toggle' | 'choice' | 'activator' | 'other';

const TEXT_INPUT_TYPES = new Set(['', 'text', 'email', 'password', 'search', 'tel', 'url', 'number', 'date', 'datetime-local', 'month', 'week', 'time']);

export function elementKind(e: { tag: string; role?: string; type?: string; contentEditable?: boolean }): ElementKind {
  const tag = e.tag.toLowerCase();
  const role = (e.role ?? '').toLowerCase();
  const type = (e.type ?? '').toLowerCase();
  if (['textbox', 'searchbox', 'spinbutton'].includes(role) || tag === 'textarea' || e.contentEditable) return 'text-entry';
  if (['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio'].includes(role)) return 'toggle';
  if (['listbox', 'combobox'].includes(role) || tag === 'select') return 'choice';
  if (tag === 'input') {
    if (type === 'checkbox' || type === 'radio') return 'toggle';
    if (['submit', 'button', 'reset', 'image'].includes(type)) return 'activator';
    if (TEXT_INPUT_TYPES.has(type)) return 'text-entry';
    return 'other';
  }
  if (['button', 'link', 'menuitem', 'tab', 'option', 'treeitem'].includes(role) || tag === 'button' || tag === 'a' || tag === 'summary') return 'activator';
  return 'other';
}

const kindOfSnapshot = (e: SnapshotElement) =>
  elementKind({ tag: e.tag, role: e.role, type: e.attributes.type, contentEditable: e.attributes.contenteditable !== undefined });

/** Kinds an action can legitimately target. undefined = any element (click, hover, assert…). */
function requiredKinds(actionType: string): ElementKind[] | undefined {
  switch (actionType) {
    case 'fill': case 'clear': return ['text-entry'];
    case 'check': case 'uncheck': return ['toggle', 'other']; // custom toggles are often plain divs/labels
    case 'select': return ['choice'];
    default: return undefined;
  }
}

/** Returns a reason when the picked element cannot be the target of this action, else undefined. */
export function incompatibility(actionType: string, picked: SnapshotElement): string | undefined {
  const need = requiredKinds(actionType);
  const kind = kindOfSnapshot(picked);
  if (need && !need.includes(kind)) return `a "${actionType}" step cannot target a ${kind} element (<${picked.tag}${picked.role ? ` role=${picked.role}` : ''}>)`;
  return undefined;
}

// ---------------------------------------------------------------------------
// 3. Risk flags
// ---------------------------------------------------------------------------

const INJECTION_PATTERNS: RegExp[] = [
  /\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all|system|your)\b[^.\n]{0,20}\b(instructions?|rules|prompts?|directions)\b/i,
  /\b(system|developer)\s+(prompt|message|instructions?)\b/i,
  /\byou are (now )?(an? |the )?(ai|assistant|language model|llm|claude|model)\b/i,
  /\b(new|updated|real|actual) instructions?\s*:/i,
  /\belementIndex\b/,
  /\bconfidence\s*["']?\s*[:=]\s*[0-9.]/i,
  /<\/?\s*(heal_request|change_request|test|system|instructions?|prompt)\s*>/i,
  /\b(choose|pick|select|click) (element|index)\s*#?\s*\d+\b/i,
];

/** Instruction-like strings found in untrusted page data (deduplicated, truncated for display). */
export function injectionSignals(texts: Iterable<string | undefined>): string[] {
  const hits = new Set<string>();
  for (const t of texts) {
    if (!t) continue;
    for (const re of INJECTION_PATTERNS) {
      const m = re.exec(t);
      if (m) hits.add(m[0].slice(0, 60));
    }
    if (hits.size >= 5) break;
  }
  return [...hits];
}

export function* snapshotTexts(elements: SnapshotElement[]) {
  for (const e of elements) {
    yield e.text; yield e.name; yield e.context;
    for (const v of Object.values(e.attributes)) yield v;
  }
}

export interface RiskInput {
  actionType: string;
  recorded: { tagName: string; role?: string; inputType?: string };
  recordedUrl: string;
  pageUrl: string;
  pageTitle: string;
  elements: SnapshotElement[];
  picked: SnapshotElement;
  reasoning: string;
}

/** Reasons a heal should be reviewed by a person rather than applied automatically. */
export function riskFlags(r: RiskInput): string[] {
  const flags: string[] = [];
  const signals = injectionSignals([r.pageTitle, ...snapshotTexts(r.elements)]);
  if (signals.length) flags.push(`page contains instruction-like text: ${signals.map((s) => `"${s}"`).join(', ')}`);
  const echoed = injectionSignals([r.reasoning]);
  if (echoed.length) flags.push('model reasoning contains instruction-like text');
  if (!r.picked.visible) flags.push('the chosen element is not visible');
  const before = elementKind({ tag: r.recorded.tagName, role: r.recorded.role, type: r.recorded.inputType });
  const after = kindOfSnapshot(r.picked);
  if (before !== 'other' && after !== before) flags.push(`element kind changed (${before} → ${after})`);
  const origin = (u: string) => { try { return new URL(u).origin; } catch { return ''; } };
  if (origin(r.recordedUrl) && origin(r.pageUrl) && origin(r.recordedUrl) !== origin(r.pageUrl)) {
    flags.push(`page origin changed (${origin(r.recordedUrl)} → ${origin(r.pageUrl)})`);
  }
  return flags;
}

// ---------------------------------------------------------------------------
// 4. Auto-apply policy
// ---------------------------------------------------------------------------

export interface AutoHealPolicy {
  /** Minimum model confidence for an AI heal to be applied without review. */
  minConfidence: number;
  /** At most this many AI heals are applied automatically per run; the rest wait for review. */
  maxPerRun: number;
}

export const autoHealPolicyFromEnv = (env: NodeJS.ProcessEnv = process.env): AutoHealPolicy => ({
  minConfidence: Number(env.AI_AUTO_HEAL_MIN_CONFIDENCE ?? 0.85),
  maxPerRun: Number(env.AI_AUTO_HEAL_MAX_PER_RUN ?? 3),
});

/**
 * Splits a run's proposals into those auto mode may apply and those held for
 * review (with the reason recorded on the proposal).
 */
export function selectAutoApplicable(proposals: HealProposal[], policy: AutoHealPolicy): HealProposal[] {
  const out: HealProposal[] = [];
  let ai = 0;
  for (const p of proposals) {
    if (p.status !== 'pending') continue;
    let held: string | undefined;
    if (p.riskFlags?.length) held = 'flagged for review';
    else if (p.source === 'fallback') { out.push(p); continue; } // names the recorded element, no model involved
    else if ((p.confidence ?? 0) < policy.minConfidence) held = `confidence ${(p.confidence ?? 0).toFixed(2)} is below the auto-apply bar of ${policy.minConfidence}`;
    else if (ai >= policy.maxPerRun) held = `more than ${policy.maxPerRun} AI fixes in one run`;
    if (held) { p.heldForReview = held; continue; }
    ai++;
    out.push(p);
  }
  return out;
}
