import type express from 'express';
import { ProjectOptionError, exportProject, projectOptions, zip, type CodeProject } from '../codegen/project/index.js';
import { uploadReader } from '../codegen/project/uploads.js';
import type { TestCase } from '../model/actions.js';
import type { Store } from '../store/Store.js';
import { HttpError, notFound, type Access } from '../team/access.js';
import type { Principal } from '../team/auth.js';
import { workspaceFlows } from './exceptions.js';

type Handler = (req: express.Request, res: express.Response) => unknown;

/** Tests in one project. Far more than people export at once; it keeps one request from holding up the studio. */
const MAX_TESTS = 500;

/**
 * Tests as a complete code project (feature files, step definitions, locators,
 * helpers and build files).
 *
 *   viewer  see the files and download them: they can read the tests too
 *
 * POST /api/workspaces/:id/code-project      { testIds, language, framework, layout, name, package } -> the files
 * POST /api/workspaces/:id/code-project/zip  the same choices -> a zip file
 */
export function mountCodeProjectRoutes(app: express.Express, d: {
  store: Store; access: Access; uploadsDir: string;
  wrap: (fn: Handler) => express.RequestHandler; who: (req: express.Request) => Principal;
}) {
  const { store, access, wrap, who } = d;

  const build = (req: express.Request): CodeProject => {
    const ws = req.params.id;
    access.require(who(req), ws, 'viewer');
    if (!store.getWorkspace(ws)) throw notFound('workspace');
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const ids = body.testIds;
    if (!Array.isArray(ids) || !ids.length || ids.some((x) => typeof x !== 'string')) throw new HttpError(400, 'Choose at least one test: testIds is a list of test ids');
    const unique = [...new Set(ids as string[])];
    if (unique.length > MAX_TESTS) throw new HttpError(400, `Export at most ${MAX_TESTS} tests at once`);
    const tests = unique.map((id): TestCase => {
      const t = store.getTest(id);
      if (!t || t.projectId !== ws) throw new HttpError(404, 'One of the tests is not in this workspace (it may have been deleted)');
      if (t.kind === 'flow') throw new HttpError(400, `"${t.name}" is a set of shared steps. Export the tests that use it: the steps come with them.`);
      return t;
    });
    try {
      return exportProject({ ...projectOptions(body), tests, flows: workspaceFlows(store, ws), readUpload: uploadReader(d.uploadsDir) });
    } catch (e) {
      if (e instanceof ProjectOptionError) throw new HttpError(400, e.message);
      throw e;
    }
  };

  app.post('/api/workspaces/:id/code-project', wrap((req) => {
    const p = build(req);
    // Attached files are only listed here; their content is in the download.
    const files = Object.entries(p.files).map(([path, content]) => (typeof content === 'string' ? { path, content } : { path, size: content.length }));
    return { ...p, files };
  }));

  app.post('/api/workspaces/:id/code-project/zip', wrap((req, res) => {
    const p = build(req);
    const inFolder = Object.fromEntries(Object.entries(p.files).map(([path, content]) => [`${p.folder}/${path}`, content]));
    res.setHeader('Content-Disposition', `attachment; filename="${p.folder}.zip"`);
    res.type('application/zip').send(zip(inFolder));
  }));
}
