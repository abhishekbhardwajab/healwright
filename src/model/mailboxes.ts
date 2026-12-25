/**
 * How to send email from an ordinary mailbox, worked out from its address, so
 * nobody has to know what an SMTP server is. Shared with the web app.
 */
export interface MailboxHelp {
  /** What people call it. */
  name: string;
  /** Unknown for a company's own domain: the person has to ask. */
  server?: { host: string; port: string; security: 'starttls' | 'tls' };
  /** Where to make the separate password these services want. */
  appPassword?: { url: string; hint: string };
  /** Set when a password cannot work there at all. */
  impossible?: string;
}

const KNOWN: Array<{ domains: RegExp; help: MailboxHelp }> = [
  { domains: /^(gmail|googlemail)\.com$/, help: { name: 'Gmail', server: { host: 'smtp.gmail.com', port: '587', security: 'starttls' }, appPassword: { url: 'https://myaccount.google.com/apppasswords', hint: 'Google only offers this once 2-Step Verification is on.' } } },
  { domains: /^(icloud|me|mac)\.com$/, help: { name: 'iCloud Mail', server: { host: 'smtp.mail.me.com', port: '587', security: 'starttls' }, appPassword: { url: 'https://account.apple.com', hint: 'Sign in, then look for “App-Specific Passwords”.' } } },
  { domains: /^(yahoo\.[a-z.]{2,6}|ymail\.com|rocketmail\.com)$/, help: { name: 'Yahoo Mail', server: { host: 'smtp.mail.yahoo.com', port: '465', security: 'tls' }, appPassword: { url: 'https://login.yahoo.com/account/security', hint: 'Look for “App password”.' } } },
  { domains: /^(outlook|hotmail|live|msn)\.[a-z.]{2,6}$/, help: { name: 'Outlook.com', impossible: 'Microsoft does not let other programs send from Outlook.com or Hotmail with a password. Use another mailbox to send from; the message can still go to this address.' } },
];

export function mailbox(address: string): MailboxHelp | undefined {
  const domain = /^[^\s@]+@([^\s@]+\.[^\s@.]{2,})$/.exec(address.trim())?.[1].toLowerCase();
  if (!domain) return undefined;
  return KNOWN.find((k) => k.domains.test(domain))?.help ?? { name: domain };
}

/** Why the first message did not go out, for somebody who only typed an address and a password. */
export function plainMailError(status: number | undefined, detail: string | undefined, box: MailboxHelp): string {
  const d = detail ?? '';
  if (status === 530 || status === 534 || status === 535 || /auth|credential|password/i.test(d)) return `${box.name} did not accept the password. ${box.appPassword ? 'It has to be an app password, not the one you sign in with.' : 'Check it, or ask whoever looks after your email whether other programs may send with it.'}`;
  if (/find the mail server|connect|in time|connection/i.test(d)) return 'We could not reach the mail server. Check its name, and that this computer is online.';
  return `The message could not be sent${d ? `: ${d}` : ''}.`;
}
