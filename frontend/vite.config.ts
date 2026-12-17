import { execFileSync } from 'node:child_process';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { pdfAssetsPlugin } from './pdf-assets-plugin.js';
import { assertNativeApiBase } from './ios-build-env.js';

import { productionBundleEvidence } from './production-bundle-evidence.js';

/** Commit of the source being bundled, reported by the client on boot. */
function buildSha(): string {
  const candidate =
    process.env.MITZO_BUILD_SHA ??
    (() => {
      try {
        return execFileSync('git', ['rev-parse', 'HEAD'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
      } catch {
        return 'unknown';
      }
    })();
  return /^[a-f0-9]{7,40}$/.test(candidate) ? candidate : 'unknown';
}

export default defineConfig(({ mode }) => {
  assertNativeApiBase(mode, loadEnv(mode, import.meta.dirname));
  return {
    define: {
      __MITZO_BUILD_SHA__: JSON.stringify(buildSha()),
      __MITZO_BUILD_TIME__: JSON.stringify(new Date().toISOString()),
    },
    plugins: [react(), ...productionBundleEvidence(), pdfAssetsPlugin()],
    server: {
      port: 5173,
      proxy: {
        '/api': 'http://localhost:3100',
        '/ws': {
          target: 'ws://localhost:3100',
          ws: true,
        },
      },
    },
    build: {
      outDir: 'dist',
      modulePreload: {
        // WebKit can retain a failed modulepreload across document reloads. Let
        // route imports fetch their JavaScript directly so Try Again can recover.
        // Vite retains route CSS dependencies; keep initial HTML preloads too.
        resolveDependencies: (_filename, dependencies, { hostType }) =>
          hostType === 'js' ? [] : dependencies,
      },
      rollupOptions: {
        output: {
          manualChunks(id) {
            const path = id.replaceAll('\\', '/');
            if (
              /\/node_modules\/(react|react-dom|react-router|react-router-dom|scheduler)\//.test(
                path,
              )
            )
              return 'react';
            if (path.includes('/node_modules/highlight.js/')) return 'syntax';
            if (
              /\/node_modules\/(react-markdown|remark-gfm|rehype-raw|rehype-sanitize)\//.test(path)
            )
              return 'markdown';
            if (path.includes('/node_modules/zod/')) return 'validation';
            if (/\/packages\/(client|protocol)\/dist\//.test(path)) return 'client';
          },
        },
      },
    },
  };
});
