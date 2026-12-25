import type { Alert, IntegrationProvider } from '../types.js';
import { IntegrationError } from '../types.js';
import { NetworkError, type HttpClient } from '../http.js';
import { bodyLines, contextLine, resultFrom, slackEscape } from '../format.js';

const EMOJI: Record<Alert['kind'], string> = {
  'test.failed': ':red_circle:', 'test.flaky': ':large_yellow_circle:', 'test.recovered': ':large_green_circle:',
  'heal.review': ':wrench:', 'heal.applied': ':white_check_mark:', 'ci.summary': ':bar_chart:', 'visual.changed': ':frame_with_picture:', 'suite.run': ':clipboard:', 'monitor.run': ':satellite_antenna:', 'report.digest': ':memo:', 'site.check': ':mag:',
};

/** Checks a chat webhook URL: https, a public address, and one of the vendor's hosts unless an admin allow-listed it. */
export function checkWebhookUrl(http: HttpClient, raw: string | undefined, hostOk: (host: string) => boolean, vendor: string): URL {
  if (!raw) throw new IntegrationError('Webhook URL is required');
  let u: URL;
  try { u = http.checkUrl(raw); } catch (e) { throw new IntegrationError(`Webhook URL: ${(e as Error).message}`); }
  // An allow-listed host (INTEGRATION_ALLOWED_HOSTS) passes as-is, e.g. a proxy in front of the vendor.
  if (!http.isAllowListed(u) && !hostOk(u.hostname.toLowerCase())) throw new IntegrationError(`Webhook URL must be a ${vendor} webhook address`);
  return u;
}

/** Slack incoming webhook (Slack app → Incoming Webhooks, or a Workflow Builder webhook). */
export const slackProvider: IntegrationProvider = {
  kind: 'slack',
  label: 'Slack',
  description: 'Post to a Slack channel through an incoming webhook.',
  fields: [
    { key: 'webhookUrl', label: 'Incoming webhook URL', secret: true, required: true, type: 'url', placeholder: 'https://hooks.slack.com/services/…', help: 'In Slack: create an app, turn on Incoming Webhooks and add one for the channel.' },
    { key: 'mention', label: 'Mention on failures (optional)', placeholder: '@qa-oncall or <!subteam^S0123>', help: 'Added to failure alerts only. Use a Slack user group or <!here>.' },
  ],
  supportedEvents: ['test.failed', 'test.flaky', 'test.recovered', 'heal.review', 'heal.applied', 'ci.summary', 'visual.changed', 'suite.run', 'monitor.run', 'report.digest', 'site.check'],
  defaultEvents: ['test.failed', 'test.flaky', 'heal.review'],

  validate(config, secrets, http) {
    checkWebhookUrl(http, secrets.webhookUrl, (h) => h === 'hooks.slack.com' || h === 'hooks.slack-gov.com', 'Slack');
    if (config.mention !== undefined && String(config.mention).length > 100) throw new IntegrationError('Mention is too long');
  },

  async send(alert, target, ctx) {
    const url = target.secrets.webhookUrl;
    const host = (() => { try { return new URL(url).host; } catch { return 'Slack'; } })();
    const lines = bodyLines(alert).map((l) => `• ${slackEscape(l)}`);
    // The mention is the owner's own setting, so it is passed through unescaped (that is what makes it ping).
    const mention = (alert.kind === 'test.failed' || (alert.kind === 'suite.run' && alert.suite?.status !== 'passed') || (alert.kind === 'monitor.run' && alert.monitor?.status !== 'passed')) && target.config.mention ? `${String(target.config.mention)} ` : '';
    // Suite titles carry their own ✅ / ❌.
    const emoji = alert.suite ? '' : `${EMOJI[alert.kind]} `;
    const title = `${emoji}${alert.test ? '[Test] ' : ''}${slackEscape(alert.title)}`;
    const buttons = [
      alert.links.report && { type: 'button', text: { type: 'plain_text', text: 'Open full report' }, url: alert.links.report },
      alert.links.suiteRun && { type: 'button', text: { type: 'plain_text', text: 'Open run' }, url: alert.links.suiteRun },
      alert.links.monitorRun && { type: 'button', text: { type: 'plain_text', text: 'Open monitor run' }, url: alert.links.monitorRun },
      alert.links.dashboard && { type: 'button', text: { type: 'plain_text', text: 'Open dashboard' }, url: alert.links.dashboard },
      alert.links.run && { type: 'button', text: { type: 'plain_text', text: 'View CI run' }, url: alert.links.run },
    ].filter(Boolean);
    const payload = {
      text: `${mention}${title}`,
      blocks: [
        { type: 'section', text: { type: 'mrkdwn', text: `${mention}*${title}*` } },
        ...(lines.length ? [{ type: 'section', text: { type: 'mrkdwn', text: lines.join('\n').slice(0, 2900) } }] : []),
        { type: 'context', elements: [{ type: 'mrkdwn', text: slackEscape(contextLine(alert)) }] },
        ...(buttons.length ? [{ type: 'actions', elements: buttons }] : []),
      ],
      unfurl_links: false,
    };
    try {
      const res = await ctx.http.request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
      return resultFrom(res, host, 'Posted to Slack', target.secrets);
    } catch (e) {
      return { ok: false, retryable: e instanceof NetworkError, detail: (e as Error).message };
    }
  },
};
