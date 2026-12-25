import path from 'node:path';
import { rm } from 'node:fs/promises';
import type express from 'express';
import type { Store } from '../store/Store.js';
import type { Access } from '../team/access.js';
import { HttpError, notFound } from '../team/access.js';
import type { Principal } from '../team/auth.js';
import type { BrowserNetworkPolicy } from '../net/browserGuard.js';
import { newId } from '../model/actions.js';
import { SiteAddressError, runSiteCheck, siteAddress } from '../sitecheck/run.js';
import { SITE_CHECK_LIMITS, type SiteCheck } from '../sitecheck/types.js';

type Handler = (req: express.Request, res: express.Response) => unknown;

/**
 * Website check-ups.
 *
 *   viewer  read them
 *   editor  start, stop and delete them
 */
export function mountSiteCheckRoutes(app: express.Express, d: {
  store: Store; access: Access; network: BrowserNetworkPolicy; artifactsDir: string;
  wrap: (fn: Handler) => express.RequestHandler; who: (req: express.Request) => Principal;
  broadcastTo: (workspaceId: string, msg: object) => void;
}): { close: () => Promise<void> } {
  const { store, access, wrap, who } = d;
  const running = new Map<string, { workspaceId: string; abort: AbortController; done: Promise<unknown> }>();
  const dropFiles = (ids: string[]) => { for (const id of ids) void rm(path.join(d.artifactsDir, id), { recursive: true, force: true }).catch(() => {}); };
  const save = (c: SiteCheck) => {
    if (!store.getWorkspace(c.workspaceId)) return; // deleted meanwhile
    dropFiles(store.saveSiteCheck(structuredClone(c)));
    d.broadcastTo(c.workspaceId, { t: 'siteCheck', check: c });
  };
  // Left over from before a restart.
  for (const c of store.listSiteChecks()) if (c.status === 'running') { const { doing: _, ...rest } = c; store.saveSiteCheck({ ...rest, status: 'stopped', finishedAt: Date.now() }); }

  const one = (req: express.Request, need: 'viewer' | 'editor') => {
    access.require(who(req), req.params.id, need);
    const c = store.getSiteCheck(req.params.cid);
    if (!c || c.workspaceId !== req.params.id) throw notFound('check-up');
    return c;
  };

  app.get('/api/workspaces/:id/site-checks', wrap((req) => {
    access.require(who(req), req.params.id, 'viewer');
    return { checks: store.listSiteChecks(req.params.id) };
  }));
  app.get('/api/workspaces/:id/site-checks/:cid', wrap((req) => one(req, 'viewer')));

  app.post('/api/workspaces/:id/site-checks', wrap((req) => {
    const p = who(req);
    const ws = req.params.id;
    access.require(p, ws, 'editor');
    if (!store.getWorkspace(ws)) throw notFound('workspace');
    let site: { url: string; guessedHttps: boolean };
    try { site = siteAddress((req.body as { url?: unknown } | undefined)?.url, d.network); } catch (e) { throw new HttpError(400, e instanceof SiteAddressError ? e.message : `This address cannot be checked: ${(e as Error).message}`); }
    if ([...running.values()].some((r) => r.workspaceId === ws)) throw new HttpError(429, 'A check-up is already running here. Wait for it to finish, or stop it.');
    if (running.size >= SITE_CHECK_LIMITS.running) throw new HttpError(429, 'The studio is busy with other check-ups. Try again in a minute.');
    const c: SiteCheck = { id: newId('site'), workspaceId: ws, url: site.url, status: 'running', startedAt: Date.now(), by: p.user.id, pages: [], linksChecked: 0, findings: [] };
    const abort = new AbortController();
    save(c);
    const done = runSiteCheck(c, { network: d.network, artifactsDir: d.artifactsDir, signal: abort.signal, guessedHttps: site.guessedHttps, onChange: (x) => { if (running.has(x.id)) save(x); } })
      .finally(() => running.delete(c.id));
    running.set(c.id, { workspaceId: ws, abort, done });
    access.log(p, { workspaceId: ws, action: 'sitecheck.started', targetType: 'workspace', targetId: ws, details: { site: new URL(site.url).host } });
    return structuredClone(c);
  }));
  app.post('/api/workspaces/:id/site-checks/:cid/stop', wrap(async (req) => {
    const c = one(req, 'editor');
    const r = running.get(c.id);
    r?.abort.abort();
    await r?.done;
    return store.getSiteCheck(c.id) ?? c;
  }));
  app.delete('/api/workspaces/:id/site-checks/:cid', wrap(async (req) => {
    const c = one(req, 'editor');
    const r = running.get(c.id);
    running.delete(c.id); // no more saves
    r?.abort.abort();
    await r?.done;
    dropFiles([c.id]);
    return { deleted: store.deleteSiteCheck(c.id) };
  }));

  return { close: async () => { const all = [...running.values()]; for (const r of all) r.abort.abort(); await Promise.all(all.map((r) => r.done)); } };
}
