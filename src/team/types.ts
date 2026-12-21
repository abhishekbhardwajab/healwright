/**
 * Team model: users, workspaces, memberships, comments and the activity trail.
 *
 * Everything here lives inside one tenant. A Store instance is scoped to a
 * tenant (see JsonFileStore `scope`), and every workspace-owned record carries
 * its workspaceId so a hosted, multi-tenant adapter can index and isolate on
 * (tenant_id, workspace_id) without changing callers.
 */

export type Role = 'owner' | 'editor' | 'viewer';

export const ROLE_RANK: Record<Role, number> = { viewer: 1, editor: 2, owner: 3 };
export const ROLES: Role[] = ['owner', 'editor', 'viewer'];
export const isRole = (r: unknown): r is Role => r === 'owner' || r === 'editor' || r === 'viewer';
export const atLeast = (have: Role | undefined, need: Role) => !!have && ROLE_RANK[have] >= ROLE_RANK[need];

export interface User {
  id: string;
  name: string;
  /** Lower-cased. Unique within a tenant when set. */
  email?: string;
  /** Identity at an external provider, e.g. "proxy:ana@example.com" or "oidc:<iss>|<sub>". */
  subject?: string;
  /** More external identities linked by single sign-on ("oidc:<iss>|<sub>"), one per provider used. Unique within a tenant. */
  identities?: string[];
  /** Tenant administrator: manages users and can act as owner in every workspace. */
  admin?: boolean;
  disabled?: boolean;
  createdAt: number;
}

/** Password hash for the local sign-in provider. Kept apart from User so it never rides along in API responses. */
export interface Credential {
  userId: string;
  /** scrypt$N$r$p$salt$hash (base64url). */
  hash: string;
  updatedAt: number;
}

/** A browser session or a personal API token. Only the SHA-256 of the secret is stored. */
export interface AuthToken {
  id: string;
  userId: string;
  kind: 'session' | 'api';
  tokenHash: string;
  /** Label for API tokens ("GitHub Actions"). */
  name?: string;
  createdAt: number;
  expiresAt?: number;
  lastUsedAt?: number;
  /**
   * A token limited to one job. "grid": it only opens WebDriver / Playwright grid
   * sessions in `workspaceId` (the temporary credential a script suite run gets);
   * the studio API, the WebSocket and run files refuse it.
   */
  scope?: { kind: 'grid'; workspaceId: string };
}

/** One-time code that lets a new person pick a password for an account an admin created. */
export interface Invite {
  codeHash: string;
  userId: string;
  createdBy: string;
  createdAt: number;
  expiresAt: number;
}

export interface Workspace {
  /** Tests reference this through TestCase.projectId. */
  id: string;
  name: string;
  createdAt: number;
  createdBy: string;
}

export interface Membership {
  workspaceId: string;
  userId: string;
  role: Role;
  addedAt: number;
  addedBy: string;
}

export interface Comment {
  id: string;
  workspaceId: string;
  testId: string;
  /** Set when the comment is on one step; absent for comments on the whole test. */
  stepId?: string;
  authorId: string;
  body: string;
  createdAt: number;
  editedAt?: number;
  resolved?: boolean;
  resolvedBy?: string;
}

export interface ActivityEvent {
  id: string;
  /** null = tenant-level event (sign-in, user management). */
  workspaceId: string | null;
  actorId: string;
  /** Dotted verb, e.g. "test.updated", "member.added", "auth.login_failed". */
  action: string;
  targetType?: 'test' | 'workspace' | 'member' | 'comment' | 'execution' | 'user' | 'token' | 'grid-session' | 'suite' | 'monitor' | 'monitor-location' | 'agent-target' | 'agent-suite' | 'agent-run' | 'release';
  targetId?: string;
  /** Test id the event concerns, for per-test history. */
  testId?: string;
  at: number;
  /** Small, non-secret context, e.g. { name, role, status }. */
  details?: Record<string, string | number | boolean | null>;
}

export interface ActivityQuery {
  workspaceId?: string | null;
  testId?: string;
  /** Only events before this timestamp (paging). */
  before?: number;
  limit?: number;
}

/** The default workspace every install starts with; existing tests already use projectId "default". */
export const DEFAULT_WORKSPACE_ID = 'default';
