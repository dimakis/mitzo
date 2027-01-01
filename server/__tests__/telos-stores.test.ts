import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { expect, it } from 'vitest';

const server = join(import.meta.dirname, '..');
/** The stores themselves, the module that opens them, and first-time set-up. */
const openers = new Set([
  'telos-artifact-store.ts',
  'telos-item-store.ts',
  'telos-runtime-storage.ts',
  'telos-runtime-store.ts',
  'telos-source-approval-store.ts',
  'telos-stores.ts',
  'telos-work-store.ts',
]);
const opening =
  /new (?:TelosWorkStore|TelosItemStore|TelosArtifactStore|TelosRuntimeStore|MitzoTelosStore|TelosSourceApprovalStore)\(|(?:TelosWorkStore|TelosArtifactStore)\.open\w*\(|TelosRuntimeStore\.initialize\(|openTelosOwnedDatabase\(\s*'canonical'|new (?:Database|SQLite)\(\s*(?:\w+\.)*(?:resolve)?telosDatabasePath\(/gi;

it('opens the canonical Telos stores in one module only', () => {
  const direct = readdirSync(server, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
    .map((entry) => relative(server, join(entry.parentPath, entry.name)))
    .filter((file) => !file.startsWith('__tests__') && !file.includes('node_modules'))
    .filter((file) => !openers.has(file))
    .flatMap((file) =>
      [...readFileSync(join(server, file), 'utf8').matchAll(opening)].map(
        ([call]) => `${file}: ${call}`,
      ),
    );
  expect(direct, 'Open the store through telosStores (telos-stores.ts)').toEqual([]);
});
