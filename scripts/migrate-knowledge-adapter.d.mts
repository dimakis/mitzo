export const CHECK: 'knowledge-adapter-migration';
export interface MigrationPin {
  mgmtCommit: string;
  mgmtSourceUrl: string;
  builderSourceUrl: string;
}
export type MigrationOutcome =
  | { status: 'pass'; state: 'unenrolled' | 'current' | 'migrated' }
  | {
      status: 'fail' | 'fatal';
      state: 'enrollment' | 'builder' | 'release' | 'verify' | 'swap';
      reason: string;
      adapterStage?: string;
      code?: string;
    };
export function defaultPrivateRoot(): string;
export function syncRelease(release: string, env?: NodeJS.ProcessEnv): Promise<void>;
export function atomicWrite(path: string, text: string): Promise<void>;
export function migrateKnowledgeAdapter(options: {
  storeConfigPath: string | undefined;
  pin: MigrationPin;
  privateRoot?: string;
  env?: Record<string, string | undefined>;
  sync?: (release: string, env: Record<string, string | undefined>) => Promise<void>;
  writeConfig?: (path: string, text: string) => Promise<void>;
  now?: () => Date;
}): Promise<MigrationOutcome>;
