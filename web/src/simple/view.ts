/** Which of the two views this person sees. Kept per browser, like the theme. */
export type ViewChoice = 'simple' | 'full';
const KEY = 'hw.view';

export const viewChoice = (): ViewChoice | null => { const v = localStorage.getItem(KEY); return v === 'simple' || v === 'full' ? v : null; };

/** Switches view and goes to its first page. */
export function setView(v: ViewChoice) {
  localStorage.setItem(KEY, v);
  location.hash = v === 'simple' ? '/simple' : '/start';
  window.dispatchEvent(new Event('hw-view'));
}

export type SimpleRoute = { at: 'home' } | { at: 'new' } | { at: 'again' | 'check' | 'site'; id: string };

/** The page of the simple view the address points at; null = the address belongs to all tools. */
export function simpleRoute(): SimpleRoute | null {
  const [root, part, id] = location.hash.replace(/^#\/?/, '').split('?')[0].split('/');
  if (root === 'simple') {
    if (part === 'new') return { at: 'new' };
    if ((part === 'check' || part === 'site' || part === 'again') && id) return { at: part, id: decodeURIComponent(id) };
    return { at: 'home' };
  }
  // Links from alerts, the extension or a colleague (?test=, ?run=, #/runs) open where they point.
  const q = new URLSearchParams(location.search);
  if (root || ['test', 'run', 'dashboard', 'page'].some((k) => q.has(k))) return null;
  return viewChoice() === 'simple' ? { at: 'home' } : null;
}

export const openSimple = (path = '') => { location.hash = `/simple${path && `/${path}`}`; };
