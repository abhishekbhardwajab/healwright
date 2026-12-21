import type { AgentReply, Citation, ToolCall } from './types.js';

/**
 * Reads Bot Framework activities (what Direct Line returns, and what Copilot
 * Studio keeps in its conversation transcripts) into one AgentReply.
 *
 * Copilot Studio reports what happened inside the agent as `trace` and
 * `event` activities when diagnostics are on (the test pane, or an agent that
 * sends them on the channel). Their shapes have changed across versions and
 * field names vary in case, so everything here is read defensively: a field
 * that is missing just leaves that part of the reply empty.
 */

export interface Activity {
  type?: string;
  id?: string;
  timestamp?: string;
  from?: { id?: string; name?: string; role?: string };
  text?: string;
  name?: string;
  valueType?: string;
  value?: unknown;
  replyToId?: string;
  attachments?: Array<{ contentType?: string; content?: unknown; name?: string }>;
  suggestedActions?: { actions?: Array<{ title?: string; value?: unknown }> };
  entities?: Array<Record<string, unknown>>;
  channelData?: Record<string, unknown>;
}

const MAX_TEXT = 20_000;
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

/** A field by any of its spellings (TopicName, topicName, topic_name), case-insensitive. */
export function pick(o: unknown, ...names: string[]): unknown {
  if (!o || typeof o !== 'object') return undefined;
  const rec = o as Record<string, unknown>;
  for (const n of names) if (n in rec) return rec[n];
  const lower = new Map(Object.keys(rec).map((k) => [k.toLowerCase().replace(/_/g, ''), k]));
  for (const n of names) {
    const k = lower.get(n.toLowerCase().replace(/_/g, ''));
    if (k) return rec[k];
  }
  return undefined;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' || typeof v === 'boolean' ? String(v) : undefined);
const asText = (v: unknown): string => (v === undefined || v === null ? '' : typeof v === 'string' ? v : JSON.stringify(v));
/** Copilot Studio sends string variable values JSON-quoted ("\"Annual\""): shown and compared without the quotes. */
const varText = (v: unknown): string => {
  const s = asText(v);
  if (/^".*"$/s.test(s)) { try { const p = JSON.parse(s); if (typeof p === 'string') return p; } catch { /* keep as is */ } }
  return s;
};

/** "cr6b2_hrAgent.topic.LeaveBalance" -> "LeaveBalance"; plain names are kept. */
export function shortTopic(id: string): string {
  const m = /\.topic\.([^.]+)$/i.exec(id) ?? /\.(?:action|tool|mcp)\.([^.]+)$/i.exec(id);
  return m ? m[1] : id;
}

/** Text from an Adaptive Card (every TextBlock / FactSet / RichTextBlock), a Hero card or a plain attachment. */
export function cardText(content: unknown, depth = 0): string[] {
  if (!content || typeof content !== 'object' || depth > 12) return [];
  const out: string[] = [];
  const o = content as Record<string, unknown>;
  for (const k of ['title', 'subtitle', 'text']) if (typeof o[k] === 'string') out.push(o[k] as string);
  if (Array.isArray(o.facts)) for (const f of o.facts) { const t = str(pick(f, 'title')), v = str(pick(f, 'value')); if (t || v) out.push(`${t ?? ''}: ${v ?? ''}`); }
  for (const k of ['body', 'items', 'columns', 'inlines', 'actions', 'buttons', 'card']) {
    const v = o[k];
    if (Array.isArray(v)) for (const x of v) out.push(...cardText(x, depth + 1));
    else if (v && typeof v === 'object') out.push(...cardText(v, depth + 1));
  }
  return out;
}

/**
 * Citations in an answer. Copilot Studio (and Azure AI agents over Direct
 * Line) send them as a schema.org Message entity with a `citation` list of
 * Claims; older answers carry markdown reference lines instead:
 *   [1]: https://contoso.sharepoint.com/hr/leave.pdf "Leave policy"
 *   [1]: cite:1 "Leave policy.pdf"
 */
export function citationsOf(a: Activity): Citation[] {
  const out: Citation[] = [];
  for (const e of a.entities ?? []) {
    const type = String(e.type ?? e['@type'] ?? '');
    if (!/schema\.org\/Message$|^Message$/i.test(type)) continue;
    const list = e.citation;
    if (!Array.isArray(list)) continue;
    for (const c of list) {
      const ap = (pick(c, 'appearance') ?? c) as Record<string, unknown>;
      const title = str(pick(ap, 'name', 'title')) ?? str(pick(ap, 'url')) ?? 'Source';
      const n = Number(pick(c, 'position'));
      out.push({ n: Number.isFinite(n) && n > 0 ? n : undefined, title: clip(title, 300), url: str(pick(ap, 'url')), text: clipOpt(str(pick(ap, 'text', 'abstract'))) });
    }
  }
  for (const r of referenceLines(a.text ?? '')) {
    const same = out.find((c) => (r.n && c.n === r.n) || (r.url && c.url === r.url));
    if (same) { same.url ??= r.url; if (same.title === 'Source' && r.title) same.title = r.title; continue; }
    out.push(r);
  }
  return out;
}
const clipOpt = (s?: string) => (s ? clip(s, 2000) : undefined);

const REF_LINE = /^\s*\[(\d+)\]:\s*(\S+)(?:\s+"([^"]*)")?\s*$/;

