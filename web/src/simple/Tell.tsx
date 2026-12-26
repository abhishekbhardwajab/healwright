import { useEffect, useState } from 'react';
import { mailbox, plainMailError } from '@model/mailboxes';
import { integrationsApi, type AlertKind, type Integration } from '../api';
import { Btn } from '../panels';
import type { Shared } from './SimpleApp';
import { Problem } from './parts';

export interface Tell {
  places: Integration[];
  canEmail: boolean;
  picked: string[];
  setPicked: (ids: string[]) => void;
  added: (i: Integration) => void;
}

/** Where messages of this kind can go. An issue tracker, for example, cannot take them. */
export function useTell(s: Shared, kind: AlertKind): Tell {
  const [places, setPlaces] = useState<Integration[]>([]);
  const [canEmail, setCanEmail] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  useEffect(() => {
    if (!s.on('alerts') || !s.canEdit) return;
    Promise.all([integrationsApi.list(s.ws), integrationsApi.providers()]).then(([l, p]) => {
      const can = (k: string) => !!p.providers.find((x) => x.kind === k)?.supportedEvents.includes(kind);
      setPlaces(l.filter((x) => x.enabled && can(x.kind)));
      setCanEmail(can('email') && !!s.features?.canChange); // only owners may add one
    }).catch(() => {});
  }, [s.ws]);
  return { places, canEmail, picked, setPicked, added: (i) => { setPlaces((l) => [...l, i]); setPicked([...picked, i.id]); } };
}

/** Who gets a message. Lives inside another form, so it has none of its own. */
export function TellWho({ s, tell, legend }: { s: Shared; tell: Tell; legend: string }) {
  const { places, picked } = tell;
  const [adding, setAdding] = useState(false);
  if (!places.length && !tell.canEmail) return <p className="text-xs text-slate-600">You see the result on the start page. To also get a message, ask an owner of this workspace to set up email, Slack or Teams under Alerts.</p>;
  return (
    <div className="space-y-3">
      {places.length > 0 && (
        <fieldset className="space-y-1.5"><legend className="mb-1 text-sm text-slate-800">{legend}</legend>
          {places.map((p) => <label title="Send a message here when something is wrong" key={p.id} className="flex items-center gap-2 text-sm text-slate-800"><input type="checkbox" checked={picked.includes(p.id)} onChange={(e) => tell.setPicked(e.target.checked ? [...picked, p.id] : picked.filter((x) => x !== p.id))} /> {p.name}</label>)}
        </fieldset>
      )}
      {tell.canEmail && (adding
        ? <EmailSetup ws={s.ws} onDone={(i) => { tell.added(i); setAdding(false); }} onCancel={() => setAdding(false)} />
        : <Btn title="Get a message by email when something is wrong" type="button" data-testid="email-open" onClick={() => setAdding(true)}>+ {places.length ? 'Add an email address' : 'Also send me an email'}</Btn>)}
    </div>
  );
}

/** Email from the person's own mailbox: an address and a password, then a real message to prove it works. */
function EmailSetup({ ws, onDone, onCancel }: { ws: string; onDone: (i: Integration) => void; onCancel: () => void }) {
  const [address, setAddress] = useState('');
  const [password, setPassword] = useState('');
  const [host, setHost] = useState('');
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const box = mailbox(address);
  const ready = !!box && !box.impossible && !!password && !!(box.server || host.trim());
  const go = async () => {
    if (!ready || busy) return;
    setBusy(true); setError(null);
    let made: Integration | undefined;
    try {
      const server = box.server ?? { host: host.trim(), port: '587', security: 'starttls' };
      const sendTo = to.trim() || address.trim();
      made = await integrationsApi.create(ws, {
        kind: 'email', name: `Email to ${sendTo}`.slice(0, 80), events: ['site.check'], // nothing else is sent there unless somebody chooses it
        config: { to: sendTo, from: `healwright <${address.trim()}>`, username: address.trim(), ...server },
        // Services show app passwords in groups of four; the gaps are not part of it.
        secrets: { password: box.appPassword ? password.replace(/\s+/g, '') : password },
      });
      const sent = await integrationsApi.test(ws, made.id);
      if (sent.ok) { onDone(made); return; }
      await integrationsApi.remove(ws, made.id); // no half-working leftovers
      setError(plainMailError(sent.status, sent.detail, box));
    } catch (e) {
      if (made) await integrationsApi.remove(ws, made.id).catch(() => {});
      setError((e as Error).message);
    }
    setBusy(false);
  };
  const field = 'inp !h-9 !text-sm w-full';
  return (
    <div className="space-y-3 rounded-md border border-slate-200 p-4" role="group" aria-label="Email" data-testid="email-setup"
      onKeyDown={(e) => { if (e.key === 'Enter' && e.target instanceof HTMLInputElement) { e.preventDefault(); void go(); } }}>
      <label title="The messages are sent from this address" className="block space-y-1 text-sm text-slate-800"><span>Your email address</span>
        <input className={field} type="email" autoCapitalize="none" spellCheck={false} data-testid="email-address" value={address} onChange={(e) => setAddress(e.target.value)} /></label>
      {box?.impossible && <p className="text-sm text-amber-800" data-testid="email-impossible">{box.impossible}</p>}
      {box && !box.impossible && (
        <>
          {!box.server && (
            <label title="Your email provider calls this the outgoing or SMTP server" className="block space-y-1 text-sm text-slate-800"><span>Outgoing mail server</span>
              <input className={field} autoCapitalize="none" spellCheck={false} placeholder={`mail.${box.name}`} data-testid="email-host" value={host} onChange={(e) => setHost(e.target.value)} />
              <span className="block text-xs text-slate-600">Whoever looks after your email knows it. It is also called “SMTP server”.</span></label>
          )}
          <label className="block space-y-1 text-sm text-slate-800"><span>{box.appPassword ? 'App password' : 'Password of this mailbox'}</span>
            <input title="Stored encrypted and never shown again" className={field} type="password" autoComplete="new-password" data-testid="email-password" value={password} onChange={(e) => setPassword(e.target.value)} />
            {box.appPassword && <span className="block text-xs text-slate-600">{box.name} wants a separate password for this. <a title="Open the page of your email provider in a new tab" className="text-indigo-700 underline" href={box.appPassword.url} target="_blank" rel="noreferrer">Make one here</a> and paste it. {box.appPassword.hint}</span>}</label>
          <label title="Leave empty to send to yourself" className="block space-y-1 text-sm text-slate-800"><span>Send the message to</span>
            <input className={field} autoCapitalize="none" spellCheck={false} placeholder={address.trim()} data-testid="email-to" value={to} onChange={(e) => setTo(e.target.value)} />
            <span className="block text-xs text-slate-600">Leave empty to send it to yourself.</span></label>
        </>
      )}
      {error && <Problem>{error}</Problem>}
      <div className="flex gap-2"><Btn title="Make sure it works before you rely on it" type="button" variant="primary" data-testid="email-save" disabled={!ready || busy} onClick={() => void go()}>{busy ? 'Sending…' : 'Send a test email'}</Btn><Btn type="button" onClick={onCancel}>Not now</Btn></div>
      <p className="text-xs text-slate-600">The password is stored encrypted on this healwright and is never shown again.</p>
    </div>
  );
}
