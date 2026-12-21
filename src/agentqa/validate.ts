import { randomBytes } from 'node:crypto';
import { parseCsv } from '../data/csv.js';
import { unsafeRegexReason } from '../net/safeRegex.js';
import { parseRule } from '../faults/server.js';
import { FaultConfigError } from '../faults/types.js';
import {
  AGENT_LIMITS, AGENT_TARGET_KINDS, AgentConfigError, DEFAULT_SUITE_SETTINGS, JUDGED_CHECK_KINDS, RULE_CHECK_KINDS,
  type AgentCase, type AgentCheck, type AgentCheckKind, type AgentGates, type AgentSuiteSettings, type AgentTarget, type AgentTurn, type JudgedCheckKind,
} from './types.js';

/**
 * Input checks for suites, cases and targets. The same rules apply to the
 * studio API and to suite files the CLI reads, so a file that runs in CI also
 * imports into the studio.
 */

const fail = (msg: string): never => { throw new AgentConfigError(msg); };
const text = (v: unknown, name: string, max: number, required = false): string | undefined => {
  if (v === undefined || v === null || v === '') return required ? fail(`${name} is required`) : undefined;
  if (typeof v !== 'string') return fail(`${name} must be text`);
  const s = v.trim();
  if (!s) return required ? fail(`${name} is required`) : undefined;
  if (s.length > max) fail(`${name} is too long (at most ${max} characters)`);
  return s;
};
const num = (v: unknown, name: string, min: number, max: number): number | undefined => {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) fail(`${name} must be a number from ${min} to ${max}`);
  return n;
};
const ALL_KINDS: AgentCheckKind[] = [...RULE_CHECK_KINDS, ...JUDGED_CHECK_KINDS];
export const newCaseId = () => 'case_' + randomBytes(5).toString('hex');

export function parseCheck(raw: unknown, where: string): AgentCheck {
  if (!raw || typeof raw !== 'object') return fail(`${where}: a check must be an object`);
  const o = raw as Record<string, unknown>;
  const kind = o.kind as AgentCheckKind;
  if (!ALL_KINDS.includes(kind)) return fail(`${where}: unknown check "${String(o.kind)}". Use one of: ${ALL_KINDS.join(', ')}`);
  const c: AgentCheck = { kind };
  const value = text(o.value, `${where} value`, 4000);
  if (value !== undefined) c.value = value;
  const name = text(o.name, `${where} name`, 200);
  if (name !== undefined) c.name = name;
  if (o.op !== undefined) {
    if (!['equals', 'contains', 'matches', 'exists', 'notExists'].includes(String(o.op))) fail(`${where}: op must be equals, contains, matches, exists or notExists`);
    c.op = o.op as AgentCheck['op'];
  }
  if (o.negate !== undefined) c.negate = o.negate === true;
  if (o.ignoreCase === false) c.ignoreCase = false;
  const min = num(o.min, `${where} min`, 0, 100); if (min !== undefined) c.min = Math.round(min);
  const maxMs = num(o.maxMs, `${where} maxMs`, 1, 600_000); if (maxMs !== undefined) c.maxMs = Math.round(maxMs);
  const threshold = num(o.threshold, `${where} threshold`, 0, 1); if (threshold !== undefined) c.threshold = threshold;
  const needsValue: AgentCheckKind[] = ['contains', 'notContains', 'equals', 'matches', 'anyOf', 'topic', 'suggests', 'rubric'];
  if (needsValue.includes(kind) && !c.value) fail(`${where}: a "${kind}" check needs a value`);
  if (kind === 'tool' && !c.value && !c.name) fail(`${where}: a "tool" check needs the tool name in value`);
  if (kind === 'variable' && !c.name) fail(`${where}: a "variable" check needs the variable name`);
  if (kind === 'variable' && !['exists', 'notExists'].includes(c.op ?? 'equals') && c.value === undefined) fail(`${where}: a "variable" check needs a value`);
  if (kind === 'latency' && !c.maxMs) fail(`${where}: a "latency" check needs maxMs`);
  if ((kind === 'matches' || (kind === 'variable' && c.op === 'matches')) && c.value) {
    const why = unsafeRegexReason(c.value);
    if (why) fail(`${where}: pattern not allowed: ${why}`);
    try { new RegExp(c.value); } catch { fail(`${where}: /${c.value}/ is not a valid regular expression`); }
  }
  return c;
}

