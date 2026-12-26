/**
 * Turns the file somebody has into rows of test data: CSV, tab or pipe
 * separated text, plain lists, name=value text, XML, JSON and Excel. The kind
 * is worked out from the content as well as the name, and everything that was
 * changed or guessed comes back as a note. No Node imports: the studio reads
 * files in the browser, `healwright run --data-rows` uses the same code.
 */
import { columnsOf, ROW_LIMITS, splitRecords, type DataRow } from './csv.js';
import { DataFileError } from './errors.js';
import { flattenXml, parseXml, xmlRecords } from './xml.js';
import { readXlsx } from './xlsx.js';

export { DataFileError } from './errors.js';

export type DataFormat = 'csv' | 'text' | 'xml' | 'json' | 'excel';
export const DATA_FORMATS: Record<DataFormat, string> = { csv: 'CSV', text: 'Text', xml: 'XML', json: 'JSON', excel: 'Excel' };
/** For a file picker. */
export const DATA_FILE_TYPES = '.csv,.tsv,.tab,.txt,.xml,.json,.jsonl,.ndjson,.xlsx,.xlsm';
export const MAX_DATA_FILE = 5 * 1024 * 1024;

export const SEPARATORS = { ',': 'comma', ';': 'semicolon', '\t': 'tab', '|': 'pipe |' } as const;
export type Separator = keyof typeof SEPARATORS;

export interface ImportOptions {
  /** Whether the first line has the column names. Left out: worked out from the content. */
  header?: boolean;
  /** 'none' = one value per line. Left out: worked out. */
  separator?: Separator | 'none';
  /** Excel: which sheet. */
  sheet?: string;
  /** Over the row limit: keep the first ones and say so, instead of refusing the file. */
  cut?: boolean;
}

export interface ImportResult {
  format: DataFormat;
  rows: DataRow[];
  columns: string[];
  /** What was guessed, renamed or left out, for the person to check. */
  notes: string[];
  /** What was used, for formats where it can be chosen. */
  header?: boolean;
  separator?: Separator | 'none';
  sheet?: string;
  sheets?: string[];
}

/** A column name that works as ${name}: "First name" becomes First_name. */
export function columnName(raw: string): string {
  const given = raw.trim();
  if (/^[\w.-]{1,64}$/.test(given) && !/^(__proto__|constructor|prototype)$/.test(given)) return given;
  const n = given.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\w.-]+/g, '_').replace(/^[_.-]+|[_.-]+$/g, '').slice(0, 64);
  return n && !/^(constructor|prototype)$/.test(n) ? n : '';
}

/** Names for a row of headings: usable, and each one only once. */
export function columnNames(raw: string[]): string[] {
  const used = new Set<string>();
  return raw.map((r, i) => {
    const base = columnName(r) || `column_${i + 1}`;
    let n = base;
    for (let k = 2; used.has(n); k++) n = `${base}_${k}`;
    used.add(n);
    return n;
  });
}

function decodeText(b: Uint8Array): string {
  if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b);
  if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b);
  if (b.includes(0)) throw new DataFileError('This is not a text file. Use CSV, TXT, XML, JSON or Excel (.xlsx).');
  // Files from older Windows programs are not UTF-8: é would turn into a question mark.
  try { return new TextDecoder('utf-8', { fatal: true }).decode(b); } catch { return new TextDecoder('windows-1252').decode(b); }
}

