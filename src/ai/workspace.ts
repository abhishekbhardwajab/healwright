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
