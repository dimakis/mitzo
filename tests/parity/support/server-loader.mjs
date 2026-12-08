// Module hooks for the parity server under test. Three jobs only:
// 1. resolve the workspace packages to their sources, as vitest and tsx do;
// 2. route the Claude Agent SDK through the offline stub (offline-claude-sdk.mjs);
// 3. run Claude Code without Mitzo's outer OS sandbox. That boundary is macOS
//    sandbox-exec: it refuses Linux and cannot nest inside another sandbox.
//    Same precedent as the s9 portable supplemental CLI: TEST ONLY, and this
//    suite supplies no OS-containment evidence. Everything else in server/
//    runs unchanged from its own index.ts.
import { resolve as resolvePath } from 'node:path';
import { URL, pathToFileURL } from 'node:url';

let root;
let boundaryUrl;
const SDK = '@anthropic-ai/claude-agent-sdk';
const shim = new URL('./offline-claude-sdk.mjs', import.meta.url).href;
const ORIGINAL = '?parity-original';

export function initialize(data) {
  root = data.root;
  boundaryUrl = pathToFileURL(resolvePath(root, 'server/credential-sdk-boundary.ts')).href;
}

const packages = {
  '@mitzo/protocol': 'packages/protocol/src/index.ts',
  '@mitzo/harness': 'packages/harness/src/index.ts',
  '@mitzo/client': 'packages/client/src/index.ts',
};

function workspaceSource(specifier) {
  if (packages[specifier]) return packages[specifier];
  const match = /^@mitzo\/(protocol|harness|client)\/(.+)$/.exec(specifier);
  return match ? `packages/${match[1]}/src/${match[2]}.ts` : undefined;
}

export async function resolve(specifier, context, next) {
  if (specifier === SDK && context.parentURL !== shim) return { url: shim, shortCircuit: true };
  const source = workspaceSource(specifier);
  if (source) return next(pathToFileURL(resolvePath(root, source)).href, context);
  return next(specifier, context);
}

export async function load(url, context, next) {
  if (url === boundaryUrl)
    return {
      format: 'module',
      shortCircuit: true,
      source: `
        export * from ${JSON.stringify(url + ORIGINAL)};
        /** Parity: no outer OS sandbox around Claude Code (see server-loader.mjs). */
        export function credentialSdkBoundary() {
          return undefined;
        }
      `,
    };
  if (url === boundaryUrl + ORIGINAL) return next(boundaryUrl, context);
  return next(url, context);
}
