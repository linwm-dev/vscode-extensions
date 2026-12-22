import * as vscode from 'vscode';
import * as path from 'path';
import { I18nIndex } from './I18nIndex';
import { LocaleParserRegistry } from '../adapters/locale/registry';
import { ProjectScanner, LocaleFile } from '../config/ProjectScanner';
import { ConfigService } from '../config/ConfigService';
import { LocaleEntry } from './types';
import { ProjectScope } from '../config/projectScope';
import { parseKeyMap } from '../adapters/locale/keyMap';
import { KeyMapSource } from './KeyMapSource';
import { DisposableStore } from '../util/disposable';
import { logger } from '../util/logger';

/** 精确排除列表的长度上限，超过则退化为目录 glob。 */
const MAX_EXCLUDE_GLOB_LENGTH = 4000;

/** 单个语言文件的解析结果，供诊断报告使用。 */
export interface FileDiag {
  path: string;
  locale: string;
  namespace?: string;
  entries: number;
  error?: string;
}

/** 一个索引范围的数据；配置了 key 映射表时，索引内容由映射表与语言文件连接得到。 */
interface ScopeState {
  scope: ProjectScope;
  index: I18nIndex;
  keyMap?: KeyMapSource;
}

/**
 * 负责把「语言文件」变成「索引内容」，并维护增量更新。
 * - 首次 / 结构性配置变化：全量 scan + 解析
 * - 单个语言文件或 key 映射表增删改：只重解析该文件
 */
export class IndexManager {
  private readonly store = new DisposableStore();
  /** 每个索引范围拥有独立索引；无项目上下文时返回空索引，不能借用其它项目。 */
  private readonly states = new Map<string, ScopeState>();
  private readonly emptyIndex = new I18nIndex();
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changeEmitter.event;

  /** 命令默认使用活动文件所属项目；只有一个根目录时允许无活动文件。 */
  get index(): I18nIndex {
    return this.getIndex();
  }

  /** 文件所属的索引范围；省略时取活动文件，只有一个根目录时允许无活动文件。 */
  getScope(resource?: vscode.Uri): ProjectScope | undefined {
    const uri = resource ?? vscode.window.activeTextEditor?.document.uri;
    if (uri) {
      return this.config.getScope(uri);
    }
    const folders = vscode.workspace.workspaceFolders ?? [];
    return folders.length === 1 ? this.config.getScope(folders[0].uri) : undefined;
  }

  /** 编辑器提供者必须显式传入正在处理的文档，不能依赖活动编辑器。 */
  getIndex(resource?: vscode.Uri): I18nIndex {
    const scope = this.getScope(resource);
    return (scope && this.states.get(scope.id)?.index) ?? this.emptyIndex;
  }

  /** uriString → 该文件的完整扫描信息，供单文件增量更新时复用。 */
  private fileInfo = new Map<string, LocaleFile>();
  /** 进行中的全量构建；并发调用共享同一个 Promise，构建期间又被请求则结束后再跑一次 */
  private buildInFlight: Promise<void> | null = null;
  private buildQueued = false;

  /** 上一次全量扫描的每文件结果，供 i18nTrace.showDiagnostics 使用 */
  private lastScan: FileDiag[] = [];

  constructor(
    private readonly config: ConfigService,
    private readonly parsers: LocaleParserRegistry,
    private readonly scanner: ProjectScanner,
  ) {
    this.store.add(this.emptyIndex);
    this.store.add(this.changeEmitter);
    this.syncIndexOptions();
    // key 前缀和备注兜底不改变索引内容，只影响查询；配置变更后立即生效。
    this.store.add(this.config.onDidChangeDisplay(() => this.syncIndexOptions()));
  }

  dispose(): void {
    for (const { index } of this.states.values()) {
      index.dispose();
    }
    this.states.clear();
    this.store.dispose();
  }

