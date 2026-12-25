/**
 * Website check-up: give an address, get a plain list of what is wrong.
 * No recording, no test. Shared with the web app, so no Node imports.
 */
export const SITE_CHECK_LIMITS = {
  /** Pages opened per check-up. */
  pages: 8,
  /** Further links on the site asked about without opening them. */
  links: 40,
  totalMs: 90_000,
  pageMs: 20_000,
  /** Check-ups kept per workspace. */
  kept: 20,
  /** At once on the whole studio. */
  running: 2,
  /** Places listed per finding. */
  places: 10,
};

/** broken: visitors hit this. fix: worth fixing. tip: could be better. */
export type FindingLevel = 'broken' | 'fix' | 'tip';

export interface SitePlace {
  /** Page it was seen on. */
  page: string;
  /** What exactly: a link, a picture address, a piece of text. */
  what?: string;
}

export interface SiteFinding {
  kind: string;
  level: FindingLevel;
  title: string;
  /** Why it matters to a visitor. */
  why: string;
  /** What to do, or what to ask for. */
  next: string;
  places: SitePlace[];
  /** All of them, also past the ones listed. */
  count: number;
}

export interface SitePage { url: string; title: string; loadMs: number; shot?: string }

export interface SiteCheck {
  id: string;
  workspaceId: string;
  url: string;
  status: 'running' | 'done' | 'stopped' | 'failed';
  startedAt: number;
  finishedAt?: number;
  by: string;
  /** What it is doing now, while running. */
  doing?: string;
  pages: SitePage[];
  /** Links asked about without opening the page. */
  linksChecked: number;
  findings: SiteFinding[];
  /** The site turned the automatic visitor away: says nothing about how it works for people. */
  blocked?: boolean;
  /** Time ran out before every planned page was opened. */
  cutShort?: boolean;
  error?: string;
}

const LEVELS: FindingLevel[] = ['broken', 'fix', 'tip'];
export const sortFindings = (f: SiteFinding[]) => [...f].sort((a, b) => LEVELS.indexOf(a.level) - LEVELS.indexOf(b.level) || b.count - a.count);

const s = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The one line on top. */
export function siteVerdict(c: SiteCheck): { tone: 'good' | 'ok' | 'bad' | 'unknown'; text: string } {
  if (c.status === 'running') return { tone: 'unknown', text: 'Looking at the website…' };
  if (c.status === 'failed') return { tone: 'unknown', text: 'The check-up could not finish' };
  if (c.blocked) return { tone: 'unknown', text: 'This website does not let automatic visitors in' };
  const n = (l: FindingLevel) => c.findings.filter((f) => f.level === l).length;
  if (n('broken')) return { tone: 'bad', text: `${s(n('broken'), 'thing')} ${n('broken') === 1 ? 'is' : 'are'} broken for visitors` };
  if (!c.pages.length) return { tone: 'unknown', text: 'Stopped before it looked at anything' };
  if (n('fix')) return { tone: 'ok', text: `Nothing is broken, but ${s(n('fix'), 'thing')} ${n('fix') === 1 ? 'is' : 'are'} worth fixing` };
  return { tone: 'good', text: n('tip') ? `No problems found, and ${s(n('tip'), 'thing')} could be better` : 'No problems found on the pages we looked at' };
}

/** What is new and what is gone since an earlier check-up of the same address. */
export interface SiteChanges { fresh: Array<{ title: string; place: SitePlace }>; gone: Array<{ title: string; place: SitePlace }> }

/**
 * Compares two finished check-ups. Only pages both of them looked at count:
 * a page that was not opened this time has not been fixed. Undefined when the
 * two cannot be compared.
 */
export function siteChanges(before: SiteCheck, now: SiteCheck): SiteChanges | undefined {
  const usable = (c: SiteCheck) => c.status === 'done' && !c.blocked && !c.cutShort;
  if (!usable(before) || !usable(now) || before.url !== now.url) return undefined;
  const pages = (c: SiteCheck) => new Set([c.url, ...c.pages.map((p) => p.url)]);
  const a = pages(before), b = pages(now);
  // Seconds differ every time, and past the listed places we cannot tell which ones changed.
  const complete = (c: SiteCheck, kind: string) => { const f = c.findings.find((x) => x.kind === kind); return !f || f.count <= f.places.length; };
  const key = (f: SiteFinding, p: SitePlace) => `${f.kind}|${f.kind === 'slow' ? p.page : p.what ?? p.page}`;
  const all = (c: SiteCheck) => new Map(c.findings.flatMap((f) => f.places.map((p) => [key(f, p), { kind: f.kind, title: f.title, place: p }] as const)));
  const x = all(before), y = all(now);
  const only = (from: typeof x, other: typeof x) => [...from].filter(([k, v]) => !other.has(k) && a.has(v.place.page) && b.has(v.place.page) && complete(before, v.kind) && complete(now, v.kind)).map(([, v]) => ({ title: v.title, place: v.place }));
  return { fresh: only(y, x), gone: only(x, y) };
}

/** The whole result as a message for whoever looks after the website. */
export function siteMessage(c: SiteCheck, locale?: string): string {
  const lines = [`Hi, here is what a check-up of ${c.url} found on ${new Date(c.startedAt).toLocaleString(locale)}.`, ''];
  const names: Record<FindingLevel, string> = { broken: 'BROKEN', fix: 'WORTH FIXING', tip: 'COULD BE BETTER' };
  for (const l of LEVELS) {
    const list = c.findings.filter((f) => f.level === l);
    if (!list.length) continue;
    lines.push(names[l]);
    for (const f of list) {
      lines.push(`- ${f.title}. ${f.next}`);
      for (const p of f.places.slice(0, 5)) lines.push(`    ${p.what ? `${p.what} (on ${p.page})` : p.page}`);
      if (f.count > Math.min(5, f.places.length)) lines.push(`    and ${f.count - Math.min(5, f.places.length)} more`);
    }
    lines.push('');
  }
  if (!c.findings.length) lines.push('Nothing to report.', '');
  lines.push(`Pages looked at: ${c.pages.map((p) => p.url).join(', ') || 'none'}`, 'Checked with healwright.');
  return lines.join('\n');
}
