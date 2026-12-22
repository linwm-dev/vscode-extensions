import * as vscode from 'vscode';
import { DisposableStore } from '../util/disposable';
import { findScope, normalizeProjects, ProjectConfig, ProjectScope, resolveScopes } from './projectScope';

/** 可以按工作区目录分别设置的配置（清单中 scope 为 resource）。 */
export interface I18nTraceConfig {
  enabled: boolean;
  /** 子项目：单仓内各应用的 key 互不相关时分别索引 */
  projects: ProjectConfig[];
  /** 没有译文时，用 key 映射表中的行尾备注代替 */
  keyMapComments: boolean;
  localeDirs: string[];
  localeFileGlob: string;
  displayLocale: string;
  sourceLocale: string;
  /** 嵌套对象拍平时使用的 key 分隔符。 */
  keySeparator: string;
  /** 自定义翻译函数可能使用的 key 前缀；仅在原 key 查不到时才剥离。 */
  keyPrefixes: string[];
  translationFunctions: string[];
  inlayHints: {
    enabled: boolean;
    maxLength: number;
    showWhenMissing: boolean;
    /** key 存在、但没覆盖全部语种时，在气泡前标出漏翻 */
    showWhenIncomplete: boolean;
    /** key 在语言文件里完全不存在时的提示图标 */
    missingIcon: string;
    /** key 存在但缺部分语种时的提示图标 */
    incompleteIcon: string;
    /** 用映射表备注代替译文时的提示图标 */
    commentIcon: string;
    /** 译文两侧的包裹符，如 "「」"；"none" 表示不包裹 */
    wrap: string;
  };
  search: {
    maxKeysPerSearch: number;
    excludeLocaleFiles: boolean;
  };
}

/** 整个窗口只有一份的配置：语言选择器在激活时注册一次，快捷键的 when 子句也不区分目录。 */
export interface I18nTraceWindowConfig {
  languageSelector: string[];
  enhanceCtrlF: boolean;
  enhanceCtrlShiftF: boolean;
}

const SECTION = 'i18nTrace';

/**
 * 读取并缓存 i18nTrace.* 配置，配置变化时对外广播。
 *
 * 多根工作区中每个目录可以有自己的 .vscode/settings.json，因此按目录读取：
 * 不带资源读取时，目录级设置会被 VS Code 忽略。
 * 提供「结构性配置变化」与「显示性配置变化」的区分，避免每次都重建索引。
 */
export class ConfigService {
  private readonly store = new DisposableStore();
  /** 工作区目录 uri（不在工作区内时为空字符串）→ 配置 */
  private readonly byFolder = new Map<string, I18nTraceConfig>();
  private scopes: ProjectScope[] | undefined;
  /** 上次广播时影响索引的配置，用于判断是否需要重建 */
  private structuralSnapshot: string;

  private readonly structuralEmitter = new vscode.EventEmitter<void>();
  /** 影响索引构建的配置变化（目录、glob、子项目、key 分隔符）。订阅方应重建索引。 */
  readonly onDidChangeStructural = this.structuralEmitter.event;

  private readonly displayEmitter = new vscode.EventEmitter<void>();
  /** 仅影响展示/搜索的配置变化（displayLocale、气泡长度、翻译函数名等）。 */
  readonly onDidChangeDisplay = this.displayEmitter.event;

