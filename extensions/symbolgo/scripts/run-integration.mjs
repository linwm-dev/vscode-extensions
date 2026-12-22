import { join, resolve } from 'node:path';
import process from 'node:process';
import {
  runIntegrationTests,
  withTemporaryDirectory,
} from '../../../scripts/lib/extension-host.mjs';

const root = resolve(import.meta.dirname, '..');

await withTemporaryDirectory('symbolgo-test-', (profile) =>
  runIntegrationTests({
    root,
    profile,
    workspace: process.env.SYMBOLGO_TEST_WORKSPACE ?? join(root, 'fixtures', 'demo'),
    // Disable the built-in provider so these cases only measure SymbolGo.
    launchArgs: ['--disable-extension=vscode.typescript-language-features'],
    env: {
      SYMBOLGO_TEST_REPORT:
        process.env.SYMBOLGO_TEST_REPORT ?? join(profile, 'integration-report.txt'),
    },
  }),
);
