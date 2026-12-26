import type { FeatureFile } from './types.js';

/** One line of plain text for names and comments. */
export function title(s: unknown, max = 120): string {
  const v = String(s ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
  return v.length > max ? `${v.slice(0, max - 1).trimEnd()}…` : v;
}

const hex = (c: string) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`;

/**
 * Text inside the quotes of a step. The helpers' data.text() turns it back:
 * \" \\ \n \r \t and \uXXXX are escapes, any other backslash is itself, so a
 * regular expression such as dashboard\.html$ stays readable.
 */
export function featureText(v: string): string {
  let out = '';
  for (let i = 0; i < v.length; i++) {
    const c = v[i];
    const n = v[i + 1];
    if (c === '"') out += '\\"';
    else if (c === '\n') out += '\\n';
    else if (c === '\r') out += '\\r';
    else if (c === '\t') out += '\\t';
    else if (c === '\\') out += n === '"' || n === "'" ? '\\u005c' : n === undefined || /[\\nrtu]/.test(n) ? '\\\\' : '\\';
    else if (/[\u0000-\u001f\u007f\u0085\u2028\u2029]/.test(c)) out += hex(c);
    else out += c;
  }
  return out;
}

/** A table cell: anything Gherkin tools treat differently is written as \uXXXX. */
export function featureCell(v: string): string {
  return v.replace(/[\\|"\u0000-\u001f\u007f\u0085\u2028\u2029]/g, hex).replace(/^\s|\s$/g, hex);
}

export function printFeature(f: FeatureFile): string {
  const out: string[] = [`Feature: ${f.name}`, ''];
  for (const s of f.scenarios) {
    if (s.tags.length) out.push(`  ${s.tags.map((t) => `@${t}`).join(' ')}`);
    out.push(`  ${s.examples ? 'Scenario Outline' : 'Scenario'}: ${s.name}`);
    for (const st of s.steps) {
      for (const c of st.comments ?? []) out.push(`    # ${c}`);
      out.push(`    ${st.keyword} ${st.text}`);
      if (st.table) out.push(...table(st.table, '      '));
    }
    for (const c of s.comments) out.push(`    # ${c}`);
    if (s.examples) out.push('', '    Examples:', ...table([s.examples.columns, ...s.examples.rows], '      '));
    out.push('');
  }
  return `${out.join('\n').trimEnd()}\n`;
}

function table(rows: string[][], pad: string): string[] {
  const w = rows[0].map((_, i) => Math.min(40, Math.max(...rows.map((r) => r[i].length))));
  return rows.map((r) => `${pad}| ${r.map((c, i) => c.padEnd(w[i])).join(' | ')} |`);
}
