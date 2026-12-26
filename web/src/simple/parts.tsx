import { useState } from 'react';
import { Icon, type IconName } from '../icons';
import { Btn } from '../panels';

export type Tone = 'good' | 'ok' | 'bad' | 'unknown' | 'busy' | 'tip';
const TONE: Record<Tone, { cls: string; icon: IconName }> = {
  good: { cls: 'bg-emerald-100 text-emerald-800', icon: 'check' },
  ok: { cls: 'bg-amber-100 text-amber-800', icon: 'warn' },
  bad: { cls: 'bg-red-100 text-red-800', icon: 'close' },
  unknown: { cls: 'bg-slate-100 text-slate-600', icon: 'clock' },
  tip: { cls: 'bg-slate-100 text-slate-600', icon: 'idea' },
  busy: { cls: 'bg-indigo-100 text-indigo-800', icon: 'reload' },
};

export function ToneIcon({ tone, size = 'md' }: { tone: Tone; size?: 'md' | 'lg' }) {
  const t = TONE[tone];
  return <span aria-hidden className={`flex shrink-0 items-center justify-center rounded-full ${t.cls} ${size === 'lg' ? 'size-11' : 'size-7'}`}><Icon name={t.icon} size={size === 'lg' ? 22 : 15} className={tone === 'busy' ? 'motion-safe:animate-spin' : ''} /></span>;
}

/** The answer, first and large. */
export function Verdict({ tone, title, children }: { tone: Tone; title: string; children?: React.ReactNode }) {
  return (
    <div className="flex items-start gap-4" role="status" data-testid="verdict" data-tone={tone}>
      <ToneIcon tone={tone} size="lg" />
      <div className="min-w-0 flex-1 space-y-1">
        <h2 className="text-xl font-semibold tracking-tight text-slate-900 [overflow-wrap:anywhere]">{title}</h2>
        {children && <div className="text-sm text-slate-600">{children}</div>}
      </div>
    </div>
  );
}

export function BackLink({ children = 'Back to start' }: { children?: string }) {
  return <a title="Leave this page and go to the first one" href="#/simple" className="inline-flex items-center gap-1.5 text-xs text-slate-600 hover:text-slate-900"><Icon name="back" /> {children}</a>;
}

/** Text ready to paste into an email or chat. */
export function MessageBox({ text, title }: { text: string; title: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); setState('copied'); } catch { setState('failed'); }
  };
  return (
    <details className="card p-4" data-testid="message-box" open={state === 'failed' || undefined}>
      <summary title="Show a text you can paste into an email or chat" className="text-sm font-medium text-slate-900">{title}</summary>
      <div className="mt-3 space-y-3">
        <pre data-testid="message-text" className="max-h-80 overflow-auto rounded-md bg-slate-100 p-3 font-sans text-xs whitespace-pre-wrap text-slate-800 [overflow-wrap:anywhere]">{text}</pre>
        <div className="flex items-center gap-3">
          <Btn title="Then paste it into an email or chat" onClick={() => void copy()} data-testid="copy-message"><Icon name="copy" /> {state === 'copied' ? 'Copied' : 'Copy the message'}</Btn>
          {state === 'failed' && <span className="text-xs text-slate-600">Your browser did not allow copying. Select the text and copy it yourself.</span>}
        </div>
      </div>
    </details>
  );
}

export function Problem({ children }: { children: React.ReactNode }) {
  return <p role="alert" className="flex items-start gap-2 rounded-md bg-red-50 p-3 text-sm text-red-800"><Icon name="warn" className="mt-0.5" /><span className="min-w-0 [overflow-wrap:anywhere]">{children}</span></p>;
}

export const when = (ts: number) => {
  const d = new Date(ts), today = new Date();
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (d.toDateString() === today.toDateString()) return `today at ${time}`;
  if (d.toDateString() === new Date(today.getTime() - 86_400_000).toDateString()) return `yesterday at ${time}`;
  return `${d.toLocaleDateString([], { day: 'numeric', month: 'long' })} at ${time}`;
};

export const artifact = (path: string) => `/artifacts/${path.split('/').map(encodeURIComponent).join('/')}`;
