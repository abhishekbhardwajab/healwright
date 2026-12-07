import { createDataContext, isGenerator } from './generators.js';

/**
 * Generated-data expressions for exported Playwright code. The exported spec
 * must run without healwright, so each ${generator} becomes plain JavaScript:
 * fresh values (unique, uuid, email, dates, random numbers) are computed at
 * run time; names, cities and the like use a fixed sample.
 */

const q = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n')}'`;

export interface GeneratedCode {
  /** Lines to put above the test (helpers and the `generated` object). Empty when nothing is generated. */
  prelude: string[];
  /** JS expression for a generator, e.g. generated['fake.email']. */
  ref(expr: string): string;
  /** First line inside the test body ('' when nothing is generated). */
  init: string;
}

export function generatedCode(exprs: string[]): GeneratedCode {
  const used = [...new Set(exprs.filter(isGenerator))].sort();
  const sample = createDataContext('codegen-sample', new Date(Date.UTC(2026, 0, 1)));
  let unique = false;
  let date = false;
  const body = used.map((expr) => {
    const [main, key = ''] = expr.split('#', 2);
    const [name, ...args] = main.split(':');
    const u = () => { unique = true; return key ? `\${unique}${key.replace(/\W/g, '')}` : '${unique}'; };
    let code: string;
    switch (name) {
      case 'unique': code = '`' + u() + '`'; break;
      case 'uuid': code = 'crypto.randomUUID()'; break;
      case 'timestamp': code = 'String(Date.now())'; break;
      case 'date': date = true; code = `shiftDate(${q(args[0] ?? '')}, ${q(args[1] ?? 'YYYY-MM-DD')})`; break;
      case 'random.int': { const lo = Math.ceil(Number(args[0] ?? 0)); const hi = Math.floor(Number(args[1] ?? 100)); code = `String(${lo} + Math.floor(Math.random() * ${hi - lo + 1}))`; break; }
      case 'random.digits': code = `Array.from({ length: ${Math.max(1, Math.min(64, Number(args[0] ?? 6) || 6))} }, () => Math.floor(Math.random() * 10)).join('')`; break;
      case 'random.string': code = `Array.from({ length: ${Math.max(1, Math.min(64, Number(args[0] ?? 8) || 8))} }, () => Math.floor(Math.random() * 36).toString(36)).join('')`; break;
      case 'random.pick': code = `[${(args.join(':') || '').split('|').filter(Boolean).map(q).join(', ')}][Math.floor(Math.random() * ${Math.max(1, (args.join(':') || '').split('|').filter(Boolean).length)})]`; break;
      case 'fake.email': { const v = sample.generate(expr)!; code = '`' + v.replace(/\.[a-z0-9]{6}@/, `.${u()}@`) + '`'; break; }
      case 'fake.username': { const v = sample.generate(expr)!; code = '`' + v.replace(/_[a-z0-9]{6}$/, `_${u()}`) + '`'; break; }
      default: code = q(sample.generate(expr) ?? '');
    }
    return `  ${q(expr)}: ${code},`;
  });
  const prelude: string[] = [];
  if (used.length) {
    prelude.push('// Generated test data: fresh values on every run.');
    if (date) {
      prelude.push(
        'function shiftDate(spec: string, fmt: string): string {',
        "  const d = new Date(); const m = /^([+-]?\\d+)([dwmy]?)$/.exec(spec.trim()); const n = m ? Number(m[1]) : 0;",
        "  if (m && (m[2] || 'd') === 'd') d.setDate(d.getDate() + n); if (m?.[2] === 'w') d.setDate(d.getDate() + 7 * n);",
        "  if (m?.[2] === 'm') d.setMonth(d.getMonth() + n); if (m?.[2] === 'y') d.setFullYear(d.getFullYear() + n);",
        "  const p = (x: number) => String(x).padStart(2, '0');",
        "  return fmt.replace(/YYYY|MM|DD|HH|mm/g, (t) => ({ YYYY: String(d.getFullYear()), MM: p(d.getMonth() + 1), DD: p(d.getDate()), HH: p(d.getHours()), mm: p(d.getMinutes()) } as Record<string, string>)[t]);",
        '}',
      );
    }
    // A function, so every test (each data row, each retry) gets its own values.
    prelude.push('function generateData(): Record<string, string> {');
    if (unique) prelude.push('  const unique = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);');
    prelude.push('  return {', ...body.map((l) => '  ' + l), '  };', '}', '');
  }
  return { prelude, ref: (expr) => `generated[${q(expr)}]`, init: used.length ? 'const generated = generateData();' : '' };
}
