import type { Alert, IntegrationProvider } from '../types.js';
import { IntegrationError } from '../types.js';
import { bodyLines, contextLine, redact } from '../format.js';
import { EMAIL_RE, sendMail, SmtpError } from '../smtp.js';

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export const MAX_EMAIL_RECIPIENTS = 25;

function recipients(raw: unknown): string[] {
  return String(raw ?? '').split(/[,;\s]+/).map((s) => s.trim()).filter(Boolean);
}

function statusColor(a: Alert) {
  if (a.suite) return a.suite.status === 'passed' ? '#15803d' : '#b91c1c';
  return a.kind === 'test.recovered' || a.kind === 'heal.applied' ? '#15803d' : a.kind === 'test.failed' ? '#b91c1c' : '#334155';
}

/** Plain text and a simple, inline-styled HTML version (mail clients ignore style sheets). */
export function renderEmail(a: Alert): { subject: string; text: string; html: string } {
  const lines = bodyLines(a);
  const ctx = contextLine(a);
  const links = [
    a.links.report && ['Open full report', a.links.report],
    a.links.suiteRun && ['Open run in healwright', a.links.suiteRun],
    a.links.monitorRun && ['Open monitor run in healwright', a.links.monitorRun],
    a.links.dashboard && ['Open dashboard', a.links.dashboard],
    a.links.run && ['View CI run', a.links.run],
  ].filter(Boolean) as Array<[string, string]>;
  const title = `${a.test ? '[Test] ' : ''}${a.title}`;
  const text = [title, ctx, '', ...lines, '', ...links.map(([l, u]) => `${l}: ${u}`), '', '— healwright'].join('\n');
  const safeUrl = (u: string) => (/^https?:\/\//i.test(u) ? esc(u) : '#');
  const html = `<!doctype html><html><body style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#0f172a;margin:0;padding:24px;background:#f8fafc">
<div style="max-width:640px;margin:auto;background:#fff;border:1px solid #e2e8f0;border-radius:8px;overflow:hidden">
<div style="padding:16px 20px;border-left:6px solid ${statusColor(a)}"><div style="font-size:18px;font-weight:600">${esc(title)}</div>
<div style="font-size:12px;color:#64748b;margin-top:4px">${esc(ctx)}</div></div>
<ul style="margin:0;padding:12px 20px 12px 36px;font-size:14px;line-height:1.5">${lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>
${links.length ? `<div style="padding:0 20px 16px">${links.map(([l, u]) => `<a href="${safeUrl(u)}" style="display:inline-block;margin-right:8px;padding:6px 12px;background:#0f172a;color:#fff;border-radius:6px;text-decoration:none;font-size:13px">${esc(l)}</a>`).join('')}</div>` : ''}
</div><p style="text-align:center;font-size:11px;color:#94a3b8">Sent by healwright</p></body></html>`;
  return { subject: title, text, html };
}

/** Email through any SMTP server (Microsoft 365, Gmail/Google Workspace, Amazon SES, SendGrid, Mailgun, a company relay). */
export const emailProvider: IntegrationProvider = {
  kind: 'email',
  label: 'Email',
  description: 'Send results by email through your SMTP server (Microsoft 365, Google Workspace, Amazon SES, SendGrid, a company relay).',
  fields: [
    { key: 'to', label: 'Send to (comma separated)', required: true, placeholder: 'qa-team@your-company.com, lead@your-company.com' },
    { key: 'from', label: 'From address', required: true, placeholder: 'healwright <qa-bot@your-company.com>' },
    { key: 'host', label: 'SMTP server', required: true, placeholder: 'smtp.office365.com' },
    { key: 'port', label: 'Port', default: '587', placeholder: '587' },
    { key: 'security', label: 'Security', type: 'select', options: ['starttls', 'tls', 'none'], default: 'starttls', help: 'starttls on port 587, tls on port 465. "none" only for relays an administrator allow-listed.' },
    { key: 'username', label: 'User name', placeholder: 'qa-bot@your-company.com', help: 'Leave empty for relays that do not need a sign-in. SendGrid: apikey. Amazon SES: the SMTP user name.' },
    { key: 'password', label: 'Password or app password', secret: true, help: 'Use an app password or SMTP API key, not a personal password.' },
  ],
  supportedEvents: ['test.failed', 'test.flaky', 'test.recovered', 'heal.review', 'heal.applied', 'ci.summary', 'visual.changed', 'suite.run', 'monitor.run', 'report.digest', 'site.check'],
  defaultEvents: ['suite.run', 'test.failed'],

  validate(config, secrets, http) {
    const to = recipients(config.to);
    if (!to.length) throw new IntegrationError('Add at least one address to send to');
    if (to.length > MAX_EMAIL_RECIPIENTS) throw new IntegrationError(`At most ${MAX_EMAIL_RECIPIENTS} recipients; use a group address for more`);
    for (const r of to) if (!EMAIL_RE.test(r)) throw new IntegrationError(`"${r.slice(0, 80)}" is not an email address`);
    const from = String(config.from ?? '').trim();
    const fromAddr = /<([^>]+)>\s*$/.exec(from)?.[1] ?? from;
    if (!EMAIL_RE.test(fromAddr) || /[\r\n]/.test(from) || from.length > 200) throw new IntegrationError('From must be an address, like qa-bot@your-company.com or "healwright <qa-bot@your-company.com>"');
    const host = String(config.host ?? '').trim();
    if (!/^[A-Za-z0-9.-]{1,253}$|^\[?[0-9a-fA-F:.]+\]?$/.test(host)) throw new IntegrationError('SMTP server must be a host name like smtp.office365.com');
    const port = Number(config.port ?? 587);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new IntegrationError('Port must be a number like 587 or 465');
    const sec = String(config.security ?? 'starttls');
    if (!['starttls', 'tls', 'none'].includes(sec)) throw new IntegrationError('Security must be starttls, tls or none');
    const trusted = http.isAllowListed(new URL(`https://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${port}`));
    if (sec === 'none' && !trusted) throw new IntegrationError('Unencrypted SMTP is only allowed for relays in INTEGRATION_ALLOWED_HOSTS; choose starttls or tls');
    if (config.username && !secrets.password) throw new IntegrationError('Enter the password (or app password) for the user name');
  },

  async send(alert, target, ctx) {
    const c = target.config;
    const host = String(c.host).trim();
    const port = Number(c.port ?? 587);
    const trusted = ctx.http.isAllowListed(new URL(`https://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${port}`));
    const mail = renderEmail(alert);
    try {
      await sendMail(
        { host, port, security: String(c.security ?? 'starttls') as 'starttls', username: c.username ? String(c.username) : undefined, password: target.secrets.password, trusted },
        { from: String(c.from), to: recipients(c.to), subject: mail.subject, text: mail.text, html: mail.html },
      );
      return { ok: true, status: 250, detail: `Sent to ${recipients(c.to).length} recipient(s)` };
    } catch (e) {
      const err = e as SmtpError;
      return { ok: false, retryable: err instanceof SmtpError ? err.retryable : false, status: err.code, detail: redact(err.message, target.secrets).slice(0, 300) };
    }
  },
};
