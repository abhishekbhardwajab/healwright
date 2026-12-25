import { createHmac, randomUUID } from 'node:crypto';
import type { IntegrationProvider } from '../types.js';
import { IntegrationError } from '../types.js';
import { NetworkError } from '../http.js';
import { resultFrom } from '../format.js';

/** Signature for a webhook body: hex HMAC-SHA256 of `${timestamp}.${body}`. Receivers recompute it to verify. */
export function webhookSignature(secret: string, timestamp: string, body: string) {
  return 'sha256=' + createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

/**
 * Generic signed webhook: posts the alert as JSON to any https endpoint, for
 * PagerDuty/Opsgenie bridges, internal bots or anything not built in.
 */
export const webhookProvider: IntegrationProvider = {
  kind: 'webhook',
  label: 'Webhook',
  description: 'POST each alert as signed JSON to your own endpoint.',
  fields: [
    { key: 'url', label: 'Endpoint URL', secret: true, required: true, type: 'url', placeholder: 'https://alerts.example.com/healwright' },
    { key: 'signingSecret', label: 'Signing secret', secret: true, help: 'If set, each request carries X-Healwright-Signature: sha256=HMAC(secret, timestamp + "." + body).' },
  ],
  supportedEvents: ['test.failed', 'test.flaky', 'test.recovered', 'heal.review', 'heal.applied', 'ci.summary', 'visual.changed', 'suite.run', 'monitor.run', 'report.digest', 'site.check'],
  defaultEvents: ['test.failed', 'test.flaky', 'test.recovered', 'heal.review', 'heal.applied', 'ci.summary'],

  validate(_config, secrets, http) {
    if (!secrets.url) throw new IntegrationError('Endpoint URL is required');
    try { http.checkUrl(secrets.url); } catch (e) { throw new IntegrationError(`Endpoint URL: ${(e as Error).message}`); }
    if (secrets.signingSecret && secrets.signingSecret.length < 16) throw new IntegrationError('Signing secret must be at least 16 characters');
  },

  async send(alert, target, ctx) {
    const url = target.secrets.url;
    const host = (() => { try { return new URL(url).host; } catch { return 'endpoint'; } })();
    const body = JSON.stringify({ version: 1, ...alert });
    const ts = String(Math.floor(Date.now() / 1000));
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-healwright-event': alert.kind,
      'x-healwright-delivery': alert.id || randomUUID(),
      'x-healwright-timestamp': ts,
    };
    if (target.secrets.signingSecret) headers['x-healwright-signature'] = webhookSignature(target.secrets.signingSecret, ts, body);
    try {
      const res = await ctx.http.request(url, { method: 'POST', headers, body });
      return resultFrom(res, host, `Delivered to ${host}`, target.secrets);
    } catch (e) {
      return { ok: false, retryable: e instanceof NetworkError, detail: (e as Error).message };
    }
  },
};
