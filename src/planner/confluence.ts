import type { HttpClient } from '../integrations/http.js';
import { htmlToText } from './text.js';
import { DocumentError } from './pdf.js';

/**
 * Reads one Confluence page through its REST API.
 *
 * Cloud (https://<site>.atlassian.net/wiki/...): sign in with an Atlassian
 * account email and an API token (basic auth).
 * Data Center / Server: a personal access token (bearer), no email.
 * The token is used for this one request and never stored.
 */
export interface ConfluenceRequest {
  url: string;
  email?: string;
  token?: string;
}

export interface ConfluencePage { id: string; title: string; text: string; url: string; space?: string; version?: number }

/** Page id and the API base from any common Confluence page address. */
export function parseConfluenceUrl(raw: string): { base: string; pageId: string; cloud: boolean } {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { throw new DocumentError('Not a valid Confluence page URL'); }
  const cloud = /\.atlassian\.net$/i.test(u.hostname);
  // Cloud: /wiki/spaces/KEY/pages/123456/Title ; Server: /pages/viewpage.action?pageId=123 or /display/KEY/Title (no id)
  const byPath = u.pathname.match(/\/pages\/(?:edit-v2\/|edit\/)?(\d+)(?:\/|$)/);
  const byQuery = u.searchParams.get('pageId');
  const pageId = byPath?.[1] ?? (byQuery && /^\d+$/.test(byQuery) ? byQuery : undefined);
  if (!pageId) throw new DocumentError('Could not find a page id in that URL. Open the page and copy the address that contains /pages/<number>/ (or ?pageId=<number>).');
  const wiki = u.pathname.match(/^(.*?\/wiki)(\/|$)/);
  const ctx = wiki ? wiki[1] : cloud ? '/wiki' : (u.pathname.match(/^(.*?)\/(pages|spaces|display)\//)?.[1] ?? '');
  return { base: `${u.protocol}//${u.host}${ctx}`, pageId, cloud };
}

export async function fetchConfluencePage(http: HttpClient, req: ConfluenceRequest): Promise<ConfluencePage> {
  const { base, pageId, cloud } = parseConfluenceUrl(req.url);
  const headers: Record<string, string> = { accept: 'application/json', 'user-agent': 'healwright-planner/1' };
  if (req.token) {
    headers.authorization = req.email ? `Basic ${Buffer.from(`${req.email}:${req.token}`).toString('base64')}` : `Bearer ${req.token}`;
  } else if (cloud) {
    throw new DocumentError('Confluence Cloud needs your Atlassian email and an API token (id.atlassian.com → Security → API tokens)');
  }
  const api = `${base}/rest/api/content/${pageId}?expand=body.storage,version,space`;
  const res = await http.request(api, { method: 'GET', headers, maxBytes: 5 * 1024 * 1024 }).catch((e: Error) => { throw new DocumentError(e.message); });
  if (res.status === 401 || res.status === 403) throw new DocumentError('Confluence refused the credentials (check the email, the API token and that you can open the page)');
  if (res.status === 404) throw new DocumentError('Confluence page not found (or not visible to this account)');
  if (res.status < 200 || res.status >= 300) throw new DocumentError(`Confluence answered ${res.status}`);
  let body: { id?: string; title?: string; body?: { storage?: { value?: string } }; version?: { number?: number }; space?: { key?: string; name?: string }; _links?: { webui?: string; base?: string } };
  try { body = JSON.parse(res.text); } catch { throw new DocumentError('Confluence did not return JSON (is this the page address?)'); }
  const html = body.body?.storage?.value;
  if (typeof html !== 'string') throw new DocumentError('The page has no readable body');
  const title = body.title ?? `Confluence page ${pageId}`;
  return { id: String(body.id ?? pageId), title, text: `# ${title}\n\n${htmlToText(html)}`, url: req.url, space: body.space?.name ?? body.space?.key, version: body.version?.number };
}