  /** 该 uri 是否是当前索引纳入的语言文件或 key 映射表。 */
  isTrackedLocaleFile(uri: vscode.Uri): boolean {
    return this.fileInfo.has(uri.toString()) || this.isKeyMapFile(uri);
  }

  /** 供 watcher 判断新建文件是否符合语言文件命名。 */
  supportsExtension(uri: vscode.Uri): boolean {
    return this.parsers.supports(path.extname(uri.fsPath).slice(1));
  }

  /**
   * 全量重建索引。并发安全：构建进行中时再次调用会复用同一个 Promise，
   * 且在当前构建结束后自动再跑一次（覆盖构建期间发生的配置 / 目录变化）。
   * 调用方 await 到的 Promise 一定在「索引已就绪」时才 resolve。
   */
  rebuild(): Promise<void> {
    if (this.buildInFlight) {
      this.buildQueued = true;
      return this.buildInFlight;
    }
    this.buildInFlight = (async () => {
      try {
        do {
          this.buildQueued = false;
          await this.doRebuild();
        } while (this.buildQueued);
      } finally {
        this.buildInFlight = null;
      }
    })();
    return this.buildInFlight;
  }

  private async doRebuild(): Promise<void> {
    // 整轮重建包在一个批次里：只重算一次派生结构、只广播一次刷新，
    // 且扫描期间索引仍持有上一轮数据，气泡不会先消失再出现。
    const scopes = this.config.getScopes();
    const scopeIds = new Set(scopes.map((scope) => scope.id));
    for (const [id, { index }] of this.states) {
      if (!scopeIds.has(id)) {
        index.dispose();
        this.states.delete(id);
      }
    }
    for (const scope of scopes) {
      this.states.set(scope.id, {
        scope,
        index: this.states.get(scope.id)?.index ?? new I18nIndex(),
        keyMap: scope.keyMap ? new KeyMapSource() : undefined,
      });
    }
    this.syncIndexOptions();
    const states = [...this.states.values()];
    const indexes = states.map((state) => state.index);
    for (const index of indexes) {
      index.beginBatch();
      index.clear();
      index.setRegisteredKeys([]);
    }
    let files: LocaleFile[] = [];
    try {
      this.fileInfo.clear();
      this.lastScan = [];

      for (const state of states) {
        if (state.keyMap && this.config.get(state.scope.root).enabled) {
          this.lastScan.push(await this.parseKeyMapInto(state, state.keyMap));
        }
      }

      files = await this.scanner.scan(this.config);
      for (const file of files) {
        this.fileInfo.set(file.uri.toString(), file);
        const diag = await this.parseInto(file);
        this.lastScan.push(diag);
      }
      for (const state of states) {
        this.applyKeyMap(state);
      }
    } finally {
      for (const index of indexes) {
        index.endBatch();
      }
      this.changeEmitter.fire();
    }

    const locales = [...new Set(indexes.flatMap((index) => index.getLocales()))].sort();
    const summary = `索引完成：${files.length} 个语言文件，${
      this.states.size
    } 个项目，${locales.length} 个 locale [${locales.join(', ')}]，共 ${this.lastScan.reduce(
      (n, d) => n + d.entries,
      0,
    )} 条 key`;
    logger.info(summary);
    if (files.length === 0) {
      logger.warn(
        '没有扫到任何语言文件。可运行「I18nTrace: 显示诊断信息」查看扫描依据，或用设置 i18nTrace.localeDirs 手动指定目录。',
      );
    }
    for (const d of this.lastScan) {
      if (d.error) {
        logger.warn(`${d.path} 解析失败：${d.error}`);
      } else if (d.entries === 0) {
        logger.warn(`${d.path} 解析出 0 条 key（格式可能不受支持，如通过 import 组合的模块）`);
      }
    }
  }

