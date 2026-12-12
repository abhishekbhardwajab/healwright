/**
 * npm run fuzz: boots a throw-away studio, creates one of everything, then
 * sends malformed input to every API route (tests/fuzz/api-fuzz.ts) and
 * prints each distinct crash, 5xx, hang or poisoned-state finding.
 * Exit code 1 when there are findings.
 */
import { rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/server/index.js';
import { fuzz, summarize } from '../tests/fuzz/api-fuzz.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export async function bootFuzzTarget(dataDir: string) {
  rmSync(dataDir, { recursive: true, force: true });
  let unhandled = 0;
  const onUnhandled = (e: unknown) => { unhandled++; console.error('UNHANDLED', e); };
  process.on('unhandledRejection', onUnhandled);
  const server = await startServer({ port: 0, dataDir, ai: null, rateLimit: false, grid: { browsers: [] } });
  const base = `http://localhost:${server.port}`;
  const api = async (method: string, p: string, body?: unknown) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', origin: base }, body: body === undefined ? undefined : JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (r.status >= 400) throw new Error(`${method} ${p}: ${r.status} ${JSON.stringify(j)}`);
    return j as any;
  };
  const ws = (await api('GET', '/api/workspaces'))[0].id as string;
  const t = await api('POST', '/api/tests', { name: 'fuzz target', workspaceId: ws, actions: [
    { id: 'step-1', type: 'navigate', url: `${base}/fixtures/index.html`, timestamp: 1, pageAlias: 'page', metadata: { url: `${base}/fixtures/index.html` } },
    { id: 'step-2', type: 'click', timestamp: 2, pageAlias: 'page', metadata: { url: `${base}/fixtures/index.html` }, target: { tagName: 'a', selectors: [{ strategy: 'text', value: 'Login', score: 90 }] } },
  ] });
  const doc = await api('POST', `/api/workspaces/${ws}/planner/docs`, { title: 'Spec', text: 'Users sign in with email and password. Passwords must be 8 to 64 characters. Orders over $500 need approval.' });
  const plan = await api('POST', `/api/workspaces/${ws}/planner/plans`, { docIds: [doc.id], useAi: false });
  const env = await api('POST', `/api/workspaces/${ws}/environments`, { name: 'staging', baseUrl: 'https://staging.example.com', variables: { a: '1' } });
  const comment = await api('POST', `/api/tests/${t.id}/comments`, { body: 'hello' });
  const me = await api('GET', '/api/auth/me');
  const ids: Record<string, string> = {
    id: ws, tid: t.id, eid: env.id, docId: doc.id, planId: plan.id, caseId: plan.cases?.[0]?.id ?? 'case', packId: 'nope', iid: 'nope',
    userId: me.user?.id ?? 'nope', actionId: 'step-2', index: '0', healId: 'nope', runId: 'nope', file: 'shot-1.png',
  };
  return { server, base, ws, testId: t.id, ids, unhandled: () => unhandled, done: () => process.off('unhandledRejection', onUnhandled), commentId: comment.id };
}

/** Routes that start browsers, call AI or the network, or end the fuzz target itself. */
export const FUZZ_SKIP = /^POST \/api\/sessions$|\/run$|\/ai\/|\/explain$|integrations\/:iid\/test|\/jira$|docs\/confluence|^POST \/api\/auth\/logout/;

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  const t = await bootFuzzTarget(path.join(ROOT, '.tmp', 'fuzz-api'));
  // Every route answers for a test id too where it takes ":id" of a test.
  const started = Date.now();
  const routesWithTestId = (await import('../tests/fuzz/api-fuzz.js')).routesFromSource(ROOT).filter((r) => r.path.startsWith('/api/tests/:id') || r.path.startsWith('/api/executions'));
  const r1 = await fuzz({ base: t.base, ids: t.ids, probes: ['/api/tests', `/api/tests/${t.testId}`, `/api/workspaces/${t.ws}/insights`, '/api/lint', `/api/workspaces/${t.ws}/planner`, `/api/tests/${t.testId}/export?format=playwright-ts`], skip: FUZZ_SKIP, root: ROOT, onRoute: (r, n) => process.stdout.write(`\r${r.padEnd(70).slice(0, 70)} ${n}`) });
  const r2 = await fuzz({ base: t.base, ids: { ...t.ids, id: t.testId }, probes: ['/api/tests', `/api/tests/${t.testId}`], skip: FUZZ_SKIP, root: ROOT });
  void routesWithTestId;
  const all = [...r1.findings, ...r2.findings];
  console.log(`\n${r1.routes} routes, ${r1.requests + r2.requests} requests in ${Math.round((Date.now() - started) / 1000)} s; unhandled rejections: ${t.unhandled()}`);
  for (const line of summarize(all)) console.log(line);
  await t.server.close();
  t.done();
  process.exit(all.length || t.unhandled() ? 1 : 0);
}
