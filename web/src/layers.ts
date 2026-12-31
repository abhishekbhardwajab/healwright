import { useEffect, useRef, useState } from 'react';

/**
 * What floats over the studio: menus, dialogs, the opened side menu, the tour.
 * They are kept in the order they opened, so Escape closes only the one on top,
 * and only the dialog on top can be used.
 */
const layers: Array<{ onEscape: () => void }> = [];
const dialogs: HTMLElement[] = [];

function onKey(e: KeyboardEvent) {
  if (e.key !== 'Escape' || e.isComposing || !layers.length) return;
  layers[layers.length - 1].onEscape();
}

/** Escape calls `onEscape` while `open` and while nothing newer floats on top. */
export function useLayer(open: boolean, onEscape: () => void) {
  const fn = useRef(onEscape);
  fn.current = onEscape;
  useEffect(() => {
    if (!open) return;
    const layer = { onEscape: () => fn.current() };
    if (!layers.length) window.addEventListener('keydown', onKey);
    layers.push(layer);
    return () => {
      layers.splice(layers.indexOf(layer), 1);
      if (!layers.length) window.removeEventListener('keydown', onKey);
    };
  }, [open]);
}

/** Only the dialog on top can be reached with the mouse, Tab or a screen reader. */
function onlyTop() {
  document.getElementById('root')!.inert = dialogs.length > 0;
  dialogs.forEach((d, i) => { d.inert = i < dialogs.length - 1; });
}

/** A dialog: takes the focus, keeps it, closes on Escape and gives the focus back to what opened it. */
export function useDialog<T extends HTMLElement>(onEscape: () => void) {
  const ref = useRef<T>(null);
  const [before] = useState(() => document.activeElement as HTMLElement | null); // before a field in the dialog takes the focus
  useLayer(true, onEscape);
  useEffect(() => {
    const el = ref.current!;
    dialogs.push(el);
    onlyTop();
    if (!el.contains(document.activeElement)) el.focus({ preventScroll: true });
    return () => {
      dialogs.splice(dialogs.indexOf(el), 1);
      onlyTop();
      if (before?.isConnected) before.focus({ preventScroll: true });
    };
  }, []);
  return ref;
}
