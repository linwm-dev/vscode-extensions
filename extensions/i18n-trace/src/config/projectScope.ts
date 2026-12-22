import * as path from 'path';
import * as vscode from 'vscode';

/** 设置 `i18nTrace.projects` 中的一项；路径均相对 root（root 相对工作区根目录）。 */
export interface ProjectConfig {
  root: string;
  localeDirs?: string[];
  keyMap?: string;
}

/**
 * 一个独立索引的范围：译文、跳转、漏翻检查和反查都不跨范围。
 *
 * 每个工作区根目录默认是一个范围；`i18nTrace.projects` 可以把其中的子目录划成单独的范围，
 * 用于单仓内多个应用各有一套 key 的情况。未划出的文件仍归根目录范围。
 */
export interface ProjectScope {
  /** 根目录 uri 字符串，作为唯一标识 */
  id: string;
  /** 用于提示和诊断的名称 */
  name: string;
  folder: vscode.WorkspaceFolder;
  root: vscode.Uri;
  /** 手动指定的语言文件目录 / glob（相对 root）；空表示自动检测 */
  localeDirs: readonly string[];
  /** key 映射表文件；有值时代码里的 key 先经映射表转换再取译文 */
  keyMap?: vscode.Uri;
}

/** 校验设置中的 projects：settings.json 可以手写任意内容，不合法的项忽略。 */
export function normalizeProjects(raw: unknown): ProjectConfig[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const projects: ProjectConfig[] = [];
  for (const item of raw as unknown[]) {
    if (typeof item !== 'object' || item === null) {
      continue;
    }
    const { root, localeDirs, keyMap } = item as Record<string, unknown>;
    if (typeof root !== 'string' || !isInsidePath(root)) {
      continue;
    }
    projects.push({
      root,
      localeDirs: Array.isArray(localeDirs)
        ? localeDirs.filter((dir): dir is string => typeof dir === 'string' && dir !== '')
        : undefined,
      keyMap: typeof keyMap === 'string' && keyMap !== '' && isInsidePath(keyMap) ? keyMap : undefined,
    });
  }
  return projects;
}

/** 计算一个工作区根目录下的全部范围；projects 中 root 为 "." 时直接配置根目录范围。 */
export function resolveScopes(
  folder: vscode.WorkspaceFolder,
  projects: readonly ProjectConfig[],
  folderLocaleDirs: readonly string[],
): ProjectScope[] {
  const scopes = new Map<string, ProjectScope>();
  scopes.set(folder.uri.toString(), {
    id: folder.uri.toString(),
    name: folder.name,
    folder,
    root: folder.uri,
    localeDirs: folderLocaleDirs,
  });
  for (const project of projects) {
    const rel = path.posix.normalize(project.root.replace(/\\/g, '/')).replace(/\/+$/, '');
    const isFolderRoot = rel === '.' || rel === '';
    const root = isFolderRoot ? folder.uri : vscode.Uri.joinPath(folder.uri, rel);
    scopes.set(root.toString(), {
      id: root.toString(),
      name: isFolderRoot ? folder.name : `${folder.name}/${rel}`,
      folder,
      root,
      localeDirs: project.localeDirs ?? (isFolderRoot ? folderLocaleDirs : []),
      keyMap: project.keyMap ? vscode.Uri.joinPath(root, project.keyMap) : undefined,
    });
  }
  return [...scopes.values()];
}

/** 文件所属的范围：取包含它的最深一层。 */
export function findScope(
  scopes: readonly ProjectScope[],
  uri: vscode.Uri,
): ProjectScope | undefined {
  let best: ProjectScope | undefined;
  for (const scope of scopes) {
    if (contains(scope.root, uri) && (!best || scope.root.path.length > best.root.path.length)) {
      best = scope;
    }
  }
  return best;
}

/** path.relative 在 Windows 上不区分大小写，设置里手写的目录大小写不一致时也能匹配。 */
function contains(root: vscode.Uri, uri: vscode.Uri): boolean {
  if (root.scheme !== uri.scheme || root.authority !== uri.authority) {
    return false;
  }
  return isInsidePath(path.relative(root.fsPath, uri.fsPath));
}

function isInsidePath(relative: string): boolean {
  const normalized = path.normalize(relative);
  return !path.isAbsolute(normalized) && normalized.split(path.sep)[0] !== '..';
}
