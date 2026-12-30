/**
 * What goes into the iOS app: its web and native sources, the shared packages
 * it bundles and the dependencies it installs. A server release that changes
 * none of these leaves an installed app with nothing to update.
 */

export const APP_LOCKFILE = 'package-lock.json';

/** Server-only modules of `@mitzo/protocol`; the app's entry points never reach them. */
const SERVER_ONLY_PROTOCOL = [
  '*-store',
  '*-owner',
  '*-owners',
  'collaboration-forward-custody',
  'collaboration-visible-source',
  'database-backup',
  'execution-ledger',
  'github-read-quota',
  'ordinary-command-withdrawals',
  'ordinary-early-starts',
  'pr-monitor-lease',
  'session-search-index',
  'session-search-worker',
  'symposium-artifact-admission-proof',
  'symposium-artifact-reader-proof',
  'symposium-artifact-seal',
  'wire-catalog',
  'wire-fixture-scrub',
];

/**
 * Git pathspecs, relative to the repository root, of the app's sources. Tests,
 * docs and preview or release tooling are left out. A new source the app
 * imports from elsewhere in the repository belongs here.
 */
export const APP_SOURCE_PATHSPECS = [
  ':(top)frontend',
  ':(top)packages/client',
  ':(top)packages/protocol',
  ':(top)content/quotes/catalog.json',
  ...[
    '**/__tests__/**',
    '**/Tests/**',
    '**/*.test.*',
    '**/*.md',
    '**/*.example',
    'frontend/dev/**',
    'frontend/src/preview/**',
    'frontend/ui-preview.html',
    'frontend/vite.preview.config.ts',
    'frontend/client-boundary-baseline.json',
    'frontend/package-lock.json',
    'frontend/ios/fastlane/**',
    // Their dependency changes are read from the lockfile.
    'packages/*/package.json',
    'packages/protocol/fixtures/**',
    ...SERVER_ONLY_PROTOCOL.map((name) => `packages/protocol/src/${name}.ts`),
  ].map((glob) => `:(top,exclude,glob)${glob}`),
];

interface LockEntry {
  name?: string;
  version?: string;
  resolved?: string;
  integrity?: string;
  link?: boolean;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

/** Declared as a development dependency, but linked into the native project. */
const NATIVE_DEV_DEPENDENCIES = ['@capacitor/ios'];

/**
 * Two commits whose lockfiles can't be compared. Reading the same commits again
 * won't change that. Messages are fixed text, safe to log.
 */
export class LockfileError extends Error {
  override name = 'LockfileError';
}

function lockPackages(lockfile: string): Record<string, LockEntry> | undefined {
  try {
    return (JSON.parse(lockfile) as { packages?: Record<string, LockEntry> }).packages;
  } catch (cause) {
    throw new LockfileError('Lockfile is not readable JSON', { cause });
  }
}

/**
 * The packages a lockfile installs for the app, as one comparable value: the
 * frontend's runtime dependencies and everything they pull in. Where npm hoists
 * them, and what only the server or development tools use, doesn't change it.
 */
export function appDependencies(lockfile: string): string {
  const packages = lockPackages(lockfile);
  const frontend = packages?.frontend;
  if (!packages || !frontend) throw new LockfileError('Lockfile has no frontend workspace');
  // Node's lookup: the nearest node_modules above the dependent.
  const locate = (from: string, name: string): string | undefined => {
    for (let base = from; ; base = base.slice(0, Math.max(0, base.lastIndexOf('/')))) {
      const path = `${base ? `${base}/` : ''}node_modules/${name}`;
      if (packages[path]) return path;
      if (!base) return undefined;
    }
  };
  const installed = new Set<string>();
  const visited = new Set<string>();
  const pending = [...Object.keys(frontend.dependencies ?? {}), ...NATIVE_DEV_DEPENDENCIES].map(
    (name) => ['frontend', name],
  );
  for (let next = pending.pop(); next; next = pending.pop()) {
    const [from, name] = next;
    let path = locate(from, name);
    if (!path) continue; // An optional dependency npm did not install.
    const workspace = packages[path].link ? packages[path].resolved : undefined;
    if (workspace) path = workspace;
    if (visited.has(path)) continue;
    visited.add(path);
    const entry = packages[path];
    if (!entry) throw new LockfileError('Lockfile links a missing workspace');
    // A workspace's own changes show in its sources.
    if (!workspace)
      installed.add(
        `${entry.name ?? name}@${entry.version} ${entry.integrity ?? entry.resolved ?? ''}`,
      );
    for (const dependency of Object.keys({
      ...entry.dependencies,
      ...entry.optionalDependencies,
      ...entry.peerDependencies,
    }))
      if (!entry.peerDependenciesMeta?.[dependency]?.optional) pending.push([path, dependency]);
  }
  return [...installed].sort().join('\n');
}
