import path from 'node:path';
import { rm } from 'node:fs/promises';
import type express from 'express';
import type { Store } from '../store/Store.js';
import type { Access } from '../team/access.js';
import { HttpError, notFound } from '../team/access.js';
import type { Principal } from '../team/auth.js';
import type { AlertService } from '../integrations/alerts.js';
import type { BrowserNetworkPolicy } from '../net/browserGuard.js';
import { newId } from '../model/actions.js';
import { SiteAddressError, runSiteCheck, siteAddress } from '../sitecheck/run.js';
import { earlierCheck, SITE_CHECK_LIMITS, siteIsDown, siteNews, type SiteCheck, type SiteWatch } from '../sitecheck/types.js';

type Handler = (req: express.Request, res: express.Response) => unknown;

/**
 * Website check-ups.
 *
 *   viewer  read them
 *   editor  start, stop and delete them; have one repeated every week
 */
const WEEK = 7 * 86_400_000;
/** A site that does not open is tried again after this before anybody is told. */
const SECOND_LOOK = 10 * 60_000;

export function mountSiteCheckRoutes(app: express.Express, d: {
  store: Store; access: Access; network: BrowserNetworkPolicy; artifactsDir: string;
  wrap: (fn: Handler) => express.RequestHandler; who: (req: express.Request) => Principal;
  broadcastTo: (workspaceId: string, msg: object) => void;
  alerts?: AlertService; publicUrl?: string; allowed: (workspaceId: string) => boolean;
  tickMs?: number; now?: () => number;
}): { tick: () => void; close: () => Promise<void> } {
  const clock = d.now ?? Date.now;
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

  const begin = (ws: string, site: { url: string; guessedHttps: boolean }, by: string, watchId?: string, secondLook = false) => {
    const c: SiteCheck = { id: newId('site'), workspaceId: ws, url: site.url, status: 'running', startedAt: clock(), by, ...(watchId ? { watchId } : {}), pages: [], linksChecked: 0, findings: [] };
    const abort = new AbortController();
    save(c);
    const done = runSiteCheck(c, { network: d.network, artifactsDir: d.artifactsDir, signal: abort.signal, guessedHttps: site.guessedHttps, onChange: (x) => { if (running.has(x.id)) save(x); } })
      .then((x) => { if (watchId && running.has(x.id)) settle(watchId, x, secondLook); })
      .catch((e) => console.warn(`website check-up: ${(e as Error).message}`))
      .finally(() => running.delete(c.id));
    running.set(c.id, { workspaceId: ws, abort, done });
    return c;
  };

  // ----- every week -----

  const changed = (ws: string) => d.broadcastTo(ws, { t: 'siteWatches' });
  /** A weekly check-up finished: tell people if there is something new. */
  const settle = (watchId: string, c: SiteCheck, secondLook: boolean) => {
    const w = store.getSiteWatch(watchId);
    if (!w || c.status !== 'done') return; // removed, stopped, or this computer has no internet: says nothing about the site
    const down = !!siteIsDown(c);
    if (down && !w.down && !secondLook) { store.saveSiteWatch({ ...w, recheckAt: clock() + SECOND_LOOK }); return changed(w.workspaceId); }
    const news = siteNews(earlierCheck(store.listSiteChecks(w.workspaceId), c), c, w.down);
    // A wall says nothing about up or down: keep what we knew.
    if (!c.blocked && down !== !!w.down) { store.saveSiteWatch({ ...w, down: down || undefined }); changed(w.workspaceId); }
    if (!news) return;
    const base = d.publicUrl?.replace(/\/+$/, '');
    const link = base && `${base}/?workspace=${encodeURIComponent(w.workspaceId)}#/simple/site/${encodeURIComponent(c.id)}`;
    for (const id of w.notify) void d.alerts?.sendSiteNews(id, w.workspaceId, { url: c.url, ...news }, link).catch(() => {});
  };
  /** Starts what is due. Late ones (the computer was off) run once, as soon as possible. */
  const tick = () => {
    const now = clock();
    for (const w of store.listSiteWatches()) {
      if ((w.recheckAt ?? w.nextAt) > now || !d.allowed(w.workspaceId)) continue;
      if (running.size >= SITE_CHECK_LIMITS.running || [...running.values()].some((r) => r.workspaceId === w.workspaceId)) continue; // next time round
      const { recheckAt, problem: _, ...rest } = w;
      const next: SiteWatch = rest;
      while (next.nextAt <= now) next.nextAt += WEEK;
      try { next.lastCheckId = begin(w.workspaceId, siteAddress(w.url, d.network), w.createdBy, w.id, recheckAt !== undefined).id; } catch (e) { next.problem = (e as Error).message; }
      store.saveSiteWatch(next);
      changed(w.workspaceId);
    }
  };
  const timer = d.tickMs === 0 ? undefined : setInterval(tick, d.tickMs ?? 60_000);
  timer?.unref();

  const one = (req: express.Request, need: 'viewer' | 'editor') => {
    access.require(who(req), req.params.id, need);
    const c = store.getSiteCheck(req.params.cid);
    if (!c || c.workspaceId !== req.params.id) throw notFound('check-up');
    return c;
  };

  app.get('/api/workspaces/:id/site-checks', wrap((req) => {
    access.require(who(req), req.params.id, 'viewer');
    return { checks: store.listSiteChecks(req.params.id), watches: store.listSiteWatches(req.params.id) };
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
    const c = begin(ws, site, p.user.id);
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

  /** { url, notify?: integration ids }: check it every week from now on. The same address again changes who is told. */
  app.post('/api/workspaces/:id/site-watches', wrap((req) => {
    const p = who(req);
    const ws = req.params.id;
    access.require(p, ws, 'editor');
    if (!store.getWorkspace(ws)) throw notFound('workspace');
    const body = (req.body ?? {}) as { url?: unknown; notify?: unknown };
    let url: string;
    try { url = siteAddress(body.url, d.network).url; } catch (e) { throw new HttpError(400, (e as Error).message); }
    const notify = body.notify ?? [];
    if (!Array.isArray(notify) || notify.length > 20) throw new HttpError(400, 'notify must be a list of up to 20 destinations');
    for (const id of notify) {
      const i = typeof id === 'string' ? store.getIntegration(id) : undefined;
      if (!i || i.workspaceId !== ws) throw new HttpError(400, 'Pick a destination from this workspace\'s Alerts settings');
      const prov = d.alerts?.providers.get(i.kind);
      if (!prov?.supportedEvents.includes('site.check')) throw new HttpError(400, `${prov?.label ?? i.kind} destinations cannot receive website check-ups`);
    }
    const all = store.listSiteWatches(ws);
    const old = all.find((w) => w.url === url);
    if (!old && all.length >= SITE_CHECK_LIMITS.watches) throw new HttpError(400, `Up to ${SITE_CHECK_LIMITS.watches} websites can be checked every week. Stop one of the others first.`);
    const w: SiteWatch = { ...(old ?? { id: newId('watch'), workspaceId: ws, url, createdBy: p.user.id, createdAt: clock(), nextAt: clock() + WEEK }), notify: [...new Set(notify as string[])] };
    store.saveSiteWatch(w);
    access.log(p, { workspaceId: ws, action: 'sitecheck.weekly', targetType: 'workspace', targetId: ws, details: { site: new URL(url).host } });
    changed(ws);
    return w;
  }));
  app.delete('/api/workspaces/:id/site-watches/:wid', wrap((req) => {
    const p = who(req);
    access.require(p, req.params.id, 'editor');
    const w = store.getSiteWatch(req.params.wid);
    if (!w || w.workspaceId !== req.params.id) throw notFound('weekly check-up');
    store.deleteSiteWatch(w.id);
    access.log(p, { workspaceId: w.workspaceId, action: 'sitecheck.weekly-stopped', targetType: 'workspace', targetId: w.workspaceId, details: { site: new URL(w.url).host } });
    changed(w.workspaceId);
    return { deleted: true };
  }));

  return { tick, close: async () => { clearInterval(timer); const all = [...running.values()]; for (const r of all) r.abort.abort(); await Promise.all(all.map((r) => r.done)); } };
}