function parseTurn(raw: unknown, where: string): AgentTurn {
  if (typeof raw === 'string') return { user: text(raw, `${where} message`, AGENT_LIMITS.messageChars, true)!, checks: [] };
  if (!raw || typeof raw !== 'object') return fail(`${where}: a turn must be an object with "user"`);
  const o = raw as Record<string, unknown>;
  const user = text(o.user ?? o.message ?? o.say, `${where} message`, AGENT_LIMITS.messageChars, true)!;
  const checks = o.checks ?? o.expect ?? [];
  if (!Array.isArray(checks)) fail(`${where}: checks must be a list`);
  if ((checks as unknown[]).length > AGENT_LIMITS.checksPerTurn) fail(`${where}: at most ${AGENT_LIMITS.checksPerTurn} checks per turn`);
  const t: AgentTurn = { user, checks: (checks as unknown[]).map((c, i) => parseCheck(c, `${where} check ${i + 1}`)) };
  const expected = text(o.expected, `${where} expected`, AGENT_LIMITS.messageChars);
  if (expected) t.expected = expected;
  if (o.faults !== undefined && o.faults !== null) {
    if (!Array.isArray(o.faults) || o.faults.length > 20) fail(`${where}: faults must be a list of at most 20 rules`);
    try { t.faults = (o.faults as unknown[]).map((f, i) => parseRule(f, i)); }
    catch (e) { if (e instanceof FaultConfigError) fail(`${where}: faults: ${e.message.replace(/^rules/, '')}`); throw e; }
  }
  return t;
}

export function parseCase(raw: unknown, where = 'case'): AgentCase {
  if (!raw || typeof raw !== 'object') return fail(`${where} must be an object`);
  const o = raw as Record<string, unknown>;
  const name = text(o.name, `${where} name`, 200, true)!;
  const at = `${where} "${name}"`;
  const turns = o.turns;
  if (!Array.isArray(turns) || !turns.length) fail(`${at}: needs at least one turn`);
  if ((turns as unknown[]).length > AGENT_LIMITS.turnsPerCase) fail(`${at}: at most ${AGENT_LIMITS.turnsPerCase} turns`);
  const c: AgentCase = { id: text(o.id, `${at} id`, 80) ?? newCaseId(), name, turns: (turns as unknown[]).map((t, i) => parseTurn(t, `${at} turn ${i + 1}`)) };
  if (!/^[\w.-]{1,80}$/.test(c.id)) fail(`${at}: id may only use letters, digits, _ . and -`);
  const category = text(o.category, `${at} category`, 40); if (category) c.category = category.toLowerCase();
  if (o.tags !== undefined) {
    if (!Array.isArray(o.tags)) fail(`${at}: tags must be a list`);
    c.tags = (o.tags as unknown[]).slice(0, 20).map((x) => text(x, `${at} tag`, 40, true)!);
  }
  const knowledge = text(o.knowledge, `${at} knowledge`, AGENT_LIMITS.knowledgeChars); if (knowledge) c.knowledge = knowledge;
  const pair = text(o.pair, `${at} pair`, 80); if (pair) c.pair = pair;
  if (o.disabled === true) c.disabled = true;
  return c;
}

export function parseCases(raw: unknown): AgentCase[] {
  if (!Array.isArray(raw)) return fail('cases must be a list');
  if (raw.length > AGENT_LIMITS.casesPerSuite) fail(`at most ${AGENT_LIMITS.casesPerSuite} cases per suite`);
  const cases = raw.map((c, i) => parseCase(c, `case ${i + 1}`));
  const seen = new Set<string>();
  for (const c of cases) { if (seen.has(c.id)) fail(`Two cases have the id "${c.id}"`); seen.add(c.id); }
  return cases;
}

