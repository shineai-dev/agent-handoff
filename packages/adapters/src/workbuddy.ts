import type { AgentPlugin } from '@agent-handoff/core';
import {
  createBuddyPlugin,
  resolveDistinctExistingDirs,
  resolveWorkbuddyCandidateRoots,
} from './shared/buddy.js';

export interface WorkbuddyPluginOptions {
  rootDir?: string;
  aiRootDir?: string;
}

/**
 * Creates the built-in WorkBuddy adapter plugin.
 */
export function createWorkbuddyPlugin(opts?: WorkbuddyPluginOptions): AgentPlugin {
  const candidateRoots = resolveWorkbuddyCandidateRoots(opts);
  return createBuddyPlugin({
    id: 'workbuddy',
    displayName: 'WorkBuddy',
    idPrefix: 'wb',
    resolveRoots: () => resolveDistinctExistingDirs(candidateRoots),
  });
}
