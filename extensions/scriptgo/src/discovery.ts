import { readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { parse } from 'yaml';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- Use the CommonJS entry because the ESM dependency chain requires import.meta.url.
import tinyglobby = require('tinyglobby');

export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun';

export interface LaunchScript {
  name: string;
  environment: string;
  // The script body from package.json, shown on hover so the row tells what it
  // really runs. It is display text only: launching always goes through
  // `<manager> run <name>`.
  command: string;
}

export interface Service {
  id: string;
  directory: string;
  relativePath: string;
  name: string;
  groupId: string;
  groupName: string;
  manager: PackageManager;
  scripts: LaunchScript[];
  // The package's own favicon or logo, used as its icon in the view.
  icon?: string;
}

// Scripts of one package share a card by the part before the first colon, so
// `dev` and `dev:preview` sit together while `build` gets its own card.
export const scriptType = (name: string): string => name.split(':', 1)[0];

// Sessions are keyed per script because several scripts of one package can run
// at the same time. JSON keeps the pair unambiguous for any path or script name.
export const scriptKey = (serviceId: string, scriptName: string): string =>
  JSON.stringify([serviceId, scriptName]);

export interface ScanSettings {
  exclude: readonly string[];
  scripts: Record<string, readonly string[]>;
}

export interface ScanResult {
  services: Service[];
  warnings: string[];
}

const lockfiles: ReadonlyArray<readonly [string, PackageManager]> = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['package-lock.json', 'npm'],
  ['npm-shrinkwrap.json', 'npm'],
];

export const packageWatchPattern = '**/{package.json,pnpm-workspace.yaml,pnpm-lock.yaml,yarn.lock,bun.lock,bun.lockb,package-lock.json,npm-shrinkwrap.json}';
export const ignoredDirectories = ['node_modules', '.git', '.yarn', '.pnpm-store', '.hg', '.svn'];

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};

const present = (object: Record<string, unknown>, key: string): unknown =>
  Object.hasOwn(object, key) ? object[key] : undefined;

const managerField = (value: unknown): PackageManager | undefined => {
  const match = typeof value === 'string' && /^(npm|pnpm|yarn|bun)@\S+$/.exec(value);
  return match ? match[1] as PackageManager : undefined;
};

const isMissing = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException).code === 'ENOENT';

const readManifest = async (path: string): Promise<Record<string, unknown>> =>
  record(JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, '')));

const inRoot = (root: string, path: string): boolean => {
  const suffix = relative(root, path);
  return !isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('..' + sep);
};

const stringArray = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

// Keep the script name a single literal argument on Windows, where package
// managers are commonly .cmd shims. Scripts themselves are run by the manager.
export const isScriptName = (name: string): boolean =>
  /^[a-zA-Z0-9_][a-zA-Z0-9_.:@/-]*$/.test(name);

// Without an explicit override every script in the manifest is launchable, so
// one-off scripts such as build or test are listed next to long-running dev
// servers. `dev` stays first because it is the script most workspaces start.
export const selectScripts = (scripts: unknown, override?: readonly string[]): LaunchScript[] => {
  const entries = record(scripts);
  const names = override ?? Object.keys(entries);
  return [...new Set(names)]
    .filter((name) => isScriptName(name) && typeof present(entries, name) === 'string')
    .sort((left, right) => {
      if (left === 'dev') return -1;
      if (right === 'dev') return 1;
      return left.localeCompare(right);
    })
    .map((name) => ({
      name,
      environment: name.startsWith('dev:') ? name.slice(4) : name,
      command: present(entries, name) as string,
    }));
};

// Where front-end projects usually keep their favicon or logo, in order of
// preference: Vite and CRA `public/`, the package root, Vue CLI `static/`,
// Next.js `app/`, then logos under `src/assets` and `assets`.
const iconCandidates = [
  'public/favicon.svg', 'public/favicon.png', 'public/favicon.ico',
  'favicon.svg', 'favicon.png', 'favicon.ico',
  'static/favicon.svg', 'static/favicon.png', 'static/favicon.ico',
  'app/favicon.ico', 'src/app/favicon.ico', 'src/favicon.ico',
  'public/logo.svg', 'public/logo.png',
  'src/assets/logo.svg', 'src/assets/logo.png',
  'assets/logo.svg', 'assets/logo.png',
];

// Larger files are unlikely to be icons and would bloat the view.
export const MAX_ICON_BYTES = 256 * 1024;

