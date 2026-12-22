import { defineConfig } from '@vscode/test-cli';
import { resolveVSCode } from '../../scripts/lib/extension-host.mjs';

const useInstallation = { fromPath: await resolveVSCode(import.meta.dirname) };
const launchArgs = ['--disable-gpu', '--disable-telemetry'];
const mocha = { ui: 'bdd', timeout: 20000 };

export default defineConfig([
  {
    label: 'single-project',
    files: 'out/test/**/*.test.js',
    workspaceFolder: './test-fixtures',
    useInstallation,
    launchArgs,
    mocha,
  },
  {
    label: 'multi-project',
    files: 'out/test-project/**/*.test.js',
    workspaceFolder: './test-project-fixtures/projects.code-workspace',
    useInstallation,
    launchArgs,
    mocha,
  },
]);
