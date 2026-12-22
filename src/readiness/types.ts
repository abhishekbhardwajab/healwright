/**
 * Release readiness: a release's definition of done (criteria measured from
 * live test data, plus things a person confirms), who must sign it off, and
 * a tamper-evident audit trail of every decision.
 *
 * Written for people outside QA: product owners, compliance, managers. Every
 * result says what was measured, against what, and from which runs.
 */

export const READINESS_METRICS = {
  testPassRate: { label: 'Test pass rate', unit: 'ratio', better: 'higher', help: 'Share of recorded/CI test runs that passed (flaky counts as passed)' },
  failingTests: { label: 'Tests failing now', unit: 'count', better: 'lower', help: 'Tests whose latest run failed (quarantined tests excluded)' },
  flakyTests: { label: 'Flaky tests', unit: 'count', better: 'lower', help: 'Tests that both passed and failed in the window' },
  quarantinedTests: { label: 'Quarantined tests', unit: 'count', better: 'lower', help: 'Tests whose failures are being ignored right now' },
  a11yBlocking: { label: 'Serious accessibility issues', unit: 'count', better: 'lower', help: 'Critical + serious WCAG issues on the latest scan of each test' },
  visualChanges: { label: 'Visual changes', unit: 'count', better: 'lower', help: 'Screenshot checks over their limit in the window' },
  scriptPassRate: { label: 'Script suite pass rate', unit: 'ratio', better: 'higher', help: 'Latest run of each script suite (lowest one counts)' },
  agentPassRate: { label: 'AI agent pass rate', unit: 'ratio', better: 'higher', help: 'Latest run of each AI agent suite (lowest one counts)' },
  agentScore: { label: 'AI agent score', unit: 'ratio', better: 'higher', help: 'Average judged score (e.g. groundedness, safety) on the latest agent runs (lowest one counts)' },
  agentGatesMissed: { label: 'AI agent suites missing their gates', unit: 'count', better: 'lower', help: 'Agent suites whose latest run missed a gate' },
  agentNeedsReview: { label: 'AI verdicts waiting for a person', unit: 'count', better: 'lower', help: 'Judged checks the AI jury could not settle with confidence on the latest agent runs (held as not passed until reviewed)' },
  monitorSuccess: { label: 'Monitor success', unit: 'ratio', better: 'higher', help: 'Latest run of each synthetic monitor (lowest one counts)' },
  monitorP95Ms: { label: 'Monitor p95 time', unit: 'ms', better: 'lower', help: 'Slowest p95 finish time across the latest monitor runs' },
  manual: { label: 'Confirmed by a person', unit: 'yes/no', better: 'higher', help: 'Someone confirms it, with a note or link as evidence' },
} as const;
export type ReadinessMetric = keyof typeof READINESS_METRICS;
export const METRIC_KEYS = Object.keys(READINESS_METRICS) as ReadinessMetric[];

export interface ReadinessCriterion {
  id: string;
  /** Shown to every audience, e.g. "No critical accessibility issues". */
  label: string;
  metric: ReadinessMetric;
  /** Pass mark: at least this for "higher" metrics, at most this for "lower" ones. Not used by manual. */
  threshold?: number;
  /** A blocking criterion must pass (or be waived) for the release to be ready; others are advisory. */
  blocking: boolean;
  /** Look-back window in days (default 14). */
  days?: number;
  /** Only runs in this environment (tests and CI uploads). */
  environment?: string;
  /** Only this agent / script suite, or monitor. */
  suiteId?: string;
  monitorId?: string;
  /** agentScore: which score (grounded, safe, semantic…). */
  scoreKind?: string;
  /** Who is expected to confirm a manual criterion, e.g. "Compliance". */
  owner?: string;
}

/** A sign-off a release needs, e.g. "Product owner". */
export interface SignoffSlot {
  id: string;
  role: string;
  /** Who may sign. Empty: any editor or owner of the workspace. Listed users may sign even as viewers. */
  userIds: string[];
}

/** The workspace's default definition of done, copied into each new release. */
export interface ReadinessTemplate {
  workspaceId: string;
  criteria: ReadinessCriterion[];
  signoffs: SignoffSlot[];
  updatedAt: number;
  updatedBy: string;
}

export type CriterionStatus = 'pass' | 'fail' | 'no-data' | 'waived' | 'pending';
export interface CriterionResult {
  id: string;
  label: string;
  metric: ReadinessMetric;
  blocking: boolean;
  status: CriterionStatus;
  value: number | null;
  /** "96.4% (needs ≥ 95%)", "2 tests: Checkout, Login". */
  display: string;
  /** Where the number came from, e.g. "214 runs, Dec 7-21, staging". */
  evidence: string;
  waiver?: Waiver;
  attestation?: Attestation;
}

export type Verdict = 'ready' | 'at-risk' | 'not-ready';
export interface Evaluation {
  at: number;
  verdict: Verdict;
  /** One sentence for a busy reader. */
  headline: string;
  results: CriterionResult[];
  counts: { pass: number; fail: number; waived: number; pending: number; noData: number };
}

export interface Waiver { by: string; byName: string; at: number; reason: string }
export interface Attestation { by: string; byName: string; at: number; note: string; link?: string }

export type Decision = 'approve' | 'reject';
export interface Signoff {
  slotId: string;
  role: string;
  userId: string;
  userName: string;
  decision: Decision;
  comment: string;
  /** Approved while blocking criteria were not met, as a recorded risk acceptance. */
  acceptedRisk?: boolean;
  at: number;
  /** The verdict and a hash of the evaluation the person saw. */
  verdict: Verdict;
  evaluationHash: string;
}

export type ReleaseStatus = 'open' | 'approved' | 'rejected' | 'released' | 'cancelled';
export interface Release {
  id: string;
  workspaceId: string;
  name: string;
  description?: string;
  environment?: string;
  /** ISO date (yyyy-mm-dd). */
  targetDate?: string;
  criteria: ReadinessCriterion[];
  signoffSlots: SignoffSlot[];
  /** Every decision, oldest first; the latest per slot counts. */
  signoffs: Signoff[];
  waivers: Record<string, Waiver>;
  attestations: Record<string, Attestation>;
  status: ReleaseStatus;
  /** Frozen when the last sign-off approved it: what everyone agreed to. */
  snapshot?: Evaluation & { hash: string };
  createdAt: number;
  createdBy: string;
  updatedAt: number;
}

/** One link in a workspace's hash-chained audit trail. */
export interface AuditEntry {
  workspaceId: string;
  /** 1, 2, 3… per workspace. */
  seq: number;
  at: number;
  actorId: string;
  actorName: string;
  /** "release.created", "signoff.approved", "criterion.waived"… */
  action: string;
  targetType: 'release' | 'template' | 'share-link' | 'digest';
  targetId: string;
  /** A sentence anyone can read: "Ana (Product owner) approved v2.4 with a known risk: …". */
  summary: string;
  details?: Record<string, unknown>;
  /** Hash of the previous entry ("" for the first). */
  prevHash: string;
  /** sha256 over this entry (without hash) and prevHash. */
  hash: string;
}

export const READINESS_LIMITS = { criteria: 40, slots: 10, releasesPerWorkspace: 500, auditPerWorkspace: 100_000, text: 2000 };

export class ReadinessError extends Error {}
