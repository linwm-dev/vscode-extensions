import { build, context } from 'esbuild';
import { resolve } from 'node:path';
import process from 'node:process';

const root = resolve(process.cwd());
const watch = process.argv.includes('--watch');
const options = {
  absWorkingDir: root,
  entryPoints: ['src/extension.ts'],
  outfile: 'dist/extension.js',
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node18',
  // VS Code injects this module when it loads the bundled extension.
  external: ['vscode'],
  sourcemap: watch,
  minify: !watch,
  logLevel: 'info',
};

if (watch) {
  const watcher = await context(options);
  await watcher.watch();
} else {
  await build(options);
}
