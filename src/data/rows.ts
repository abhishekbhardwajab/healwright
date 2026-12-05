import { readFileSync } from 'node:fs';
import path from 'node:path';
import { normalizeRows, parseCsv, type DataRow } from './csv.js';

export { normalizeRows, parseCsv, rowLabel, ROW_LIMITS, type DataRow } from './csv.js';

/** Reads rows from a .csv or .json file (a list of objects, or { rows: [...] }). */
export function loadRowsFile(file: string): DataRow[] {
  const text = readFileSync(file, 'utf8');
  if (path.extname(file).toLowerCase() === '.csv') return parseCsv(text);
  const json = JSON.parse(text) as unknown;
  return normalizeRows(Array.isArray(json) ? json : (json as { rows?: unknown })?.rows);
}

