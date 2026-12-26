import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { featuresOff, TOUR_CHAPTERS, type TourChapter, type TourStop } from '@features/tour';
import { Icon } from './icons';
import { PAGE_INFO, PageHeader, type Page } from './nav';
import { Btn } from './panels';
import { useFeatures } from './features';

/**
 * The guided tour: a card that walks through the studio and points at things.
 * What it says is in src/features/tour.ts. What a person has seen is kept in
 * their browser, like the theme and the choice of view.
 */
interface Progress { /** The first-time question was answered. */ asked: boolean; seen: string[] }
export interface TourRun { stops: TourStop[]; at: number; /** Where to go after the last stop. */ then?: Page }

function load(key: string): Progress {
  try {
    const p = JSON.parse(localStorage.getItem(key) ?? '') as Partial<Progress>;
    return { asked: p.asked === true, seen: Array.isArray(p.seen) ? p.seen.filter((x) => typeof x === 'string') : [] };
  } catch { return { asked: false, seen: [] }; }
}

export function useTour(userId: string, view: 'full' | 'simple' = 'full') {
  const key = `hw.tour.${view}.${userId}`;
  const [progress, setProgress] = useState<Progress>(() => load(key));
  const [run, setRun] = useState<TourRun | null>(null);
  useEffect(() => { localStorage.setItem(key, JSON.stringify(progress)); }, [key, progress]);
  const answered = useCallback(() => setProgress((p) => (p.asked ? p : { ...p, asked: true })), []);
  const start = useCallback((stops: TourStop[], then?: Page) => { answered(); if (stops.length) setRun({ stops, at: 0, then }); }, [answered]);
  const move = useCallback((at: number) => setRun((r) => r && { ...r, at }), []);
  const stop = useCallback(() => setRun(null), []);
  const current = run?.stops[run.at];
  useEffect(() => {
    if (current) setProgress((p) => (p.seen.includes(current.id) ? p : { ...p, seen: [...p.seen, current.id] }));
  }, [current]);
  const seen = useMemo(() => new Set(progress.seen), [progress.seen]);
  return { run, current, seen, asked: progress.asked, answered, start, move, stop };
}
export type TourControls = ReturnType<typeof useTour>;

/** While a tour dialog is open the studio behind it can be seen but not used, and Escape closes the dialog. */
function useDialog(onClose: () => void) {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const root = document.getElementById('root')!;
    const before = document.activeElement as HTMLElement | null;
    root.inert = true;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close.current(); };
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('keydown', onKey); root.inert = false; before?.focus?.(); };
  }, []);
}

/** The first-time question. */
export function TourIntro({ full, short, onStart, onClose }: { full: TourStop[]; short: TourStop[]; onStart: (stops: TourStop[]) => void; onClose: () => void }) {
  useDialog(onClose);
  return createPortal(
    <div className="fixed inset-0 z-60 flex items-center justify-center bg-scrim p-4">
      <div role="dialog" aria-modal="true" aria-labelledby="tour-intro-h" data-testid="tour-intro" className="max-h-full w-full max-w-[480px] space-y-4 overflow-auto rounded-xl bg-white p-6 text-sm text-slate-700 shadow-dialog">
        <h2 id="tour-intro-h" className="text-xl font-semibold tracking-tight text-slate-900">Shall we show you around?</h2>
        <p>The tour opens each tool that is switched on in your workspace and says what it is for. Nothing is changed or run, and you can stop at any point.</p>
        <div className="flex flex-wrap gap-2">
          <Btn title="Go through every tool that is switched on" autoFocus variant="primary" data-testid="tour-full" onClick={() => onStart(full)}>Show me everything ({full.length} stops)</Btn>
          <Btn title="Only what you need for a first test" data-testid="tour-short" onClick={() => onStart(short)}>Only the basics ({short.length} stops)</Btn>
          <Btn title="Close this. The tour stays under Settings" data-testid="tour-later" onClick={onClose}>Not now</Btn>
        </div>
        <p className="text-xs text-slate-500">You can play it later from <b>Guided tour</b> under Settings.</p>
      </div>
    </div>,
    document.body,
  );
}

interface Box { left: number; top: number; width: number; height: number }
const byTestId = (id: string) => [...document.querySelectorAll<HTMLElement>(`[data-testid="${CSS.escape(id)}"]`)].find((e) => e.checkVisibility() && e.getClientRects().length);

/** What a stop points at: one control, or a page together with its entry in the menu. */
function lookUp(s: TourStop): { control?: HTMLElement; all: HTMLElement[] } {
  for (const t of s.targets ?? []) { const control = byTestId(t); if (control) return { control, all: [control] }; }
  const menu = byTestId(s.page === 'dashboard' ? 'dashboard-btn' : `nav-${s.page}`);
  const page = [...document.querySelectorAll<HTMLElement>('.page')].find((e) => e.checkVisibility());
  return { all: [menu, page].filter((e): e is HTMLElement => !!e) };
}

