import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

/**
 * Shows every `title` in the studio as a small label: sooner than the browser
 * does, in our own look, and also when a control is reached with the keyboard.
 * Screens only write title="What it does"; this one component does the rest.
 */
const WAIT = 350;
/** Moving on to the next button shows its label at once. */
const WARM = 400;
interface Shown { text: string; box: { left: number; right: number; top: number; bottom: number } }

export function Tooltips() {
  const [shown, setShown] = useState<Shown | null>(null);
  const label = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);

  useEffect(() => {
    let over: HTMLElement | null = null, byKeyboard = false, hiddenAt = 0, visible = false, tabbed = false, x = 0, y = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The browser would show its own label on top of ours, so the title is set aside while the mouse is there.
    let aside: { el: HTMLElement; title: string; named: boolean } | null = null;
    const putBack = () => {
      if (!aside) return;
      const { el, title, named } = aside;
      if (el.getAttribute('title') === '') el.setAttribute('title', title); // else the screen has changed it meanwhile
      if (named) el.removeAttribute('aria-label');
      aside = null;
    };
    const setAside = (el: HTMLElement) => {
      const title = el.title;
      // Something named only by its title keeps its name.
      const named = !el.hasAttribute('aria-label') && !el.textContent?.trim();
      if (named) el.setAttribute('aria-label', title);
      el.setAttribute('title', '');
      aside = { el, title, named };
      return title;
    };
    const hide = () => {
      clearTimeout(timer);
      if (visible) { hiddenAt = Date.now(); visible = false; setShown(null); }
    };
    // One still to come is kept: it finds its place when it shows. Reaching a control with Tab often scrolls to it.
    const onScroll = () => { if (visible) hide(); };
    const leave = () => { hide(); putBack(); over = null; byKeyboard = false; };
    const show = (el: HTMLElement, text: string, pointer?: { x: number; y: number }) => {
      if (!el.isConnected || !text.trim()) return;
      const r = el.getBoundingClientRect();
      // Beside the pointer on something big, such as a row of a list.
      const near = pointer && (r.height > 72 || r.width > 420) ? pointer : undefined;
      visible = true;
      setAt(null);
      setShown({ text, box: near ? { left: near.x, right: near.x, top: near.y - 8, bottom: near.y + 16 } : { left: r.left, right: r.right, top: r.top, bottom: r.bottom } });
    };
    const onOver = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return;
      const from = e.target instanceof Element ? e.target : null;
      const el = from?.closest<HTMLElement>('[title]:not([title=""])') ?? null;
      // Still on the same control: its own title is set aside, so what is found is nothing or something around it.
      if (over && !byKeyboard && from && over.contains(from) && (!el || el.contains(over))) return;
      const warm = visible || Date.now() - hiddenAt < WARM;
      leave();
      if (!(el instanceof HTMLElement)) return; // <title> inside a chart stays with the browser
      over = el;
      const text = setAside(el);
      x = e.clientX; y = e.clientY;
      timer = setTimeout(() => { if (over === el) show(el, text, { x, y }); }, warm ? 60 : WAIT);
    };
    const onMove = (e: PointerEvent) => { x = e.clientX; y = e.clientY; };
    const onLeaveWindow = () => leave();
    const onFocus = (e: FocusEvent) => {
      const el = tabbed && e.target instanceof Element ? e.target.closest<HTMLElement>('[title]:not([title=""])') : null;
      if (!el) return;
      leave();
      over = el; byKeyboard = true;
      // The title stays, so a screen reader reads it as usual.
      timer = setTimeout(() => { if (over === el) show(el, el.title); }, WAIT);
    };
    const onBlur = () => { if (byKeyboard) leave(); };
    const onKey = (e: KeyboardEvent) => { tabbed = e.key === 'Tab'; hide(); };
    const onDown = () => { tabbed = false; hide(); };
    document.addEventListener('pointerover', onOver);
    document.addEventListener('pointermove', onMove, { passive: true });
    document.documentElement.addEventListener('pointerleave', onLeaveWindow);
    document.addEventListener('focusin', onFocus);
    document.addEventListener('focusout', onBlur);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('blur', onLeaveWindow);
    return () => {
      leave();
      document.removeEventListener('pointerover', onOver);
      document.removeEventListener('pointermove', onMove);
      document.documentElement.removeEventListener('pointerleave', onLeaveWindow);
      document.removeEventListener('focusin', onFocus);
      document.removeEventListener('focusout', onBlur);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('blur', onLeaveWindow);
    };
  }, []);

  useLayoutEffect(() => {
    const e = label.current;
    if (!shown || !e) return;
    const gap = 6, edge = 8, { box } = shown;
    const left = Math.max(edge, Math.min((box.left + box.right) / 2 - e.offsetWidth / 2, window.innerWidth - e.offsetWidth - edge));
    const below = box.bottom + gap;
    const top = below + e.offsetHeight + edge <= window.innerHeight ? below : Math.max(edge, box.top - gap - e.offsetHeight);
    setAt({ left, top });
  }, [shown]);

  if (!shown) return null;
  return createPortal(
    <div ref={label} role="tooltip" data-testid="tooltip" style={at ?? { left: 0, top: 0, visibility: 'hidden' }}
      className="pointer-events-none fixed z-70 max-w-72 rounded-md bg-slate-900 px-2 py-1 text-2xs text-white shadow-float [overflow-wrap:anywhere]">{shown.text}</div>,
    document.body,
  );
}
