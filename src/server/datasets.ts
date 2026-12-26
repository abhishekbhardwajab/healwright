import type express from 'express';
import { DATA_SET_LIMITS, type DataSet, type DataSetSummary } from '../data/types.js';
import { DATA_FORMATS, type DataFormat } from '../data/import.js';
import { columnsOf, normalizeRows, type DataRow } from '../data/csv.js';
import { newId, type Action, type TestCase } from '../model/actions.js';
import type { Store } from '../store/Store.js';
import { HttpError, notFound, type Access } from '../team/access.js';
import type { Principal } from '../team/auth.js';
import type { Role } from '../team/types.js';

type Handler = (req: express.Request, res: express.Response) => unknown;

export interface DataSetRouteDeps {
  store: Store;
  access: Access;
  wrap: (fn: Handler) => express.RequestHandler;
  who: (req: express.Request) => Principal;
  broadcastTo: (workspaceId: string, msg: object) => void;
  pushTest: (t: TestCase) => void;
}

function checkName(v: unknown): string {
  const n = typeof v === 'string' ? v.trim() : '';
  if (!n) throw new HttpError(400, 'Give the test data a name, such as "Customers"');
  if (n.length > DATA_SET_LIMITS.name) throw new HttpError(400, `The name can have at most ${DATA_SET_LIMITS.name} characters`);
  return n;
}

function checkRows(v: unknown): DataRow[] {
  let rows: DataRow[];
  try { rows = normalizeRows(v); } catch (e) { throw new HttpError(400, (e as Error).message); }
  if (!rows.length || !columnsOf(rows).length) throw new HttpError(400, 'Add at least one row with one column');
  if (JSON.stringify(rows).length > DATA_SET_LIMITS.size) throw new HttpError(400, 'This test data is larger than 1 MB. Keep only the rows and columns the tests need.');
  return rows;
}

/** { old: new } for columns that got another name: only ones that are gone, to ones that exist. */
function checkRenamed(v: unknown, columns: string[]): Map<string, string> {
  const pairs = v && typeof v === 'object' && !Array.isArray(v) ? Object.entries(v) : [];
  return new Map(pairs.filter((x): x is [string, string] => typeof x[1] === 'string' && !columns.includes(x[0]) && columns.includes(x[1])));
}

/** ${old} becomes ${new} wherever a step uses it. */
function renameColumns(actions: Action[], renamed: Map<string, string>): Action[] {
  if (!renamed.size) return actions;
  const walk = (v: unknown): unknown => (typeof v === 'string' ? v.replace(/\$\{([\w.-]+)\}/g, (m, n: string) => (renamed.has(n) ? `\${${renamed.get(n)}}` : m))
    : Array.isArray(v) ? v.map(walk) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v);
  return walk(actions) as Action[];
}

/**
 * Test data tables of a workspace.
 *
 *   viewer  see them and which tests use them
 *   editor  add, change and remove them, and choose the one a test uses
 */
