// @ts-check
import js from '@eslint/js'
import { defineConfig } from 'eslint/config'
import reactHooks from 'eslint-plugin-react-hooks'
import tseslint from 'typescript-eslint'

export default defineConfig(
  { ignores: ['dist/**', 'dist-browser/**', 'coverage/**', 'playwright-report/**', 'test-results/**', 'src/types/api.d.ts', 'openapi.json', 'src/engine/memora.mjs'] },
  {
    files: ['**/*.{ts,tsx,mjs}'],
    extends: [js.configs.recommended, tseslint.configs.recommended, reactHooks.configs.flat.recommended],
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',   // CLAUDE.md: no `any`
      // React-Compiler-era rules: three intentional patterns remain (pruning a stale selection / repairing the stored
      // active simulation after a refetch, and reading a ref for display after an async step). They are correct and
      // covered by tests; rewriting them is tracked in TODO.md. Everything else in the recommended set stays on.
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },
)
