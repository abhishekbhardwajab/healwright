import { newId, type Action, type ActionType, type ElementTarget, type SelectorCandidate } from './actions.js';
import { checkRules } from '../exceptions/validate.js';
import { ExceptionRuleError } from '../exceptions/types.js';

/**
 * Shape checks for test steps that arrive from outside (the API, imported
 * files, the editor, AI edits). Everything downstream (replay, lint, export,
 * insights, the studio UI) reads steps without checking each field, so a step
 * like null, {"type":"click"} without an element, or a target whose selectors
 * are not a list used to save fine and then crash every page and run that
 * read the test, for everyone in the workspace.
 *
 * normalizeActions() repairs what is safe to repair (missing ids, page alias,
 * timestamp, metadata) and refuses the rest with a message that names the
 * step, so the person sending it can fix it.
 */
export class TestInputError extends Error {
  readonly status = 400;
}

export const ACTION_TYPES = [
  'navigate', 'goBack', 'goForward', 'reload', 'click', 'dblclick', 'rightClick', 'hover', 'fill', 'clear', 'press',
  'select', 'check', 'uncheck', 'setInputFiles', 'scroll', 'dragTo', 'tap', 'swipe', 'wait', 'assert', 'switchTab',
  'closeTab', 'useFlow', 'api', 'mcp', 'snapshot',
] as const satisfies readonly ActionType[];
// Compile-time check that the list names every step type.
type Missing = Exclude<ActionType, typeof ACTION_TYPES[number]>;
const _allTypes: Missing extends never ? true : Missing = true;
void _allTypes;

/** Steps that act on an element and cannot run without one. */
const NEEDS_TARGET = new Set<string>(['click', 'dblclick', 'rightClick', 'hover', 'fill', 'clear', 'select', 'check', 'uncheck', 'setInputFiles', 'dragTo', 'tap']);

