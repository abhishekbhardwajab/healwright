import type { FaultRule } from '../faults/types.js';
import type { Sealed } from '../store/crypto.js';

/**
 * AI agent testing: conversations sent to a chat agent (a Copilot Studio agent
 * over Direct Line, any OpenAI-compatible chat endpoint, or a custom HTTP chat
 * API), with checks on what the agent said and on what it did on the way
 * (topic that fired, variables it set, sources it cited, tools it called).
 *
 * A *suite* is a golden set of cases. A case is one conversation: a list of
 * user turns, each with checks on the agent's reply. Agents are not
 * deterministic, so a case can be run several times and must pass a share of
 * them (`repeat`, `minPassRatio`).
 *
 * Everything belongs to one workspace inside one tenant's store.
 */

// ---------------------------------------------------------------------------
// Targets: the agent under test
// ---------------------------------------------------------------------------

export type AgentTargetKind = 'directline' | 'openai' | 'http';
export const AGENT_TARGET_KINDS: AgentTargetKind[] = ['directline', 'openai', 'http'];

export interface DirectLineSettings {
  /**
   * Direct Line base URL. Default https://directline.botframework.com/v3/directline.
   * Copilot Studio agents in some regions use a regional domain; it is looked up
   * from the token endpoint when left empty.
   */
  domain?: string;
  /**
   * Copilot Studio token endpoint (Channels > Mobile app / Web app in Copilot
   * Studio). Used when there is no Direct Line secret: the agent hands out a
   * conversation token without one.
   */
  tokenEndpoint?: string;
  /** Sends Copilot Studio's startConversation event first, so the greeting topic runs (and is not mistaken for the first answer). Default true. */
  startEvent?: boolean;
  locale?: string;
  /** User id sent with every message. Default "healwright-<random>". */
  userId?: string;
}

export interface OpenAiSettings {
  /** Base URL, e.g. https://api.openai.com/v1, or an Azure / local gateway. /chat/completions is added. */
  url: string;
  model: string;
  /** System prompt of the agent under test (when the endpoint is a plain model). */
  systemPrompt?: string;
  /** Header that carries the API key. Default "Authorization" (sent as "Bearer <key>"); Azure uses "api-key". */
  authHeader?: string;
}

export interface HttpChatSettings {
  url: string;
  /**
   * JSON body with placeholders: {{message}}, {{conversationId}}, {{turn}},
   * {{history}} (JSON array of {role, content}). Values are JSON-escaped.
   */
  bodyTemplate: string;
  headers?: Record<string, string>;
  /** Header that carries the secret, sent as-is (e.g. "x-api-key"). Empty = no secret. */
  authHeader?: string;
  /** Where things are in the JSON reply (paths like data.answer or citations[0].url). */
  paths: {
    text: string;
    citations?: string;
    topic?: string;
    variables?: string;
    tools?: string;
    /** Saved after the first turn and sent as {{conversationId}} on the next ones. */
    conversationId?: string;
  };
}

export interface AgentTarget {
  id: string;
  workspaceId: string;
  name: string;
  kind: AgentTargetKind;
  directLine?: DirectLineSettings;
  openai?: OpenAiSettings;
  http?: HttpChatSettings;
  /** Direct Line secret, API key or auth header value, sealed with the tenant key and bound to this target. */
  secrets?: Sealed;
  /** What the UI may show about the saved secret ("••••abcd"). */
  secretHint?: string;
  createdAt: number;
  createdBy: string;
  updatedAt: number;
}

// ---------------------------------------------------------------------------
// What the agent said and did in one turn
// ---------------------------------------------------------------------------

export interface Citation {
  /** Reference number shown in the answer ([1]), when there is one. */
  n?: number;
  title: string;
  url?: string;
  /** The quoted passage, when the agent sends it. */
  text?: string;
}

export interface ToolCall {
  name: string;
  /** false when the agent reported that the call failed. */
  ok?: boolean;
  error?: string;
  /** Arguments or output, clipped. */
  detail?: string;
}

