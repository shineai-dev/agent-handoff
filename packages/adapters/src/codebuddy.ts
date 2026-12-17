import os from 'node:os';
import path from 'node:path';
import type { AgentPlugin } from '@agent-handoff/core';
import {
  canonicalDirKey,
  createBuddyPlugin,
  resolveDistinctExistingDirs,
  resolveWorkbuddyCandidateRoots,
} from './shared/buddy.js';

export interface CodebuddyPluginOptions {
  rootDir?: string;
  workbuddyRootDir?: string;
}

function defaultCodebuddyRoot(): string {
  const envDir = process.env.CODEBUDDY_CONFIG_DIR?.trim();
  if (envDir && envDir.length > 0) {
    return path.join(envDir, 'projects');
  }
  return path.join(os.homedir(), '.codebuddy', 'projects');
}

/**
 * Creates the built-in CodeBuddy adapter plugin.
 */
export function createCodebuddyPlugin(opts?: CodebuddyPluginOptions): AgentPlugin {
  const rootDir = opts?.rootDir ?? defaultCodebuddyRoot();
  const workbuddyCandidates =
    opts?.workbuddyRootDir !== undefined
      ? [opts.workbuddyRootDir]
      : resolveWorkbuddyCandidateRoots();

  const resolveRoots = async (): Promise<string[]> => {
    const existing = await resolveDistinctExistingDirs([rootDir]);
    if (existing.length === 0) {
      return [];
    }

    const cbKey = await canonicalDirKey(existing[0]);
    if (!cbKey) {
      return [];
    }

    const wbKeys = await Promise.all(workbuddyCandidates.map((dir) => canonicalDirKey(dir)));
    if (wbKeys.some((wbKey) => wbKey !== undefined && wbKey === cbKey)) {
      return [];
    }

    return existing;
  };

  return createBuddyPlugin({
    id: 'codebuddy',
    displayName: 'CodeBuddy',
    idPrefix: 'cb',
    resolveRoots,
  });
}
