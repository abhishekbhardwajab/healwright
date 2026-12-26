import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { DataFileError, importData, MAX_DATA_FILE, type ImportResult } from './import.js';

export { normalizeRows, parseCsv, rowLabel, ROW_LIMITS, type DataRow } from './csv.js';

/** Reads rows from a CSV, text, XML, JSON or Excel file. A .csv always has its column names in the first line. */
export async function loadRowsFile(file: string): Promise<ImportResult> {
  if (statSync(file).size > MAX_DATA_FILE) throw new DataFileError(`larger than ${MAX_DATA_FILE / 1024 / 1024} MB`);
  return importData({ name: path.basename(file), data: new Uint8Array(readFileSync(file)) }, /\.(csv|tsv)$/i.test(file) ? { header: true } : {});
}
