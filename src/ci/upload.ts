import type { RunReport } from './types.js';

export interface UploadResult { runs: number; duplicate: boolean; dashboardUrl: string }

/**
 * Sends a run's results.json to a studio, which adds it to the workspace's run
 * history (flaky-test and AI-fix dashboard). Needs the editor role there; with
 * sign-in on, use a personal API token.
 */
export async function uploadReport(report: RunReport, server: string, workspace: string, token?: string, fetchImpl: typeof fetch = fetch): Promise<UploadResult> {
  let base: URL;
  try { base = new URL(server); if (!/^https?:$/.test(base.protocol)) throw 0; } catch { throw new Error(`Invalid studio URL: ${server}`); }
  const url = new URL(`/api/workspaces/${encodeURIComponent(workspace)}/runs`, base);
  const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  let res: Response;
  try { res = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(report) }); }
  catch (e) { throw new Error(`Could not reach ${url.origin}: ${(e as Error).message}`); }
  const body = await res.json().catch(() => ({})) as { error?: string; runs?: number; duplicate?: boolean };
  if (res.status === 401) throw new Error(`${url.origin} needs a token: pass --token (a personal API token when sign-in is on) or set STUDIO_TOKEN`);
  if (res.status === 404) throw new Error(`No workspace "${workspace}" on ${url.origin} that this token can see`);
  if (!res.ok) throw new Error(`Upload refused (${res.status}): ${body.error ?? res.statusText}`);
  return { runs: body.runs ?? 0, duplicate: !!body.duplicate, dashboardUrl: new URL(`/?dashboard=${encodeURIComponent(workspace)}`, base).toString() };
}
