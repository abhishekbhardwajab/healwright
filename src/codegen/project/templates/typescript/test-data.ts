import { randomInt, randomUUID } from 'node:crypto';
import { setting } from './settings';

const LETTERS = 'abcdefghijklmnopqrstuvwxyz';
const DIGITS = '0123456789';
const NAME = /\$\{([^{}]+)\}/g;

/**
 * The data of one scenario. Text in feature files can use ${names}: values
 * from the "test data" table, values saved from an API answer, and made-up
 * data such as ${fake.email}, ${unique} or ${date:+3d}. A made-up value stays
 * the same for the whole scenario.
 */
export class TestData {
  private readonly values = new Map<string, string>();
  private readonly made = new Map<string, string>();

  /** The "test data" table. An environment variable TEST_NAME replaces the value of name. */
  fromTable(rows: string[][]): void {
    for (const [name, value] of rows) {
      const variable = `TEST_${name.replace(/([a-z])([A-Z])/g, '$1_$2').replace(/\W+/g, '_').toUpperCase()}`;
      this.values.set(name, setting(variable, unescape(value ?? '')));
    }
  }

  set(name: string, value: string): void {
    this.values.set(name, value);
  }

  /** Text from a feature file: escapes (\n, \", \u00e9) and ${names} filled in. */
  text(written: string): string {
    return this.resolve(unescape(written));
  }

  /** Fills in ${names}. A name nobody knows is left as it is. */
  resolve(text: string): string {
    return text.replace(NAME, (all, name: string) => {
      const value = this.values.get(name);
      return value === undefined ? this.make(name) ?? all : value.replace(NAME, (inner, n: string) => this.make(n) ?? inner);
    });
  }

  /** A password or other secret: only ever read from the environment or the .env file. */
  secret(name: string): string {
    const v = setting(name);
    if (v === undefined) throw new Error(`The secret ${name} is not set. Set the environment variable ${name}, or add ${name}=... to the .env file.`);
    return v;
  }

  // ---- made-up data

  private make(expression: string): string | undefined {
    if (expression.startsWith('secret.')) return this.secret(expression.slice(7));
    const known = this.made.get(expression);
    if (known !== undefined) return known;
    const [main, person = ''] = expression.split(/#(.*)/s);
    const [name, arg = ''] = main.split(/:(.*)/s);
    const v = this.generate(name, arg, person);
    if (v !== undefined) this.made.set(expression, v);
    return v;
  }

  private generate(name: string, arg: string, who: string): string | undefined {
    switch (name) {
      case 'unique': return random(8, LETTERS + DIGITS);
      case 'uuid': return randomUUID();
      case 'timestamp': return String(Date.now());
      case 'date': return date(arg);
      case 'random.int': {
        const [from = 0, to = 100] = arg ? arg.split(':').map(Number) : [];
        return String(randomInt(from, to + 1));
      }
      case 'random.digits': return random(Number(arg) || 6, DIGITS);
      case 'random.string': return random(Number(arg) || 8, LETTERS + DIGITS);
      case 'random.pick': return pick(...arg.split('|'));
      case 'fake.firstName': return this.person('first', who);
      case 'fake.lastName': return this.person('last', who);
      case 'fake.fullName': return `${this.person('first', who)} ${this.person('last', who)}`;
      case 'fake.email': return `${this.person('first', who)}.${this.person('last', who)}.${this.person('tag', who)}`.toLowerCase() + '@example.com';
      case 'fake.username': return `${this.person('first', who)}_${this.person('tag', who)}`.toLowerCase();
      case 'fake.password': return `${random(1, LETTERS.toUpperCase())}${random(7, LETTERS)}${random(3, DIGITS)}!`;
      case 'fake.phone': return `+1 ${random(3, '23456789')}-555-01${random(2, DIGITS)}`;
      case 'fake.company': return `${pick('Acme', 'Globex', 'Initech', 'Umbrella', 'Hooli')} ${pick('Ltd', 'Inc', 'GmbH', 'LLC')}`;
      case 'fake.street': return `${random(3, '123456789')} ${pick('Maple', 'Oak', 'Cedar', 'Lake', 'Hill')} ${pick('Street', 'Avenue', 'Road')}`;
      case 'fake.city': return pick('Springfield', 'Riverton', 'Lakeside', 'Fairview', 'Greenville');
      case 'fake.zip': return random(5, DIGITS);
      case 'fake.country': return pick('Canada', 'India', 'Germany', 'Brazil', 'Japan', 'Kenya');
      case 'fake.word': return pick('alpha', 'bravo', 'delta', 'nova', 'orbit', 'pixel', 'river');
      case 'fake.sentence': return `The ${pick('quick', 'quiet', 'bright')} ${pick('river', 'orbit', 'pixel')} ${pick('moves', 'glows', 'waits')} today.`;
      case 'fake.cardNumber': return '4242424242424242';
      default: return undefined;
    }
  }

  /** Name, email and user name of one #person belong together. */
  private person(part: 'first' | 'last' | 'tag', who: string): string {
    const key = `person.${part}#${who}`;
    if (!this.made.has(key)) {
      this.made.set(key, part === 'first' ? pick('Ava', 'Liam', 'Mia', 'Noah', 'Zoe', 'Arjun', 'Sofia', 'Kenji', 'Amara', 'Omar')
        : part === 'last' ? pick('Smith', 'Garcia', 'Chen', 'Patel', 'Okafor', 'Rossi', 'Kim', 'Novak', 'Silva', 'Brown') : random(6, LETTERS + DIGITS));
    }
    return this.made.get(key)!;
  }
}

function unescape(s: string): string {
  const plain: Record<string, string> = { n: '\n', r: '\r', t: '\t' };
  return s.replace(/\\(u[0-9a-fA-F]{4}|[\\"nrt])/g, (_, e: string) => (e.length > 1 ? String.fromCharCode(parseInt(e.slice(1), 16)) : plain[e] ?? e));
}

function date(arg: string): string {
  const [offset, format = 'YYYY-MM-DD'] = arg.split(/:(.*)/s);
  const d = new Date();
  const m = /^\s*([+-]?\d+)\s*([dwmy]?)\s*$/.exec(offset);
  if (m) {
    const n = Number(m[1]);
    if (m[2] === 'w') d.setDate(d.getDate() + n * 7);
    else if (m[2] === 'm') d.setMonth(d.getMonth() + n);
    else if (m[2] === 'y') d.setFullYear(d.getFullYear() + n);
    else d.setDate(d.getDate() + n);
  }
  const two = (n: number) => String(n).padStart(2, '0');
  return (format || 'YYYY-MM-DD').replace('YYYY', String(d.getFullYear())).replace('MM', two(d.getMonth() + 1)).replace('DD', two(d.getDate())).replace('HH', two(d.getHours())).replace('mm', two(d.getMinutes()));
}

const random = (length: number, from: string) => Array.from({ length }, () => from[randomInt(from.length)]).join('');
const pick = (...from: string[]) => from[randomInt(from.length)];