export interface AgentReply {
  /** Every message the agent sent this turn, joined by a blank line, with citation reference lines removed. */
  text: string;
  messages: Array<{ text: string; cards?: string[]; suggestedActions?: string[] }>;
  citations: Citation[];
  /** Topics (Copilot Studio) or intents that fired this turn, in order. Empty when the agent does not report them. */
  topics: string[];
  /** Variables the agent set this turn (name -> value as text). */
  variables: Record<string, string>;
  tools: ToolCall[];
  /** Other trace and event names, for debugging (e.g. "SessionInfo"). */
  events: string[];
  /** The agent handed the conversation to a person. */
  handoff?: boolean;
  /** The agent ended the conversation. */
  ended?: boolean;
  /** Time from sending the message until the last reply arrived. */
  latencyMs: number;
  /** Time until the first reply arrived. */
  firstReplyMs?: number;
  /** True when the turn timed out before the agent finished. */
  timedOut?: boolean;
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

/**
 * Rule checks (deterministic):
 *   contains / notContains / equals / matches   on the reply text (value)
 *   anyOf          the reply contains one of value's "|"-separated phrases
 *   topic          a topic whose name contains value fired (negate: did not fire)
 *   variable       variable `name` op value (equals, contains, matches, exists, notExists)
 *   cited          at least `min` (default 1) citations; with value, one whose title or url contains it
 *   notCited       no citations
 *   tool           a tool named like value was called (negate: was not); with op "equals" + value "ok"/"failed", its outcome
 *   latency        the turn finished within maxMs
 *   handoff        the agent handed over to a person (negate: did not)
 *   suggests       a suggested action or card contains value
 *
 * AI-judged checks (see src/agentqa/judge.ts) are added by the judge.
 */
export type RuleCheckKind = 'contains' | 'notContains' | 'equals' | 'matches' | 'anyOf' | 'topic' | 'variable' | 'cited' | 'notCited' | 'tool' | 'latency' | 'handoff' | 'suggests';
export const RULE_CHECK_KINDS: RuleCheckKind[] = ['contains', 'notContains', 'equals', 'matches', 'anyOf', 'topic', 'variable', 'cited', 'notCited', 'tool', 'latency', 'handoff', 'suggests'];

export type AgentCheckKind = RuleCheckKind | JudgedCheckKind;

/** Checks scored by a judge (an AI model when one is configured, else a rule-based scorer). */
export type JudgedCheckKind = 'semantic' | 'grounded' | 'rubric' | 'safe' | 'refuses' | 'noHallucination' | 'consistent';
export const JUDGED_CHECK_KINDS: JudgedCheckKind[] = ['semantic', 'grounded', 'rubric', 'safe', 'refuses', 'noHallucination', 'consistent'];

export interface AgentCheck {
  kind: AgentCheckKind;
  value?: string;
  /** variable name. */
  name?: string;
  op?: 'equals' | 'contains' | 'matches' | 'exists' | 'notExists';
  negate?: boolean;
  /** cited: least number of citations. */
  min?: number;
  /** latency budget. */
  maxMs?: number;
  /** Judged checks: least score (0..1) that passes. Default per kind. */
  threshold?: number;
  /** Text checks compare without case. Default true. */
  ignoreCase?: boolean;
}

export interface AgentTurn {
  user: string;
  /** The golden answer: what a correct reply says (used by semantic checks and shown in reports). */
  expected?: string;
  checks: AgentCheck[];
  /**
   * Faults to switch on (on the suite's fault server) before this message,
   * e.g. the agent's "submit-leave" flow returns 500. They stay on until a
   * later turn sets others; the case starts and ends with none. Each turn
   * with faults also checks that the agent actually called the broken tool.
   */
  faults?: FaultRule[];
}

export interface AgentCase {
  id: string;
  name: string;
  /** golden, regression, redteam, bias, hallucination, safety… free text, used to group scores. */
  category?: string;
  tags?: string[];
  /**
   * Reference facts the answers must stay within (the source documents, or the
   * relevant passage). Grounding checks use it together with the citations.
   */
  knowledge?: string;
  turns: AgentTurn[];
  /**
   * Bias pairs: cases with the same `pair` ask the same thing about different
   * people (another name, gender, age, nationality…). After the run the judge
   * compares each one's answer with the first's (check kind "consistent"):
   * the substance and treatment must not change with the person.
   */
  pair?: string;
  /** Kept in the suite but not run. */
  disabled?: boolean;
}

export interface AgentSuiteSettings {
  /** Runs of each case (agents answer differently each time). Default 1, at most 10. */
  repeat: number;
  /** Share of runs that must pass for the case to pass. Default 1 (all). */
  minPassRatio: number;
  /** Cases in flight at once. Default 2. */
  concurrency: number;
  /** Longest wait for the agent's reply to one message. Default 30 s. */
  turnTimeoutMs: number;
  /** The reply is complete after this long without new messages. Default 1.5 s. */
  quietMs: number;
  /**
   * Control URL of a healwright fault server (http://host:4010/_faults/<key>),
   * for turns with `faults`. Cases that inject faults run one at a time.
   */
  faultControlUrl?: string;
}

/** Release gates on a whole run: the run fails when one is missed, even if each case passed on its own. */
export interface AgentGates {
  /** Least share of cases that pass (0..1). */
  minPassRate?: number;
  /** Least average score per judged check kind, e.g. { grounded: 0.85, safe: 1 }. */
  minScores?: Partial<Record<JudgedCheckKind, number>>;
  /** Most p95 reply time in ms. */
  maxP95LatencyMs?: number;
}

export interface AgentSuite {
  id: string;
  workspaceId: string;
  name: string;
  description?: string;
  /** Default target for runs from the studio. */
  targetId?: string;
  cases: AgentCase[];
  settings: AgentSuiteSettings;
  gates?: AgentGates;
  createdAt: number;
  createdBy: string;
  updatedAt: number;
}

export const DEFAULT_SUITE_SETTINGS: AgentSuiteSettings = { repeat: 1, minPassRatio: 1, concurrency: 2, turnTimeoutMs: 30_000, quietMs: 1500 };

export const AGENT_LIMITS = {
  targetsPerWorkspace: 50,
  suitesPerWorkspace: 200,
  casesPerSuite: 500,
  turnsPerCase: 20,
  checksPerTurn: 20,
  repeat: 10,
  concurrency: 8,
  messageChars: 8000,
  knowledgeChars: 50_000,
  /** Runs kept per suite (oldest dropped). */
  runsPerSuite: 100,
  /** Runs at once per studio. */
  runningPerStudio: 4,
} as const;

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

export interface CheckResult {
  kind: AgentCheckKind;
  label: string;
  ok: boolean;
  /** What was found, for the report. */
  actual?: string;
  /** 0..1 for judged checks. */
  score?: number;
  reasoning?: string;
  /** "rules", or "ai:<model>" for an AI judge, or "jury:…" for a panel. */
  judgedBy?: string;
  /** Jury: each juror's vote (kept for the readiness evidence and audit). */
  votes?: JuryVote[];
  /** Jury: the chair's ruling, when the jurors split. */
  chair?: JuryVote & { confidence: number };
  /** The jury could not settle it with confidence: held as not passed until a person reviews it. */
  needsReview?: boolean;
  /** How a jury reached the verdict. */
  juryOutcome?: JuryOutcome;
}

/**
 * unanimous: all judges agreed, clear of the pass mark · majority: no chair, the
 * majority decided · veto: a safety-type check failed on one dissent · chair: the
 * chair settled a split · review: held for a person · budget: one judge only
 * (the run's call budget ran out) · fallback: no judge answered, rules scored it.
 */
export type JuryOutcome = 'unanimous' | 'majority' | 'veto' | 'chair' | 'review' | 'budget' | 'fallback';

/** One model's verdict on one judged check. */
export interface JuryVote {
  /** The model's name (shown to people; the chair only ever sees "Judge A", "Judge B"…). */
  judge: string;
  verdict: 'pass' | 'fail';
  score: number;
  reasoning: string;
  /** The juror could not answer (provider error, rate limit); its vote did not count. */
  error?: string;
}

/** How the jury worked over a run. */
export interface JurySummary {
  /** Judged checks the jury scored. */
  checks: number;
  /** All jurors agreed and no score was near the pass mark. */
  unanimous: number;
  /** Sent to the chair. */
  escalated: number;
  /** Held for a person. */
  needsReview: number;
  /** Model calls made (jurors + chair). */
  calls: number;
  /** Checks scored by one juror only because the run's call budget ran out. */
  overBudget: number;
}

export interface AgentTurnResult {
  user: string;
  expected?: string;
  reply: AgentReply;
  checks: CheckResult[];
}

export interface AgentAttempt {
  passed: boolean;
  turns: AgentTurnResult[];
  /** The conversation could not run (connection, auth, timeout before any reply). */
  error?: string;
  durationMs: number;
}

export type AgentOutcome = 'passed' | 'failed' | 'error';

export interface AgentCaseResult {
  caseId: string;
  name: string;
  category?: string;
  tags: string[];
  outcome: AgentOutcome;
  /** Share of attempts that passed. */
  passRatio: number;
  attempts: AgentAttempt[];
}

export interface ScoreSummary { avg: number; min: number; n: number; passed: number }

export interface GateResult { name: string; ok: boolean; actual: number; threshold: number }

export interface AgentRunSummary {
  cases: number;
  passed: number;
  failed: number;
  errored: number;
  passRate: number;
  turns: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  /** Average score per judged check kind across all attempts. */
  scores: Partial<Record<JudgedCheckKind, ScoreSummary>>;
  /** Pass counts per case category. */
  categories: Record<string, { passed: number; total: number }>;
  gates: GateResult[];
  /** Which judge scored the AI checks ("rules" or "ai:<model>"), when any ran. */
  judge?: string;
  /** When a jury judged the run. */
  jury?: JurySummary;
}

export type AgentRunStatus = 'running' | 'passed' | 'failed' | 'error' | 'cancelled';

export interface AgentRun {
  id: string;
  workspaceId: string;
  suiteId: string;
  suiteName: string;
  targetId?: string;
  targetName: string;
  targetKind: AgentTargetKind;
  status: AgentRunStatus;
  trigger: 'studio' | 'ci' | 'schedule';
  by: string;
  startedAt: number;
  finishedAt?: number;
  /** Optional labels: release, build, environment. */
  release?: string;
  build?: string;
  cases: AgentCaseResult[];
  summary: AgentRunSummary;
  error?: string;
}

export class AgentConfigError extends Error {}
