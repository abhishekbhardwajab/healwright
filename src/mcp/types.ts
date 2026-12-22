import type { Sealed } from '../store/crypto.js';

/**
 * Company MCP servers.
 *
 * Many companies already run Model Context Protocol servers in front of their
 * own systems: Jira, Confluence, GitHub, a test-data service, an order
 * back office, a feature-flag service. A workspace connects them once, and then:
 *
 *  - tests call their tools as steps (an "MCP tool" step: create a test user,
 *    reset an order, read a feature flag, check a record landed in the back
 *    office), with the same checks and saved values as API steps;
 *  - healwright's AI reads from them while it plans tests (the planner pulls a
 *    Jira epic or a Confluence page through the company's own server instead
 *    of a copy-paste).
 *
 * Nothing is trusted by default. The owner decides, per tool, whether tests
 * may call it and whether the AI may. The AI only ever gets tools that only
 * read. Every approved tool is pinned: if the server later changes a tool's
 * description or inputs, the tool is blocked until an owner looks again
 * (a changed description is how a compromised server would try to steer a
 * model). Secrets are sealed per tenant and workspace and only reused for the
 * same host. Workspace servers are remote (https, public addresses unless the
 * operator allow-lists a private host); servers that run as a local command
 * (stdio) can only come from the operator's catalog or a CLI user's own file.
 *
 * Free of Express and Playwright: the studio, the CLI and a hosted
 * multi-tenant service share it.
 */

/**
 *   http   Streamable HTTP (MCP 2025-03-26 and later): one endpoint, POST, JSON or SSE answers.
 *   sse    The older HTTP+SSE transport (MCP 2024-11-05): a GET event stream plus a POST endpoint.
 *   stdio  A local command speaking JSON-RPC on stdin/stdout. Operator catalog and CLI only.
 */
export type McpTransportKind = 'http' | 'sse' | 'stdio';
export const MCP_TRANSPORTS: McpTransportKind[] = ['http', 'sse', 'stdio'];

/**
 *   none          no credentials (a server on an allow-listed private network)
 *   bearer        Authorization: Bearer <token>
 *   header        a header of the company's choosing (X-API-Key: <key>)
 *   oauth-client  OAuth 2 client credentials: healwright gets a token from the token URL and refreshes it
 */
export type McpAuthKind = 'none' | 'bearer' | 'header' | 'oauth-client';
export const MCP_AUTH_KINDS: McpAuthKind[] = ['none', 'bearer', 'header', 'oauth-client'];

/** The secret fields each kind of sign-in uses. */
export const MCP_SECRET_FIELDS: Record<McpAuthKind, string[]> = {
  none: [],
  bearer: ['token'],
  header: ['value'],
  'oauth-client': ['clientSecret'],
};

/** MCP tool annotations: hints from the server, not guarantees. */
export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** A tool as the server lists it. */
export interface McpToolInfo {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: McpToolAnnotations;
}

/** What a workspace allows one tool to be used for. */
export interface McpToolPolicy {
  /** Test steps may call it. */
  tests: boolean;
  /** healwright's AI may call it while gathering context (read-only tools only). */
  ai: boolean;
  /** The owner says the tool only reads data, when the server does not say so itself. */
  readOnly?: boolean;
  /** Fingerprint of the definition the owner approved (see pin.ts). A different definition blocks the tool. */
  pin: string;
  /** The approved definition, to show what changed. */
  approved: McpToolInfo;
  by: string;
  at: number;
}

/** Where a tool stands for this workspace right now. */
export type McpToolState = 'allowed' | 'off' | 'changed' | 'new' | 'gone';

/** Sign-in settings that are not secret. */
export interface McpAuthConfig {
  kind: McpAuthKind;
  /** header: the header name, e.g. X-API-Key. */
  headerName?: string;
  /** oauth-client */
  tokenUrl?: string;
  clientId?: string;
  scope?: string;
  audience?: string;
}

/** A company MCP server connected to a workspace. */
export interface McpServer {
  id: string;
  workspaceId: string;
  /**
   * Short name steps use to call it ("jira", "orders"): lower case, unique in
   * the workspace, the same in the studio and in healwright.mcp.json, so a
   * test runs in both.
   */
  key: string;
  name: string;
  description?: string;
  enabled: boolean;
  /** From the operator's catalog (MCP_SERVERS_FILE): the address and sign-in come from there and cannot be changed here. */
  catalogId?: string;
  /** http or sse for a workspace's own server; a catalog server may be stdio. */
  transport: McpTransportKind;
  url?: string;
  auth: McpAuthConfig;
  /** Sealed with the tenant key, bound to the workspace, server and host. Never returned by the API. */
  secrets?: Sealed;
  secretHints: Record<string, string>;
  /** Seconds a tool call may take. Default 30, at most 300. */
  timeoutSec: number;
  /** Tools as last listed by the server. */
  tools: McpToolInfo[];
  toolsAt?: number;
  /** The server's own name and version, and the protocol version agreed. */
  serverInfo?: { name: string; version: string; protocolVersion: string; instructions?: string };
  /** Per tool name. */
  policies: Record<string, McpToolPolicy>;
  lastCheck?: { at: number; ok: boolean; detail: string };
  createdAt: number;
  createdBy: string;
  updatedAt: number;
  updatedBy: string;
}

export type PublicMcpServer = Omit<McpServer, 'secrets'>;

/**
 * A server the operator offers to every workspace (MCP_SERVERS_FILE). This is
 * the only way a studio runs a local command: a workspace owner can only pick
 * the entry, never write the command.
 */
export interface McpCatalogEntry {
  id: string;
  name: string;
  description?: string;
  transport: McpTransportKind;
  /** http / sse */
  url?: string;
  /** Extra request headers (values may be ${ENV} references, read on the server). */
  headers?: Record<string, string>;
  /** stdio */
  command?: string;
  args?: string[];
  /** Environment for the command (values may be ${ENV} references). Nothing else from the server's environment is passed on but PATH and HOME. */
  env?: Record<string, string>;
  cwd?: string;
  /** Suggested key in workspaces. */
  key?: string;
}

/** The result of a tool call, as healwright keeps it. */
export interface McpCallResult {
  /** The tool reported an error (isError), as opposed to the call failing. */
  isError: boolean;
  /** Text parts joined. */
  text: string;
  /** structuredContent, or the text parsed as JSON when it is JSON. */
  json?: unknown;
  /** Kinds of non-text parts (image, audio, resource, resource_link). */
  other: string[];
  durationMs: number;
}

/** Limits that keep one workspace from hogging the studio. */
export const MCP_LIMITS = {
  serversPerWorkspace: 10,
  toolsPerServer: 300,
  /** Bytes read from one answer. */
  maxReplyBytes: 4 * 1024 * 1024,
  /** Characters of a tool result kept on a step or shown to the AI. */
  resultChars: 64_000,
  defaultTimeoutSec: 30,
  maxTimeoutSec: 300,
  /** AI context gathering. */
  gatherRounds: 4,
  gatherCalls: 12,
};

export class McpError extends Error {
  constructor(message: string, readonly code?: number) { super(message); }
}

/** Step/server key: lower-case letters, digits, - and _, starting with a letter. */
export const MCP_KEY = /^[a-z][a-z0-9_-]{0,39}$/;
