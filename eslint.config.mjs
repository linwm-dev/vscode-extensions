import js from '@eslint/js';
import typescript from '@typescript-eslint/eslint-plugin';
import parser from '@typescript-eslint/parser';
import { defineConfig, globalIgnores } from 'eslint/config';

export default defineConfig([
  globalIgnores([
    '**/dist/**',
    '**/out/**',
    '**/.vscode-test/**',
    '**/fixtures/**',
    '**/test-fixtures/**',
    '**/test-project-fixtures/**',
    'artifacts/**',
    // Tool runtime output that ships its own .gitignore.
    '.github/modernize/.runtime/**',
  ]),
  {
    files: ['**/*.{js,mjs,cjs}'],
    extends: [js.configs.recommended],
    languageOptions: {
      globals: { console: 'readonly', process: 'readonly' },
    },
  },
  {
    files: ['**/*.ts'],
    extends: [typescript.configs['flat/recommended']],
    languageOptions: { parser },
    rules: {
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
]);