const GAP = 12;
/** Beside the control, where there is room; for a page, in its lower right corner. */
function place(card: { width: number; height: number }, near: Box | undefined): { left: number; top: number } {
  const vw = window.innerWidth, vh = window.innerHeight;
  const clamp = (v: number, size: number, max: number) => Math.max(GAP, Math.min(v, max - size - GAP));
  const corner = { left: clamp(vw, card.width, vw), top: clamp(vh, card.height, vh) };
  if (!near) return corner;
  const right = near.left + near.width, bottom = near.top + near.height;
  const left = clamp(near.left + near.width / 2 - card.width / 2, card.width, vw), top = clamp(near.top, card.height, vh);
  if (bottom + GAP + card.height + GAP <= vh) return { left, top: bottom + GAP };
  if (near.top - GAP - card.height >= GAP) return { left, top: near.top - GAP - card.height };
  if (near.left - GAP - card.width >= GAP) return { left: near.left - GAP - card.width, top };
  if (right + GAP + card.width + GAP <= vw) return { left: right + GAP, top };
  return corner;
}

/** The tour itself. `show` brings the studio to where a stop is. */
export function Tour({ tour, show, onFinish }: { tour: TourControls; show: (s: TourStop) => void; onFinish?: (then?: Page) => void }) {
  if (!tour.run || !tour.current) return null;
  return <TourCard run={tour.run} stop={tour.current} move={tour.move} show={show} onClose={tour.stop} onFinish={() => { tour.stop(); onFinish?.(tour.run?.then); }} />;
}

