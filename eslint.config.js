import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import prettier from 'eslint-config-prettier';

export default tseslint.config(
  {
    ignores: ['**/dist/', 'node_modules/', 'frontend/node_modules/', 'mcp-server/'],
  },

  js.configs.recommended,
  ...tseslint.configs.recommended,
  prettier,

  {
    files: ['server/**/*.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },

  {
    files: ['packages/**/*.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'warn',
      // Destructured siblings can intentionally exclude untrusted wire fields.
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', ignoreRestSiblings: true },
      ],
    },
  },

  {
    files: ['**/*.cjs'],
    rules: {
      '@typescript-eslint/no-require-imports': 'off',
      'no-undef': 'off',
    },
  },

  {
    files: ['frontend/src/**/*.{ts,tsx}'],
    plugins: {
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh,
    },
    rules: {
      // Keep the established correctness rules. The plugin's v7 "recommended"
      // preset also opts into React Compiler adoption rules, which is a separate
      // migration from updating the supported ESLint runtime.
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
      'react-refresh/only-export-components': ['warn', { allowConstantExport: true }],
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },

  // Client boundary: the apps reach the server only through packages/client.
  // REST calls are ratcheted by scripts/__tests__/client-boundary.test.ts.
  // See docs/protocol/client-boundary.md.
  {
    files: ['frontend/src/**/*.{ts,tsx}'],
    ignores: [
      'frontend/src/**/__tests__/**',
      'frontend/src/**/*.test.{ts,tsx}',
      'frontend/src/test-utils/**',
      // Offline UI preview: mocks the network, not shipped.
      'frontend/src/preview/**',
    ],
    rules: {
      'no-restricted-globals': [
        'error',
        { name: 'fetch', message: 'Call the server through packages/client (or apiFetch).' },
        { name: 'WebSocket', message: 'Chat sockets belong to packages/client.' },
        { name: 'EventSource', message: 'Event streams belong to packages/client.' },
      ],
      'no-restricted-properties': [
        'error',
        ...['window', 'globalThis', 'self'].flatMap((object) =>
          ['fetch', 'WebSocket', 'EventSource'].map((property) => ({
            object,
            property,
            message: 'The apps reach the server only through packages/client.',
          })),
        ),
      ],
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/server/**', '@mitzo/harness', '@mitzo/harness/*'],
              message: 'Server code is not part of the client; share types via @mitzo/protocol.',
            },
          ],
        },
      ],
    },
  },
  {
    // Justified direct transport use. Do not add to this list.
    files: [
      'frontend/src/lib/api-fetch.ts', // the apiFetch implementation itself
      'frontend/src/client-store.ts', // injects the socket factory into packages/client
      // Yapper, the separate local voice service, is not the Mitzo protocol.
      'frontend/src/hooks/useVoice.ts',
      'frontend/src/lib/tts.ts',
      'frontend/src/lib/yapper-ws.ts',
    ],
    rules: { 'no-restricted-globals': 'off', 'no-restricted-properties': 'off' },
  },
  {
    // Ratchet baseline: existing direct transport use. Each file is exempt only
    // from the rule it breaks today. Remove entries as they move behind
    // packages/client; never add one.
    files: ['frontend/src/lib/client-diagnostics.ts', 'frontend/src/lib/biometric.ts'],
    rules: { 'no-restricted-globals': 'off', 'no-restricted-properties': 'off' },
  },
  {
    // Ratchet baseline: existing server imports. Same rules as above.
    files: [
      'frontend/src/types/connections-access.ts',
      'frontend/src/components/ReusableAccessGrants.tsx',
    ],
    rules: { 'no-restricted-imports': 'off' },
  },
);