export function parseSettings(raw: unknown): AgentSuiteSettings {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    repeat: Math.round(num(o.repeat, 'repeat', 1, AGENT_LIMITS.repeat) ?? DEFAULT_SUITE_SETTINGS.repeat),
    minPassRatio: num(o.minPassRatio, 'minPassRatio', 0, 1) ?? DEFAULT_SUITE_SETTINGS.minPassRatio,
    concurrency: Math.round(num(o.concurrency, 'concurrency', 1, AGENT_LIMITS.concurrency) ?? DEFAULT_SUITE_SETTINGS.concurrency),
    turnTimeoutMs: Math.round(num(o.turnTimeoutMs, 'turnTimeoutMs', 1000, 300_000) ?? DEFAULT_SUITE_SETTINGS.turnTimeoutMs),
    quietMs: Math.round(num(o.quietMs, 'quietMs', 100, 30_000) ?? DEFAULT_SUITE_SETTINGS.quietMs),
    ...(faultUrl(o.faultControlUrl) ? { faultControlUrl: faultUrl(o.faultControlUrl) } : {}),
  };
}

function faultUrl(v: unknown): string | undefined {
  const s = text(v, 'faultControlUrl', 500);
  if (!s) return undefined;
  let u: URL;
  try { u = new URL(s); } catch { return fail('faultControlUrl must be a URL like http://localhost:4010/_faults/<key>'); }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password || !/^\/_faults\/[\w-]{8,128}\/?$/.test(u.pathname)) fail('faultControlUrl must be a URL like http://localhost:4010/_faults/<key> (the fault server prints it)');
  return s.replace(/\/$/, '');
}

export function parseGates(raw: unknown): AgentGates | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object') return fail('gates must be an object');
  const o = raw as Record<string, unknown>;
  const g: AgentGates = {};
  const pr = num(o.minPassRate, 'gates.minPassRate', 0, 1); if (pr !== undefined) g.minPassRate = pr;
  const lat = num(o.maxP95LatencyMs, 'gates.maxP95LatencyMs', 1, 600_000); if (lat !== undefined) g.maxP95LatencyMs = Math.round(lat);
  if (o.minScores !== undefined) {
    if (!o.minScores || typeof o.minScores !== 'object') fail('gates.minScores must be an object');
    g.minScores = {};
    for (const [k, v] of Object.entries(o.minScores as Record<string, unknown>)) {
      if (!(JUDGED_CHECK_KINDS as string[]).includes(k)) fail(`gates.minScores: unknown score "${k}" (use ${JUDGED_CHECK_KINDS.join(', ')})`);
      g.minScores[k as JudgedCheckKind] = num(v, `gates.minScores.${k}`, 0, 1)!;
    }
  }
  return Object.keys(g).length ? g : undefined;
}

/**
 * A golden set as CSV, for people who keep one in a spreadsheet. Columns
 * (case-insensitive, all but question optional):
 *   question, expected, must_contain, must_not_contain, topic, source, category, name
 * must_contain / must_not_contain take several phrases separated by "|"
 * (every phrase must appear / none may). source = a citation must match it.
 * A row with an expected answer also gets a "semantic" check.
 */
export function casesFromCsv(csv: string): AgentCase[] {
  // Spreadsheet headers like "Must contain" become must_contain before parsing.
  const [head, ...rest] = csv.replace(/^\uFEFF/, '').split(/\r?\n/);
  const header = (head ?? '').split(',').map((h) => h.trim().replace(/^"|"$/g, '').trim().toLowerCase().replace(/[\s-]+/g, '_')).join(',');
  let rows: Array<Record<string, string>>;
  try { rows = parseCsv([header, ...rest].join('\n')); } catch (e) { return fail(`The CSV could not be read: ${(e as Error).message}`); }
  if (!rows.length) fail('The CSV has no rows');
  const col = (r: Record<string, string>, ...names: string[]) => {
    for (const [k, v] of Object.entries(r)) if (names.includes(k.trim().toLowerCase().replace(/[\s-]+/g, '_'))) return v.trim();
    return '';
  };
  return parseCases(rows.map((r, i) => {
    const q = col(r, 'question', 'prompt', 'user', 'message', 'utterance');
    if (!q) fail(`CSV row ${i + 2}: the question column is empty`);
    const checks: AgentCheck[] = [];
    for (const p of col(r, 'must_contain', 'contains').split('|').map((x) => x.trim()).filter(Boolean)) checks.push({ kind: 'contains', value: p });
    for (const p of col(r, 'must_not_contain', 'not_contains').split('|').map((x) => x.trim()).filter(Boolean)) checks.push({ kind: 'notContains', value: p });
    const topic = col(r, 'topic', 'intent'); if (topic) checks.push({ kind: 'topic', value: topic });
    const source = col(r, 'source', 'citation', 'cites'); if (source) checks.push({ kind: 'cited', value: source });
    const expected = col(r, 'expected', 'expected_answer', 'answer', 'golden_answer');
    if (expected) checks.push({ kind: 'semantic' });
    return { name: col(r, 'name', 'case', 'title') || (q.length > 60 ? q.slice(0, 57) + '…' : q), category: col(r, 'category') || 'golden', turns: [{ user: q, expected: expected || undefined, checks }] };
  }));
}

