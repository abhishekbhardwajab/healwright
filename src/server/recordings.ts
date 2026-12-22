import type express from 'express';
import type { Store } from '../store/Store.js';
import type { FeatureService } from '../features/service.js';
import type { Access } from '../team/access.js';
import { HttpError, notFound } from '../team/access.js';
import type { Principal } from '../team/auth.js';
import { normalizeActions } from '../model/validate.js';
import { newId, type Action, type ActionType, type TestCase } from '../model/actions.js';

type Handler = (req: express.Request, res: express.Response) => unknown;
type Wrap = (fn: Handler) => express.RequestHandler;

export interface RecordingRouteDeps {
  features: FeatureService;
  store: Store;
  access: Access;
  wrap: Wrap;
  who: (req: express.Request) => Principal;
  broadcastTo: (workspaceId: string, msg: object) => void;
}

/** Fixed id of the bundled Chrome extension (from the public key in extension/manifest.json). */
export const DEFAULT_EXTENSION_ID = 'aeipdefgppjhmblaoaedkpnfofnbjene';
export const DEFAULT_EXTENSION_ORIGINS = [`chrome-extension://${DEFAULT_EXTENSION_ID}`];

/** Steps a browser recorder can produce. Anything else in an upload is refused. */
const RECORDABLE: ReadonlySet<ActionType> = new Set<ActionType>([
  'navigate', 'goBack', 'goForward', 'reload', 'click', 'dblclick', 'rightClick', 'hover', 'fill', 'clear', 'press',
  'select', 'check', 'uncheck', 'setInputFiles', 'scroll', 'dragTo', 'tap', 'swipe', 'wait', 'assert', 'switchTab', 'closeTab',
]);
export const MAX_RECORDED_STEPS = 2000;

export class RecordingError extends HttpError {}

/**
 * Cleans steps that arrive from a recorder running outside the server (the
 * Chrome extension). The client is trusted to describe the page, not the server:
 *   - server file paths and screenshot paths are dropped (uploads must be re-attached in the studio)
 *   - a secret step never carries its value, only the variable it is read from
 *   - unknown step types and oversized recordings are refused
 */
export function sanitizeRecordedActions(input: unknown): Action[] {
  if (!Array.isArray(input)) throw new RecordingError(400, 'actions must be an array');
  if (input.length > MAX_RECORDED_STEPS) throw new RecordingError(413, `A recording can hold at most ${MAX_RECORDED_STEPS} steps`);
  const seen = new Set<string>();
  return input.map((raw, i) => {
    if (!raw || typeof raw !== 'object') throw new RecordingError(400, `Step ${i + 1} is not an object`);
    const a = structuredClone(raw) as Action & Record<string, unknown>;
    if (!RECORDABLE.has(a.type)) throw new RecordingError(400, `Step ${i + 1} has an unsupported type "${String(a.type)}"`);
    if (typeof a.id !== 'string' || !a.id || a.id.length > 100 || seen.has(a.id)) a.id = newId('step');
    seen.add(a.id);
    if (typeof a.pageAlias !== 'string' || !/^page\d*$/.test(a.pageAlias)) a.pageAlias = 'page';
    if (typeof a.timestamp !== 'number') a.timestamp = Date.now();
    const meta = (a.metadata && typeof a.metadata === 'object' ? a.metadata : {}) as Action['metadata'];
    a.metadata = { url: String(meta.url ?? ''), ...(meta.title !== undefined ? { title: String(meta.title) } : {}) };
    if ('target' in a && a.target !== undefined && (!a.target || !Array.isArray((a.target as { selectors?: unknown }).selectors))) {
      throw new RecordingError(400, `Step ${i + 1} has a target without selectors`);
    }
    if (a.type === 'setInputFiles') delete a.filePaths;
    if (a.type === 'fill' && a.secretVariable) {
      if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(a.secretVariable)) throw new RecordingError(400, `Step ${i + 1} has an invalid secret variable name`);
      a.value = '';
    }
    return a as Action;
  });
}

/**
 * Recordings made outside the studio (the Chrome extension) land here.
 *
 *   POST /api/workspaces/:id/recordings   editor: save a recording as a new test
 *   GET  /api/recorder/config             signed-in: what a recorder needs to know (user, writable workspaces)
 */
export function mountRecordingRoutes(app: express.Express, d: RecordingRouteDeps) {
  const { store, access, wrap, who, broadcastTo } = d;
  const canRecord = (p: Principal, ws: string) => access.can(p, ws, 'editor') && d.features.on(ws, 'extension');

  app.get('/api/recorder/config', wrap((req) => {
    const p = who(req);
    return {
      user: { id: p.user.id, name: p.user.name },
      workspaces: access.workspacesFor(p).map((w) => ({ id: w.id, name: w.name, role: w.role, canRecord: canRecord(p, w.id) })),
      /** null when the caller cannot record anywhere yet (viewer only, or the extension is switched off everywhere). */
      defaultWorkspaceId: (() => {
        try { const d0 = access.defaultWorkspaceFor(p); if (canRecord(p, d0)) return d0; } catch { /* viewer only */ }
        return access.workspacesFor(p).find((w) => canRecord(p, w.id))?.id ?? null;
      })(),
    };
  }));

  app.post('/api/workspaces/:id/recordings', wrap((req) => {
    const p = who(req);
    const wsId = req.params.id;
    access.require(p, wsId, 'editor');
    if (!store.getWorkspace(wsId)) throw notFound('workspace');
    const body = (req.body ?? {}) as { name?: unknown; startUrl?: unknown; viewport?: { width?: unknown; height?: unknown }; actions?: unknown; recorder?: { name?: unknown; version?: unknown } };
    const actions = normalizeActions(sanitizeRecordedActions(body.actions));
    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 200) : 'Recorded in Chrome';
    const dim = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(Math.max(Math.round(v), 200), 4000) : fallback);
    const viewport = { width: dim(body.viewport?.width, 1280), height: dim(body.viewport?.height, 800) };
    const startUrl = typeof body.startUrl === 'string' && /^https?:\/\//i.test(body.startUrl) ? body.startUrl : undefined;
    const recorder = typeof body.recorder?.name === 'string' ? body.recorder.name.slice(0, 50) : 'external';
    const version = typeof body.recorder?.version === 'string' ? body.recorder.version.slice(0, 20) : undefined;
    // Secrets are never uploaded; each one becomes a variable the run reads from the environment.
    const secrets = [...new Set(actions.flatMap((a) => (a.type === 'fill' && a.secretVariable ? [a.secretVariable] : [])))];
    const now = Date.now();
    const t: TestCase = store.saveTest({
      id: newId('test'), name, projectId: wsId, createdAt: now, updatedAt: now, viewport, variables: {}, actions, startUrl,
      createdBy: p.user.id, updatedBy: p.user.id,
    });
    access.log(p, { workspaceId: wsId, action: 'test.created', targetType: 'test', targetId: t.id, testId: t.id, details: { name: t.name, via: recorder, ...(version ? { version } : {}), steps: actions.length } });
    broadcastTo(wsId, { t: 'testUpdated', test: t });
    return { test: t, secrets };
  }));
}