export const MAX_STEPS = 5000;
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const optStr = (o: Record<string, unknown>, k: string, max = 10_000) => {
  if (o[k] === undefined || o[k] === null) { delete o[k]; return; }
  if (typeof o[k] === 'number' || typeof o[k] === 'boolean') o[k] = String(o[k]);
  if (typeof o[k] !== 'string') { delete o[k]; return; }
  if ((o[k] as string).length > max) o[k] = (o[k] as string).slice(0, max);
};
const optNum = (o: Record<string, unknown>, k: string, min: number, max: number) => {
  if (o[k] === undefined || o[k] === null) { delete o[k]; return; }
  const n = Number(o[k]);
  if (!Number.isFinite(n)) { delete o[k]; return; }
  o[k] = Math.min(max, Math.max(min, n));
};
const optBool = (o: Record<string, unknown>, k: string) => { if (o[k] === undefined || o[k] === null) delete o[k]; else o[k] = o[k] === true; };
const strRecord = (v: unknown): Record<string, string> | undefined => {
  if (!isObj(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(v)) if (x !== undefined && x !== null && typeof x !== 'object') out[k] = String(x);
  return out;
};

function candidate(v: unknown, depth = 0): SelectorCandidate | undefined {
  if (!isObj(v) || typeof v.strategy !== 'string' || (typeof v.value !== 'string' && typeof v.value !== 'number')) return undefined;
  const c = { ...v } as Record<string, unknown>;
  c.value = String(v.value);
  c.score = Number.isFinite(Number(v.score)) ? Number(v.score) : 0;
  if (c.options !== undefined && !isObj(c.options)) delete c.options;
  if (c.parent !== undefined) { const p = depth < 5 ? candidate(c.parent, depth + 1) : undefined; if (p) c.parent = p; else delete c.parent; }
  optNum(c, 'matchCount', 0, 1e6);
  return c as unknown as SelectorCandidate;
}

/** A clean element target, or undefined when it has no usable selector. */
export function normalizeTarget(v: unknown): ElementTarget | undefined {
  if (!isObj(v) || !Array.isArray(v.selectors)) return undefined;
  const t = { ...v } as Record<string, unknown>;
  const selectors = (v.selectors as unknown[]).map((s) => candidate(s)).filter((s): s is SelectorCandidate => !!s);
  if (!selectors.length) return undefined;
  t.selectors = selectors;
  t.tagName = typeof v.tagName === 'string' ? v.tagName : '';
  for (const k of ['role', 'accessibleName', 'text', 'inputType']) optStr(t, k);
  if (t.attributes !== undefined) { const a = strRecord(t.attributes); if (a) t.attributes = a; else delete t.attributes; }
  if (t.framePath !== undefined && !(Array.isArray(t.framePath) && t.framePath.every(isObj))) delete t.framePath;
  optBool(t, 'inShadowDom');
  if (t.boundingBox !== undefined && !isObj(t.boundingBox)) delete t.boundingBox;
  return t as unknown as ElementTarget;
}

/** Cleans one step; throws TestInputError for a step that cannot be repaired. */
export function normalizeAction(raw: unknown, where: string, depth = 0): Action {
  if (!isObj(raw)) throw new TestInputError(`${where} is not a step object`);
  const a = structuredClone(raw) as Record<string, unknown>;
  if (typeof a.type !== 'string' || !(ACTION_TYPES as readonly string[]).includes(a.type)) throw new TestInputError(`${where} has an unknown type "${String(a.type).slice(0, 40)}"`);
  const type = a.type;
  if (typeof a.id !== 'string' || !a.id || a.id.length > 100) a.id = newId('step');
  if (typeof a.pageAlias !== 'string' || !/^[\w-]{1,40}$/.test(a.pageAlias)) a.pageAlias = 'page';
  if (typeof a.timestamp !== 'number' || !Number.isFinite(a.timestamp)) a.timestamp = Date.now();
  const meta = isObj(a.metadata) ? a.metadata : {};
  a.metadata = { ...meta, url: typeof meta.url === 'string' ? meta.url : '' };
  optStr(a.metadata as Record<string, unknown>, 'title', 1000);
  optStr(a.metadata as Record<string, unknown>, 'screenshot', 500);
  optStr(a, 'name', 500);
  for (const k of ['disabled', 'optional', 'always']) optBool(a, k);
  optNum(a, 'timeoutMs', 0, 600_000);
  if (a.signals !== undefined && !isObj(a.signals)) delete a.signals;
  if (a.onError === null || (Array.isArray(a.onError) && !a.onError.length)) delete a.onError;
  if (a.onError !== undefined) {
    try { a.onError = checkRules(a.onError, `${where}: on-error rules`); } catch (e) { if (e instanceof ExceptionRuleError) throw new TestInputError(e.message); throw e; }
  }
  // A flow's own rules, embedded by an export (used when the flow itself is not available).
  if (a.flowExceptions !== undefined) {
    try { a.flowExceptions = checkRules(a.flowExceptions, `${where}: shared-steps rules`); } catch (e) { if (e instanceof ExceptionRuleError) throw new TestInputError(e.message); throw e; }
    if (!(a.flowExceptions as unknown[]).length || type !== 'useFlow') delete a.flowExceptions;
  }

  if (a.target === null) delete a.target;
  if (a.target !== undefined) {
    const t = normalizeTarget(a.target);
    if (!t) throw new TestInputError(`${where} (${type}) has an element without a usable selector`);
    a.target = t;
  }
  if (NEEDS_TARGET.has(type) && !a.target) throw new TestInputError(`${where} (${type}) needs an element (target with selectors)`);

  switch (type) {
    case 'navigate':
      if (typeof a.url !== 'string' || !a.url.trim()) throw new TestInputError(`${where} (navigate) needs a url`);
      break;
    case 'fill':
      if (a.value === undefined || a.value === null) a.value = '';
      if (typeof a.value !== 'string') a.value = String(a.value);
      optStr(a, 'secretVariable', 64);
      break;
    case 'press':
      if (typeof a.key !== 'string' || !a.key) throw new TestInputError(`${where} (press) needs a key, e.g. "Enter"`);
      break;
    case 'select':
      if (!Array.isArray(a.values)) a.values = a.values === undefined || a.values === null ? [] : [a.values];
      a.values = (a.values as unknown[]).filter((v) => v !== null && v !== undefined && typeof v !== 'object').map(String);
      if (a.labels !== undefined) { if (Array.isArray(a.labels)) a.labels = a.labels.filter((v) => typeof v === 'string'); else delete a.labels; }
      break;
    case 'setInputFiles':
      a.files = Array.isArray(a.files) ? a.files.filter((f) => typeof f === 'string') : [];
      if (a.filePaths !== undefined) { if (Array.isArray(a.filePaths)) a.filePaths = a.filePaths.filter((f) => typeof f === 'string'); else delete a.filePaths; }
      break;
    case 'scroll':
      a.x = Number.isFinite(Number(a.x)) ? Number(a.x) : 0;
      a.y = Number.isFinite(Number(a.y)) ? Number(a.y) : 0;
      break;
    case 'dragTo': {
      const d = normalizeTarget(a.destination);
      if (!d) throw new TestInputError(`${where} (dragTo) needs a destination element`);
      a.destination = d;
      break;
    }
    case 'swipe':
      if (!['up', 'down', 'left', 'right'].includes(a.direction as string)) throw new TestInputError(`${where} (swipe) needs a direction: up, down, left or right`);
      a.distance = Number.isFinite(Number(a.distance)) ? Number(a.distance) : 0.5;
      optNum(a, 'durationMs', 0, 60_000);
      break;
    case 'wait':
      if (!['timeout', 'loadState', 'elementVisible', 'elementHidden', 'url'].includes(a.wait as string)) throw new TestInputError(`${where} (wait) needs a kind: timeout, loadState, elementVisible, elementHidden or url`);
      optNum(a, 'ms', 0, 600_000);
      optStr(a, 'urlPattern', 2000);
      if ((a.wait === 'elementVisible' || a.wait === 'elementHidden') && !a.target) throw new TestInputError(`${where} (wait for an element) needs an element`);
      break;
    case 'assert': {
      const as = a.assertion;
      if (!isObj(as) || typeof as.kind !== 'string') throw new TestInputError(`${where} (assert) needs an assertion with a kind`);
      const c = { ...as };
      optStr(c, 'expected');
      optStr(c, 'attribute', 200);
      optBool(c, 'regex');
      optBool(c, 'negate');
      a.assertion = c;
      break;
    }
    case 'useFlow':
      if (typeof a.flowId !== 'string' || !a.flowId) throw new TestInputError(`${where} (useFlow) needs a flowId`);
      if (typeof a.flowName !== 'string') a.flowName = String(a.flowName ?? 'Shared steps');
      if (a.params !== undefined) { const p = strRecord(a.params); if (p) a.params = p; else delete a.params; }
      if (a.steps !== undefined) {
        if (!Array.isArray(a.steps) || depth > 3) delete a.steps;
        else a.steps = a.steps.map((s, i) => normalizeAction(s, `${where}, inner step ${i + 1}`, depth + 1));
      }
      break;
    case 'api': {
      const r = a.request;
      if (!isObj(r) || typeof r.url !== 'string' || !r.url) throw new TestInputError(`${where} (api) needs a request with a url`);
      const req = { ...r };
      req.method = typeof req.method === 'string' ? req.method.toUpperCase() : 'GET';
      if (req.headers !== undefined) { const h = strRecord(req.headers); if (h) req.headers = h; else delete req.headers; }
      optStr(req, 'body', 1_000_000);
      a.request = req;
      a.asserts = Array.isArray(a.asserts) ? a.asserts.filter((x) => isObj(x) && typeof x.kind === 'string' && typeof x.op === 'string').map((x) => { const c = { ...x }; optStr(c, 'path', 500); optStr(c, 'expected'); return c; }) : [];
      if (a.extract !== undefined) { if (Array.isArray(a.extract)) a.extract = a.extract.filter((x) => isObj(x) && typeof x.variable === 'string' && typeof x.from === 'string'); else delete a.extract; }
      break;
    }
    case 'mcp': {
      if (typeof a.server !== 'string' || !/^[a-z][a-z0-9_-]{0,39}$/.test(a.server)) throw new TestInputError(`${where} (mcp) needs the server's key (lower case, like "orders")`);
      if (typeof a.tool !== 'string' || !a.tool || a.tool.length > 128) throw new TestInputError(`${where} (mcp) needs a tool name`);
      if (a.arguments !== undefined && a.arguments !== null && typeof a.arguments === 'object') a.arguments = JSON.stringify(a.arguments);
      optStr(a, 'arguments', 200_000);
      a.asserts = Array.isArray(a.asserts) ? a.asserts.filter((x) => isObj(x) && typeof x.kind === 'string' && typeof x.op === 'string').map((x) => { const c = { ...x }; optStr(c, 'path', 500); optStr(c, 'expected'); return c; }) : [];
      if (a.extract !== undefined) { if (Array.isArray(a.extract)) a.extract = a.extract.filter((x) => isObj(x) && typeof x.variable === 'string' && typeof x.from === 'string'); else delete a.extract; }
      optBool(a, 'expectError');
      break;
    }
    case 'snapshot':
      if (a.masks !== undefined) { if (Array.isArray(a.masks)) a.masks = a.masks.map(normalizeTarget).filter(Boolean); else delete a.masks; }
      optNum(a, 'maxDiffRatio', 0, 1);
      optNum(a, 'colorThreshold', 0, 1);
      optBool(a, 'fullPage');
      break;
  }
  return a as unknown as Action;
}

/** Cleans a step list (ids made unique); throws TestInputError naming the first bad step. */
export function normalizeActions(input: unknown, label = 'actions'): Action[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new TestInputError(`${label} must be a list of steps`);
  if (input.length > MAX_STEPS) throw new TestInputError(`A test can hold at most ${MAX_STEPS} steps`);
  const seen = new Set<string>();
  return input.map((raw, i) => {
    const a = normalizeAction(raw, `Step ${i + 1}`);
    if (seen.has(a.id)) a.id = newId('step');
    seen.add(a.id);
    return a;
  });
}

/** Test variables: names to text (numbers and booleans become text; objects are refused). */
export function normalizeVariables(v: unknown): Record<string, string> {
  if (v === undefined || v === null) return {};
  if (!isObj(v)) throw new TestInputError('variables must be an object of name: value');
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(v)) {
    if (x !== null && typeof x === 'object') throw new TestInputError(`variable "${k.slice(0, 40)}" must be text`);
    out[k] = x === undefined || x === null ? '' : String(x);
  }
  return out;
}

