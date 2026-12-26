import { useCallback, useEffect, useRef, useState } from 'react';
import type { Action, Assertion, ElementTarget } from '@model/actions';
import { plainAction, plainCheck, plainUrl } from '@model/plain';
import { api, type CheckIdea } from '../api';
import { FileChooserDialog, SelectOptions, toBase64 } from '../pageDialogs';
import { BrowserView } from '../BrowserView';
import { Icon, type IconName } from '../icons';
import { Btn, Modal } from '../panels';
import type { Shared } from './SimpleApp';
import { BackLink, Problem } from './parts';
import { openSimple } from './view';

interface Recipe { id: string; icon: IconName; label: string; name: string; hints: string[] }
const RECIPES: Recipe[] = [
  { id: 'signin', icon: 'lock', label: 'Sign in', name: 'Sign in', hints: ['Go to the sign-in page.', 'Type the user name and password.', 'Press the sign-in button and wait until you are in.', 'If you can, use an account made for testing, not your own.'] },
  { id: 'form', icon: 'edit', label: 'Send a form', name: 'Contact form', hints: ['Go to the form.', 'Fill it in the way a visitor would.', 'Send it and wait for the “thank you”.', 'The form is really sent, now and on every check. Write “Test” in it, so nobody is confused.'] },
  { id: 'search', icon: 'target', label: 'Search for something', name: 'Search', hints: ['Type a word that always has results.', 'Start the search and wait for the results.'] },
  { id: 'buy', icon: 'package', label: 'Fill a basket', name: 'Basket', hints: ['Open a product that is always in stock.', 'Put it in the basket, then open the basket.', 'Stop there. Do not pay: every check would place a real order.'] },
  { id: 'open', icon: 'navigate', label: 'Something else', name: '', hints: ['Do it slowly, one thing after the other, the way you always do.', 'Whatever you do here really happens on the website, now and on every check.'] },
];

type Phase = 'choose' | 'show' | 'confirm' | 'saving';
type Choice = { kind: 'idea'; i: number } | { kind: 'pick' } | { kind: 'words' } | { kind: 'none' };
type Pick = { target: ElementTarget; text?: string; pageAlias: string };

const stepId = () => `step-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
/** The whole page, for "these words are somewhere on it". */
const BODY: ElementTarget = { tagName: 'body', selectors: [{ strategy: 'css', value: 'body', score: 30 }] };
const withProtocol = (u: string) => (/^(localhost|127\.0\.0\.1)([:/]|$)/i.test(u) ? `http://${u}` : u);