  /**
   * 生成「在文件中查找」用的排除 glob（逗号分隔），把语言文件本身挡在结果之外。
   * 否则全局按译文查找时，语言包里的 key 定义行会占掉一大半结果。
   *
   * 默认逐个文件精确排除；文件很多（如 i18next 按命名空间拆成上百个 JSON）时
   * 精确列表会过长，退化为这些文件所在目录的 dir/** —— 目录内本就只放语言文件，
   * 误伤概率低，且比截断列表更符合预期。
   */
  buildLocaleExcludeGlob(resource?: vscode.Uri): string {
    const scope = this.getScope(resource);
    const files: string[] = [];
    for (const file of this.fileInfo.values()) {
      if (file.scopeId !== scope?.id) {
        continue;
      }
      files.push(toGlobPath(this.relPath(file.uri)));
    }
    if (files.length === 0) {
      return '';
    }

    const exact = [...new Set(files)].sort();
    const joined = exact.join(',');
    if (joined.length <= MAX_EXCLUDE_GLOB_LENGTH) {
      return joined;
    }

    const dirs = new Set<string>();
    for (const p of exact) {
      const idx = p.lastIndexOf('/');
      dirs.add(idx === -1 ? '*' : p.slice(0, idx) + '/**');
    }
    const fallback = [...dirs].sort().join(',');
    logger.info(
      `语言文件较多（${exact.length} 个），全局查找的排除范围按目录聚合：${fallback}`,
    );
    return fallback;
  }

  /**
   * 当前范围内划出的子项目目录（逗号分隔的 glob）。
   * 子项目有自己的 key，外层按译文反查得到的 key 不适用于它们。
   */
  buildNestedScopeExcludeGlob(resource?: vscode.Uri): string {
    const scope = this.getScope(resource);
    if (!scope) {
      return '';
    }
    return this.config
      .getScopes()
      .filter((item) => item.id !== scope.id && item.root.path.startsWith(`${scope.root.path}/`))
      .map((item) => `${toGlobPath(this.relPath(item.root))}/**`)
      .join(',');
  }

  /** 生成一份可读的诊断报告（供命令写入输出频道）。 */
  buildDiagnosticsReport(activeDoc?: vscode.TextDocument): string {
    const resource = activeDoc?.uri;
    const scope = this.getScope(resource);
    const index = this.getIndex(resource);
    const lines: string[] = [];
    lines.push('════════ I18nTrace 诊断 ════════');
    lines.push(`工作区：${(vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath).join(', ') || '（无）'}`);
    lines.push(`当前项目：${scope?.root.fsPath ?? '（无，请打开项目内的文件）'}`);
    if (scope) {
      lines.push(
        scope.localeDirs.length > 0
          ? `扫描依据：localeDirs = ${JSON.stringify(scope.localeDirs)}`
          : `扫描依据：localeFileGlob = ${this.config.get(scope.root).localeFileGlob}`,
      );
      const mappings = this.states.get(scope.id)?.keyMap?.getMappings();
      if (scope.keyMap && mappings) {
        const untranslated = mappings.filter(({ key }) => !index.hasKey(key));
        lines.push(`key 映射表：${this.relPath(scope.keyMap)}（${mappings.length} 个 key）`);
        lines.push(
          `没有译文的 key：${untranslated.map((m) => `${m.key} → ${m.sourceKey}`).join('、') || '无'}`,
        );
      }
    }
    lines.push(`locale：[${index.getLocales().join(', ') || '无'}]`);
    lines.push(`displayLocale：${this.resolveDisplayLocale(resource) ?? '（无）'}`);
    lines.push(`sourceLocale：${this.resolveSourceLocale(resource) ?? '（无）'}`);
    lines.push(`命名空间：[${index.getNamespaces().join(', ') || '无'}]`);
    lines.push(`工作区总 key 数：${this.lastScan.reduce((n, d) => n + d.entries, 0)}`);
    lines.push('');
    lines.push('工作区语言文件（按项目分别索引）：');
    if (this.lastScan.length === 0) {
      lines.push('  （未扫到任何语言文件）');
    }
    for (const d of this.lastScan) {
      const tag = d.error ? `解析失败: ${d.error}` : `${d.entries} key`;
      const namespace = d.namespace ? ` ns=${d.namespace}` : '';
      lines.push(`  [${d.locale}${namespace}] ${d.path} — ${tag}`);
    }

    if (activeDoc) {
      lines.push('');
      lines.push(`当前文件：${activeDoc.uri.fsPath}（languageId=${activeDoc.languageId}）`);
    }
    lines.push('═══════════════════════════════');
    return lines.join('\n');
  }