function TourCard({ run, stop, move, show, onClose, onFinish }: { run: TourRun; stop: TourStop; move: (at: number) => void; show: (s: TourStop) => void; onClose: () => void; onFinish: () => void }) {
  useDialog(onClose);
  const card = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<{ boxes: Box[]; at: { left: number; top: number } } | null>(null);
  const last = run.at === run.stops.length - 1;
  const next = () => (last ? onFinish() : move(run.at + 1));
  const back = () => { if (run.at > 0) move(run.at - 1); };
  const keys = useRef({ next, back });
  keys.current = { next, back };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement | null)?.tagName === 'SELECT') return; // arrows choose a chapter there
      // Not past the end: holding the key down should not close the tour.
      if (e.key === 'ArrowRight' && !last) keys.current.next();
      if (e.key === 'ArrowLeft') keys.current.back();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [last]);

  // Pages load, wrap and scroll while the card is open, so what it points at is followed on every frame.
  const showRef = useRef(show);
  showRef.current = show;
  useLayoutEffect(() => {
    showRef.current(stop);
    let frame = 0, before = '', scrolledTo: HTMLElement | undefined, unfolded: HTMLDetailsElement | undefined;
    const follow = () => {
      const fold = stop.unfold ? byTestId(stop.unfold) : undefined;
      if (fold instanceof HTMLDetailsElement && !fold.open && !unfolded) { fold.open = true; unfolded = fold; }
      const { control, all } = lookUp(stop);
      const first = control ?? all[0];
      if (first && first !== scrolledTo) { scrolledTo = first; first.scrollIntoView({ block: control ? 'center' : 'nearest', inline: 'nearest' }); }
      const pad = control ? 5 : 0;
      const boxes = all.map((e) => { const r = e.getBoundingClientRect(); return { left: Math.round(r.left) - pad, top: Math.round(r.top) - pad, width: Math.round(r.width) + 2 * pad, height: Math.round(r.height) + 2 * pad }; });
      const c = card.current!;
      const at = place({ width: c.offsetWidth, height: c.offsetHeight }, control ? boxes[0] : undefined);
      const now = JSON.stringify([boxes, at, window.innerWidth, window.innerHeight]);
      if (now !== before) { before = now; setView({ boxes, at }); }
      frame = requestAnimationFrame(follow);
    };
    follow();
    return () => { cancelAnimationFrame(frame); if (unfolded) unfolded.open = false; };
  }, [stop]);

  const chapters = TOUR_CHAPTERS.filter((c) => run.stops.some((s) => s.chapter === c.id));
  const chapter = TOUR_CHAPTERS.find((c) => c.id === stop.chapter)!;
  const hole = (b: Box) => `M${b.left} ${b.top}h${b.width}v${b.height}h${-b.width}z`;
  return createPortal(
    <div className="fixed inset-0 z-60" data-testid="tour" data-stop={stop.id}>
      <svg aria-hidden className="absolute inset-0 size-full"><path fillRule="evenodd" fill="var(--color-scrim)" d={`M0 0H${window.innerWidth}V${window.innerHeight}H0z${(view?.boxes ?? []).map(hole).join('')}`} /></svg>
      {view?.boxes.slice(0, 1).map((b, i) => <div key={i} aria-hidden data-testid="tour-ring" className="absolute rounded-md ring-2 ring-indigo-500" style={b} />)}
      <div ref={card} role="dialog" aria-modal="true" aria-labelledby="tour-h" aria-describedby="tour-p" data-testid="tour-card" style={view?.at ?? { left: 0, top: 0, visibility: 'hidden' }}
        className="absolute max-h-[calc(100vh-24px)] w-[380px] max-w-[calc(100vw-24px)] space-y-3 overflow-auto rounded-xl bg-white p-4 text-slate-700 shadow-dialog">
        <div className="flex items-center gap-2 text-2xs text-slate-500">
          {chapters.length > 1
            ? <select title="Jump to another chapter" aria-label="Chapter" data-testid="tour-chapter" className="inp !h-7 !w-auto" value={stop.chapter} onChange={(e) => move(run.stops.findIndex((s) => s.chapter === e.target.value))}>
                {chapters.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
              </select>
            : <span>{stop.page === 'simple' ? 'Tour' : chapter.label}</span>}
          <span className="flex-1 tabular-nums" data-testid="tour-count">{run.at + 1} of {run.stops.length}</span>
          <button className="btn btn-sm btn-icon text-slate-500 hover:bg-slate-100" aria-label="Close the tour" title="Close the tour (Esc)" data-testid="tour-close" onClick={onClose}><Icon name="close" size={16} /></button>
        </div>
        <div aria-live="polite" className="space-y-1">
          <h2 id="tour-h" className="text-lg font-semibold tracking-tight text-slate-900">{stop.title}</h2>
          <p id="tour-p" className="text-sm">{stop.text}</p>
        </div>
        <div className="flex items-center gap-2">
          <Btn title="Go to the stop before this one" data-testid="tour-back" disabled={run.at === 0} onClick={back}>Back</Btn>
          <span className="flex-1" />
          <Btn title={last ? 'Close the tour' : 'Go to the next stop'} autoFocus variant="primary" data-testid="tour-next" onClick={next}>{last ? 'Finish' : 'Next'}</Btn>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** Settings > Guided tour: play all of it, a chapter or one stop, and see what is left. */
export function TourPage({ stops, tour, onFeatures }: { stops: TourStop[]; tour: TourControls; onFeatures: () => void }) {
  const on = useFeatures();
  const play = (s: TourStop[]) => tour.start(s, 'tour');
  const left = stops.filter((s) => !tour.seen.has(s.id));
  const off = featuresOff(on);
  const of = (c: TourChapter) => stops.filter((s) => s.chapter === c);
  return (
    <div className="page" data-testid="tour-page">
      <div className="page-body">
        <PageHeader page="tour">
          <span className="text-xs text-slate-500" data-testid="tour-seen">{stops.length - left.length} of {stops.length} seen</span>
          {left.length > 0 && left.length < stops.length && <Btn title="Skip the stops you know already" data-testid="tour-rest" onClick={() => play(left)}>Only what I have not seen ({left.length})</Btn>}
          <Btn title="Start from the first stop" variant="primary" data-testid="tour-replay" onClick={() => play(stops)}><Icon name="play" /> Play the whole tour</Btn>
        </PageHeader>
        {TOUR_CHAPTERS.filter((c) => of(c.id).length).map((c) => (
          <section key={c.id} aria-labelledby={`tour-${c.id}`} className="card">
            <div className="flex items-center gap-3 border-b border-slate-100 px-4 py-2">
              <h2 id={`tour-${c.id}`} className="flex-1 text-sm font-semibold">{c.label}</h2>
              {of(c.id).length > 1 && <Btn title="Show only the stops of this chapter" className="btn-sm" data-testid={`tour-chapter-${c.id}`} aria-label={`Play the chapter ${c.label}`} onClick={() => play(of(c.id))}>Play {of(c.id).length} stops</Btn>}
            </div>
            <ul className="divide-y divide-slate-100">
              {of(c.id).map((s) => (
                <li key={s.id} data-testid={`tour-stop-${s.id}`} data-seen={tour.seen.has(s.id)} className="flex items-start gap-4 px-4 py-3">
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium">{s.title}</div>
                    <p className="text-xs text-slate-600">{s.text}</p>
                  </div>
                  <span className="flex h-7 items-center gap-1 text-xs whitespace-nowrap text-slate-500">{tour.seen.has(s.id) ? <><Icon name="check" /> Seen</> : 'Not seen yet'}</span>
                  <Btn title="Open the page and point at it" aria-label={`Show me: ${s.title}`} onClick={() => play([s])}>Show me</Btn>
                </li>
              ))}
            </ul>
          </section>
        ))}
        {off.length > 0 && (
          <section aria-labelledby="tour-off-h" className="card" data-testid="tour-off">
            <div className="flex items-center gap-3 border-b border-slate-100 px-4 py-2">
              <h2 id="tour-off-h" className="flex-1 text-sm font-semibold">Not switched on here</h2>
              <Btn title="See every feature and whether it is on" className="btn-sm" onClick={onFeatures}>Open {PAGE_INFO.features.label}</Btn>
            </div>
            <p className="px-4 pt-3 text-xs text-slate-600">The tour leaves these out. They join it when they are switched on.</p>
            <ul className="space-y-1.5 px-4 py-3 text-xs text-slate-600">
              {off.map((f) => <li key={f.id}><span className="font-medium text-slate-800">{f.label}.</span> {f.blurb}</li>)}
            </ul>
          </section>
        )}
      </div>
    </div>
  );
}
