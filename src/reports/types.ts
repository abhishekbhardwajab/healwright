/**
 * Stakeholder reporting: digests written for one audience each (executives,
 * product, compliance, QA), sent on a schedule through the workspace's
 * integrations, and read-only share links for people without an account.
 */

export const AUDIENCES = {
  exec: { label: 'Executive', description: 'Can we ship, how is quality trending, what was decided. One screen.' },
  product: { label: 'Product', description: 'Each release\'s blockers and pending sign-offs, failing journeys, AI agent answer quality.' },
  compliance: { label: 'Compliance', description: 'Who approved what and why, risk acceptances and waivers, audit trail integrity, AI safety and bias, accessibility.' },
  qa: { label: 'QA', description: 'Failing and flaky tests, failure causes, fixes to review, agent suites missing gates.' },
} as const;
export type Audience = keyof typeof AUDIENCES;
export const AUDIENCE_KEYS = Object.keys(AUDIENCES) as Audience[];

export type Tone = 'good' | 'warn' | 'bad' | 'info';
export interface DigestSection {
  heading: string;
  tone: Tone;
  lines: string[];
}

export interface Digest {
  audience: Audience;
  workspace: { id: string; name: string };
  period: { from: number; to: number; days: number };
  /** "HR portal · Executive digest · Dec 14-21". */
  title: string;
  /** One sentence for someone who reads nothing else. */
  headline: string;
  tone: Tone;
  sections: DigestSection[];
  generatedAt: number;
}

export interface DigestSchedule {
  id: string;
  workspaceId: string;
  name: string;
  audience: Audience;
  /** Five-field cron, e.g. "0 8 * * 1" (Mondays 08:00). */
  cron: string;
  timezone: string;
  /** Days the digest looks back over (default 7). */
  days: number;
  /** Integrations (Slack, Teams, email…) it is sent to. */
  integrationIds: string[];
  /** Add a read-only link to the full report (expires after linkDays). */
  includeLink: boolean;
  linkDays: number;
  enabled: boolean;
  nextRunAt?: number;
  lastSent?: { at: number; ok: boolean; detail: string };
  createdAt: number;
  createdBy: string;
  updatedAt: number;
}

export type ShareKind = 'release' | 'digest';
/** A read-only link to one report, for people without an account. Only the token's hash is stored. */
export interface ShareLink {
  id: string;
  workspaceId: string;
  tokenHash: string;
  kind: ShareKind;
  /** release: the release id. */
  targetId?: string;
  /** digest: which audience and how many days. */
  audience?: Audience;
  days?: number;
  label: string;
  expiresAt: number;
  revokedAt?: number;
  revokedBy?: string;
  createdAt: number;
  createdBy: string;
  views: number;
  lastViewedAt?: number;
}

export const REPORT_LIMITS = { schedulesPerWorkspace: 20, linksPerWorkspace: 200, maxLinkDays: 90, maxDays: 90 };

export class ReportError extends Error {}
