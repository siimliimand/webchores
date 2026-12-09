import tseslint from 'typescript-eslint'

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/.wxt/**',
      '**/.output/**',
      '**/test-results/**',
      '**/playwright-report/**',
      '**/coverage/**',
      // Downloaded browser binaries (Playwright's Chrome), not source.
      'e2e/chrome/**',
    ],
  },
  ...tseslint.configs.recommended,
  {
    // Unpacked extension sources: plain browser JS running in Chrome, not
    // Node, so they get browser globals instead of TS-only rules.
    files: ['e2e/support/mini-extension/**/*.js'],
    languageOptions: {
      globals: {
        chrome: 'readonly',
        document: 'readonly',
        window: 'readonly',
      },
    },
  },
)
