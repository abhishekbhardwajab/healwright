import { useEffect, useState } from 'react';
import { earlierCheck, siteChanges, siteMessage, siteVerdict, type SiteChanges, type FindingLevel, type SiteFinding } from '@sitecheck/types';
import { plainUrl } from '@model/plain';
import { integrationsApi, siteCheckApi, type Integration, type SiteCheck } from '../api';
import { Icon } from '../icons';
import { Btn } from '../panels';
import type { Shared } from './SimpleApp';
import { artifact, BackLink, MessageBox, Problem, ToneIcon, Verdict, when, type Tone } from './parts';
import { openSimple } from './view';

const GROUPS: Array<{ level: FindingLevel; label: string; tone: Tone }> = [
  { level: 'broken', label: 'Broken for visitors', tone: 'bad' },
  { level: 'fix', label: 'Worth fixing', tone: 'ok' },
  { level: 'tip', label: 'Could be better', tone: 'tip' },
];

/** Result of a website check-up, filling in while it runs. */
export function SitePage({ s, id }: { s: Shared; id: string }) {
  const live = s.checks.find((c) => c.id === id);
  const [own, setOwn] = useState<SiteCheck | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { siteCheckApi.get(s.ws, id).then(setOwn).catch((e) => setError((e as Error).message)); }, [s.ws, id]);
  const [phone, setPhone] = useState(false);
  const c = live ?? own;
  if (!c) return <div className="space-y-4"><BackLink />{error ? <Problem>{/not found/i.test(error) ? 'This check-up was deleted.' : error}</Problem> : <p className="text-sm text-slate-500">Loading…</p>}</div>;
  const running = c.status === 'running';
  const v = siteVerdict(c);
  const earlier = earlierCheck(s.checks, c);
  const changes = earlier && !running ? siteChanges(earlier, c) : undefined;
  const again = async () => { try { setError(null); openSimple(`site/${(await siteCheckApi.start(s.ws, c.url)).id}`); } catch (e) { setError((e as Error).message); } };
  const remove = async () => { try { await siteCheckApi.remove(s.ws, c.id); await s.reload(); openSimple(); } catch (e) { setError((e as Error).message); } };
  const stop = () => void siteCheckApi.stop(s.ws, c.id).then(setOwn).catch((e) => setError((e as Error).message));

  return (
    <div className="space-y-6" data-testid="site-page" data-status={c.status}>
      <BackLink />
      <div className="space-y-1">
        <h1 className="text-lg font-semibold text-slate-900 [overflow-wrap:anywhere]">{plainUrl(c.url)}</h1>
        <p className="text-xs text-slate-600">Checked {when(c.startedAt)}</p>
      </div>
      {error && <Problem>{error}</Problem>}
      <section className="card space-y-4 p-5">
        <Verdict tone={running ? 'busy' : v.tone} title={v.text}>
          {running ? <p>{c.doing ?? 'Starting'}. This takes about a minute; you can leave this page and come back.</p>
            : c.blocked ? <p>That does not mean it is broken. Many sites turn automatic visitors away. If it is your site, ask whoever looks after it to let healwright in.</p>
              : c.error ? <p>{c.error}.</p>
                : <p>We looked at {c.pages.length} page{c.pages.length === 1 ? '' : 's'}{c.linksChecked ? ` and tried ${c.linksChecked} more link${c.linksChecked === 1 ? '' : 's'}` : ''}{c.cutShort ? '. Then our time was up, so there may be more' : c.status === 'stopped' ? ' before it was stopped' : ''}.</p>}
        </Verdict>
        {s.canEdit && (
          <div className="flex flex-wrap gap-2">
            {running ? <Btn onClick={stop} data-testid="site-stop">Stop</Btn> : <Btn variant="primary" onClick={() => void again()} data-testid="site-again">Check again</Btn>}
            {!running && <Btn onClick={() => void remove()}>Delete this result</Btn>}
          </div>
        )}
      </section>

      {changes && <Changes c={changes} since={earlier!.startedAt} />}

      {!running && !c.blocked && c.pages.length > 0 && <Weekly s={s} url={c.url} />}

      {GROUPS.map((g) => {
        const list = c.findings.filter((f) => f.level === g.level);
        return !list.length ? null : (
          <section key={g.level} className="space-y-2">
            <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-900"><ToneIcon tone={g.tone} /> {g.label}</h2>
            <ul className="card divide-y divide-slate-200">{list.map((f) => <Finding key={f.kind} f={f} />)}</ul>
          </section>
        );
      })}
      {!running && c.findings.length > 0 && <MessageBox title="Send this to whoever looks after the website" text={siteMessage(c)} />}

      {c.pages.length > 0 && (
        <section className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-900">Pages we looked at</h2>
            {c.pages.some((p) => p.phone) && (
              <div className="seg" role="group" aria-label="Screen size of the pictures">
                <button type="button" aria-pressed={!phone} onClick={() => setPhone(false)}>Computer</button>
                <button type="button" aria-pressed={phone} data-testid="pages-phone" onClick={() => setPhone(true)}>Phone</button>
              </div>
            )}
          </div>
          <ul className="grid gap-4 sm:grid-cols-2">
            {c.pages.map((p) => (
              <li key={p.url} className="card overflow-hidden">
                {phone && p.phone ? <div className="border-b border-slate-200 bg-slate-100 py-3"><img src={artifact(p.phone)} alt={`${p.title || plainUrl(p.url)} on a phone-sized screen`} loading="lazy" className="mx-auto aspect-[390/844] h-96 rounded-md border border-slate-200" /></div> : p.shot && <img src={artifact(p.shot)} alt="" loading="lazy" className="aspect-[16/10] w-full border-b border-slate-200 object-cover object-top" />}
                <div className="space-y-0.5 p-3">
                  <p className="truncate text-xs font-medium text-slate-900">{p.title || 'No title'}</p>
                  <a className="block truncate text-2xs text-slate-600 underline" href={p.url} target="_blank" rel="noreferrer">{plainUrl(p.url)}</a>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

/** "Check this every week": nothing to choose but who gets a message. */
function Weekly({ s, url }: { s: Shared; url: string }) {
  const watch = s.watches.find((w) => w.url === url);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [places, setPlaces] = useState<Integration[]>([]);
  const [tell, setTell] = useState<string[]>([]);
  useEffect(() => {
    if (!s.on('alerts') || !s.canEdit) return;
    // Only the ones that can carry this message: an issue tracker cannot.
    Promise.all([integrationsApi.list(s.ws), integrationsApi.providers()])
      .then(([l, p]) => setPlaces(l.filter((x) => x.enabled && p.providers.find((k) => k.kind === x.kind)?.supportedEvents.includes('site.check')))).catch(() => {});
  }, [s.ws]);
  const act = async (fn: () => Promise<unknown>) => { setBusy(true); setError(null); try { await fn(); await s.reload(); setOpen(false); } catch (e) { setError((e as Error).message); } finally { setBusy(false); } };
  if (!watch && !s.canEdit) return null;
  const next = watch && new Date(watch.nextAt);
  return (
    <section className="card space-y-3 p-5" data-testid={watch ? 'weekly-on' : 'weekly-off'}>
      <div className="flex flex-wrap items-center gap-3">
        <Icon name="calendar" size={18} className="text-slate-600" />
        <div className="min-w-0 flex-1 basis-60 text-sm">
          <p className="font-medium text-slate-900">{next ? `Checked every ${next.toLocaleDateString('en', { weekday: 'long' })}, around ${next.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : 'Check this website every week'}</p>
          <p className="text-slate-600">{watch ? `${watch.notify.length ? 'We send a message only when something new is wrong, or when the website works again.' : 'The results appear on the start page.'} If healwright is not running then, it checks as soon as it is.` : 'We do it by ourselves and show you what changed.'}</p>
          {watch?.problem && <p className="text-red-700">The last one did not start: {watch.problem}</p>}
          {watch?.recheckAt && <p className="text-amber-800">The website did not open. We try again in a few minutes to be sure.</p>}
        </div>
        {watch ? s.canEdit && <Btn disabled={busy} data-testid="weekly-stop" onClick={() => void act(() => siteCheckApi.unwatch(s.ws, watch.id))}>Stop this</Btn>
          : !open && <Btn disabled={busy} data-testid="weekly-start" onClick={() => (places.length ? setOpen(true) : void act(() => siteCheckApi.watch(s.ws, url, [])))}>Check it every week</Btn>}
      </div>
      {open && !watch && (
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); void act(() => siteCheckApi.watch(s.ws, url, tell)); }}>
          <fieldset className="space-y-1.5"><legend className="mb-1 text-sm text-slate-800">Send a message when something new is wrong:</legend>
            {places.map((p) => <label key={p.id} className="flex items-center gap-2 text-sm text-slate-800"><input type="checkbox" checked={tell.includes(p.id)} onChange={(e) => setTell(e.target.checked ? [...tell, p.id] : tell.filter((x) => x !== p.id))} /> {p.name}</label>)}
          </fieldset>
          <div className="flex gap-2"><Btn variant="primary" type="submit" data-testid="weekly-confirm" disabled={busy}>Check it every week</Btn><Btn type="button" onClick={() => setOpen(false)}>Cancel</Btn></div>
        </form>
      )}
      {error && <Problem>{error}</Problem>}
    </section>
  );
}

function Changes({ c, since }: { c: SiteChanges; since: number }) {
  const list = (title: string, items: SiteChanges['fresh'], tone: Tone) => items.length > 0 && (
    <div className="space-y-1.5">
      <h3 className="flex items-center gap-2 text-sm font-medium text-slate-900"><ToneIcon tone={tone} /> {title} ({items.length})</h3>
      <ul className="space-y-1 pl-9 text-sm text-slate-600">{items.slice(0, 5).map((x, i) => <li key={i} className="[overflow-wrap:anywhere]">{x.title}: {x.place.what ?? plainUrl(x.place.page)}</li>)}{items.length > 5 && <li>and {items.length - 5} more</li>}</ul>
    </div>
  );
  return (
    <section className="card space-y-3 p-5" data-testid="site-changes">
      <h2 className="text-sm font-semibold text-slate-900">Since the last check-up, {when(since)}</h2>
      {!c.fresh.length && !c.gone.length ? <p className="text-sm text-slate-600">Nothing changed on the pages we looked at both times.</p> : <>{list('New', c.fresh, 'ok')}{list('No longer there', c.gone, 'good')}</>}
    </section>
  );
}

function Finding({ f }: { f: SiteFinding }) {
  return (
    <li className="space-y-1 px-4 py-3" data-testid={`finding-${f.kind}`}>
      <p className="text-sm font-medium text-slate-900">{f.title}{f.count > 1 ? ` (${f.count})` : ''}</p>
      <p className="text-sm text-slate-600">{f.why} {f.next}</p>
      <details>
        <summary className="text-xs text-indigo-700">Show where</summary>
        <ul className="mt-1.5 space-y-1.5 text-xs text-slate-600">
          {f.places.map((p, i) => (
            <li key={i} className="[overflow-wrap:anywhere]">
              {p.what && <span className="block text-slate-800">{p.what}</span>}
              <span>on <a className="underline" href={p.page} target="_blank" rel="noreferrer">{plainUrl(p.page)}</a></span>
            </li>
          ))}
          {f.count > f.places.length && <li>and {f.count - f.places.length} more</li>}
        </ul>
      </details>
    </li>
  );
}