  constructor() {
    this.structuralSnapshot = this.takeStructuralSnapshot();
    this.store.add(this.structuralEmitter);
    this.store.add(this.displayEmitter);
    // 先于其它模块订阅：它们处理同一事件时读到的已是新的目录和范围
    this.store.add(vscode.workspace.onDidChangeWorkspaceFolders(() => {
      this.clearCache();
      this.structuralSnapshot = this.takeStructuralSnapshot();
    }));
    this.store.add(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (!e.affectsConfiguration(SECTION)) {
          return;
        }
        this.clearCache();
        const snapshot = this.takeStructuralSnapshot();
        if (snapshot !== this.structuralSnapshot) {
          this.structuralSnapshot = snapshot;
          this.structuralEmitter.fire();
        }
        this.displayEmitter.fire();
      }),
    );
  }

  /** 资源所在工作区目录的配置。 */
  get(resource?: vscode.Uri): I18nTraceConfig {
    const folder = resource && vscode.workspace.getWorkspaceFolder(resource);
    const cacheKey = folder?.uri.toString() ?? '';
    let config = this.byFolder.get(cacheKey);
    if (!config) {
      config = read(folder?.uri);
      this.byFolder.set(cacheKey, config);
    }
    return config;
  }

  /** 窗口级配置。 */
  get window(): I18nTraceWindowConfig {
    return readWindow();
  }

  /** 全部索引范围（各工作区根目录及其中划出的子项目）。 */
  getScopes(): readonly ProjectScope[] {
    this.scopes ??= (vscode.workspace.workspaceFolders ?? []).flatMap((folder) => {
      const { projects, localeDirs } = this.get(folder.uri);
      return resolveScopes(folder, projects, localeDirs);
    });
    return this.scopes;
  }

  /** 文件所属的索引范围；工作区外的文件没有范围。 */
  getScope(uri: vscode.Uri): ProjectScope | undefined {
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (!folder) {
      return undefined;
    }
    const folderId = folder.uri.toString();
    // 工作区根目录可以互相嵌套，只在最具体的根目录内查找
    return findScope(
      this.getScopes().filter((scope) => scope.folder.uri.toString() === folderId),
      uri,
    );
  }

  /** 持久化 displayLocale（切换显示语种命令用）。 */
  setDisplayLocale(locale: string, resource?: vscode.Uri): Promise<void> {
    return update('displayLocale', locale, resource);
  }

  /** 持久化 sourceLocale（查找框内切换反查语种用）。 */
  setSourceLocale(locale: string, resource?: vscode.Uri): Promise<void> {
    return update('sourceLocale', locale, resource);
  }

  setInlayHintsEnabled(enabled: boolean, resource?: vscode.Uri): Promise<void> {
    return update('inlayHints.enabled', enabled, resource);
  }

  dispose(): void {
    this.store.dispose();
  }

  private clearCache(): void {
    this.byFolder.clear();
    this.scopes = undefined;
  }

  private takeStructuralSnapshot(): string {
    return JSON.stringify(
      (vscode.workspace.workspaceFolders ?? []).map(({ uri }) => {
        const { enabled, projects, localeDirs, localeFileGlob, keySeparator } = this.get(uri);
        return [uri.toString(), enabled, projects, localeDirs, localeFileGlob, keySeparator];
      }),
    );
  }
}

/**
 * 写入工作区设置；该目录已有自己的设置时改为更新目录设置，
 * 否则写入的值会被目录设置覆盖，表现为切换无效。
 */
async function update(key: string, value: unknown, resource?: vscode.Uri): Promise<void> {
  const configuration = vscode.workspace.getConfiguration(SECTION, resource);
  const hasFolderValue = configuration.inspect(key)?.workspaceFolderValue !== undefined;
  await configuration.update(
    key,
    value,
    hasFolderValue
      ? vscode.ConfigurationTarget.WorkspaceFolder
      : vscode.ConfigurationTarget.Workspace,
  );
}

function readWindow(): I18nTraceWindowConfig {
  const c = vscode.workspace.getConfiguration(SECTION);
  return {
    languageSelector: c.get('languageSelector', [
      'javascript',
      'javascriptreact',
      'typescript',
      'typescriptreact',
      'vue',
      'html',
      'svelte',
      'astro'
    ]),
    enhanceCtrlF: c.get('search.enhanceCtrlF', true),
    enhanceCtrlShiftF: c.get('search.enhanceCtrlShiftF', true),
  };
}

function read(resource?: vscode.Uri): I18nTraceConfig {
  const c = vscode.workspace.getConfiguration(SECTION, resource);
  return {
    projects: normalizeProjects(c.get('projects')),
    keyMapComments: c.get('keyMapComments', true),
    enabled: c.get('enabled', true),
    localeDirs: c.get('localeDirs', []),
    localeFileGlob: c.get(
      'localeFileGlob',
      '**/{locale,locales,lang,langs,language,languages,i18n,i18n-locales,intl,translation,translations,messages}/**/*.{json,json5,yaml,yml,js,ts,mjs,cjs}',
    ),
    displayLocale: c.get('displayLocale', ''),
    sourceLocale: c.get('sourceLocale', ''),
    keySeparator: c.get('keySeparator', '.'),
    keyPrefixes: c.get('keyPrefixes', ['++', '+', '@', '#']),
    translationFunctions: c.get('translationFunctions', [
      't',
      '$t',
      '$tc',
      'i18n.t',
      'i18n.global.t',
      'translate',
      '$translate',
      'translate.instant',
      'translate.get',
      'translate.stream',
      'transloco.translate'
    ]),
    inlayHints: {
      enabled: c.get('inlayHints.enabled', true),
      maxLength: c.get('inlayHints.maxLength', 40),
      showWhenMissing: c.get('inlayHints.showWhenMissing', true),
      showWhenIncomplete: c.get('inlayHints.showWhenIncomplete', true),
      missingIcon: c.get('inlayHints.missingIcon', '⚠️'),
      incompleteIcon: c.get('inlayHints.incompleteIcon', '🌐'),
      commentIcon: c.get('inlayHints.commentIcon', '💬'),
      wrap: c.get('inlayHints.wrap', 'none'),
    },
    search: {
      maxKeysPerSearch: c.get('search.maxKeysPerSearch', 50),
      excludeLocaleFiles: c.get('search.excludeLocaleFiles', true),
    },
  };
}
