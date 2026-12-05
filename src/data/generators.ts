/**
 * Generated test data: ${fake.email}, ${unique}, ${date:+3d}, ${random.int:1:10}…
 *
 * The everyday problem: a test that types "alice@example.com" passes once and
 * then fails with "email already registered", or two CI jobs collide on the
 * same record. Generated values are fresh on every run, yet stable inside one
 * run (the same expression always gives the same value, so a later step can
 * check what an earlier step typed), and reproducible: every run records its
 * seed, and `--seed` replays exactly the same values.
 *
 * Syntax: ${name}, ${name:arg:arg}, and a #key suffix for a second, separate
 * value of the same kind: ${fake.email} and ${fake.email#manager}.
 * Values of one #key belong to one made-up person, so ${fake.firstName} and
 * ${fake.email} match. Unknown names are left as they are.
 */

const FIRST = ['Ava', 'Liam', 'Mia', 'Noah', 'Zoe', 'Ethan', 'Isla', 'Arjun', 'Sofia', 'Kenji', 'Amara', 'Lucas', 'Priya', 'Mateo', 'Hana', 'Omar', 'Elena', 'Ravi', 'Chloe', 'Felix'];
const LAST = ['Smith', 'Garcia', 'Chen', 'Patel', 'Müller', 'Okafor', 'Rossi', 'Kim', 'Novak', 'Silva', 'Haddad', 'Larsen', 'Sato', 'Brown', 'Dubois', 'Kowalski', 'Nguyen', 'Singh', 'Moreau', 'Jensen'];
const COMPANY = ['Acme', 'Globex', 'Initech', 'Umbrella', 'Hooli', 'Stark', 'Wayne', 'Wonka', 'Tyrell', 'Cyberdyne'];
const SUFFIX = ['Ltd', 'Inc', 'GmbH', 'LLC', 'Group', 'Labs'];
const STREET = ['Maple', 'Oak', 'Pine', 'Cedar', 'Elm', 'Willow', 'Birch', 'Lake', 'Hill', 'Park'];
const STREET_KIND = ['Street', 'Avenue', 'Road', 'Lane', 'Way'];
const CITY = ['Springfield', 'Riverton', 'Lakeside', 'Fairview', 'Greenville', 'Hillcrest', 'Brookfield', 'Westport'];
const COUNTRY = ['Canada', 'India', 'Germany', 'Brazil', 'Japan', 'Kenya', 'France', 'Australia'];
const WORDS = ['alpha', 'bravo', 'delta', 'echo', 'lotus', 'nova', 'orbit', 'pixel', 'quartz', 'river', 'sierra', 'tango', 'vertex', 'zephyr'];

/** Every generator name with a one-line description, for the studio's help and the docs. */
export const GENERATORS: Array<{ name: string; example: string; description: string }> = [
  { name: 'unique', example: '${unique}', description: 'Short unique token for this run, e.g. k3x9a7qd' },
  { name: 'uuid', example: '${uuid}', description: 'Random UUID v4' },
  { name: 'timestamp', example: '${timestamp}', description: 'Milliseconds since 1970 when the run started' },
  { name: 'date', example: '${date:+3d:DD/MM/YYYY}', description: 'Date relative to today (+/-N d, w, m, y), default format YYYY-MM-DD' },
  { name: 'random.int', example: '${random.int:1:100}', description: 'Whole number between min and max' },
  { name: 'random.digits', example: '${random.digits:6}', description: 'N random digits, e.g. an OTP or order number' },
  { name: 'random.string', example: '${random.string:12}', description: 'N random lower-case letters and digits' },
  { name: 'random.pick', example: '${random.pick:red|green|blue}', description: 'One of the listed values' },
  { name: 'fake.firstName', example: '${fake.firstName}', description: 'First name' },
  { name: 'fake.lastName', example: '${fake.lastName}', description: 'Last name' },
  { name: 'fake.fullName', example: '${fake.fullName}', description: 'First and last name' },
  { name: 'fake.email', example: '${fake.email}', description: 'Unique email at example.com (matches the name)' },
  { name: 'fake.username', example: '${fake.username}', description: 'Unique user name' },
  { name: 'fake.password', example: '${fake.password}', description: 'Strong password: upper, lower, digit, symbol' },
  { name: 'fake.phone', example: '${fake.phone}', description: 'Phone number in the reserved 555-01xx range' },
  { name: 'fake.company', example: '${fake.company}', description: 'Company name' },
  { name: 'fake.street', example: '${fake.street}', description: 'Street address' },
  { name: 'fake.city', example: '${fake.city}', description: 'City' },
  { name: 'fake.zip', example: '${fake.zip}', description: '5-digit postal code' },
  { name: 'fake.country', example: '${fake.country}', description: 'Country' },
  { name: 'fake.word', example: '${fake.word}', description: 'One word' },
  { name: 'fake.sentence', example: '${fake.sentence}', description: 'A short sentence' },
  { name: 'fake.cardNumber', example: '${fake.cardNumber}', description: 'Test card 4242 4242 4242 4242 (accepted by payment sandboxes)' },
];

