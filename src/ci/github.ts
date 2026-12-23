import { readGitHubEvent } from './changes.js';

/** The few GitHub REST calls a pull request check needs. */
export interface GitHubClient {
  get<T>(path: string): Promise<T>;
  send<T>(method: 'POST' | 'PATCH', path: string, body: object): Promise<T>;
  /** Login the token acts as. */
  whoAmI(): Promise<string>;
}

export class GitHubError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

/** Client for the repository this workflow runs in; undefined when there is no token or repository. */
export function gitHubFromEnv(env: NodeJS.ProcessEnv, fetchImpl: typeof fetch = fetch): GitHubClient | undefined {
  const token = env.HEALWRIGHT_GITHUB_TOKEN || env.GITHUB_TOKEN || env.GH_TOKEN;
  const repo = env.GITHUB_REPOSITORY;
  if (!token || !repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) return undefined;
  const api = (env.GITHUB_API_URL || 'https://api.github.com').replace(/\/$/, '');
  const call = async <T>(method: string, url: string, body?: object): Promise<T> => {
    const res = await fetchImpl(url, {
      method,
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28', 'user-agent': 'healwright', ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new GitHubError(`GitHub answered ${res.status} to ${method} ${new URL(url).pathname}`, res.status);
    return await res.json() as T;
  };
  return {
    get: (p) => call('GET', `${api}/repos/${repo}${p}`),
    send: (m, p, b) => call(m, `${api}/repos/${repo}${p}`, b),
    // The token GitHub gives a workflow may not read /user; it always acts as this bot.
    whoAmI: () => call<{ login: string }>('GET', `${api}/user`).then((u) => u.login, () => 'github-actions[bot]'),
  };
}

export interface PullRequestRef { number: number; headSha?: string }

/** The pull request this workflow is about: from the event, the ref, or the deployed commit. */
export async function findPullRequest(env: NodeJS.ProcessEnv, gh?: GitHubClient): Promise<PullRequestRef | undefined> {
  const ev = readGitHubEvent(env);
  const pr = ev.pull_request;
  if (Number.isInteger(pr?.number)) return { number: pr.number, headSha: pr.head?.sha };
  const n = /^refs\/pull\/(\d+)\//.exec(env.GITHUB_REF ?? '')?.[1];
  if (n) return { number: Number(n) };
  // Preview deployments (deployment_status) and pushes only name a commit.
  const sha = ev.deployment?.sha ?? env.GITHUB_SHA;
  if (!gh || !/^[0-9a-f]{40}$/.test(sha ?? '')) return undefined;
  const list = await gh.get<Array<{ number: number; state: string; head: { sha: string } }>>(`/commits/${sha}/pulls`).catch(() => []);
  const open = list.filter((p) => p.state === 'open');
  const hit = open.find((p) => p.head.sha === sha) ?? open[0];
  return hit && { number: hit.number, headSha: sha };
}
