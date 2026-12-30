import { readFileSync, existsSync, realpathSync } from 'fs';
import { join, relative } from 'path';
import { createLogger } from './logger.js';

const log = createLogger('repo-config');
// Diagnostics only: repository existence and path ceilings are still checked
// on every load. A corrected condition rearms its warning if it later returns.
const previousWarnings = new Map<string, Set<string>>();

export interface QuickAction {
  label: string;
  desc: string;
  path?: string;
  prompt?: string;
  cwd?: string;
  extraTools?: string;
}

export type ToolTierOverride = 'safe' | 'standard' | 'elevated';

export interface FileRoot {
  label: string;
  path: string;
}

export interface RepoConfig {
  quickActions: QuickAction[];
  venvPaths: string[];
  resolvedVenvPaths: string[];
  allowedPaths: string[];
  roots: FileRoot[];
  toolTierOverrides: Record<string, ToolTierOverride>;
  inboxPath: string;
  resolvedInboxPath: string;
  repos: Record<string, string>;
  contextBlocks: Record<string, string>;
  /** Whether session worktree isolation is enabled. Defaults to true. */
  isolation: boolean;
  /** Dirs to symlink from source repo into worktrees (e.g. [".venv", "node_modules"]). Default: [] */
  runtimeSymlinks: string[];
}

const EMPTY_CONFIG: RepoConfig = {
  quickActions: [],
  venvPaths: [],
  resolvedVenvPaths: [],
  allowedPaths: [],
  roots: [],
  toolTierOverrides: {},
  inboxPath: '',
  resolvedInboxPath: '',
  repos: {},
  contextBlocks: {},
  isolation: true,
  runtimeSymlinks: [],
};

function isValidQuickAction(item: unknown): item is QuickAction {
  if (!item || typeof item !== 'object') return false;
  const obj = item as Record<string, unknown>;
  return typeof obj.label === 'string' && typeof obj.desc === 'string';
}

export function loadRepoConfig(
  repoPath: string,
  options: { pathCeiling?: string } = {},
): RepoConfig {
  if (!repoPath) return { ...EMPTY_CONFIG };
  const key = `${repoPath}\0${options.pathCeiling ?? ''}`;
  const previous = previousWarnings.get(key);
  const current = new Set<string>();
  previousWarnings.delete(key);
  if (previousWarnings.size >= 64) previousWarnings.delete(previousWarnings.keys().next().value!);
  previousWarnings.set(key, current);
  const warn = (message: string) => {
    current.add(message);
    if (!previous?.has(message)) log.warn(message);
  };

  let raw: string;
  try {
    raw = readFileSync(join(repoPath, '.mitzo.json'), 'utf-8');
  } catch {
    return { ...EMPTY_CONFIG };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ...EMPTY_CONFIG };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ...EMPTY_CONFIG };
  }

  const obj = parsed as Record<string, unknown>;

  const quickActions = Array.isArray(obj.quickActions)
    ? (obj.quickActions as unknown[]).filter(isValidQuickAction)
    : [];

  const venvPaths = Array.isArray(obj.venvPaths)
    ? (obj.venvPaths as unknown[]).filter((p): p is string => typeof p === 'string')
    : [];

  const resolvedVenvPaths = venvPaths.map((p) => join(repoPath, p));

  const allowedPaths = Array.isArray(obj.allowedPaths)
    ? (obj.allowedPaths as unknown[]).filter((p): p is string => typeof p === 'string')
    : [];

  function isValidRoot(item: unknown): item is FileRoot {
    if (!item || typeof item !== 'object') return false;
    const o = item as Record<string, unknown>;
    return typeof o.label === 'string' && typeof o.path === 'string';
  }

  const roots = Array.isArray(obj.roots) ? (obj.roots as unknown[]).filter(isValidRoot) : [];

  const validTiers = new Set(['safe', 'standard', 'elevated']);
  const toolTierOverrides: Record<string, ToolTierOverride> = {};
  if (
    obj.toolTierOverrides &&
    typeof obj.toolTierOverrides === 'object' &&
    !Array.isArray(obj.toolTierOverrides)
  ) {
    for (const [tool, tier] of Object.entries(obj.toolTierOverrides as Record<string, unknown>)) {
      if (typeof tier === 'string' && validTiers.has(tier)) {
        toolTierOverrides[tool] = tier as ToolTierOverride;
      }
    }
  }

  const inboxPath = typeof obj.inboxPath === 'string' ? obj.inboxPath : '';
  const resolvedInboxPath = inboxPath ? join(repoPath, inboxPath) : '';

  const repos: Record<string, string> = {};
  let ceiling: string | undefined;
  let invalidCeiling = false;
  if (options.pathCeiling) {
    try {
      ceiling = realpathSync(options.pathCeiling);
    } catch {
      invalidCeiling = true;
      warn('Configured repository path ceiling does not exist; rejecting all repositories');
    }
  }
  if (obj.repos && typeof obj.repos === 'object' && !Array.isArray(obj.repos)) {
    for (const [name, path] of Object.entries(obj.repos as Record<string, unknown>)) {
      if (typeof path !== 'string') continue;
      if (invalidCeiling) continue;
      if (!existsSync(path)) {
        // Tolerated: the repository is skipped and this is reported once per
        // configuration transition, not on every load.
        warn(
          `repos.${name}: path does not exist: ${path}; repository skipped until the path exists or the entry is removed from the repository config`,
        );
        continue;
      }
      if (!existsSync(join(path, '.git'))) {
        warn(`repos.${name}: not a git repository: ${path}`);
        continue;
      }
      if (ceiling) {
        const canonical = realpathSync(path);
        const fromCeiling = relative(ceiling, canonical);
        if (fromCeiling === '..' || fromCeiling.startsWith('../')) {
          warn(`repos.${name}: path is outside the configured ceiling`);
          continue;
        }
      }
      repos[name] = path;
    }
  }

  const isolation = obj.isolation !== false; // default true

  const runtimeSymlinks = Array.isArray(obj.runtimeSymlinks)
    ? (obj.runtimeSymlinks as unknown[]).filter((p): p is string => typeof p === 'string')
    : [];

  const contextBlocks: Record<string, string> = {};
  if (
    obj.contextBlocks &&
    typeof obj.contextBlocks === 'object' &&
    !Array.isArray(obj.contextBlocks)
  ) {
    for (const [name, path] of Object.entries(obj.contextBlocks as Record<string, unknown>)) {
      if (typeof path !== 'string') continue;
      contextBlocks[name] = path.startsWith('/') ? path : join(repoPath, path);
    }
  }

  return {
    quickActions,
    venvPaths,
    resolvedVenvPaths,
    allowedPaths,
    roots,
    toolTierOverrides,
    inboxPath,
    resolvedInboxPath,
    repos,
    contextBlocks,
    isolation,
    runtimeSymlinks,
  };
}
