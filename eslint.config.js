import js from '@eslint/js';
import globals from 'globals';
import markdown from '@eslint/markdown';
import css from '@eslint/css';
import { defineConfig } from 'eslint/config';

export default defineConfig([
  // Global ignores for generated/vendor files and templates/meta files
  {
    ignores: [
      'public/vs/**',
      'public/.vs-staging-*/**',
      'public/vendor/**',
      'coverage/**',
      'node_modules/**',
      '.github/**',
      '.mimocode/**',
      '.onemin-ai/**',
      '.commandcode/**',
      'docs/**',
      'android/**',
    ],
  },
  {
    files: ['**/*.{js,mjs,cjs}'],
    plugins: { js },
    extends: ['js/recommended'],
  },
  // Server-side sources run on Node; browser code must not rely on Node
  // globals (and vice versa), so each environment gets its own globals
  // instead of a merged set that makes `no-undef` blind to such mistakes.
  {
    files: ['**/*.{js,mjs,cjs}'],
    ignores: ['public/**'],
    languageOptions: { globals: { ...globals.node } },
  },
  // Test files: add Jest globals so describe/test/expect/beforeEach/afterEach are recognized
  {
    files: ['tests/**/*.{js,mjs,cjs}'],
    languageOptions: {
      globals: {
        ...globals.jest,
      },
    },
  },
  // Public browser JS files that use AMD-loaded monaco and module-scope toast/state globals
  {
    files: ['public/**/*.{js,mjs,cjs}'],
    languageOptions: {
      globals: {
        ...globals.browser,
        monaco: 'readonly',
        toast: 'readonly',
        state: 'readonly',
        require: 'readonly',
      },
    },
  },
  {
    files: ['**/*.md'],
    plugins: { markdown },
    language: 'markdown/commonmark',
    extends: ['markdown/recommended'],
    rules: {
      'markdown/no-missing-label-refs': 'off',
    },
  },
  {
    files: ['**/*.css'],
    plugins: { css },
    language: 'css/css',
    extends: ['css/recommended'],
    rules: {
      'css/no-important': 'off',
      'css/use-baseline': 'off',
      'css/no-invalid-properties': 'off',
    },
  },
]);
