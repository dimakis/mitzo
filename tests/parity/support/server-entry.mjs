// Entry for the Mitzo server under parity test, and the only importer of the
// parity module hooks: production startup never reaches this file. It confines
// the server's network to itself and the stub model, routes the Claude Agent
// SDK through the offline stub, then runs the server's own index.ts unchanged.
import { register } from 'node:module';
import { resolve } from 'node:path';
import process from 'node:process';
import { URL, pathToFileURL } from 'node:url';
import { installNetworkFence } from './network-fence.mjs';

const root = process.env.PARITY_REPO_ROOT;
if (!root) throw new Error('PARITY_REPO_ROOT is required');
installNetworkFence([process.env.PORT, new URL(process.env.PARITY_MODEL_URL).port]);
register(new URL('./server-loader.mjs', import.meta.url), { data: { root } });

await import(pathToFileURL(resolve(root, 'server/index.ts')).href);
