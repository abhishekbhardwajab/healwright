/**
 * Readable names for W3C WebDriver commands, and a short, safe summary of
 * each request for the session log. Typed text and script arguments are not
 * logged (they can hold passwords); URLs are logged without credentials.
 */

const E = ':e'; // an element or shadow-root id
const RULES: Array<[string, RegExp, string]> = [
  ['POST', /^\/url$/, 'Open URL'],
  ['GET', /^\/url$/, 'Get URL'],
  ['POST', /^\/back$/, 'Back'],
  ['POST', /^\/forward$/, 'Forward'],
  ['POST', /^\/refresh$/, 'Refresh'],
  ['GET', /^\/title$/, 'Get title'],
  ['GET', /^\/window$/, 'Get window handle'],
  ['POST', /^\/window$/, 'Switch to window'],
  ['DELETE', /^\/window$/, 'Close window'],
  ['GET', /^\/window\/handles$/, 'Get window handles'],
  ['POST', /^\/window\/new$/, 'New window'],
  ['GET', /^\/window\/rect$/, 'Get window rect'],
  ['POST', /^\/window\/rect$/, 'Set window rect'],
  ['POST', /^\/window\/(maximize|minimize|fullscreen)$/, 'Window $1'],
  ['POST', /^\/frame$/, 'Switch to frame'],
  ['POST', /^\/frame\/parent$/, 'Switch to parent frame'],
  ['POST', /^\/element$/, 'Find element'],
  ['POST', /^\/elements$/, 'Find elements'],
  ['GET', /^\/element\/active$/, 'Get active element'],
  ['POST', /^\/element\/:e\/element$/, 'Find child element'],
  ['POST', /^\/element\/:e\/elements$/, 'Find child elements'],
  ['GET', /^\/element\/:e\/shadow$/, 'Get shadow root'],
  ['POST', /^\/shadow\/:e\/elements?$/, 'Find in shadow root'],
  ['GET', /^\/element\/:e\/selected$/, 'Is selected'],
  ['GET', /^\/element\/:e\/displayed$/, 'Is displayed'],
  ['GET', /^\/element\/:e\/enabled$/, 'Is enabled'],
  ['GET', /^\/element\/:e\/attribute\/[^/]+$/, 'Get attribute'],
  ['GET', /^\/element\/:e\/property\/[^/]+$/, 'Get property'],
  ['GET', /^\/element\/:e\/css\/[^/]+$/, 'Get CSS value'],
  ['GET', /^\/element\/:e\/text$/, 'Get text'],
  ['GET', /^\/element\/:e\/name$/, 'Get tag name'],
  ['GET', /^\/element\/:e\/rect$/, 'Get element rect'],
  ['GET', /^\/element\/:e\/computedrole$/, 'Get role'],
  ['GET', /^\/element\/:e\/computedlabel$/, 'Get accessible name'],
  ['POST', /^\/element\/:e\/click$/, 'Click'],
  ['POST', /^\/element\/:e\/clear$/, 'Clear'],
  ['POST', /^\/element\/:e\/value$/, 'Type'],
  ['GET', /^\/element\/:e\/screenshot$/, 'Element screenshot'],
  ['GET', /^\/source$/, 'Get page source'],
  ['POST', /^\/execute\/sync$/, 'Run script'],
  ['POST', /^\/execute\/async$/, 'Run async script'],
  ['GET', /^\/cookie$/, 'Get cookies'],
  ['GET', /^\/cookie\/[^/]+$/, 'Get cookie'],
  ['POST', /^\/cookie$/, 'Add cookie'],
  ['DELETE', /^\/cookie(\/[^/]+)?$/, 'Delete cookies'],
  ['POST', /^\/actions$/, 'Perform actions'],
  ['DELETE', /^\/actions$/, 'Release actions'],
  ['POST', /^\/alert\/dismiss$/, 'Dismiss alert'],
  ['POST', /^\/alert\/accept$/, 'Accept alert'],
  ['GET', /^\/alert\/text$/, 'Get alert text'],
  ['POST', /^\/alert\/text$/, 'Type in prompt'],
  ['GET', /^\/screenshot$/, 'Screenshot'],
  ['POST', /^\/print$/, 'Print page'],
  ['GET', /^\/timeouts$/, 'Get timeouts'],
  ['POST', /^\/timeouts$/, 'Set timeouts'],
  ['POST', /^\/se\/file$/, 'Upload file'],
];

/** "/element/abc-123/click" -> "/element/:e/click". */
export function normalizePath(p: string): string {
  if (p === '/element/active') return p;
  return p.replace(/\/(element|shadow)\/[^/]+/g, `/$1/${E}`);
}

export function commandName(method: string, p: string): string {
  if (!p) return method === 'DELETE' ? 'End session' : 'Get session';
  const n = normalizePath(p);
  for (const [m, re, name] of RULES) {
    if (m !== method) continue;
    const hit = re.exec(n);
    if (hit) return name.replace('$1', hit[1] ?? '');
  }
  // Vendor and mobile commands: show the path itself.
  return `${method} ${p.replace(/\/(element|shadow)\/[^/]+/g, '/$1/…').slice(0, 80)}`;
}

const strip = (u: string) => { try { const x = new URL(u); x.username = ''; x.password = ''; return x.toString(); } catch { return u.slice(0, 200); } };
const short = (s: unknown, n = 120) => { const t = String(s ?? ''); return t.length > n ? `${t.slice(0, n)}…` : t; };

/** What the log shows for a request body. Never typed text, cookie values or script arguments. */
export function commandDetail(method: string, p: string, body: unknown): string | undefined {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const n = normalizePath(p);
  if (method === 'POST' && n === '/url') return strip(String(b.url ?? ''));
  if (method === 'POST' && /^\/(element|elements|element\/:e\/elements?|shadow\/:e\/elements?)$/.test(n)) return `${b.using ?? ''} ${short(b.value)}`.trim();
  if (method === 'POST' && n === '/element/:e/value') return `${[...String(b.text ?? '')].length} characters`;
  if (method === 'POST' && n === '/alert/text') return `${[...String(b.text ?? '')].length} characters`;
  if (method === 'POST' && /^\/execute\/(sync|async)$/.test(n)) {
    const script = String(b.script ?? '');
    return short(script.replace(/\s+/g, ' ').trim(), 100);
  }
  if (method === 'POST' && n === '/window') return short(b.handle, 60);
  if (method === 'POST' && n === '/frame') return b.id === null ? 'top' : typeof b.id === 'number' ? `index ${b.id}` : 'element';
  if (method === 'POST' && n === '/cookie') return short((b.cookie as { name?: string } | undefined)?.name, 60);
  if (method === 'POST' && n === '/timeouts') return short(JSON.stringify(b), 100);
  if (method === 'POST' && n === '/window/rect') return short(JSON.stringify(b), 100);
  if (method === 'POST' && n === '/actions') {
    const kinds = (Array.isArray(b.actions) ? b.actions : []).flatMap((s: { actions?: Array<{ type?: string }> }) => (s.actions ?? []).map((a) => a.type)).filter((t) => t && t !== 'pause');
    return kinds.length ? short([...new Set(kinds)].join(', '), 80) : undefined;
  }
  return undefined;
}

/** Commands after which the page may look different: these get a screenshot in "actions" mode. */
export function changesPage(method: string, p: string): boolean {
  if (method !== 'POST') return false;
  const n = normalizePath(p);
  return /^\/(url|back|forward|refresh|actions|element\/:e\/(click|value|clear)|alert\/(accept|dismiss)|window|window\/new|execute\/sync|execute\/async)$/.test(n);
}