  /** 查某个 key 当前索引里的状态（诊断命令用）。 */
  lookupKey(key: string, resource?: vscode.Uri): { locales: string[]; sample?: string } {
    const all = this.getIndex(resource).getAllForKey(key);
    if (!all) {
      return { locales: [] };
    }
    const first = [...all.values()][0];
    return { locales: [...all.keys()], sample: first?.value };
  }

  async updateFile(uri: vscode.Uri): Promise<void> {
    if (!this.config.get(uri).enabled || !this.supportsExtension(uri)) {
      return;
    }
    const scope = this.config.getScope(uri);
    const state = scope && this.states.get(scope.id);
    if (!state) {
      return;
    }
    if (state.keyMap && this.isKeyMapFile(uri)) {
      await this.parseKeyMapInto(state, state.keyMap);
    } else {
      // 新文件按与全量扫描相同的规则判断，避免把 i18n 目录中的普通代码文件当成语言文件
      const file = this.fileInfo.get(uri.toString()) ?? this.scanner.classify(uri, state.scope);
      if (!file) {
        return;
      }
      this.fileInfo.set(uri.toString(), file);
      await this.parseInto(file);
    }
    this.applyKeyMap(state);
    this.changeEmitter.fire();
  }

  removeFile(uri: vscode.Uri): void {
    const scope = this.config.getScope(uri);
    const state = scope && this.states.get(scope.id);
    if (state?.keyMap && this.isKeyMapFile(uri)) {
      state.keyMap.setMappings([]);
    } else if (state && this.fileInfo.delete(uri.toString())) {
      state.keyMap?.removeTranslations(uri.toString());
      state.index.removeFile(uri);
    } else {
      return;
    }
    this.applyKeyMap(state);
    this.changeEmitter.fire();
  }

  private isKeyMapFile(uri: vscode.Uri): boolean {
    return this.config.getScope(uri)?.keyMap?.toString() === uri.toString();
  }

  /** 读取映射表；编辑过程中暂时无法解析时保留上一次的结果，避免气泡整体消失。 */
  private async parseKeyMapInto({ scope }: ScopeState, source: KeyMapSource): Promise<FileDiag> {
    const uri = scope.keyMap!;
    const diag = { path: vscode.workspace.asRelativePath(uri, true), locale: 'key 映射表' };
    try {
      const mappings = parseKeyMap(
        uri,
        await readLocaleText(uri),
        this.config.get(uri).keySeparator,
      );
      if (!mappings) {
        throw new Error('没有找到完整的对象字面量');
      }
      source.setMappings(mappings);
      return { ...diag, entries: mappings.length };
    } catch (err) {
      return { ...diag, entries: source.getMappings().length, error: (err as Error).message };
    }
  }

  /** 映射表或译文变化后，重新连接并写入索引；没有映射表的范围不处理。 */
  private applyKeyMap({ scope, index, keyMap }: ScopeState): void {
    if (keyMap && scope.keyMap) {
      index.setRegisteredKeys(keyMap.getMappings());
      index.replaceFile(scope.keyMap, keyMap.join());
    }
  }

  /** 有映射表时译文先交给映射表，连接后再进入索引。 */
  private storeEntries(file: LocaleFile, entries: LocaleEntry[]): void {
    const state = this.states.get(file.scopeId);
    if (state?.keyMap) {
      state.keyMap.setTranslations(file.uri.toString(), entries);
    } else {
      state?.index.replaceFile(file.uri, entries);
    }
  }