function referenceLines(text: string): Citation[] {
  const out: Citation[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = REF_LINE.exec(line);
    if (!m) continue;
    const target = m[2];
    const url = /^https?:\/\//i.test(target) ? target : undefined;
    out.push({ n: Number(m[1]), title: clip(m[3] || url || target, 300), url });
  }
  return out;
}

/** The answer text without markdown citation reference lines. */
export const withoutReferences = (text: string) => text.split(/\r?\n/).filter((l) => !REF_LINE.test(l)).join('\n').trim();

/** What one trace or event activity tells about topics, variables and tools. */
function readTrace(a: Activity, r: AgentReply) {
  const kind = String(a.valueType ?? a.name ?? '');
  const v = a.value;
  const pushTopic = (t?: string) => { if (t) { const s = shortTopic(t); if (!r.topics.includes(s)) r.topics.push(s); } };
  const lk = kind.toLowerCase();

  if (lk.includes('intentrecognition') || lk === 'intentcandidates') {
    pushTopic(str(pick(v, 'TopicName', 'intentName', 'topic', 'name')));
    return;
  }
  if (lk.includes('dialogredirect') || lk === 'topictriggered' || lk === 'topicstarted') {
    pushTopic(str(pick(v, 'TargetDialogId', 'topicName', 'TopicId', 'dialogId', 'name')));
    return;
  }
  if (lk.includes('variableassignment') || lk === 'variableset') {
    const name = str(pick(v, 'Name', 'Id', 'variableName', 'variable'));
    if (name) r.variables[name] = clip(varText(pick(v, 'NewValue', 'value', 'Value')), 2000);
    return;
  }
  if (lk.includes('dialogtracinginfo')) {
    const actions = pick(v, 'actions', 'Actions');
    if (Array.isArray(actions)) for (const x of actions) {
      pushTopic(str(pick(x, 'topicId', 'TopicId', 'dialogId')));
      const vars = pick(x, 'variableState', 'VariableState');
      const state = pick(vars, 'dialogState', 'DialogState') ?? vars;
      if (state && typeof state === 'object' && !Array.isArray(state)) {
        for (const [k, val] of Object.entries(state as Record<string, unknown>)) if (typeof val !== 'object' || val === null) r.variables[k] = clip(varText(val), 2000);
      }
      const err = str(pick(x, 'exception', 'error'));
      if (err) r.tools.push({ name: str(pick(x, 'actionId', 'actionType')) ?? 'action', ok: false, error: clip(err, 500) });
    }
    return;
  }
  if (lk.startsWith('dynamicplan')) {
    // Generative orchestration: each plan step is a topic, an action/tool, a connector or an MCP tool.
    const id = str(pick(v, 'taskDialogId', 'stepId', 'dialogId', 'toolName'));
    const stepType = String(pick(v, 'type', 'stepType', 'kind') ?? '').toLowerCase();
    if (lk.endsWith('steptriggered') || lk.endsWith('stepbindupdate')) {
      if (!id) return;
      const isTopic = stepType.includes('topic') || /\.topic\./i.test(id);
      if (isTopic) pushTopic(id);
      else if (!r.tools.some((t) => t.name === shortTopic(id) && t.ok === undefined)) r.tools.push({ name: shortTopic(id), detail: clipOpt(asText(pick(v, 'arguments', 'inputs'))) });
      return;
    }
    if (lk.endsWith('stepfinished')) {
      if (!id) return;
      const name = shortTopic(id);
      const err = str(pick(v, 'error', 'errorMessage', 'exception')) ?? (/fail|error/i.test(String(pick(v, 'state', 'status') ?? '')) ? String(pick(v, 'state', 'status')) : undefined);
      if (/\.topic\./i.test(id) || stepType.includes('topic')) return;
      const t = [...r.tools].reverse().find((x) => x.name === name && x.ok === undefined);
      const res = { ok: !err, error: err ? clip(err, 500) : undefined, detail: clipOpt(asText(pick(v, 'observation', 'output', 'result'))) };
      if (t) Object.assign(t, res); else r.tools.push({ name, ...res });
      return;
    }
    r.events.push(kind);
    return;
  }
  if (lk === 'handoff' || lk.includes('handoff') || lk.includes('transfertoagent')) { r.handoff = true; return; }
  if (/tool|action|connector|flow|mcp/i.test(kind)) {
    const name = str(pick(v, 'name', 'toolName', 'actionName', 'flowName')) ?? kind;
    const err = str(pick(v, 'error', 'errorMessage'));
    r.tools.push({ name, ok: err ? false : (pick(v, 'success', 'ok') === false ? false : undefined), error: err ? clip(err, 500) : undefined });
    return;
  }
  if (kind) r.events.push(kind);
}

