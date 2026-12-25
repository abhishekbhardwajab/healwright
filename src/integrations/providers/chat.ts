import type { Alert, IntegrationProvider } from '../types.js';
import { NetworkError } from '../http.js';
import { bodyLines, clip, contextLine, resultFrom } from '../format.js';
import { checkWebhookUrl } from './slack.js';

const linksOf = (a: Alert) => [
  a.links.report && ['Open full report', a.links.report],
  a.links.suiteRun && ['Open run', a.links.suiteRun],
  a.links.monitorRun && ['Open monitor run', a.links.monitorRun],
  a.links.dashboard && ['Open dashboard', a.links.dashboard],
  a.links.run && ['View CI run', a.links.run],
].filter(Boolean) as Array<[string, string]>;

const ALL_EVENTS: IntegrationProvider['supportedEvents'] = ['test.failed', 'test.flaky', 'test.recovered', 'heal.review', 'heal.applied', 'ci.summary', 'visual.changed', 'suite.run', 'monitor.run', 'report.digest', 'site.check'];

/** Google Chat incoming webhook (Space → Apps & integrations → Webhooks). Plain text: user content cannot format or mention. */
export const googleChatProvider: IntegrationProvider = {
  kind: 'googlechat',
  label: 'Google Chat',
  description: 'Post to a Google Chat space through an incoming webhook.',
  fields: [
    { key: 'webhookUrl', label: 'Webhook URL', secret: true, required: true, type: 'url', placeholder: 'https://chat.googleapis.com/v1/spaces/…/messages?key=…', help: 'In the space: Apps & integrations → Webhooks → Add webhook.' },
  ],
  supportedEvents: ALL_EVENTS,
  defaultEvents: ['test.failed', 'suite.run'],
  validate(_c, secrets, http) { checkWebhookUrl(http, secrets.webhookUrl, (h) => h === 'chat.googleapis.com', 'Google Chat'); },
  async send(alert, target, ctx) {
    // Google Chat formats *bold* and _italic_ and turns <users/…> into mentions: neutralise those in user text.
    const plain = (s: string) => s.replace(/[*_~`<>]/g, (c) => `​${c}`);
    const text = [`*${plain(`${alert.test ? '[Test] ' : ''}${alert.title}`)}*`, `_${plain(contextLine(alert))}_`, ...bodyLines(alert).map((l) => `• ${plain(l)}`), ...linksOf(alert).map(([l, u]) => `${l}: ${u}`)].join('\n');
    try {
      const res = await ctx.http.request(target.secrets.webhookUrl, { method: 'POST', headers: { 'content-type': 'application/json; charset=UTF-8' }, body: JSON.stringify({ text: clip(text, 4000) }) });
      return resultFrom(res, 'chat.googleapis.com', 'Posted to Google Chat', target.secrets);
    } catch (e) { return { ok: false, retryable: e instanceof NetworkError, detail: (e as Error).message }; }
  },
};

/** Discord channel webhook (Channel settings → Integrations → Webhooks). Mentions are switched off. */
export const discordProvider: IntegrationProvider = {
  kind: 'discord',
  label: 'Discord',
  description: 'Post to a Discord channel through a channel webhook.',
  fields: [
    { key: 'webhookUrl', label: 'Webhook URL', secret: true, required: true, type: 'url', placeholder: 'https://discord.com/api/webhooks/…' },
  ],
  supportedEvents: ALL_EVENTS,
  defaultEvents: ['test.failed', 'suite.run'],
  validate(_c, secrets, http) { checkWebhookUrl(http, secrets.webhookUrl, (h) => h === 'discord.com' || h === 'discordapp.com' || h === 'ptb.discord.com' || h === 'canary.discord.com', 'Discord'); },
  async send(alert, target, ctx) {
    const md = (s: string) => s.replace(/([\\*_~`|>[\]()#-])/g, '\\$1');
    const good = alert.suite ? alert.suite.status === 'passed' : alert.kind === 'test.recovered' || alert.kind === 'heal.applied';
    const payload = {
      allowed_mentions: { parse: [] },
      embeds: [{
        title: clip(`${alert.test ? '[Test] ' : ''}${alert.title}`, 250),
        description: clip([md(contextLine(alert)), '', ...bodyLines(alert).map((l) => `• ${md(l)}`), '', ...linksOf(alert).map(([l, u]) => `[${l}](${u})`)].join('\n'), 4000),
        color: good ? 0x16a34a : alert.kind === 'ci.summary' ? 0x334155 : 0xdc2626,
        timestamp: new Date(alert.at).toISOString(),
      }],
    };
    try {
      const res = await ctx.http.request(target.secrets.webhookUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
      return resultFrom(res, 'discord.com', 'Posted to Discord', target.secrets);
    } catch (e) { return { ok: false, retryable: e instanceof NetworkError, detail: (e as Error).message }; }
  },
};
