// Declarations for the parts of dependency-store.mjs the server imports.
export function dependencyStoreRoot(): string;
export function ownedDirectory(root: string, path?: string): Promise<string>;
export const sharedCacheKinds: readonly string[];
export const rustChannelPattern: RegExp;
export const SEEDED_TOOLCHAIN_COMPONENTS: readonly string[];
export type SharedCacheRestore =
  | { status: 'hit'; key: string }
  | { status: 'miss' | 'present' }
  | { status: 'invalid' | 'failed'; reason: string; cleanupReason?: string };
export function restoreSharedCache(options: {
  store?: string;
  kind: string;
  key?: string;
  selector?: string;
  target: string;
  replace?: boolean;
}): Promise<SharedCacheRestore>;
export function publishSharedCache(options: {
  store?: string;
  kind: string;
  key: string;
  selector?: string;
  source: string;
  now?: number;
}): Promise<{ kind: string; key: string; status: 'published'; removed: string[] }>;
