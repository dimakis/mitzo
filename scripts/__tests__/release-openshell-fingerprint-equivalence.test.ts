import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import {
  committedReviewedHandlerArtifacts,
  fingerprintAcceptedSources,
  previousOpenShellContract,
  readAcceptedReviewedHandlerArtifacts,
  reviewedHandlerManifestPath,
} from '../lib/release-openshell-source.mjs';
import { reviewedHandlerSourceArtifacts } from '../../server/connections/reviewed-handler-artifacts.js';

/**
 * The last accepted main commit whose manifest committed its fingerprints as a
 * literal (the base this migration was cut from). Derived fingerprints must
 * reproduce those committed values exactly, so releases keep binding the same
 * contracts. CI unit shards check out full history (fetch-depth: 0).
 */
const LAST_COMMITTED_FINGERPRINTS = 'b4cd0ffd6ca5ee7d299762a0a20b36b735f6d349';
const root = fileURLToPath(new URL('../..', import.meta.url));
const git = (...args: string[]) =>
  execFileSync('git', ['--no-replace-objects', '-C', root, ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });

it('reproduces every fingerprint the last literal manifest committed, from that commit’s blobs', (context) => {
  const available =
    spawnSync('git', ['-C', root, 'cat-file', '-e', `${LAST_COMMITTED_FINGERPRINTS}^{commit}`])
      .status === 0;
  if (!available) {
    // Full history is required in CI; a shallow local clone may omit the commit.
    if (process.env.CI) throw Error(`Missing ${LAST_COMMITTED_FINGERPRINTS}; fetch full history.`);
    context.skip();
  }
  const source = git('show', `${LAST_COMMITTED_FINGERPRINTS}:${reviewedHandlerManifestPath}`);
  const committed = committedReviewedHandlerArtifacts(source);
  expect(committed.length).toBeGreaterThan(2000);
  // The release reader still honours a literal manifest (prior releases).
  expect(readAcceptedReviewedHandlerArtifacts(root, LAST_COMMITTED_FINGERPRINTS, source)).toEqual(
    committed,
  );
  // Deriving from accepted blobs yields byte-identical fingerprints, and so the
  // identical release contract.
  const derived = fingerprintAcceptedSources(
    root,
    LAST_COMMITTED_FINGERPRINTS,
    committed.map(([file]) => file),
  );
  expect(derived).toEqual(committed);
  const config = { image: 'image', seedStackManifest: { policy: { sha256: 'a'.repeat(64) } } };
  const release = (artifacts: Array<[string, string]>) =>
    previousOpenShellContract(config, 'b'.repeat(64), {
      revision: 'revision',
      artifacts,
      codexVersion: '1.0.0',
    });
  expect(release(derived)).toBe(release(committed));
});

it('reads the same fingerprints from accepted HEAD blobs as the runtime derives from the checkout', () => {
  const source = git('show', `HEAD:${reviewedHandlerManifestPath}`);
  const accepted = readAcceptedReviewedHandlerArtifacts(root, 'HEAD', source);
  const runtime = Object.entries(reviewedHandlerSourceArtifacts);
  // Local edits legitimately differ from HEAD; CI checkouts are clean.
  const dirty = new Set(
    git('status', '--porcelain', '--', 'server', 'packages', 'frontend', 'scripts', 'docs', 'tests')
      .split('\n')
      .filter(Boolean)
      .map((line) => line.slice(3)),
  );
  if (process.env.CI) expect([...dirty]).toEqual([]);
  const clean = (entries: Array<[string, string]>) =>
    entries.filter(([file]) => {
      const path = new URL(`../../server/connections/${file}`, import.meta.url).pathname;
      return ![...dirty].some((changed) => path.endsWith(`/${changed}`));
    });
  expect(accepted.map(([file]) => file)).toEqual(runtime.map(([file]) => file));
  expect(clean(accepted)).toEqual(clean(runtime));
  expect(clean(accepted).length).toBeGreaterThan(2000);
});

it('fails closed when an accepted commit lacks a registered source', () => {
  expect(() => fingerprintAcceptedSources(root, 'HEAD', ['../does-not-exist.ts'])).toThrow();
  expect(() => fingerprintAcceptedSources(root, 'HEAD', ['../../../outside.ts'])).toThrow(
    'outside repository',
  );
});