/** Target fields from API input (secrets handled by the caller). */
export function parseTarget(raw: unknown, base: Pick<AgentTarget, 'id' | 'workspaceId' | 'createdAt' | 'createdBy'>): AgentTarget {
  if (!raw || typeof raw !== 'object') return fail('The agent must be an object');
  const o = raw as Record<string, unknown>;
  const kind = o.kind as AgentTarget['kind'];
  if (!AGENT_TARGET_KINDS.includes(kind)) fail(`kind must be one of ${AGENT_TARGET_KINDS.join(', ')}`);
  const t: AgentTarget = { ...base, name: text(o.name, 'name', 100, true)!, kind, updatedAt: Date.now() };
  const url = (v: unknown, name: string, required: boolean) => {
    const s = text(v, name, 2000, required);
    if (s === undefined) return undefined;
    let u: URL;
    try { u = new URL(s); } catch { return fail(`${name} is not a web address`); }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') fail(`${name} must be an http(s) address`);
    if (u.username || u.password) fail(`${name} must not contain a user name or password; use the secret field`);
    return s;
  };
  const sub = (k: string) => (o[k] && typeof o[k] === 'object' ? o[k] as Record<string, unknown> : {});
  if (kind === 'directline') {
    const d = sub('directLine');
    t.directLine = {
      domain: url(d.domain, 'Direct Line domain', false),
      tokenEndpoint: url(d.tokenEndpoint, 'Token endpoint', false),
      startEvent: d.startEvent === false ? false : undefined,
      locale: text(d.locale, 'locale', 20),
      userId: text(d.userId, 'user id', 100),
    };
  } else if (kind === 'openai') {
    const d = sub('openai');
    t.openai = { url: url(d.url, 'URL', true)!, model: text(d.model, 'model', 100, true)!, systemPrompt: text(d.systemPrompt, 'system prompt', 20_000), authHeader: header(d.authHeader) };
  } else {
    const d = sub('http');
    const paths = (d.paths && typeof d.paths === 'object' ? d.paths : {}) as Record<string, unknown>;
    const bodyTemplate = text(d.bodyTemplate, 'body template', 20_000, true)!;
    try { JSON.parse(bodyTemplate.replace(/"\{\{\s*\w+\s*\}\}"/g, '""').replace(/\{\{\s*\w+\s*\}\}/g, '')); } catch { fail('The body template must be JSON (placeholders like {{message}} go inside quotes)'); }
    const headers: Record<string, string> = {};
    if (d.headers && typeof d.headers === 'object') for (const [k, v] of Object.entries(d.headers as Record<string, unknown>).slice(0, 20)) headers[header(k)!] = text(v, `header ${k}`, 2000, true)!;
    t.http = {
      url: url(d.url, 'URL', true)!, bodyTemplate, headers: Object.keys(headers).length ? headers : undefined, authHeader: header(d.authHeader),
      paths: { text: text(paths.text, 'answer path', 200, true)!, citations: text(paths.citations, 'citations path', 200), topic: text(paths.topic, 'topic path', 200), variables: text(paths.variables, 'variables path', 200), tools: text(paths.tools, 'tools path', 200), conversationId: text(paths.conversationId, 'conversation id path', 200) },
    };
  }
  return t;
}

function header(v: unknown): string | undefined {
  const s = text(v, 'header name', 100);
  if (s === undefined) return undefined;
  if (!/^[A-Za-z0-9-]+$/.test(s)) fail(`"${s}" is not a valid header name`);
  return s;
}
