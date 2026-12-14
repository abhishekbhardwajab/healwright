import { randomBytes } from 'node:crypto';
import type { HttpClient, HttpResponse } from '../integrations/http.js';
import { redact } from '../integrations/format.js';
import type { DefectSample } from './learn.js';
import type { DraftFields } from './types.js';

/**
 * Reading a team's defects from Jira and filing styled ones. Jira Cloud uses
 * the enhanced JQL search (/rest/api/2/search/jql, paged by token); Jira Data
 * Center / Server uses /rest/api/2/search (paged by offset). Both return
 * descriptions as wiki text through REST v2. An Atlassian Document Format
 * description (some Cloud sites) is flattened to wiki-style text.
 */

export interface JiraConn {
  baseUrl: string;
  authType: 'cloud' | 'datacenter';
  email?: string;
  apiToken: string;
  projectKey: string;
}

export class JiraError extends Error {}

export function jiraConn(config: Record<string, unknown>, secrets: Record<string, string>): JiraConn {
  return {
    baseUrl: String(config.baseUrl ?? '').replace(/\/+$/, ''),
    authType: config.authType === 'datacenter' ? 'datacenter' : 'cloud',
    email: config.email ? String(config.email) : undefined,
    apiToken: secrets.apiToken ?? '',
    projectKey: String(config.projectKey ?? ''),
  };
}

const authHeader = (c: JiraConn) => (c.authType === 'datacenter' ? `Bearer ${c.apiToken}` : `Basic ${Buffer.from(`${c.email}:${c.apiToken}`).toString('base64')}`);

async function call(http: HttpClient, c: JiraConn, method: 'GET' | 'POST', path: string, body?: unknown, maxBytes?: number): Promise<HttpResponse> {
  try {
    return await http.request(c.baseUrl + path, { method, headers: { authorization: authHeader(c), accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body), maxBytes });
  } catch (e) { throw new JiraError(`Jira: ${redact((e as Error).message, { apiToken: c.apiToken })}`); }
}

function check(res: HttpResponse, what: string, c: JiraConn) {
  if (res.status >= 200 && res.status < 300) return;
  let detail = '';
  try { const j = JSON.parse(res.text) as { errorMessages?: string[]; errors?: Record<string, string> }; detail = [...(j.errorMessages ?? []), ...Object.entries(j.errors ?? {}).map(([k, v]) => `${k}: ${v}`)].join('; '); } catch { /* not JSON */ }
  const hint = res.status === 401 ? ' (check the email and API token)' : res.status === 403 ? ' (the account cannot see this project)' : res.status === 404 ? ' (unknown project or Jira address)' : '';
  throw new JiraError(redact(`${what}: Jira answered ${res.status}${hint}${detail ? `: ${detail.slice(0, 300)}` : ''}`, { apiToken: c.apiToken }));
}

/** Atlassian Document Format to wiki-like text (headings, lists, paragraphs, code). */
export function adfToText(node: unknown, depth = 0): string {
  if (!node || typeof node !== 'object' || depth > 30) return '';
  const n = node as { type?: string; text?: string; attrs?: { level?: number }; content?: unknown[] };
  const inner = (sep = '') => (n.content ?? []).map((c) => adfToText(c, depth + 1)).join(sep);
  switch (n.type) {
    case 'text': return n.text ?? '';
    case 'hardBreak': return '\n';
    case 'heading': return `h${n.attrs?.level ?? 3}. ${inner()}\n`;
    case 'paragraph': return `${inner()}\n`;
    case 'orderedList': return (n.content ?? []).map((c) => `# ${adfToText(c, depth + 1).trim()}`).join('\n') + '\n';
    case 'bulletList': return (n.content ?? []).map((c) => `* ${adfToText(c, depth + 1).trim()}`).join('\n') + '\n';
    case 'codeBlock': return `{noformat}\n${inner()}\n{noformat}\n`;
    default: return inner();
  }
}

interface RawIssue { key: string; fields: Record<string, unknown> }

const names = (v: unknown, k = 'name'): string[] => (Array.isArray(v) ? v.map((x) => (typeof x === 'string' ? x : String((x as Record<string, unknown>)?.[k] ?? ''))).filter(Boolean) : []);
const one = (v: unknown): string | undefined => {
  if (v === null || v === undefined || v === '') return undefined;
  if (typeof v === 'string') return v;
  const o = v as Record<string, unknown>;
  return String(o.value ?? o.name ?? '') || undefined;
};

export function sampleOf(i: RawIssue, severityField?: string): DefectSample {
  const f = i.fields ?? {};
  const desc = typeof f.description === 'string' ? f.description : adfToText(f.description);
  const env = typeof f.environment === 'string' ? f.environment : adfToText(f.environment);
  return {
    key: String(i.key), summary: String(f.summary ?? ''), description: desc,
    issueType: one(f.issuetype), priority: one(f.priority), severity: severityField ? one(f[severityField]) : undefined,
    labels: names(f.labels), components: names(f.components), environment: env,
    attachments: Array.isArray(f.attachment) ? (f.attachment as Array<Record<string, unknown>>).map((a) => ({ filename: String(a.filename ?? ''), mimeType: a.mimeType ? String(a.mimeType) : undefined })) : [],
    created: f.created ? Date.parse(String(f.created)) || undefined : undefined,
  };
}