export const emptyReply = (): AgentReply => ({ text: '', messages: [], citations: [], topics: [], variables: {}, tools: [], events: [], latencyMs: 0 });

/**
 * Folds the agent's activities for one turn into a reply. `isUser` tells the
 * user's own activities apart (they are skipped).
 */
export function replyFromActivities(activities: Activity[], isUser: (a: Activity) => boolean, reply = emptyReply()): AgentReply {
  for (const a of activities) {
    if (isUser(a)) continue;
    const type = (a.type ?? '').toLowerCase();
    if (type === 'message') {
      const raw = a.text ?? '';
      const cards = (a.attachments ?? []).flatMap((x) => cardText(x.content)).map((s) => clip(s, 2000));
      const suggested = (a.suggestedActions?.actions ?? []).map((x) => str(x.title) ?? str(x.value)).filter((x): x is string => !!x);
      const text = withoutReferences(raw);
      if (text || cards.length || suggested.length) reply.messages.push({ text: clip(text, MAX_TEXT), cards: cards.length ? cards : undefined, suggestedActions: suggested.length ? suggested : undefined });
      for (const c of citationsOf(a)) if (!reply.citations.some((x) => x.title === c.title && x.url === c.url && x.n === c.n)) reply.citations.push(c);
      const cd = a.channelData;
      if (cd && typeof cd === 'object') readChannelData(cd, reply);
    } else if (type === 'trace' || type === 'event') {
      readTrace(a, reply);
    } else if (type === 'handoff') {
      reply.handoff = true;
    } else if (type === 'endofconversation') {
      reply.ended = true;
    }
  }
  reply.text = clip(reply.messages.map((m) => [m.text, ...(m.cards ?? [])].filter(Boolean).join('\n')).filter(Boolean).join('\n\n'), MAX_TEXT);
  return reply;
}

/**
 * Agents built for testing can also report topics and variables in the
 * message's channelData (an agent that echoes its state in a test channel):
 * { "topic": "...", "variables": { ... }, "tools": [...] }.
 */
function readChannelData(cd: Record<string, unknown>, r: AgentReply) {
  const topic = pick(cd, 'topic', 'topicName', 'intent');
  for (const t of Array.isArray(topic) ? topic : [topic]) { const s = str(t); if (s && !r.topics.includes(shortTopic(s))) r.topics.push(shortTopic(s)); }
  const vars = pick(cd, 'variables', 'vars');
  if (vars && typeof vars === 'object' && !Array.isArray(vars)) for (const [k, v] of Object.entries(vars as Record<string, unknown>)) r.variables[k] = clip(varText(v), 2000);
  const tools = pick(cd, 'tools', 'toolCalls');
  if (Array.isArray(tools)) for (const t of tools) {
    const name = str(typeof t === 'string' ? t : pick(t, 'name'));
    if (name) r.tools.push({ name, ok: typeof t === 'object' && t && pick(t, 'ok', 'success') === false ? false : undefined, error: clipOpt(str(pick(t, 'error'))) });
  }
}

/**
 * A saved conversation (Copilot Studio transcript content, a Bot Framework
 * .transcript file, or a Direct Line activity dump) split into turns: one per
 * user message, with the agent's activities after it.
 */
export function turnsFromTranscript(input: unknown): Array<{ user: string; reply: AgentReply }> {
  let activities: Activity[] = [];
  const root = typeof input === 'string' ? JSON.parse(input) : input;
  if (Array.isArray(root)) activities = root as Activity[];
  else if (root && typeof root === 'object') {
    const content = pick(root, 'content');
    const inner = typeof content === 'string' ? JSON.parse(content) : content ?? root;
    const acts = pick(inner, 'activities');
    if (Array.isArray(acts)) activities = acts as Activity[];
  }
  const isUser = (a: Activity) => a.from?.role === 'user' || pick(a.from, 'role') === 0;
  const out: Array<{ user: string; reply: AgentReply }> = [];
  let cur: { user: string; acts: Activity[] } | undefined;
  for (const a of activities) {
    if ((a.type ?? '').toLowerCase() === 'message' && isUser(a)) {
      if (cur) out.push({ user: cur.user, reply: replyFromActivities(cur.acts, isUser) });
      cur = { user: a.text ?? '', acts: [] };
    } else if (cur) cur.acts.push(a);
  }
  if (cur) out.push({ user: cur.user, reply: replyFromActivities(cur.acts, isUser) });
  return out;
}
