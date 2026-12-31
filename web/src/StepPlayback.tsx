import { Icon } from './icons';
import { useEffect, useRef, useState } from 'react';

export interface PlaybackFrame {
  /** Step index in the test (0-based). */
  index: number;
  /** Path under /artifacts. */
  shot: string;
  title: string;
  status?: string;
}

interface Props {
  frames: PlaybackFrame[];
  /** Where the frames come from: the last run, or the recording itself. */
  source: 'run' | 'recording';
  /** The run is still going: follow the newest step as it arrives. */
  live?: boolean;
  /** Step index to show; null follows the newest frame. */
  selected: number | null;
  onSelect: (index: number | null) => void;
  onClose: () => void;
}

const STATUS_CLASS: Record<string, string> = {
  passed: 'bg-emerald-500', failed: 'bg-red-500', skipped: 'bg-slate-400', running: 'bg-indigo-500',
};

/**
 * Plays back a recording or a run in the browser area, step by step, from the
 * screenshot taken after each step. Shown when no browser session is open, so
 * the area is not blank after recording stops or while a test runs headless.
 */
export function StepPlayback({ frames, source, live, selected, onSelect, onClose }: Props) {
  const [playing, setPlaying] = useState(false);
  const pos = Math.max(0, selected === null ? frames.length - 1 : frames.findIndex((f) => f.index === selected));
  const frame = frames[pos] ?? frames[frames.length - 1];
  const surface = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!playing) return;
    if (pos >= frames.length - 1) { setPlaying(false); return; }
    const t = setTimeout(() => onSelect(frames[pos + 1].index), 1200);
    return () => clearTimeout(t);
  }, [playing, pos, frames, onSelect]);

  if (!frame) return null;
  const go = (p: number) => { setPlaying(false); const f = frames[Math.max(0, Math.min(frames.length - 1, p))]; if (f) onSelect(f.index); };
  const play = () => { if (pos >= frames.length - 1) onSelect(frames[0].index); setPlaying(true); };

  return (
    <div ref={surface} tabIndex={0} data-testid="playback"
      className="flex-1 min-h-0 flex flex-col gap-2 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
      onKeyDown={(e) => {
        if (e.key === 'ArrowLeft') { e.preventDefault(); go(pos - 1); }
        else if (e.key === 'ArrowRight') { e.preventDefault(); go(pos + 1); }
        else if (e.key === ' ') { e.preventDefault(); if (playing) setPlaying(false); else play(); }
      }}>
      <div className="flex flex-wrap items-center gap-x-2 px-1 text-xs text-slate-600">
        <span className="whitespace-nowrap rounded-full bg-slate-100 px-2 py-0.5 text-2xs text-slate-600" data-testid="playback-source">
          {source === 'run' ? (live ? 'Running: following each step' : 'Last run, step by step') : 'Recording, step by step'}
        </span>
        <span className="min-w-0 flex-1 truncate @max-2xl:order-last @max-2xl:basis-full" data-testid="playback-caption">
          <b>Step {frame.index + 1}</b>{frame.status && <span aria-hidden className={`ml-1.5 mr-1 inline-block w-2 h-2 rounded-full align-middle ${STATUS_CLASS[frame.status] ?? 'bg-slate-400'}`} />}{frame.status ? ` ${frame.status}` : ''} · {frame.title}
        </span>
        <a title="Open this picture in a new tab" className="underline @max-2xl:ml-auto whitespace-nowrap hover:text-slate-900" href={`/artifacts/${frame.shot}`} target="_blank" rel="noreferrer">Open full size</a>
        <button className="btn btn-icon btn-sm hover:bg-slate-100" title="Hide the playback" aria-label="Hide the playback" onClick={onClose}><Icon name="close" /></button>
      </div>
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-md bg-slate-100 p-3">
        <img data-testid="playback-image" src={`/artifacts/${frame.shot}`} alt={`Screenshot after step ${frame.index + 1}`} className="max-w-full max-h-full rounded-sm bg-white object-contain shadow-float" />
      </div>
      <div className="flex items-center gap-2 px-1 text-xs text-slate-600">
        <button title="Previous step" data-testid="playback-prev" className="btn btn-plain btn-icon btn-sm" disabled={pos === 0} onClick={() => go(pos - 1)} aria-label="Previous step"><Icon name="prev" /></button>
        <button title={playing ? 'Stop on this step' : 'Show the steps one after another'} data-testid="playback-play" className="btn btn-primary btn-sm w-20" disabled={frames.length < 2} onClick={() => (playing ? setPlaying(false) : play())}>{playing ? <><Icon name="pause" /> Pause</> : <><Icon name="play" /> Play</>}</button>
        <button title="Next step" data-testid="playback-next" className="btn btn-plain btn-icon btn-sm" disabled={pos >= frames.length - 1} onClick={() => go(pos + 1)} aria-label="Next step"><Icon name="next" /></button>
        <input title="Drag to jump to a step" type="range" className="min-w-0 flex-1 accent-slate-900" min={0} max={Math.max(0, frames.length - 1)} value={pos} aria-label="Step"
          onChange={(e) => go(Number(e.target.value))} />
        <span className="whitespace-nowrap tabular-nums" data-testid="playback-position">{pos + 1} / {frames.length}</span>
      </div>
    </div>
  );
}