  private async parseInto(file: LocaleFile): Promise<FileDiag> {
    const rel = vscode.workspace.asRelativePath(file.uri, true);
    const ext = path.extname(file.uri.fsPath).slice(1).toLowerCase();
    const parser = this.parsers.get(ext);
    if (!parser) {
      return {
        path: rel,
        locale: file.locale,
        namespace: file.namespace,
        entries: 0,
        error: `无 .${ext} 解析器`,
      };
    }
    try {
      const text = await readLocaleText(file.uri);
      const entries = parser.parse(file.uri, text, {
        locale: file.locale,
        namespace: file.namespace,
        keySeparator: this.config.get(file.uri).keySeparator,
      });
      this.storeEntries(file, entries);
      return {
        path: rel,
        locale: file.locale,
        namespace: file.namespace,
        entries: entries.length,
      };
    } catch (err) {
      this.storeEntries(file, []);
      return {
        path: rel,
        locale: file.locale,
        namespace: file.namespace,
        entries: 0,
        error: (err as Error).message,
      };
    }
  }

  private relPath(uri: vscode.Uri): string {
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    return folder ? path.relative(folder.uri.fsPath, uri.fsPath) : uri.fsPath;
  }

  /**
   * 决定气泡显示用的 locale：
   *   配置 displayLocale > 含 "zh" 的 locale > 第一个 locale
   */
  resolveDisplayLocale(resource?: vscode.Uri): string | undefined {
    const configured = this.config.get(this.getScope(resource)?.root).displayLocale.trim();
    const locales = this.getIndex(resource).getLocales();
    if (configured && locales.includes(configured)) {
      return configured;
    }
    if (configured) {
      // 配置了但当前没有该 locale，回落到第一个实际存在的（优先中文）
      return locales.find((l) => /^zh/i.test(l)) ?? locales[0];
    }
    return locales.find((l) => /^zh/i.test(l)) ?? locales[0];
  }

  /**
   * 决定 Ctrl+F 按译文反查使用的 locale。
   * 显式 sourceLocale 优先；未配置时保持原行为，跟随显示语种。
   */
  resolveSourceLocale(resource?: vscode.Uri): string | undefined {
    const configured = this.config.get(this.getScope(resource)?.root).sourceLocale.trim();
    const locales = this.getIndex(resource).getLocales();
    if (configured && locales.includes(configured)) {
      return configured;
    }
    return this.resolveDisplayLocale(resource);
  }

  private syncIndexOptions(): void {
    for (const { scope, index, keyMap } of this.states.values()) {
      const { keyPrefixes, keyMapComments } = this.config.get(scope.root);
      index.setOptions({
        keyPrefixes,
        exactOnly: keyMap !== undefined,
        commentFallback: keyMapComments,
      });
    }
  }
}

/** Windows 下 relPath 返回反斜杠，glob 统一用正斜杠。 */
export function toGlobPath(rel: string): string {
  return rel.split(path.sep).join('/');
}

/**
 * 读取语言文件文本，编辑器里已打开的以缓冲区内容为准。
 *
 * `workspace.fs.readFile` 读的是磁盘，而 LocaleWatcher 监听了
 * `onDidChangeTextDocument`（未保存的编辑）。只读磁盘的话，改完语言文件必须先保存
 * 气泡才会变，与「含未保存的编辑」的行为承诺不符。
 */
async function readLocaleText(uri: vscode.Uri): Promise<string> {
  const target = uri.toString();
  const open = vscode.workspace.textDocuments.find(
    (doc) => !doc.isClosed && doc.uri.toString() === target,
  );
  if (open) {
    return open.getText();
  }
  const bytes = await vscode.workspace.fs.readFile(uri);
  return Buffer.from(bytes).toString('utf8');
}