/** Show it once: do the thing in the browser on the left, then say what tells you it worked. */
export function RecordPage({ s, testId }: { s: Shared; testId?: string }) {
  const old = testId ? s.tests?.find((t) => t.id === testId) : undefined;
  const [recipe, setRecipe] = useState<Recipe | null>(null);
  const [url, setUrl] = useState('');
  const [phase, setPhase] = useState<Phase>('choose');
  const [session, setSession] = useState<{ id: string; viewport: { width: number; height: number } } | null>(null);
  const [actions, setActions] = useState<Action[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState('record');
  const [ideas, setIdeas] = useState<CheckIdea[]>([]);
  const [choice, setChoice] = useState<Choice>({ kind: 'none' });
  const [picked, setPicked] = useState<Pick | null>(null);
  const [words, setWords] = useState('');
  const [name, setName] = useState('');
  const [remember, setRemember] = useState(false);
  const [selectOpen, setSelectOpen] = useState<any>(null);
  const [chooser, setChooser] = useState<{ id: string; multiple: boolean } | null>(null);
  useEffect(() => {
    if (!old || url) return;
    setName(old.name); setRecipe(RECIPES.at(-1)!);
    let current = true;
    api.test(old.id).then((t) => {
      const nav = t.actions.find((a) => a.type === 'navigate');
      if (current) setUrl((typed) => typed || (nav?.type === 'navigate' ? nav.url : t.startUrl ?? ''));
    }).catch((e) => { if (current) setError((e as Error).message); });
    return () => { current = false; };
  }, [old?.id]);

  const sid = useRef<string | null>(null);
  const early = useRef(new Map<string, Action[]>()); // messages can arrive before the reply that names the session
  const frames = useRef(new Map<string, string>());
  const sink = useRef<((d: string) => void) | undefined>(undefined);
  const registerFrameSink = useCallback((fn: (d: string) => void) => { sink.current = fn; const last = sid.current && frames.current.get(sid.current); if (last) fn(last); }, []);
  useEffect(() => s.listen((m) => {
    if (m.t === 'actions') { early.current.set(m.sessionId, m.actions); if (m.sessionId === sid.current) setActions(m.actions); }
    if (m.t === 'frame' && (m.sessionId === sid.current || !sid.current)) { frames.current.set(m.sessionId, m.data); if (m.sessionId === sid.current) sink.current?.(m.data); }
    if (m.sessionId !== sid.current || !sid.current) return;
    if (m.t === 'mode') setMode(m.mode);
    else if (m.t === 'selectOpen') setSelectOpen(m);
    else if (m.t === 'fileChooser') setChooser({ id: m.id, multiple: m.multiple });
    else if (m.t === 'pick') {
      setPicked({ target: m.target, text: (m.snapshot?.text as string | undefined)?.replace(/\s+/g, ' ').trim(), pageAlias: m.pageAlias });
      setChoice({ kind: 'pick' });
      void api.mode(m.sessionId, 'paused').catch(() => {});
    } else if (m.t === 'sessionClosed') { sid.current = null; setSession(null); setPhase((p) => (p === 'saving' ? p : 'choose')); setError((e) => e ?? 'The browser was closed. Please start again.'); }
  }), [s.listen]);
  // Leaving the page, or closing the tab, closes the browser that was opened for it.
  useEffect(() => {
    const bye = () => { if (sid.current) { api.stopSessionOnExit(sid.current); sid.current = null; } };
    window.addEventListener('pagehide', bye);
    return () => { window.removeEventListener('pagehide', bye); bye(); };
  }, []);

  const act = async (fn: () => Promise<void>) => { setBusy(true); setError(null); try { await fn(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); } };
  const start = () => act(async () => {
    const r = await api.startSession(withProtocol(url.trim()), undefined, false, s.ws);
    sid.current = r.id;
    setActions(early.current.get(r.id) ?? []); setMode('record'); setSession({ id: r.id, viewport: r.viewport }); setPhase('show');
    if (!name) setName(recipe?.name ? `${recipe.name} on ${plainUrl(withProtocol(url.trim()).replace(/^(?!https?:)/, 'https://')).split('/')[0]}` : '');
  });
  const done = () => act(async () => {
    // First the ideas (they wait for the last step to arrive), then pause, so clicks no longer count.
    const { ideas: found } = await api.checkIdeas(sid.current!);
    await api.mode(sid.current!, 'paused');
    setIdeas(found); setChoice(found.length ? { kind: 'idea', i: 0 } : { kind: 'words' }); setPhase('confirm');
  });
  const back = () => act(async () => { await api.mode(sid.current!, 'record'); setPhase('show'); });
  const startOver = () => act(async () => { const id = sid.current; sid.current = null; if (id) await api.stopSession(id); setSession(null); setActions([]); setPicked(null); setPhase('choose'); });

  const check = (): { assertion: Assertion; target: ElementTarget; pageAlias: string } | null => {
    if (choice.kind === 'idea') { const i = ideas[choice.i]; return i ? { target: i.target, pageAlias: i.pageAlias, assertion: i.kind === 'text' ? { kind: 'containsText', expected: i.text } : { kind: 'visible' } } : null; }
    if (choice.kind === 'pick' && picked) return { target: picked.target, pageAlias: picked.pageAlias, assertion: picked.text ? { kind: 'containsText', expected: picked.text.slice(0, 120) } : { kind: 'visible' } };
    if (choice.kind === 'words' && words.trim()) return { target: BODY, pageAlias: actions.at(-1)?.pageAlias ?? 'page', assertion: { kind: 'containsText', expected: words.trim() } };
    return null;
  };
  const ready = !!name.trim() && (choice.kind === 'none' || !!check());
  const save = () => act(async () => {
    const id = sid.current!;
    const c = check();
    setPhase('saving');
    try {
      if (c) await api.addSessionAction(id, { id: stepId(), type: 'assert', assertion: c.assertion, target: c.target, pageAlias: c.pageAlias, timestamp: Date.now(), metadata: {} } as Partial<Action>);
      const t = await api.saveSession(id, name.trim(), old?.id, hasPassword && s.on('remember') ? remember : undefined);
      sid.current = null;
      await api.stopSession(id).catch(() => {});
      await s.reload();
      await api.run(t.id, {});
      openSimple(`check/${t.id}`);
    } catch (e) { setPhase('confirm'); throw e; }
  });
  const hasPassword = actions.some((a) => a.type === 'fill' && !!a.secretVariable);

  if (!s.canEdit) return <div className="space-y-4"><BackLink /><p className="text-sm text-slate-600">You can look at checks in this workspace, but not make them. Ask an owner if you need to.</p></div>;

  if (phase === 'choose') {
    return (
      <div className="mx-auto max-w-[760px] space-y-6">
        <BackLink />
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">{old ? `Show us again: ${old.name}` : 'Show us once'}</h1>
          <p className="text-sm text-slate-600">{old ? 'What you do now replaces the old steps.' : 'A browser opens on this page. You do the thing, we remember it.'}</p>
        </div>
        {error && <Problem>{error}</Problem>}
        <form className="space-y-6" onSubmit={(e) => { e.preventDefault(); void start(); }}>
          {!old && (
            <fieldset className="space-y-2">
              <legend className="mb-2 text-sm font-semibold text-slate-900">What should keep working?</legend>
              <div className="grid gap-2 sm:grid-cols-2">
                {RECIPES.map((r) => (
                  <label title={r.label} key={r.id} className={`card flex cursor-pointer items-center gap-3 p-3.5 text-sm font-medium ${recipe?.id === r.id ? 'border-indigo-500 bg-indigo-50 text-indigo-900' : 'text-slate-800 hover:border-slate-400'}`}>
                    <input type="radio" name="recipe" value={r.id} data-testid={`recipe-${r.id}`} checked={recipe?.id === r.id} onChange={() => { setRecipe(r); setName(''); }} />
                    <Icon name={r.icon} size={18} /> {r.label}
                  </label>
                ))}
              </div>
            </fieldset>
          )}
          <label title="The address you type in your browser" className="block space-y-1.5"><span className="text-sm font-semibold text-slate-900">On which website?</span>
            <input className="inp !h-10 !text-sm" data-testid="record-url" placeholder="example.com" autoCapitalize="none" autoCorrect="off" spellCheck={false} value={url} onChange={(e) => setUrl(e.target.value)} />
          </label>
          <Btn title="Opens the website here, so you can show us" variant="primary" type="submit" className="!h-10 !px-5 !text-sm" data-testid="record-start" disabled={busy || !url.trim() || !recipe}>{busy ? 'Opening the browser…' : 'Open the browser'}</Btn>
        </form>
      </div>
    );
  }

  const option = (on: boolean, label: React.ReactNode, onPick: () => void, testid: string) => (
    <label title="This is how the check knows that it worked" className={`flex cursor-pointer items-start gap-2.5 rounded-md border p-2.5 text-sm ${on ? 'border-indigo-500 bg-indigo-50 text-indigo-900' : 'border-slate-200 text-slate-800 hover:border-slate-400'}`}>
      <input type="radio" name="worked" className="mt-0.5" checked={on} onChange={onPick} data-testid={testid} /><span className="min-w-0 [overflow-wrap:anywhere]">{label}</span>
    </label>
  );
  return (
    <div className="@container">
      <div className="flex flex-col gap-5 @4xl:flex-row">
        <div className="flex aspect-[16/10] min-w-0 flex-col @4xl:sticky @4xl:top-0 @4xl:flex-[2] @4xl:self-start">
          <BrowserView sessionId={session?.id ?? null} viewport={session?.viewport ?? { width: 1280, height: 800 }} send={s.send} registerFrameSink={registerFrameSink} mode={mode === 'assert' ? 'pointing' : 'record'} />
        </div>
        <div className="min-w-0 space-y-5 @4xl:max-w-[400px] @4xl:flex-1">
          {error && <Problem>{error}</Problem>}
          {phase === 'show' && (
            <>
              <div className="space-y-2">
                <h1 className="text-lg font-semibold text-slate-900">Now do it in the browser</h1>
                <p className="text-sm text-slate-600">Click and type in the picture of the website, just like in a normal browser.</p>
                <ul className="list-disc space-y-1 pl-5 text-sm text-slate-600">{recipe?.hints.map((h) => <li key={h}>{h}</li>)}</ul>
              </div>
              <div className="space-y-2">
                <h2 className="text-sm font-semibold text-slate-900">What we noted</h2>
                <Steps actions={actions} />
              </div>
              <div className="flex flex-wrap gap-2">
                <Btn title="Next we ask how to tell that it worked" variant="primary" className="!h-10 !px-5 !text-sm" data-testid="record-done" disabled={busy || actions.length < 1} onClick={() => void done()}>I am done</Btn>
                <Btn title="Forget what you did and begin again" className="!h-10 !text-sm" disabled={busy} onClick={() => void startOver()}>Start over</Btn>
              </div>
            </>
          )}
          {(phase === 'confirm' || phase === 'saving') && (
            <>
              <fieldset className="space-y-2" disabled={phase === 'saving'}>
                <legend className="mb-1 text-lg font-semibold text-slate-900">What tells you it worked?</legend>
                <p className="text-sm text-slate-600">We look for this every time. If it is not there, we tell you.</p>
                {ideas.map((i, n) => <div key={i.text}>{option(choice.kind === 'idea' && choice.i === n, i.kind === 'text' ? <>The page says “{i.text}”</> : <>{plainCheck({ kind: 'visible' }, i.target)}</>, () => setChoice({ kind: 'idea', i: n }), `worked-idea-${n}`)}</div>)}
                {picked && option(choice.kind === 'pick', picked.text ? <>The page says “{picked.text.slice(0, 120)}”</> : plainCheck({ kind: 'visible' }, picked.target), () => setChoice({ kind: 'pick' }), 'worked-pick')}
                {option(choice.kind === 'words', 'The page shows these words:', () => setChoice({ kind: 'words' }), 'worked-words')}
                {choice.kind === 'words' && <input title="The check passes when the page shows these words" className="inp !h-9 !text-sm" autoFocus aria-label="Words the page shows" data-testid="worked-text" placeholder="Thank you for your message" value={words} onChange={(e) => setWords(e.target.value)} />}
                {option(choice.kind === 'none', 'Nothing special. It is enough that every step can be done', () => setChoice({ kind: 'none' }), 'worked-none')}
                <Btn title="Click the part of the page that shows it worked" onClick={() => void act(async () => { await api.mode(sid.current!, mode === 'assert' ? 'paused' : 'assert'); })} data-testid="worked-point"><Icon name="target" /> {mode === 'assert' ? 'Cancel. Do not point at anything' : 'Point at something in the browser'}</Btn>
                {mode === 'assert' && <p role="status" className="text-sm text-indigo-700">Click the thing in the browser that should be there every time.</p>}
              </fieldset>
              <label title="What you want to call this check" className="block space-y-1.5"><span className="text-sm font-semibold text-slate-900">Name of this check</span>
                <input className="inp !h-9 !text-sm" data-testid="check-name" maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />
              </label>
              {hasPassword && s.on('remember') && (
                <label title="Without it, the check asks you for the password each time" className="card flex cursor-pointer items-start gap-2.5 p-3 text-sm text-slate-800">
                  <input type="checkbox" className="mt-0.5" data-testid="remember-password" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
                  <span>Remember the password for this check<span className="mt-0.5 block text-xs text-slate-600">Stored encrypted and only typed into the same website. Everyone who can edit this workspace can run the check with it. Without this, the check stops working when healwright restarts.</span></span>
                </label>
              )}
              <div className="flex flex-wrap gap-2">
                <Btn title="Save the check and run it once" variant="primary" className="!h-10 !px-5 !text-sm" data-testid="check-save" disabled={busy || !ready} onClick={() => void save()}>{phase === 'saving' ? 'Saving…' : 'Save and try it'}</Btn>
                <Btn title="Go back to the website and carry on" className="!h-10 !text-sm" disabled={busy} onClick={() => void back()}>Back, I was not done</Btn>
              </div>
            </>
          )}
        </div>
      </div>
      {selectOpen && session && (
        <Modal title="Choose one" onClose={() => setSelectOpen(null)}>
          <SelectOptions sel={selectOpen} onPick={(values) => { void api.select(session.id, selectOpen.target, values, selectOpen.pageAlias).catch((e) => setError(e.message)); setSelectOpen(null); }} />
        </Modal>
      )}
      {chooser && session && <FileChooserDialog multiple={chooser.multiple} onCancel={() => setChooser(null)} onFiles={(files) => void act(async () => {
        await api.fileChooser(session.id, chooser.id, await Promise.all(files.map(async (f) => ({ name: f.name, dataBase64: await toBase64(f) }))));
        setChooser(null);
      })} />}
    </div>
  );
}

function Steps({ actions }: { actions: Action[] }) {
  const end = useRef<HTMLLIElement>(null);
  useEffect(() => { end.current?.scrollIntoView({ block: 'nearest' }); }, [actions.length]);
  if (!actions.length) return <p className="text-sm text-slate-500">Nothing yet.</p>;
  return (
    <ol className="card max-h-64 divide-y divide-slate-200 overflow-y-auto text-sm" data-testid="noted-steps">
      {actions.map((a, i) => <li key={a.id} ref={i === actions.length - 1 ? end : undefined} className="px-3 py-2 text-slate-700 [overflow-wrap:anywhere]">{i + 1}. {plainAction(a)}</li>)}
    </ol>
  );
}
