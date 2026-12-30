// Declarations for the parts of workspace-build-caches.mjs the server imports.
export const BUILD_CACHE_DIRECTORIES: readonly ['cargo-home', 'npm-cache', 'rust-toolchains'];
export const DEVTOOLS: '.mitzo-devtools';
export const SELECTION: 'selection.json';
export const TOOLCHAIN_NAME: RegExp;
export type BuildCacheKinds = Record<'cargo-registry' | 'npm-cache' | 'rust-toolchain', string>;
export function readTaskFile(path: string, limit?: number): Promise<string | null>;
export function parseSelection(text: string): { pin: string | null; key: string | null } | null;
export function provisionBuildCaches(options: {
  root: string;
  store: string;
}): Promise<BuildCacheKinds>;
export function buildCachesCurrent(root: string): Promise<boolean>;
export function toolchainPin(root: string): Promise<{ channel: string } | { reason: string }>;
