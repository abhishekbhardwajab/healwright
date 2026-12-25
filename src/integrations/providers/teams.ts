import type { Alert, IntegrationProvider } from '../types.js';
import { NetworkError } from '../http.js';
import { bodyLines, contextLine, mdEscape, resultFrom } from '../format.js';
import { checkWebhookUrl } from './slack.js';

const COLOR: Record<Alert['kind'], string> = {
  'test.failed': 'attention', 'test.flaky': 'warning', 'test.recovered': 'good',
  'heal.review': 'accent', 'heal.applied': 'good', 'ci.summary': 'default', 'visual.changed': 'warning', 'suite.run': 'default', 'monitor.run': 'attention', 'report.digest': 'default', 'site.check': 'attention',
};

const TEAMS_HOSTS = [/\.webhook\.office\.com$/, /\.logic\.azure\.com$/, /\.powerplatform\.com$/, /\.powerautomate\.com$/];

/**
 * Microsoft Teams: a Workflows (Power Automate) "post to a channel when a
 * webhook request is received" URL, or a legacy incoming-webhook connector.
 * Both accept an Adaptive Card wrapped in a message.
 */
export const teamsProvider: IntegrationProvider = {
  kind: 'teams',
  label: 'Microsoft Teams',
  description: 'Post an Adaptive Card to a Teams channel through a Workflows webhook.',
  fields: [
    { key: 'webhookUrl', label: 'Workflow webhook URL', secret: true, required: true, type: 'url', placeholder: 'https://….logic.azure.com/workflows/…', help: 'In Teams: channel → Workflows → "Post to a channel when a webhook request is received", then copy the URL.' },
  ],
  supportedEvents: ['test.failed', 'test.flaky', 'test.recovered', 'heal.review', 'heal.applied', 'ci.summary', 'visual.changed', 'suite.run', 'monitor.run', 'report.digest', 'site.check'],
  defaultEvents: ['test.failed', 'test.flaky', 'heal.review'],

  validate(_config, secrets, http) {
    checkWebhookUrl(http, secrets.webhookUrl, (h) => TEAMS_HOSTS.some((r) => r.test(h)), 'Microsoft Teams');
  },

  async send(alert, target, ctx) {
    const url = target.secrets.webhookUrl;
    const host = (() => { try { return new URL(url).host; } catch { return 'Teams'; } })();
    const actions = [
      alert.links.report && { type: 'Action.OpenUrl', title: 'Open full report', url: alert.links.report },
      alert.links.suiteRun && { type: 'Action.OpenUrl', title: 'Open run', url: alert.links.suiteRun },
      alert.links.monitorRun && { type: 'Action.OpenUrl', title: 'Open monitor run', url: alert.links.monitorRun },
      alert.links.dashboard && { type: 'Action.OpenUrl', title: 'Open dashboard', url: alert.links.dashboard },
      alert.links.run && { type: 'Action.OpenUrl', title: 'View CI run', url: alert.links.run },
    ].filter(Boolean);
    const card = {
      $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
      type: 'AdaptiveCard',
      version: '1.4',
      body: [
        { type: 'TextBlock', size: 'Medium', weight: 'Bolder', wrap: true, color: alert.suite ? (alert.suite.status === 'passed' ? 'good' : 'attention') : alert.monitor ? (alert.monitor.status === 'passed' ? 'good' : 'attention') : COLOR[alert.kind], text: mdEscape(`${alert.test ? '[Test] ' : ''}${alert.title}`) },
        { type: 'TextBlock', isSubtle: true, spacing: 'None', wrap: true, text: mdEscape(contextLine(alert)) },
        ...bodyLines(alert).map((l) => ({ type: 'TextBlock', wrap: true, spacing: 'Small', text: `• ${mdEscape(l)}` })),
      ],
      ...(actions.length ? { actions } : {}),
    };
    const payload = { type: 'message', attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', contentUrl: null, content: card }] };
    try {
      const res = await ctx.http.request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
      return resultFrom(res, host, 'Posted to Teams', target.secrets);
    } catch (e) {
      return { ok: false, retryable: e instanceof NetworkError, detail: (e as Error).message };
    }
  },
};
