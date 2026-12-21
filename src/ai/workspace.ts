import type { Sealed } from '../store/crypto.js';
import type { AiSettings } from './config.js';

/**
 * A workspace's own AI choice. Without one the workspace uses the studio
 * default (from the environment). "off" turns AI off for the workspace, for
 * teams that may not send application data to any model.
 */
export interface WorkspaceAi {
  workspaceId: string;
  mode: 'custom' | 'off';
  /** Set when mode is "custom". */
  settings?: AiSettings;
  /** API keys and tokens, sealed with the tenant key and bound to the workspace. */
  secrets?: Sealed;
  /** What the settings page may show for each saved secret (last 4 characters). */
  secretHints?: Record<string, string>;
  updatedAt: number;
  updatedBy: string;
}

/** One seat on a workspace's jury: the workspace's own AI model, or another model with its own key. */
export type JudgingMember =
  | { kind: 'workspace' }
  | {
      kind: 'custom';
      settings: AiSettings;
      /** Sealed with the tenant key and bound to the workspace and the seat. */
      secrets?: Sealed;
      secretHints?: Record<string, string>;
    };

/**
 * How a workspace judges AI agent tests (src/agentqa/jury.ts). Without a
 * record the workspace uses one judge: its AI model.
 */
export interface WorkspaceJudging {
  workspaceId: string;
  mode: 'single' | 'jury' | 'jury+escalate';
  /** 2 to 5 seats; ideally from different model families. */
  jurors: JudgingMember[];
  chair?: JudgingMember;
  /** Which preset the owner started from (informational). */
  preset?: string;
  margin: number;
  chairConfidence: number;
  safetyVeto: boolean;
  /** Most judging calls one run may make (0 = no limit). */
  maxCallsPerRun: number;
  /** The latest comparison on labelled transcripts (src/agentqa/calibrate.ts). */
  calibration?: import('../agentqa/calibrate.js').CalibrationReport;
  updatedAt: number;
  updatedBy: string;
}