export function mountDataSetRoutes(app: express.Express, d: DataSetRouteDeps) {
  const { store, access, wrap, who } = d;
  const workspace = (req: express.Request, need: Role) => {
    access.require(who(req), req.params.id, need);
    if (!store.getWorkspace(req.params.id)) throw notFound('workspace');
    return req.params.id;
  };
  const dataSet = (req: express.Request, need: Role) => {
    const ws = workspace(req, need);
    const s = store.getDataSet(req.params.did);
    if (!s || s.workspaceId !== ws) throw notFound('test data');
    return s;
  };
  const users = (s: DataSet) => store.listTests(s.workspaceId).filter((t) => t.dataSetId === s.id);
  const usedBy = (tests: TestCase[]) => tests.map((t) => ({ id: t.id, name: t.name }));
  const full = (s: DataSet) => ({ ...s, columns: columnsOf(s.rows), usedBy: usedBy(users(s)) });
  const changed = (ws: string) => d.broadcastTo(ws, { t: 'dataSetsChanged', workspaceId: ws });
  const freeName = (ws: string, name: string, self?: string) => {
    if (store.listDataSets(ws).some((x) => x.id !== self && x.name.toLowerCase() === name.toLowerCase())) throw new HttpError(400, `There is already test data called "${name}"`);
    return name;
  };
  const source = (v: unknown): Pick<DataSet, 'source'> => {
    const s = (v && typeof v === 'object' ? v : {}) as { fileName?: unknown; format?: unknown };
    const fileName = typeof s.fileName === 'string' ? s.fileName.slice(0, 200) : undefined;
    const format = typeof s.format === 'string' && Object.hasOwn(DATA_FORMATS, s.format) ? s.format as DataFormat : undefined;
    return fileName || format ? { source: { ...(fileName ? { fileName } : {}), ...(format ? { format } : {}) } } : {};
  };

  app.get('/api/workspaces/:id/data-sets', wrap((req): DataSetSummary[] => {
    const ws = workspace(req, 'viewer');
    const tests = store.listTests(ws);
    return store.listDataSets(ws).map(({ rows, workspaceId: _w, createdBy: _c, updatedBy: _u, ...s }) => ({
      ...s, columns: columnsOf(rows), rowCount: rows.length, usedBy: usedBy(tests.filter((t) => t.dataSetId === s.id)),
    }));
  }));

  app.get('/api/workspaces/:id/data-sets/:did', wrap((req) => full(dataSet(req, 'viewer'))));

  app.post('/api/workspaces/:id/data-sets', wrap((req) => {
    const p = who(req);
    const ws = workspace(req, 'editor');
    if (store.listDataSets(ws).length >= DATA_SET_LIMITS.perWorkspace) throw new HttpError(400, `A workspace can keep at most ${DATA_SET_LIMITS.perWorkspace} tables of test data`);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const now = Date.now();
    const saved = store.saveDataSet({
      id: newId('data'), workspaceId: ws, name: freeName(ws, checkName(body.name)), rows: checkRows(body.rows), ...source(body.source),
      createdAt: now, createdBy: p.user.id, updatedAt: now, updatedBy: p.user.id,
    });
    access.log(p, { workspaceId: ws, action: 'data.created', targetType: 'workspace', targetId: ws, details: { data: saved.id, name: saved.name, rows: saved.rows.length } });
    changed(ws);
    return full(saved);
  }));

  /** New rows reach every test that uses the table; `renamed` ({ old: new }) also changes ${old} in their steps. `baseUpdatedAt` guards against overwriting a teammate's change. */
  app.patch('/api/workspaces/:id/data-sets/:did', wrap((req) => {
    const p = who(req);
    const cur = dataSet(req, 'editor');
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.baseUpdatedAt !== undefined && body.baseUpdatedAt !== cur.updatedAt) throw new HttpError(409, 'Someone else changed this test data after you opened it. Open it again and repeat your change.');
    const saved = store.saveDataSet({
      ...cur,
      ...(body.name !== undefined ? { name: freeName(cur.workspaceId, checkName(body.name), cur.id) } : {}),
      ...(body.rows !== undefined ? { rows: checkRows(body.rows) } : {}),
      ...(body.source !== undefined ? source(body.source) : {}),
      updatedAt: Math.max(Date.now(), cur.updatedAt + 1), updatedBy: p.user.id,
    });
    const renamed = checkRenamed(body.renamed, columnsOf(saved.rows));
    if (body.rows !== undefined) for (const t of users(saved)) d.pushTest(store.saveTest({ ...t, actions: renameColumns(t.actions, renamed), dataRows: structuredClone(saved.rows), updatedBy: p.user.id }));
    access.log(p, { workspaceId: cur.workspaceId, action: 'data.updated', targetType: 'workspace', targetId: cur.workspaceId, details: { data: cur.id, name: saved.name, rows: saved.rows.length } });
    changed(cur.workspaceId);
    return full(saved);
  }));

  /** Tests that used it keep their copy of the rows. */
  app.delete('/api/workspaces/:id/data-sets/:did', wrap((req) => {
    const p = who(req);
    const cur = dataSet(req, 'editor');
    for (const t of users(cur)) { const { dataSetId: _d, ...rest } = t; d.pushTest(store.saveTest({ ...rest, updatedBy: p.user.id })); }
    store.deleteDataSet(cur.id);
    access.log(p, { workspaceId: cur.workspaceId, action: 'data.deleted', targetType: 'workspace', targetId: cur.workspaceId, details: { data: cur.id, name: cur.name } });
    changed(cur.workspaceId);
  }));

  /** { dataSetId } makes the test run once per row of that table; null takes the rows away again. */
  app.put('/api/tests/:id/data-set', wrap((req) => {
    const p = who(req);
    const t = access.test(p, req.params.id, 'editor');
    const id = (req.body as { dataSetId?: unknown } | undefined)?.dataSetId;
    const { dataSetId: _d, dataRows: _r, ...rest } = t;
    let next: TestCase = rest;
    if (id !== null) {
      const s = typeof id === 'string' ? store.getDataSet(id) : undefined;
      if (!s || s.workspaceId !== t.projectId) throw notFound('test data');
      next = { ...rest, dataSetId: s.id, dataRows: structuredClone(s.rows) };
    }
    const saved = store.saveTest({ ...next, updatedBy: p.user.id });
    access.log(p, { workspaceId: t.projectId, action: id === null ? 'data.unlinked' : 'data.linked', targetType: 'test', targetId: t.id, testId: t.id, details: { name: t.name } });
    d.pushTest(saved);
    changed(t.projectId);
    return saved;
  }));
}
