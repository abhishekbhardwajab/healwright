import { useSyncExternalStore } from 'react';

/**
 * Day, night, or whatever the computer uses right now. The choice belongs to
 * this browser, not to the workspace. public/theme.js applies it before the
 * first paint; this keeps it up to date afterwards. The night colours are in
 * index.css under [data-theme="dark"].
 */
export type ThemeChoice = 'light' | 'dark' | 'auto';
const KEY = 'hw.theme';
const system = matchMedia('(prefers-color-scheme: dark)');
const listeners = new Set<() => void>();

function read(): ThemeChoice {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' ? v : 'auto';
  } catch { return 'auto'; }
}
let choice = read();
const isDark = () => choice === 'dark' || (choice === 'auto' && system.matches);

function apply() {
  document.documentElement.dataset.theme = isDark() ? 'dark' : 'light';
  listeners.forEach((l) => l());
}
system.addEventListener('change', apply);
// The browser can miss a change while the page loads or sleeps, so look again when it is shown.
document.addEventListener('visibilitychange', () => { if (!document.hidden) apply(); });
// Another tab of the studio changed it.
window.addEventListener('storage', (e) => { if (e.key === KEY || e.key === null) { choice = read(); apply(); } });

export function setTheme(next: ThemeChoice) {
  choice = next;
  try {
    if (next === 'auto') localStorage.removeItem(KEY); else localStorage.setItem(KEY, next);
  } catch { /* storage blocked: the choice lasts until the page is reloaded */ }
  apply();
}

const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
export function useTheme(): { choice: ThemeChoice; dark: boolean } {
  return { choice: useSyncExternalStore(subscribe, () => choice), dark: useSyncExternalStore(subscribe, isDark) };
}
