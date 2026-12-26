export interface PruneReleasesInput {
  root: string;
  live: string;
  previous?: string;
  apply?: boolean;
  inUse?: () => Promise<Set<string>>;
  referenced?: (releaseRoot: string) => Promise<Set<string>>;
  configured?: (releaseRoot: string) => Promise<Set<string>>;
  log?: (line: Record<string, string>) => void;
}
export interface PruneReleasesResult {
  kept: string[];
  pruned: string[];
  reasons: Record<string, string>;
}
export function pruneReleases(input: PruneReleasesInput): Promise<PruneReleasesResult>;
export function processWorkingDirectories(): Promise<Set<string>>;
export function runtimeDeclarationReferences(root: string, envFile?: string): Promise<Set<string>>;
export function launchAgentReferences(root: string, agents?: string): Promise<Set<string>>;
export function releaseRetentionDisabled(input?: {
  envFile?: string;
  env?: Record<string, string | undefined>;
}): Promise<boolean>;