const NAMES = new Set(GENERATORS.map((g) => g.name));

/** Is this ${…} body a generator (and not a plain variable)? */
export function isGenerator(expr: string): boolean {
  return NAMES.has(parse(expr).name);
}

function parse(expr: string): { name: string; args: string[]; key: string } {
  const [body, key = ''] = expr.split('#', 2);
  const [name, ...args] = body.split(':');
  return { name: name.trim(), args, key };
}

/** Small, fast, seedable PRNG (mulberry32). */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

export function newSeed(): string {
  return Math.floor(Math.random() * 2 ** 32).toString(36).padStart(6, '0');
}

export interface DataContext {
  /** Recorded on the run, so it can be replayed with the same values. */
  seed: string;
  /** Generated values so far, by expression. */
  values: Record<string, string>;
  /** Value for a generator expression, or undefined if it is not one. */
  generate(expr: string): string | undefined;
}

/**
 * One context per run. `now` is fixed at creation so ${date} and ${timestamp}
 * do not drift between steps.
 */
export function createDataContext(seed: string = newSeed(), now = new Date()): DataContext {
  const values: Record<string, string> = {};
  // Each expression gets its own stream, so adding a step does not change the values of other steps.
  const stream = (what: string) => rng(hash(`${seed}|${what}`));
  const pick = <T>(r: () => number, xs: T[]) => xs[Math.floor(r() * xs.length)];
  const chars = (r: () => number, n: number, set: string) => Array.from({ length: n }, () => set[Math.floor(r() * set.length)]).join('');
  const person = (key: string) => {
    const r = stream(`person#${key}`);
    const first = pick(r, FIRST);
    const last = pick(r, LAST);
    const tag = chars(r, 6, 'abcdefghijklmnopqrstuvwxyz0123456789');
    return { first, last, tag };
  };
  const ascii = (s: string) => s.normalize('NFD').replace(/[^\w]/g, '').toLowerCase();

  const make = (name: string, args: string[], key: string): string | undefined => {
    const r = stream(`${name}:${args.join(':')}#${key}`);
    const p = () => person(key);
    switch (name) {
      case 'unique': return chars(stream(`unique#${key}`), 8, 'abcdefghijklmnopqrstuvwxyz0123456789');
      case 'uuid': {
        const h = chars(r, 32, '0123456789abcdef').split('');
        h[12] = '4';
        h[16] = '89ab'[Math.floor(r() * 4)];
        const s = h.join('');
        return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
      }
      case 'timestamp': return String(now.getTime());
      case 'date': return formatDate(shiftDate(now, args[0] ?? ''), args[1] ?? 'YYYY-MM-DD');
      case 'random.int': {
        const lo = Number(args[0] ?? 0); const hi = Number(args[1] ?? 100);
        const a = Math.ceil(lo); const b = Math.floor(hi);
        if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return undefined;
        return String(a + Math.floor(r() * (b - a + 1)));
      }
      case 'random.digits': return chars(r, clampLen(args[0], 6), '0123456789');
      case 'random.string': return chars(r, clampLen(args[0], 8), 'abcdefghijklmnopqrstuvwxyz0123456789');
      case 'random.pick': { const opts = (args.join(':') || '').split('|').filter((x) => x !== ''); return opts.length ? pick(r, opts) : undefined; }
      case 'fake.firstName': return p().first;
      case 'fake.lastName': return p().last;
      case 'fake.fullName': { const x = p(); return `${x.first} ${x.last}`; }
      case 'fake.email': { const x = p(); return `${ascii(x.first)}.${ascii(x.last)}.${x.tag}@example.com`; }
      case 'fake.username': { const x = p(); return `${ascii(x.first)}_${x.tag}`; }
      case 'fake.password': return `${chars(r, 1, 'ABCDEFGHJKLMNPQRSTUVWXYZ')}${chars(r, 6, 'abcdefghijkmnopqrstuvwxyz')}${chars(r, 3, '23456789')}${chars(r, 1, '!@#$%^&*')}${chars(r, 1, 'ABCDEFGHJKLMNPQRSTUVWXYZ')}`;
      case 'fake.phone': return `+1 ${chars(r, 3, '23456789')}-555-01${chars(r, 2, '0123456789')}`;
      case 'fake.company': return `${pick(r, COMPANY)} ${pick(r, SUFFIX)}`;
      case 'fake.street': return `${1 + Math.floor(r() * 9998)} ${pick(r, STREET)} ${pick(r, STREET_KIND)}`;
      case 'fake.city': return pick(r, CITY);
      case 'fake.zip': return chars(r, 5, '0123456789');
      case 'fake.country': return pick(r, COUNTRY);
      case 'fake.word': return pick(r, WORDS);
      case 'fake.sentence': { const n = 4 + Math.floor(r() * 4); const w = Array.from({ length: n }, () => pick(r, WORDS)).join(' '); return w[0].toUpperCase() + w.slice(1) + '.'; }
      case 'fake.cardNumber': return '4242424242424242';
      default: return undefined;
    }
  };

  return {
    seed,
    values,
    generate(expr: string) {
      const k = expr.trim();
      if (k in values) return values[k];
      const { name, args, key } = parse(k);
      if (!NAMES.has(name)) return undefined;
      const v = make(name, args, key);
      if (v !== undefined) values[k] = v;
      return v;
    },
  };
}