/** The project's severity field, when it has one (a custom field named like "Severity"). */
export async function findSeverityField(http: HttpClient, c: JiraConn): Promise<{ id: string; name: string } | undefined> {
  const res = await call(http, c, 'GET', '/rest/api/2/field', undefined, 2 * 1024 * 1024);
  if (res.status < 200 || res.status >= 300) return undefined;
  try {
    const fields = JSON.parse(res.text) as Array<{ id: string; name: string; custom?: boolean }>;
    const f = fields.find((x) => x.custom && /^severity$/i.test(x.name)) ?? fields.find((x) => x.custom && /severity/i.test(x.name));
    return f ? { id: f.id, name: f.name } : undefined;
  } catch { return undefined; }
}

export const DEFAULT_LEARN_LIMIT = 100;
export const MAX_LEARN_LIMIT = 300;

export function defaultJql(projectKey: string) {
  return `project = "${projectKey}" AND issuetype in (Bug, Defect) ORDER BY created DESC`;
}

/** The team's recent defects, newest first. */
export async function fetchDefects(http: HttpClient, c: JiraConn, o: { jql?: string; limit?: number; severityField?: string } = {}): Promise<DefectSample[]> {
  const limit = Math.max(1, Math.min(MAX_LEARN_LIMIT, o.limit ?? DEFAULT_LEARN_LIMIT));
  const jql = o.jql?.trim() || defaultJql(c.projectKey);
  const fields = ['summary', 'description', 'issuetype', 'priority', 'labels', 'components', 'environment', 'attachment', 'created', ...(o.severityField ? [o.severityField] : [])];
  const out: DefectSample[] = [];
  const pageSize = Math.min(50, limit);
  if (c.authType === 'cloud') {
    let token: string | undefined;
    for (let page = 0; out.length < limit && page < 10; page++) {
      const res = await call(http, c, 'POST', '/rest/api/2/search/jql', { jql, fields, maxResults: pageSize, ...(token ? { nextPageToken: token } : {}) }, 8 * 1024 * 1024);
      check(res, 'Reading defects', c);
      const j = JSON.parse(res.text || '{}') as { issues?: RawIssue[]; nextPageToken?: string; isLast?: boolean };
      out.push(...(j.issues ?? []).map((i) => sampleOf(i, o.severityField)));
      token = j.nextPageToken;
      if (!token || j.isLast || !(j.issues ?? []).length) break;
    }
  } else {
    for (let startAt = 0; out.length < limit && startAt < 1000;) {
      const q = new URLSearchParams({ jql, fields: fields.join(','), maxResults: String(pageSize), startAt: String(startAt) });
      const res = await call(http, c, 'GET', `/rest/api/2/search?${q}`, undefined, 8 * 1024 * 1024);
      check(res, 'Reading defects', c);
      const j = JSON.parse(res.text || '{}') as { issues?: RawIssue[]; total?: number };
      const got = j.issues ?? [];
      out.push(...got.map((i) => sampleOf(i, o.severityField)));
      startAt += got.length;
      if (!got.length || (j.total !== undefined && startAt >= j.total)) break;
    }
  }
  return out.slice(0, limit);
}

/** Files a styled defect. Fields the project does not have (severity, environment) are set only when known. */
export async function createDefect(http: HttpClient, c: JiraConn, d: { summary: string; description: string; fields: DraftFields; severityField?: string }): Promise<{ key?: string; url?: string }> {
  const f = d.fields;
  const fields: Record<string, unknown> = {
    project: { key: c.projectKey },
    issuetype: { name: f.issueType || 'Bug' },
    summary: d.summary.replace(/[\r\n]+/g, ' ').slice(0, 250),
    description: d.description,
    labels: f.labels.map((l) => l.trim().replace(/\s+/g, '-')).filter(Boolean).slice(0, 20),
  };
  if (f.priority) fields.priority = { name: f.priority };
  if (f.components.length) fields.components = f.components.slice(0, 10).map((name) => ({ name }));
  if (f.environment) fields.environment = f.environment;
  if (f.severity && d.severityField) fields[d.severityField] = { value: f.severity };
  const res = await call(http, c, 'POST', '/rest/api/2/issue', { fields });
  check(res, 'Filing the defect', c);
  const key = (JSON.parse(res.text || '{}') as { key?: string }).key;
  return { key, url: key ? `${c.baseUrl}/browse/${key}` : undefined };
}

/** Uploads one file to an issue (multipart; Jira needs the no-check header). */
export async function attachFile(http: HttpClient, c: JiraConn, key: string, file: { name: string; type: string; data: Buffer }): Promise<void> {
  const boundary = `----healwright${randomBytes(8).toString('hex')}`;
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name.replace(/["\r\n]/g, '_')}"\r\nContent-Type: ${file.type}\r\n\r\n`);
  const body = Buffer.concat([head, file.data, Buffer.from(`\r\n--${boundary}--\r\n`)]);
  let res: HttpResponse;
  try {
    res = await http.request(`${c.baseUrl}/rest/api/2/issue/${encodeURIComponent(key)}/attachments`, { method: 'POST', headers: { authorization: authHeader(c), accept: 'application/json', 'content-type': `multipart/form-data; boundary=${boundary}`, 'x-atlassian-token': 'no-check' }, body });
  } catch (e) { throw new JiraError(`Jira: ${redact((e as Error).message, { apiToken: c.apiToken })}`); }
  check(res, 'Attaching the screenshot', c);
}
