import { defineConfig } from '@vscode/test-cli';
import process from 'node:process';

const version = process.env.VSCODE_TEST_VERSION ?? '1.85.0';

export default defineConfig([
  {
    label: 'single-project',
    version,
    files: 'out/test/**/*.test.js',
    workspaceFolder: './test-fixtures',
    mocha: {
      ui: 'bdd',
      timeout: 20000,
    },
  },
  {
    label: 'multi-project',
    version,
    files: 'out/test-project/**/*.test.js',
    workspaceFolder: './test-project-fixtures/projects.code-workspace',
    mocha: {
      ui: 'bdd',
      timeout: 20000,
    },
  },
]);
