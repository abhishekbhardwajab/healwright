import type { Store } from '../store/Store.js';
import type { FeatureId } from './catalog.js';

/** Off-by-default features a workspace already has data for. */
export function featuresInUse(store: Store, ws: string, extra: { grid: boolean; jury: boolean }): FeatureId[] {
  const tests = store.listTests(ws);
  const runs = store.listRuns({ workspaceId: ws });
  const recordedOutside = () => store.listActivity({ workspaceId: ws, limit: Number.MAX_SAFE_INTEGER }).some((e) => e.action === 'test.created' && e.details?.via === 'chrome-extension');
  const judging = store.getWorkspaceJudging(ws);
  const agents = store.listAgentTargets(ws).length > 0 || store.listAgentSuites(ws).length > 0;
  const checks: Array<[FeatureId, boolean]> = [
    ['network', tests.some((t) => !!t.network?.length)],
    ['extension', recordedOutside()],
    ['phones', tests.some((t) => !!t.device)],
    ['native', tests.some((t) => t.platform === 'android' || t.platform === 'ios')],
    ['windows', tests.some((t) => t.platform === 'windows')],
    ['webdriver', tests.some((t) => store.listExecutions(t.id).some((e) => e.options?.engine === 'webdriver'))],
    ['a11y', runs.some((r) => !!r.a11y)],
    ['scripts', store.listSuites(ws).length > 0],
    ['grid', extra.grid],
    ['monitors', store.listMonitors(ws).length > 0 || store.listMonitorLocations(ws).length > 0],
    ['agents', agents],
    ['jury', judging ? judging.mode !== 'single' : extra.jury && agents],
    ['defects', !!store.getDefectStyle(ws)],
    ['logs', store.listLogSources(ws).length > 0],
    ['mcp', store.listMcpServers(ws).length > 0],
    ['readiness', store.listReleases(ws).length > 0 || !!store.getReadinessTemplate(ws)],
    ['digests', store.listDigestSchedules(ws).length > 0 || store.listShareLinks(ws).length > 0],
  ];
  return checks.filter(([, used]) => used).map(([id]) => id);
}