/** A test name: text, trimmed to 200 characters. */
export function normalizeName(v: unknown, fallback: string): string {
  if (v === undefined || v === null) return fallback;
  if (typeof v !== 'string' && typeof v !== 'number') throw new TestInputError('name must be text');
  return String(v).slice(0, 200) || fallback;
}

/**
 * Repairs a test saved before these checks existed, without losing work: steps
 * that are not objects are dropped, steps that cannot run are kept but turned
 * off (with a note in the name) so the editor can fix them. Returns how many
 * steps changed. Used when the store loads.
 */
export function repairStoredTest(t: Record<string, unknown>): number {
  let changed = 0;
  if (typeof t.name !== 'string') { t.name = String(t.name ?? 'Untitled test'); changed++; }
  if (!t.variables || typeof t.variables !== 'object' || Array.isArray(t.variables)) { t.variables = {}; changed++; }
  if (!Array.isArray(t.actions)) { t.actions = []; changed++; return changed; }
  const out: Action[] = [];
  (t.actions as unknown[]).forEach((raw, i) => {
    if (!isObj(raw)) { changed++; return; }
    try {
      const a = normalizeAction(raw, `Step ${i + 1}`);
      if (JSON.stringify(a) !== JSON.stringify(raw)) changed++;
      out.push(a);
    } catch (e) {
      changed++;
      const keep = structuredClone(raw) as Record<string, unknown>;
      if (typeof keep.type !== 'string' || !(ACTION_TYPES as readonly string[]).includes(keep.type)) return; // nothing that could ever run
      keep.id = typeof keep.id === 'string' && keep.id ? keep.id : newId('step');
      keep.pageAlias = typeof keep.pageAlias === 'string' ? keep.pageAlias : 'page';
      keep.timestamp = typeof keep.timestamp === 'number' ? keep.timestamp : Date.now();
      keep.metadata = isObj(keep.metadata) && typeof keep.metadata.url === 'string' ? keep.metadata : { url: '' };
      if (keep.target !== undefined && !normalizeTarget(keep.target)) delete keep.target;
      keep.disabled = true;
      keep.name = `Needs fixing: ${(e as Error).message}`.slice(0, 500);
      out.push(keep as unknown as Action);
    }
  });
  t.actions = out;
  return changed;
}