function clampLen(s: string | undefined, d: number) {
  const n = Number(s ?? d);
  return Number.isFinite(n) ? Math.min(64, Math.max(1, Math.floor(n))) : d;
}

/** "+3d", "-1w", "+2m", "+1y", "" (today). */
export function shiftDate(from: Date, spec: string): Date {
  const d = new Date(from.getTime());
  const m = /^\s*([+-]?\d+)\s*([dwmy]?)\s*$/i.exec(spec);
  if (!m) return d;
  const n = Number(m[1]);
  switch ((m[2] || 'd').toLowerCase()) {
    case 'd': d.setDate(d.getDate() + n); break;
    case 'w': d.setDate(d.getDate() + 7 * n); break;
    case 'm': d.setMonth(d.getMonth() + n); break;
    case 'y': d.setFullYear(d.getFullYear() + n); break;
  }
  return d;
}

/** YYYY, MM, DD, HH, mm tokens, local time. */
export function formatDate(d: Date, fmt: string): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return fmt.replace(/YYYY|MM|DD|HH|mm/g, (t) => ({ YYYY: String(d.getFullYear()), MM: p(d.getMonth() + 1), DD: p(d.getDate()), HH: p(d.getHours()), mm: p(d.getMinutes()) })[t]!);
}

/**
 * Replaces ${…} in a value: test variables first (a variable named like a
 * generator wins), then generators. A variable's own value may use generators
 * (a data row with "${fake.email}"), one level deep. Anything else is left untouched.
 */
export function interpolate(v: string, vars: Record<string, string>, data?: DataContext): string {
  const gen = (s: string) => s.replace(/\$\{([^{}]+)\}/g, (m, expr: string) => data?.generate(expr) ?? m);
  return v.replace(/\$\{([^{}]+)\}/g, (m, expr: string) => {
    if (Object.prototype.hasOwnProperty.call(vars, expr)) return gen(vars[expr]);
    return data?.generate(expr) ?? m;
  });
}
