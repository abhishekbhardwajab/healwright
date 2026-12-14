/**
 * Cron schedules: five fields (minute hour day-of-month month day-of-week),
 * with lists, ranges, steps and names, plus @hourly, @daily, @weekly,
 * @monthly, @yearly and @weekdays. Read in an IANA time zone, so "0 7 * * 1-5"
 * in Europe/London means 07:00 London time all year.
 *
 * Like classic cron: when both day-of-month and day-of-week are restricted, a
 * day matches if either does. Wall-clock times that do not exist (the hour
 * skipped when clocks go forward) are skipped; times that happen twice fire
 * once, at the first.
 */

export class CronError extends Error {}

export interface Cron {
  minutes: Set<number>;
  hours: Set<number>;
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
  domStar: boolean;
  dowStar: boolean;
  source: string;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

const MACROS: Record<string, string> = {
  '@hourly': '0 * * * *',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@weekly': '0 0 * * 0',
  '@monthly': '0 0 1 * *',
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@weekdays': '0 0 * * 1-5',
};

function field(text: string, min: number, max: number, names: string[] | undefined, label: string): Set<number> {
  const out = new Set<number>();
  const num = (s: string) => {
    const i = names?.indexOf(s.toLowerCase()) ?? -1;
    if (i >= 0) return i + (min === 1 ? 1 : 0);
    if (!/^\d+$/.test(s)) throw new CronError(`${label}: "${s}" is not a number`);
    const n = Number(s);
    // Day of week 7 is Sunday too.
    if (label === 'day of week' && n === 7) return 0;
    if (n < min || n > max) throw new CronError(`${label}: ${n} is outside ${min}-${max}`);
    return n;
  };
  for (const part of text.split(',')) {
    if (!part) throw new CronError(`${label}: empty list item`);
    const [range, stepText] = part.split('/');
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1 || step > max + 1) throw new CronError(`${label}: bad step "${stepText}"`);
    let lo: number, hi: number;
    if (range === '*') { lo = min; hi = label === 'day of week' ? 6 : max; }
    else if (range.includes('-')) {
      const [a, b] = range.split('-');
      lo = num(a); hi = num(b);
      if (label === 'day of week' && b === '7') hi = 6, out.add(0);
      if (hi < lo) throw new CronError(`${label}: range ${range} goes backwards`);
    } else { lo = num(range); hi = stepText === undefined ? lo : (label === 'day of week' ? 6 : max); }
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

export function parseCron(expr: string): Cron {
  const raw = String(expr ?? '').trim().toLowerCase();
  if (raw.length > 120) throw new CronError('Schedule is too long');
  const text = MACROS[raw] ?? raw;
  const parts = text.split(/\s+/);
  if (parts.length !== 5) throw new CronError('Use five fields: minute hour day-of-month month day-of-week (e.g. "0 7 * * 1-5"), or @daily / @hourly / @weekly');
  const [mi, h, dom, mo, dow] = parts;
  return {
    minutes: field(mi, 0, 59, undefined, 'minute'),
    hours: field(h, 0, 23, undefined, 'hour'),
    days: field(dom, 1, 31, undefined, 'day of month'),
    months: field(mo, 1, 12, MONTHS, 'month'),
    weekdays: field(dow, 0, 6, DAYS, 'day of week'),
    domStar: dom === '*' || dom.startsWith('*/'),
    dowStar: dow === '*' || dow.startsWith('*/'),
    source: expr.trim(),
  };
}

export function isValidTimeZone(tz: string): boolean {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function wall(ms: number, tz: string) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', weekday: 'short' });
    fmtCache.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { year: +p.year, month: +p.month, day: +p.day, hour: +p.hour % 24, minute: +p.minute, weekday: DAYS.indexOf(String(p.weekday).toLowerCase().slice(0, 3)) };
}

function matchesDay(c: Cron, w: ReturnType<typeof wall>) {
  if (!c.months.has(w.month)) return false;
  const dom = c.days.has(w.day);
  const dow = c.weekdays.has(w.weekday);
  if (c.domStar && c.dowStar) return true;
  if (c.domStar) return dow;
  if (c.dowStar) return dom;
  return dom || dow;
}

/**
 * The first time strictly after `after` that the schedule fires, or undefined
 * if none within ~5 years (e.g. "0 0 30 2 *"). Walks minute by minute inside
 * matching hours and skips whole days and hours that cannot match.
 */
export function nextRun(c: Cron | string, after: number, tz = 'UTC'): number | undefined {
  const cron = typeof c === 'string' ? parseCron(c) : c;
  let t = Math.floor(after / 60_000) * 60_000 + 60_000;
  const limit = after + 5 * 366 * 86_400_000;
  while (t <= limit) {
    const w = wall(t, tz);
    if (!matchesDay(cron, w)) { t += (24 * 60 - (w.hour * 60 + w.minute)) * 60_000; continue; }
    if (!cron.hours.has(w.hour)) { t += (60 - w.minute) * 60_000; continue; }
    if (cron.minutes.has(w.minute)) {
      // The hour clocks go back repeats wall times: fire at the first one only.
      const prev = wall(t - 3_600_000, tz);
      if (!(prev.hour === w.hour && prev.minute === w.minute && prev.day === w.day)) return t;
    }
    t += 60_000;
  }
  return undefined;
}

/** "Every weekday at 07:00" style text for the common shapes; the expression itself otherwise. */
export function describeCron(expr: string): string {
  let c: Cron;
  try { c = parseCron(expr); } catch { return expr; }
  const one = (s: Set<number>) => (s.size === 1 ? [...s][0] : undefined);
  const m = one(c.minutes), h = one(c.hours);
  const at = m !== undefined && h !== undefined ? `at ${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}` : undefined;
  const allMonths = c.months.size === 12;
  if (!allMonths || !c.domStar) return expr;
  if (c.minutes.size === 1 && c.hours.size === 24 && c.dowStar) return `Every hour at :${String(m).padStart(2, '0')}`;
  if (!at) return expr;
  if (c.dowStar) return `Every day ${at}`;
  const wd = [...c.weekdays].sort().join(',');
  if (wd === '1,2,3,4,5') return `Every weekday ${at}`;
  if (wd === '0,6') return `Weekends ${at}`;
  const names = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  return `Every ${[...c.weekdays].sort().map((d) => names[d]).join(', ')} ${at}`;
}
