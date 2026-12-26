import type { DataRow } from './csv.js';
import type { DataFormat } from './import.js';

/**
 * A table of test data a workspace keeps, for any number of tests. A test that
 * uses it holds a copy of the rows (TestCase.dataRows), so runs, exports and CI
 * need nothing else; saving the data set updates those copies.
 */
export interface DataSet {
  id: string;
  workspaceId: string;
  name: string;
  rows: DataRow[];
  /** The file it came from, if any. */
  source?: { fileName?: string; format?: DataFormat };
  createdAt: number;
  createdBy: string;
  updatedAt: number;
  updatedBy: string;
}

export interface DataSetSummary extends Omit<DataSet, 'rows' | 'workspaceId' | 'createdBy' | 'updatedBy'> {
  columns: string[];
  rowCount: number;
  usedBy: Array<{ id: string; name: string }>;
}

/** Per workspace, and the size of one data set as JSON text. */
export const DATA_SET_LIMITS = { perWorkspace: 100, size: 1_000_000, name: 120 };
