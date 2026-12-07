/**
 * Raw recorder events → normalized Actions.
 *
 * Shared by every recorder front end: the studio's remote browser
 * (RecorderSession) and the Chrome extension, which bundles this module so a
 * test recorded in the user's own Chrome gets exactly the same steps, merge
 * rules and secret handling as one recorded in the studio.
 *
 * Keep this file free of Node and Playwright imports: it runs in a browser too.
 */
import { newId, type Action, type ElementTarget, type FillAction, type SelectorCandidate, type Assertion } from '../model/actions.js';

/** What src/recorder/injected.js emits for one user interaction. */
export interface RawEvent {
  kind: string;
  seq: number;
  ts: number;
  url: string;
  title?: string;
  target?: Omit<ElementTarget, 'framePath'>;
  destination?: Omit<ElementTarget, 'framePath'>;
  [k: string]: unknown;
}

export interface ConvertContext {
  pageAlias: string;
  /** The event's target, enriched by the caller (frame path, verified selectors). */
  target?: ElementTarget;
  destination?: ElementTarget;
  /** Server-side path for an uploaded file name, when the recorder holds the file. */
  uploadPath?: (fileName: string) => string | undefined;
}

export interface Converted {
  action: Action;
  /** A sensitive value that must go to a vault, never into the action. */
  secret?: { name: string; value: string };
}

/** Environment variable a sensitive field's value is read from at run time, e.g. TEST_PASSWORD. */
export function secretVariableName(t: ElementTarget): string {
  const raw = t.attributes?.name || t.attributes?.id || t.accessibleName || t.attributes?.placeholder || 'secret';
  const base = raw.replace(/([a-z])([A-Z])/g, '$1_$2').replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_|_$/g, '').toUpperCase() || 'SECRET';
  return /PASS|SECRET|TOKEN|OTP|PIN|CVV|CVC|KEY/.test(base) ? `TEST_${base}` : `TEST_SECRET_${base}`;
}

/** Maps one raw event to an action. null = not a step (unknown kind). */
export function rawEventToAction(ev: RawEvent, ctx: ConvertContext): Converted | null {
  const base = { id: newId('step'), timestamp: ev.ts || Date.now(), pageAlias: ctx.pageAlias, metadata: { url: ev.url, title: ev.title } } as const;
  const target = ctx.target;
  switch (ev.kind) {
    case 'click': case 'dblclick': case 'rightClick':
      return { action: { ...base, type: ev.kind, target: target!, modifiers: ev.modifiers as Array<'Alt' | 'Control' | 'Meta' | 'Shift'> | undefined } };
    case 'fill': {
      const fill: FillAction = { ...base, type: 'fill', target: target!, value: String(ev.value ?? '') };
      if (!ev.sensitive) return { action: fill };
      const name = secretVariableName(target!);
      const value = fill.value;
      fill.secretVariable = name;
      fill.value = '';
      return { action: fill, secret: { name, value } };
    }
    case 'press':
      return { action: { ...base, type: 'press', key: String(ev.key), target } };
    case 'select':
      return { action: { ...base, type: 'select', target: target!, values: ev.values as string[], labels: ev.labels as string[] } };
    case 'check': case 'uncheck':
      return { action: { ...base, type: ev.kind, target: target! } };
    case 'setInputFiles': {
      const files = (ev.files as string[]) ?? [];
      const filePaths = ctx.uploadPath ? files.map((f) => ctx.uploadPath!(f)).filter(Boolean) as string[] : undefined;
      return { action: { ...base, type: 'setInputFiles', target: target!, files, ...(filePaths ? { filePaths } : {}) } };
    }
    case 'scroll':
      return { action: { ...base, type: 'scroll', x: Number(ev.x), y: Number(ev.y), target } };
    case 'dragTo':
      return { action: { ...base, type: 'dragTo', target: target!, destination: ctx.destination! } };
    case 'tap':
      return { action: { ...base, type: 'tap', target: target! } };
    case 'swipe': {
      const direction = String(ev.direction);
      if (!['up', 'down', 'left', 'right'].includes(direction)) return null;
      return { action: { ...base, type: 'swipe', target, direction: direction as 'up', distance: Math.max(1, Math.round(Number(ev.distance) || 0)) } };
    }
    default:
      return null;
  }
}

/**
 * Appends an action, applying the merge rules that turn a stream of DOM events
 * into intent-level steps. Mutates `actions`. Returns the step that was added or
 * updated, and whether it is worth a fresh screenshot.
 */
export function mergeAction(actions: Action[], a: Action): { action: Action; shot: boolean } {
  const last = actions[actions.length - 1];
  const same = (x?: ElementTarget, y?: ElementTarget) => !!x && !!y && sameTarget(x, y);

  if (a.type === 'fill' && last) {
    // consecutive keystrokes into the same field => one fill
    if (last.type === 'fill' && same(last.target, a.target) && last.pageAlias === a.pageAlias) {
      last.value = a.value; last.timestamp = a.timestamp; last.secretVariable = a.secretVariable;
      return { action: last, shot: true };
    }
    // a click (or tap) that only focused the field is noise
    if ((last.type === 'click' || last.type === 'tap') && same(last.target, a.target) && !last.signals) actions.pop();
  }
  if (a.type === 'fill' && a.value === '' && !a.secretVariable) {
    (a as unknown as { type: string }).type = 'clear';
    delete (a as Partial<FillAction>).value;
  }
  if (a.type === 'dblclick') {
    // drop the click(s) the browser emitted before 'dblclick'
    for (let i = 0; i < 2; i++) {
      const l = actions[actions.length - 1];
      if (l && l.type === 'click' && same(l.target, a.target) && a.timestamp - l.timestamp < 1000) actions.pop();
    }
  }
  if (a.type === 'scroll' && last?.type === 'scroll' && (a.target ? same(last.target, a.target) : !last.target)) {
    last.x = a.x; last.y = a.y; last.timestamp = a.timestamp;
    return { action: last, shot: false };
  }
  actions.push(a);
  return { action: a, shot: true };
}

export function sameTarget(a: ElementTarget, b: ElementTarget): boolean {
  const sel = (x?: SelectorCandidate): unknown => x && [x.strategy, x.value, x.options ?? null, sel(x.parent) ?? null];
  // Compare by full candidate set (order-insensitive) so a re-ranked copy still matches.
  const k = (t: ElementTarget) => JSON.stringify([t.selectors.map((x) => JSON.stringify(sel(x))).sort(), t.framePath?.map((h) => sel(h.selectors[0]))]);
  return k(a) === k(b);
}

/** What injected.js reports about an element picked for an assertion. */
export interface PickSnapshot { visible?: boolean; text?: string; value?: string; enabled?: boolean; checked?: boolean }

/** The assertion the studio pre-fills for a picked element: its value, else its text, else visibility. */
export function defaultAssertion(s: PickSnapshot = {}): Assertion {
  if (s.value !== undefined && s.value !== '') return { kind: 'value', expected: s.value };
  if (s.text) return { kind: 'containsText', expected: s.text.slice(0, 80) };
  return { kind: 'visible' };
}
