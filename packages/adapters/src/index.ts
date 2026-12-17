import type { AgentPlugin } from '@agent-handoff/core';
import { createAntigravityPlugin, type AntigravityPluginOptions } from './antigravity.js';
import { createClaudePlugin, type ClaudePluginOptions } from './claude.js';
import { createCodebuddyPlugin, type CodebuddyPluginOptions } from './codebuddy.js';
import { createCodexPlugin, type CodexPluginOptions } from './codex.js';
import { createDshPlugin, type DshPluginOptions } from './dsh.js';
import { createOpencodePlugin, type OpencodePluginOptions } from './opencode.js';
import { createPiPlugin, type PiPluginOptions } from './pi.js';
import { createWorkbuddyPlugin, type WorkbuddyPluginOptions } from './workbuddy.js';

export {
  readJsonlSafe,
  readJsonlOrZstSafe,
  parseJsonlText,
  type JsonlRecord,
  type SafeJsonlResult,
} from './shared/jsonl.js';
export { querySqliteReadOnly } from './shared/sqlite.js';
export { createAntigravityPlugin, type AntigravityPluginOptions };
export { createClaudePlugin, type ClaudePluginOptions };
export { createCodexPlugin, type CodexPluginOptions };
export { createCodebuddyPlugin, type CodebuddyPluginOptions };
export { createWorkbuddyPlugin, type WorkbuddyPluginOptions };
export { createDshPlugin, type DshPluginOptions };
export { createOpencodePlugin, type OpencodePluginOptions };
export { createPiPlugin, type PiPluginOptions };

export interface BuiltinPluginsOptions {
  antigravityRootDirs?: string[];
  codexRootDir?: string;
  workbuddyRootDir?: string;
  dshRootDir?: string;
  codebuddyRootDir?: string;
  claudeRootDir?: string;
  opencodeRootDir?: string;
  opencodeDbPath?: string;
  piRootDir?: string;
  piSessionDir?: string;
}

/**
 * Creates all 8 built-in adapter plugins in canonical order:
 * `[antigravity, codex, workbuddy, dsh, codebuddy, claude, opencode, pi]`.
 */
export function createBuiltinPlugins(opts?: BuiltinPluginsOptions): AgentPlugin[] {
  const codebuddyOpts: CodebuddyPluginOptions | undefined =
    opts?.codebuddyRootDir !== undefined || opts?.workbuddyRootDir !== undefined
      ? {
          ...(opts.codebuddyRootDir !== undefined ? { rootDir: opts.codebuddyRootDir } : {}),
          ...(opts.workbuddyRootDir !== undefined
            ? { workbuddyRootDir: opts.workbuddyRootDir }
            : {}),
        }
      : undefined;

  const opencodeOpts: OpencodePluginOptions | undefined =
    opts?.opencodeRootDir !== undefined || opts?.opencodeDbPath !== undefined
      ? {
          ...(opts.opencodeRootDir !== undefined ? { rootDir: opts.opencodeRootDir } : {}),
          ...(opts.opencodeDbPath !== undefined ? { dbPath: opts.opencodeDbPath } : {}),
        }
      : undefined;

  const piOpts: PiPluginOptions | undefined =
    opts?.piRootDir !== undefined || opts?.piSessionDir !== undefined
      ? {
          ...(opts.piRootDir !== undefined ? { rootDir: opts.piRootDir } : {}),
          ...(opts.piSessionDir !== undefined ? { sessionDir: opts.piSessionDir } : {}),
        }
      : undefined;

  return [
    createAntigravityPlugin(
      opts?.antigravityRootDirs !== undefined ? { rootDirs: opts.antigravityRootDirs } : undefined,
    ),
    createCodexPlugin(opts?.codexRootDir !== undefined ? { rootDir: opts.codexRootDir } : undefined),
    createWorkbuddyPlugin(
      opts?.workbuddyRootDir !== undefined ? { rootDir: opts.workbuddyRootDir } : undefined,
    ),
    createDshPlugin(opts?.dshRootDir !== undefined ? { rootDir: opts.dshRootDir } : undefined),
    createCodebuddyPlugin(codebuddyOpts),
    createClaudePlugin(opts?.claudeRootDir !== undefined ? { rootDir: opts.claudeRootDir } : undefined),
    createOpencodePlugin(opencodeOpts),
    createPiPlugin(piOpts),
  ];
}
