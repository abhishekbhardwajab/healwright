import { Icon } from './icons';
import { useEffect, useRef } from 'react';

interface Props {
  sessionId: string | null;
  viewport: { width: number; height: number };
  send: (m: unknown) => void;
  registerFrameSink: (fn: (data: string) => void) => void;
  mode: string;
  /** The session records in a live browser window; this view mirrors it. */
  live?: boolean;
  windowClosed?: boolean;
  /** Touch device (emulated phone or native app): clicks are taps, drags are swipes. */
  touch?: string;
}

/**
 * Remote browser viewer: renders the CDP screencast and forwards mouse and
 * keyboard input to the real Chromium page, where Playwright dispatches it as
 * trusted input (so the injected recorder sees genuine user events).
 */
export function BrowserView({ sessionId, viewport, send, registerFrameSink, mode, live, windowClosed, touch }: Props) {
  const img = useRef<HTMLImageElement>(null);
  const lastMove = useRef(0);

  useEffect(() => {
    // Web sessions stream JPEG; native app sessions send PNG screenshots.
    registerFrameSink((data) => { if (img.current) img.current.src = `data:image/${data.startsWith('iVBOR') ? 'png' : 'jpeg'};base64,${data}`; });
  }, [registerFrameSink]);

  const pos = (e: React.MouseEvent | React.WheelEvent) => {
    const r = img.current!.getBoundingClientRect();
    return { x: ((e.clientX - r.left) * viewport.width) / r.width, y: ((e.clientY - r.top) * viewport.height) / r.height };
  };
  const input = (ev: Record<string, unknown>) => sessionId && send({ t: 'input', sessionId, ev });
  const btn = (b: number) => (b === 2 ? 'right' : b === 1 ? 'middle' : 'left');

  if (!sessionId) {
    return (
      <div className="flex-1 flex items-center justify-center text-slate-500 text-sm bg-slate-50 rounded-md p-6">
        <div className="max-w-sm text-center space-y-1">
          <div className="empty-icon mx-auto"><Icon name="studio" size={20} /></div>
          <p className="font-medium text-slate-700">The browser opens here when you record</p>
          <p className="text-xs">Enter any URL above and press Record. Pick a phone to test the mobile site, or an Android/iOS app. Tick "Live window" to record in a real browser window instead of this view.</p>
        </div>
      </div>
    );
  }
  return (
    <div
      tabIndex={0}
      data-testid="browser-surface"
      className={`relative outline-none flex-1 min-h-0 flex items-start justify-center bg-slate-100 rounded-md overflow-hidden focus:ring-2 ${mode === 'assert' ? 'ring-2 ring-orange-400' : 'focus:ring-indigo-400'}`}
      onKeyDown={(e) => {
        e.preventDefault();
        if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey && !/^[\x20-\x7e]$/.test(e.key)) input({ type: 'text', text: e.key });
        else input({ type: 'keydown', key: e.key });
      }}
      onKeyUp={(e) => { e.preventDefault(); if (!(e.key.length === 1 && !/^[\x20-\x7e]$/.test(e.key))) input({ type: 'keyup', key: e.key }); }}
      onPaste={(e) => { e.preventDefault(); input({ type: 'text', text: e.clipboardData.getData('text') }); }}
    >
      <img
        ref={img}
        alt="Remote browser"
        draggable={false}
        className="max-w-full max-h-full object-contain select-none bg-white cursor-default"
        style={{ aspectRatio: `${viewport.width}/${viewport.height}` }}
        onMouseMove={(e) => { const now = performance.now(); if (now - lastMove.current < 25 && e.buttons === 0) return; lastMove.current = now; input({ type: 'mousemove', ...pos(e) }); }}
        onMouseDown={(e) => { (e.currentTarget.parentElement as HTMLElement).focus(); e.preventDefault(); input({ type: 'mousedown', ...pos(e), button: btn(e.button), clickCount: e.detail || 1 }); }}
        onMouseUp={(e) => { e.preventDefault(); input({ type: 'mouseup', ...pos(e), button: btn(e.button), clickCount: e.detail || 1 }); }}
        onContextMenu={(e) => e.preventDefault()}
        onWheel={(e) => input({ type: 'wheel', ...pos(e), deltaX: e.deltaX, deltaY: e.deltaY })}
      />
      {live && !windowClosed && <div data-testid="live-banner" className="absolute bottom-2 left-1/2 -translate-x-1/2 bg-indigo-600/90 text-white text-xs px-3 py-1 rounded-md shadow pointer-events-none">Live window: work in the browser window that opened. This view mirrors it.</div>}
      {live && windowClosed && <div data-testid="live-closed" className="absolute inset-0 flex items-center justify-center bg-slate-800/90 text-white text-sm p-6 text-center">The live browser window was closed. Press Stop to save, or enter a URL to open it again.</div>}
      {touch && mode === 'record' && <div data-testid="touch-banner" className="absolute bottom-2 left-1/2 -translate-x-1/2 bg-slate-900/80 text-white text-2xs px-3 py-1 rounded-md shadow pointer-events-none whitespace-nowrap">{touch}: click = tap · drag = swipe · type = text</div>}
      {mode === 'assert' && <div className="absolute top-2 left-1/2 -translate-x-1/2 bg-orange-500 text-white text-xs px-3 py-1 rounded-md shadow">Click an element to add an assertion</div>}
      {mode === 'paused' && <div className="absolute top-2 left-1/2 -translate-x-1/2 bg-amber-500 text-white text-xs px-3 py-1 rounded-md shadow">Recording paused: interactions are not captured</div>}
    </div>
  );
}
