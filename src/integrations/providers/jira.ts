import type { Alert, AlertTest, DeliveryResult, IntegrationProvider, ProviderContext, ProviderTarget } from '../types.js';
import { IntegrationError } from '../types.js';
import { NetworkError } from '../http.js';
import { clip, contextLine, redact, resultFrom } from '../format.js';

/** Jira wiki markup: neutralise characters that start formatting or macros in user text. */
const wiki = (s: string) => s.replace(/([{}[\]|*_^~+\-#!\\])/g, '\\$1');
/** Text inside {noformat} is literal; only the closing tag itself must not appear. */
const noformat = (s: string) => s.replace(/\{noformat\}/gi, '{ noformat }');

/** One issue per alert at most this many tests, so one bad CI run cannot open hundreds of tickets. */
export const MAX_ISSUES_PER_ALERT = 20;

const issueKey = (testId: string) => `issue:${testId}`;

function description(a: Alert, t: AlertTest): string {
  const lines = [
    `healwright reported a failing test in workspace *${wiki(a.workspace.name)}*.`,
    '',
    `||Test|${wiki(t.testName)}|`,
    `||Where|${wiki(contextLine(a))}|`,
    ...(t.failedStep ? [`||Failed step|${t.failedStep.index + 1}. ${wiki(t.failedStep.name)}|`] : []),
    ...(t.cause ? [`||Likely cause|${wiki(t.cause)}|`] : []),
    ...(t.serverError ? [`||Server log|${wiki(t.serverError)}|`] : []),
    `||Attempts|${t.attempts}|`,
    ...(a.links.run ? [`||CI run|[View run|${a.links.run}]|`] : []),
    ...(a.links.dashboard ? [`||Dashboard|[Open in healwright|${a.links.dashboard}]|`] : []),
  ];
  if (t.error) lines.push('', 'Error:', '{noformat}', noformat(clip(t.error, 2000)), '{noformat}');
  lines.push('', '_Filed automatically by healwright. Further failures of this test are added as comments until the issue is resolved._');
  return lines.join('\n');
}

function comment(a: Alert, t: AlertTest): string {
  if (a.kind === 'test.recovered') return `(/) *${wiki(t.testName)}* is passing again (${wiki(contextLine(a))}).${a.links.run ? ` [View run|${a.links.run}]` : ''}`;
  const step = t.failedStep ? ` at step ${t.failedStep.index + 1} (${wiki(t.failedStep.name)})` : '';
  return [`(x) Failed again${step} (${wiki(contextLine(a))}).${a.links.run ? ` [View run|${a.links.run}]` : ''}`,
    ...(t.knownIssue ? ["The server logged the error the team linked to this issue."] : []),
    ...(t.error ? ['{noformat}', noformat(clip(t.error, 1000)), '{noformat}'] : [])].join('\n');
}

/**
 * Jira Cloud or Jira Data Center / Server. Files one issue per failing test,
 * comments on that issue while it stays open, and files a new one once it is
 * resolved. Uses REST API v2 (plain-text wiki descriptions), which both
 * editions support.
 */
export const jiraProvider: IntegrationProvider = {
  kind: 'jira',
  label: 'Jira',
  description: 'File a Jira issue for each test that really fails (not flaky ones), and comment on it while it stays open.',
  fields: [
    { key: 'baseUrl', label: 'Jira URL', required: true, type: 'url', placeholder: 'https://your-team.atlassian.net' },
    { key: 'projectKey', label: 'Project key', required: true, placeholder: 'QA' },
    { key: 'issueType', label: 'Issue type', default: 'Bug', placeholder: 'Bug' },
    { key: 'labels', label: 'Extra labels (comma separated)', placeholder: 'e2e, regression' },
    { key: 'authType', label: 'Sign-in', type: 'select', options: ['cloud', 'datacenter'], default: 'cloud', help: 'Cloud: account email + API token. Data Center / Server: a personal access token.' },
    { key: 'email', label: 'Account email (Cloud)', placeholder: 'qa-bot@your-company.com' },
    { key: 'apiToken', label: 'API token', secret: true, required: true, help: 'Cloud: id.atlassian.com → Security → API tokens. Use a bot account that can create issues in the project.' },
  ],
  supportedEvents: ['test.failed', 'test.flaky', 'test.recovered'],
  defaultEvents: ['test.failed', 'test.recovered'],

  validate(config, secrets, http) {
    const base = String(config.baseUrl ?? '').trim();
    if (!base) throw new IntegrationError('Jira URL is required');
    try { http.checkUrl(base); } catch (e) { throw new IntegrationError(`Jira URL: ${(e as Error).message}`); }
    if (!/^[A-Z][A-Z0-9_]{0,49}$/.test(String(config.projectKey ?? ''))) throw new IntegrationError('Project key must be letters and digits, like QA or SHOP');
    const auth = String(config.authType ?? 'cloud');
    if (auth !== 'cloud' && auth !== 'datacenter') throw new IntegrationError('Sign-in must be cloud or datacenter');
    if (auth === 'cloud' && !/^[^@\s]+@[^@\s]+$/.test(String(config.email ?? ''))) throw new IntegrationError('Jira Cloud needs the account email that owns the API token');
    if (!secrets.apiToken) throw new IntegrationError('API token is required');
    if (String(config.issueType ?? 'Bug').length > 60) throw new IntegrationError('Issue type is too long');
  },

  async send(alert, target, ctx) {
    const base = String(target.config.baseUrl).replace(/\/+$/, '');
    const host = (() => { try { return new URL(base).host; } catch { return 'Jira'; } })();
    const auth = String(target.config.authType ?? 'cloud') === 'datacenter'
      ? `Bearer ${target.secrets.apiToken}`
      : `Basic ${Buffer.from(`${target.config.email}:${target.secrets.apiToken}`).toString('base64')}`;
    const headers = { authorization: auth, 'content-type': 'application/json', accept: 'application/json' };
    const call = (method: 'GET' | 'POST', p: string, body?: unknown) => ctx.http.request(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });

    try {
      if (alert.test) {
        // A test message checks the credentials and project without filing anything.
        const res = await call('GET', `/rest/api/2/project/${encodeURIComponent(String(target.config.projectKey))}`);
        return resultFrom(res, host, `Signed in; project ${target.config.projectKey} is reachable`, target.secrets);
      }
      const done: string[] = [];
      for (const t of alert.tests.slice(0, MAX_ISSUES_PER_ALERT)) {
        const r = await fileOrComment(alert, t, target, ctx, call, host);
        if (!r.ok) return { ...r, detail: done.length ? `${done.join(', ')}; then ${r.detail}` : r.detail };
        if (r.detail) done.push(r.detail);
      }
      return { ok: true, status: 200, detail: done.join(', ') || 'Nothing to file' };
    } catch (e) {
      return { ok: false, retryable: e instanceof NetworkError, detail: redact((e as Error).message, target.secrets) };
    }
  },
};

type Call = (method: 'GET' | 'POST', p: string, body?: unknown) => ReturnType<ProviderContext['http']['request']>;

async function fileOrComment(a: Alert, t: AlertTest, target: ProviderTarget, ctx: ProviderContext, call: Call, host: string): Promise<DeliveryResult> {
  const known = ctx.state.get(issueKey(t.testId));
  // A server error the team already linked to an issue (src/logs): that issue is where this failure belongs.
  let open = t.knownIssue && a.kind !== 'test.recovered' ? t.knownIssue : known?.issueKey;
  if (open) {
    const res = await call('GET', `/rest/api/2/issue/${encodeURIComponent(open)}?fields=status`);
    if (res.status === 404) open = undefined;
    else if (res.status >= 200 && res.status < 300) {
      const cat = (JSON.parse(res.text || '{}') as { fields?: { status?: { statusCategory?: { key?: string } } } }).fields?.status?.statusCategory?.key;
      if (cat === 'done') open = undefined;
    } else return resultFrom(res, host, '', target.secrets);
  }

  if (a.kind === 'test.recovered') {
    if (!open) { ctx.state.set(issueKey(t.testId), undefined); return { ok: true, detail: '' }; }
    const res = await call('POST', `/rest/api/2/issue/${encodeURIComponent(open)}/comment`, { body: comment(a, t) });
    return resultFrom(res, host, `commented on ${open}`, target.secrets);
  }
  if (open) {
    const res = await call('POST', `/rest/api/2/issue/${encodeURIComponent(open)}/comment`, { body: comment(a, t) });
    return resultFrom(res, host, `commented on ${open}`, target.secrets);
  }
  const extra = String(target.config.labels ?? '').split(',').map((l) => l.trim().replace(/\s+/g, '-')).filter(Boolean).slice(0, 10);
  // The team's learned defect style, when the workspace has one (flaky alerts keep the plain format: they are not product bugs).
  const styled = a.kind === 'test.failed' ? ctx.styledIssue?.(t) : undefined;
  let fields: Record<string, unknown>;
  if (styled) {
    const f = styled.fields;
    fields = {
      project: { key: String(target.config.projectKey) },
      issuetype: { name: f.issueType || String(target.config.issueType || 'Bug') },
      summary: clip(styled.summary, 250).replace(/[\r\n]+/g, ' '),
      description: styled.description,
      // 'healwright' stays so the team can find automated filings; the integration's extra labels too.
      labels: [...new Set(['healwright', ...f.labels.map((l) => l.trim().replace(/\s+/g, '-')), ...extra])].filter(Boolean).slice(0, 20),
      ...(f.priority ? { priority: { name: f.priority } } : {}),
      ...(f.components.length ? { components: f.components.map((name) => ({ name })) } : {}),
      ...(f.environment ? { environment: f.environment } : {}),
      ...(f.severity && styled.severityField ? { [styled.severityField]: { value: f.severity } } : {}),
    };
  } else {
    const summary = clip(`[healwright] ${t.testName} ${a.kind === 'test.flaky' ? 'is flaky' : 'is failing'}`, 250).replace(/[\r\n]+/g, ' ');
    fields = {
      project: { key: String(target.config.projectKey) },
      issuetype: { name: String(target.config.issueType || 'Bug') },
      summary,
      description: description(a, t),
      labels: ['healwright', ...extra],
    };
  }
  let res = await call('POST', '/rest/api/2/issue', { fields });
  // A styled field the project rejects (a priority or component that no longer exists): file it plainly rather than not at all.
  if (styled && res.status === 400) {
    const { priority: _p, components: _c, environment: _e, ...rest } = fields;
    for (const k of Object.keys(rest)) if (k.startsWith('customfield_')) delete rest[k];
    res = await call('POST', '/rest/api/2/issue', { fields: rest });
  }
  const r = resultFrom(res, host, '', target.secrets);
  if (!r.ok) return r;
  const key = (JSON.parse(res.text || '{}') as { key?: string }).key;
  if (key) {
    ctx.state.set(issueKey(t.testId), { at: Date.now(), issueKey: key });
    ctx.issueFiled?.(t, key, `${String(target.config.baseUrl).replace(/\/+$/, '')}/browse/${key}`);
  }
  return { ok: true, status: res.status, detail: key ? `${key} created` : 'issue created' };
}