// The first candidate that is a small regular file inside the package. Links
// leading out of the package are ignored, like links to manifests.
export const findIcon = async (directory: string): Promise<string | undefined> => {
  // Compare real paths on both sides, since the directory may be spelled with
  // a link or a Windows short name.
  const root = await realpath(directory).catch(() => directory);
  for (const candidate of iconCandidates) {
    try {
      const path = await realpath(join(root, candidate));
      if (!inRoot(root, path)) continue;
      const info = await stat(path);
      if (info.isFile() && info.size > 0 && info.size <= MAX_ICON_BYTES) return path;
    } catch {
      // Missing or unreadable: try the next candidate.
    }
  }
  return undefined;
};

const findManager = async (directory: string, manifest: Record<string, unknown>) =>
  managerField(manifest.packageManager) ?? (await detectLockfile(directory));

const detectLockfile = async (directory: string): Promise<PackageManager | undefined> => {
  const files = await tinyglobby.glob(lockfiles.map(([file]) => file), { cwd: directory, dot: true });
  return lockfiles.find(([file]) => files.includes(file))?.[1];
};

const workspacePatterns = async (
  root: string,
  manifest: Record<string, unknown>,
  warnings: string[],
): Promise<{ patterns: string[]; pnpm: boolean }> => {
  try {
    const text = await readFile(join(root, 'pnpm-workspace.yaml'), 'utf8');
    const config = record(parse(text));
    const patterns = present(config, 'packages');
    return { patterns: patterns === undefined ? ['**'] : stringArray(patterns), pnpm: true };
  } catch (error) {
    if (!isMissing(error)) warnings.push('无法读取 pnpm-workspace.yaml。');
  }

  const workspaces = manifest.workspaces;
  return {
    patterns: stringArray(Array.isArray(workspaces) ? workspaces : record(workspaces).packages),
    pnpm: false,
  };
};

export const scanFolder = async (
  folder: { path: string; name: string },
  settings: ScanSettings,
): Promise<ScanResult> => {
  const warnings: string[] = [];
  const services: Service[] = [];
  const root = await realpath(folder.path);
  const rootFile = join(root, 'package.json');
  let rootManifest: Record<string, unknown> = {};
  try {
    if (inRoot(root, await realpath(rootFile))) rootManifest = await readManifest(rootFile);
  } catch (error) {
    if (!isMissing(error)) warnings.push('无法读取根目录的 package.json。');
  }

  const { patterns, pnpm } = await workspacePatterns(root, rootManifest, warnings);
  const rootManager = await findManager(root, rootManifest) ?? (pnpm ? 'pnpm' : 'npm');
  const validPatterns = patterns.map((pattern) => pattern.trim()).filter((pattern) =>
    pattern.length > 0 && !pattern.split(/[\\/]/).includes('..')
    && !isAbsolute(pattern.replace(/^!/, '')),
  );
  const manifestPatterns = validPatterns.filter((pattern) => !pattern.startsWith('!'))
    .map((pattern) => pattern.replace(/\/+$/, '') + '/package.json');
  const ignore = [
    ...ignoredDirectories.map((directory) => '**/' + directory + '/**'),
    ...validPatterns.filter((pattern) => pattern.startsWith('!')).map((pattern) =>
      pattern.slice(1).replace(/\/+$/, '') + '/package.json',
    ),
  ];
  const workspaceManifests = manifestPatterns.length
    ? await tinyglobby.glob(manifestPatterns, { cwd: root, absolute: true, ignore, followSymbolicLinks: false })
    : [];

  const seen = new Set<string>();
  for (const manifestPath of [rootFile, ...workspaceManifests.sort()]) {
    const relativePath = relative(root, dirname(manifestPath)).split(sep).join('/') || '.';
    try {
      if (relativePath !== '.' && !inRoot(root, await realpath(manifestPath))) continue;
      const manifest = relativePath === '.' ? rootManifest : await readManifest(manifestPath);
      const name = typeof manifest.name === 'string' && manifest.name.trim()
        ? manifest.name : relativePath === '.' ? folder.name : basename(dirname(manifestPath));
      if (settings.exclude.includes(name) || settings.exclude.includes(relativePath)) continue;

      const override = present(settings.scripts, relativePath) ?? present(settings.scripts, name);
      const scripts = selectScripts(manifest.scripts, Array.isArray(override) ? stringArray(override) : undefined);
      if (!scripts.length) continue;

      const directory = await realpath(dirname(manifestPath));
      if (!inRoot(root, directory) || seen.has(directory)) continue;
      seen.add(directory);
      const id = process.platform === 'win32' ? directory.toLowerCase() : directory;
      services.push({
        id, directory, relativePath, name, scripts,
        groupId: folder.path,
        groupName: folder.name,
        manager: relativePath === '.' ? rootManager : await findManager(directory, manifest) ?? rootManager,
        icon: await findIcon(directory),
      });
    } catch (error) {
      if (!isMissing(error)) warnings.push('无法读取 ' + relativePath + ' 的 package.json 或包管理器配置。');
    }
  }

  return { services, warnings };
};
