/**
 * Data-driven tests: one recorded flow, many rows of data. Each row's columns
 * are variables (${column}) for one run of the test, so "sign in as admin,
 * editor and viewer" is one test with three rows instead of three copies that
 * drift apart. Browser-safe: the studio parses pasted CSV with the same code.
 */

export type DataRow = Record<string, string>;

/** Hard limits, so a huge file cannot turn one test into thousands of browser runs by accident. */
export const ROW_LIMITS = { rows: 500, columns: 50, value: 2000 };

/** RFC 4180 CSV: quoted fields, doubled quotes, commas and newlines inside quotes; first line is the header. */
export function parseCsv(text: string): DataRow[] {
  const records: string[][] = [];
  let field = '';
  let rec: string[] = [];
  let quoted = false;
  const s = text.replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"' && field === '') quoted = true;
    else if (c === ',' || c === ';' && !text.includes(',')) { rec.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      rec.push(field); field = '';
      if (rec.some((x) => x !== '')) records.push(rec);
      rec = [];
    } else field += c;
  }
  rec.push(field);
  if (rec.some((x) => x !== '')) records.push(rec);
  if (!records.length) return [];
  const header = records[0].map((h) => h.trim());
  if (header.some((h) => !/^[\w.-]+$/.test(h))) throw new Error(`CSV header names must be letters, digits, _ . or - (got ${header.map((h) => JSON.stringify(h)).join(', ')})`);
  return normalizeRows(records.slice(1).map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? '']))));
}

/** Validates and bounds rows from any source (JSON body, file, AI). */
export function normalizeRows(raw: unknown): DataRow[] {
  if (!Array.isArray(raw)) throw new Error('Data rows must be a list of objects');
  if (raw.length > ROW_LIMITS.rows) throw new Error(`Too many data rows (${raw.length}); the limit is ${ROW_LIMITS.rows}`);
  return raw.map((r, i) => {
    if (!r || typeof r !== 'object' || Array.isArray(r)) throw new Error(`Data row ${i + 1} must be an object of column: value`);
    const entries = Object.entries(r as Record<string, unknown>);
    if (entries.length > ROW_LIMITS.columns) throw new Error(`Data row ${i + 1} has more than ${ROW_LIMITS.columns} columns`);
    return Object.fromEntries(entries.filter(([k]) => /^[\w.-]+$/.test(k)).map(([k, v]) => [k, String(v ?? '').slice(0, ROW_LIMITS.value)]));
  });
}

/** Short label for a row: its "label" or "name" column, else the first value. */
export function rowLabel(row: DataRow, index: number): string {
  const v = row.label ?? row.name ?? row.title ?? Object.values(row).find((x) => x !== '') ?? '';
  const short = v.length > 40 ? v.slice(0, 39) + '…' : v;
  return short ? `row ${index + 1}: ${short}` : `row ${index + 1}`;
}