const DATA_LIKE = /^[-+]?[\d.,]+%?$|@|^https?:|^\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}|\$\{|^(true|false)$/i;
const looksLikeHeader = (first: string[]) => first.every((c) => c.trim() && c.trim().length <= 64 && !DATA_LIKE.test(c.trim())) && new Set(first.map((c) => c.trim().toLowerCase())).size === first.length;

/** The separator that cuts every line into the same number of cells; the most cells win. */
function findSeparator(text: string): Separator | undefined {
  let best: { s: Separator; cells: number } | undefined;
  for (const s of ['\t', '|', ';', ','] as Separator[]) {
    const recs = splitRecords(text, s).slice(0, 50);
    const cells = recs[0]?.length ?? 0;
    // A line may be short (empty cells at the end left off), but most have to agree.
    if (cells > 1 && recs.filter((r) => r.length === cells).length >= recs.length * 0.8 && cells > (best?.cells ?? 1)) best = { s, cells };
  }
  return best?.s;
}

function table(records: string[][], header: boolean | undefined, notes: string[], separator?: ImportResult['separator']): Pick<ImportResult, 'rows' | 'columns' | 'header' | 'separator'> {
  if (!records.length) return { rows: [], columns: [], header: header ?? true, separator };
  const hasHeader = header ?? looksLikeHeader(records[0]);
  const width = Math.max(...records.map((r) => r.length));
  if (width > ROW_LIMITS.columns) throw new DataFileError(`This file has ${width} columns; the limit is ${ROW_LIMITS.columns}`);
  const raw = Array.from({ length: width }, (_, i) => (hasHeader ? records[0][i] ?? '' : width === 1 ? 'value' : ''));
  const columns = columnNames(raw);
  if (header === undefined && !hasHeader && width > 1) notes.push(`The first line looks like data, so the columns are called ${columns[0]}, ${columns[1]}… Rename them below, or say that the first line has the names.`);
  if (hasHeader) renamed(raw, columns, notes);
  const body = hasHeader ? records.slice(1) : records;
  return { rows: body.map((r) => Object.fromEntries(columns.map((c, i) => [c, r[i] ?? '']))), columns, header: hasHeader, separator };
}

function renamed(raw: string[], names: string[], notes: string[]) {
  const changed = raw.flatMap((r, i) => (r.trim() !== names[i] ? [`${r.trim() ? `"${r.trim().slice(0, 40)}"` : `column ${i + 1}`} is now ${names[i]}`] : []));
  if (changed.length) notes.push(`Renamed so they work inside \${…}: ${changed.slice(0, 5).join(', ')}${changed.length > 5 ? ` and ${changed.length - 5} more` : ''}.`);
}

/** Rows of name/value pairs (XML, JSON, name=value text), which may not all have the same names. */
function fromPairs(records: Array<Array<[string, string]>>, notes: string[]): Pick<ImportResult, 'rows' | 'columns'> {
  // The same name twice in one record (two phone numbers) becomes phone and phone_2.
  const numbered = records.map((pairs) => {
    const seen = new Map<string, number>();
    return pairs.map(([k, v]): [string, string] => { const n = (seen.get(k) ?? 0) + 1; seen.set(k, n); return [n > 1 ? `${k}_${n}` : k, v]; });
  });
  const raw = [...new Set(numbered.flatMap((r) => r.map(([k]) => k)))];
  if (raw.length > ROW_LIMITS.columns) throw new DataFileError(`This file has ${raw.length} different fields; the limit is ${ROW_LIMITS.columns}`);
  const columns = columnNames(raw);
  renamed(raw, columns, notes);
  const name = new Map(raw.map((r, i) => [r, columns[i]]));
  return {
    columns,
    rows: numbered.map((r) => { const have = new Map(r.map(([k, v]) => [name.get(k)!, v])); return Object.fromEntries(columns.map((c) => [c, have.get(c) ?? ''])); }),
  };
}

function jsonRecords(v: unknown): Array<Array<[string, string]>> {
  const isObject = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
  const flat = (o: Record<string, unknown>, prefix = '', depth = 0): Array<[string, string]> => Object.entries(o).flatMap(([k, x]) =>
    isObject(x) && depth < 20 ? flat(x, `${prefix}${k}.`, depth + 1) : [[prefix + k, x === null || x === undefined ? '' : typeof x === 'object' ? JSON.stringify(x) : String(x)] as [string, string]]);
  if (Array.isArray(v)) return v.map((x) => (isObject(x) ? flat(x) : [['value', x === null ? '' : typeof x === 'object' ? JSON.stringify(x) : String(x)]]));
  if (!isObject(v)) throw new DataFileError('This JSON has no rows. Use a list of objects: [{ "email": "a@example.com" }]');
  // { "rows": [...] } or { "users": [...] }: the list inside.
  const lists = Object.values(v).filter((x): x is unknown[] => Array.isArray(x) && x.length > 0 && x.every(isObject));
  return lists.length === 1 ? jsonRecords(lists[0]) : [flat(v)];
}

const PAIR = /^\s*([\p{L}_][\p{L}\p{N}_ .-]{0,63}?)\s*(?:=|:\s)\s*(.*?)\s*$/u;

/** "email=a@example.com" lines. A name that comes back, or an empty line, starts the next row. */
function pairRecords(text: string): Array<Array<[string, string]>> | undefined {
  const lines = text.split(/\r\n|\r|\n/);
  const used = lines.filter((l) => l.trim() && !/^\s*(#|\/\/)/.test(l));
  if (!used.length || !used.every((l) => PAIR.test(l))) return undefined;
  const out: Array<Array<[string, string]>> = [[]];
  for (const l of lines) {
    const cur = out[out.length - 1];
    if (!l.trim()) { if (cur.length) out.push([]); continue; }
    const m = PAIR.exec(l);
    if (!m || /^\s*(#|\/\/)/.test(l)) continue;
    if (cur.some(([k]) => k === m[1])) out.push([[m[1], m[2]]]); else cur.push([m[1], m[2]]);
  }
  return out.filter((r) => r.length);
}

function readJson(text: string): unknown {
  try { return JSON.parse(text); } catch (e) {
    // One object per line (.jsonl), as logs and data tools write it.
    const lines = text.split('\n').filter((l) => l.trim());
    if (lines.length > 1) try { return lines.map((l) => JSON.parse(l) as unknown); } catch { /* the first error says more */ }
    throw new DataFileError(`This JSON is broken: ${(e as Error).message}`);
  }
}

/** Reads a file (bytes) or pasted text. Throws DataFileError with what to do about it. */
export async function importData(input: { name?: string; data: Uint8Array | string }, o: ImportOptions = {}): Promise<ImportResult> {
  const { data } = input;
  const ext = /\.([a-z0-9]+)$/i.exec(input.name ?? '')?.[1].toLowerCase();
  if (data.length > MAX_DATA_FILE) throw new DataFileError(`This file is larger than ${MAX_DATA_FILE / 1024 / 1024} MB. Keep only the rows the tests need.`);
  const notes: string[] = [];
  let out: Omit<ImportResult, 'notes'>;
  if (typeof data !== 'string' && data[0] === 0x50 && data[1] === 0x4b) {
    const book = await readXlsx(data, o.sheet);
    const records = book.rows.filter((r) => r.some((c) => c.trim() !== ''));
    out = { format: 'excel', ...table(records, o.header, notes), sheet: book.sheet, sheets: book.sheets };
  } else if (typeof data !== 'string' && data[0] === 0xd0 && data[1] === 0xcf) {
    throw new DataFileError('This is an old Excel file (.xls) or one with a password. Open it in Excel and save it as .xlsx without a password.');
  } else {
    const text = (typeof data === 'string' ? data : decodeText(data)).replace(/^\uFEFF/, '');
    const start = text.trimStart()[0];
    if (!start) throw new DataFileError('There is nothing in it');
    if (ext === 'xml' || (start === '<' && ext !== 'csv')) out = { format: 'xml', ...fromPairs(xmlRecords(parseXml(text)).map(flattenXml), notes) };
    else if (/^(json|jsonl|ndjson)$/.test(ext ?? '') || ((start === '[' || start === '{') && ext !== 'csv')) out = { format: 'json', ...fromPairs(jsonRecords(readJson(text)), notes) };
    else {
      const csv = ext === 'csv' || ext === 'tsv' || ext === 'tab';
      // Excel writes "sep=;" as the first line in some countries.
      const told = /^sep=([,;\t|])\r?\n/i.exec(text);
      const body = told ? text.slice(told[0].length) : text;
      const separator = o.separator ?? (told?.[1] as Separator | undefined) ?? findSeparator(body);
      const pairs = !csv && !separator ? pairRecords(body) : undefined;
      if (pairs) out = { format: 'text', ...fromPairs(pairs, notes) };
      else if (separator && separator !== 'none') out = { format: csv || separator === ',' ? 'csv' : 'text', ...table(splitRecords(body, separator), o.header, notes, separator) };
      else {
        const lines = csv ? splitRecords(body, '\0') : body.split(/\r\n|\r|\n/).map((l) => l.trim()).filter(Boolean).map((l) => [l]);
        out = { format: csv ? 'csv' : 'text', ...table(lines, o.header ?? (csv ? undefined : false), notes, 'none') };
        if (o.header === undefined && !out.header) notes.push('Each line is one row, in a column called value. Rename it below, or say that the first line has the name.');
      }
    }
  }
  if (!out.rows.length) throw new DataFileError(out.header ? 'There is only one line, with the column names. Add at least one row of data.' : 'There are no rows in it');
  if (out.rows.length > ROW_LIMITS.rows) {
    if (!o.cut) throw new DataFileError(`There are ${out.rows.length} rows; the limit is ${ROW_LIMITS.rows}`);
    notes.unshift(`Only the first ${ROW_LIMITS.rows} of ${out.rows.length} rows were taken. That is the most a test can run through.`);
    out.rows = out.rows.slice(0, ROW_LIMITS.rows);
  }
  let long = 0;
  out.rows = out.rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => { if (v.length > ROW_LIMITS.value) long++; return [k, v.slice(0, ROW_LIMITS.value)]; })));
  if (long) notes.push(`${long} value${long > 1 ? 's were' : ' was'} longer than ${ROW_LIMITS.value} characters and got shortened.`);
  return { ...out, columns: columnsOf(out.rows), notes };
}
