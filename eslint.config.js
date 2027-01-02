// Flat ESLint config. Keeps the codebase's existing discipline machine-enforced: zero `any`,
// no unused vars (except _-prefixed), bounded complexity/function length. Stylistic rules are
// `warn` so they surface in review without blocking CI; correctness rules stay `error`.
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    // Worktrees other sessions park inside the repo, kept out of git by `.git/info/exclude`: they
    // are whole checkouts of this tree, often mid-edit, and linting them is never meant — `eslint .`
    // walking into one turns another session's work in progress into this one's errors.
    ignores: ['dist/**', 'node_modules/**', 'coverage/**', 'test-results/**', 'playwright-report/**', 'blob-report/**', '*.config.js', '*.config.ts', '.claude/worktrees/**', '.codebuddy/worktrees/**', '.worktrees/**', 'sdk/typescript/dist/**', 'sdk/webview/dist/**', 'examples/gateway-typescript/dist/**', 'examples/gateway-webview/web/dist/**', 'plugins/*/web/dist/**', 'plugins/*/web/.test-out/**'],
  },
  ...tseslint.configs.recommended,
  {
    files: ['src/**/*.ts', 'test/e2e/**/*.ts'],
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      complexity: ['warn', 18],
      'max-lines-per-function': ['warn', { max: 140, skipBlankLines: true, skipComments: true }],
      'no-console': 'off',
    },
  },
  {
    files: ['src/**/*.test.ts', 'src/**/*.test-helpers.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      'max-lines-per-function': 'off',
    },
  },
  {
    files: ['src/platform/webui/client/features/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/workbench/*', '../workbench/*', '../../workbench/*', '../../../workbench/*'],
              message: 'Web UI features must not import workbench internals directly; use PluginContext or services.',
            },
          ],
        },
      ],
    },
  },
  // When exceeded, move code into modules like client/app/ or panels/ instead of raising the cap.
  {
    files: ['src/platform/webui/room.ts'],
    rules: {
      'max-lines': ['error', { max: 2500, skipBlankLines: true, skipComments: true }],
    },
  },
  {
    files: ['src/platform/webui/client/main.ts'],
    rules: {
      'max-lines': ['error', { max: 1550, skipBlankLines: true, skipComments: true }],
    },
  }
);
