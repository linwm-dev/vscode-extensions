import * as vscode from 'vscode';
import { IndexManager } from '../core/IndexManager';
import { ConfigService, I18nTraceConfig } from '../config/ConfigService';
import { FrameworkAdapterRegistry } from '../adapters/framework/registry';
import { KeyMapping, LocaleEntry } from '../core/types';
import { I18nIndex } from '../core/I18nIndex';
import { truncateForHint } from '../util/text';
import { DisposableStore } from '../util/disposable';

type InlayHintsConfig = I18nTraceConfig['inlayHints'];

/**
 * 在 i18n 调用旁用 Inlay Hint 常驻显示译文。不修改源码。
 * 命中 key → 显示译文（截断）；找不到 key 且开启提示 → 显示 ⚠️。
 * 有 key 映射表的项目，没有译文时用映射表中的备注代替。
 * 点击气泡跳转到语言文件（或 key 映射表）中该 key 的定义位置。
 */
export class I18nTraceInlayHintsProvider implements vscode.InlayHintsProvider {
  private readonly store = new DisposableStore();
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  readonly onDidChangeInlayHints = this.changeEmitter.event;
  private refreshTimers: NodeJS.Timeout[] = [];

  constructor(
    private readonly indexManager: IndexManager,
    private readonly config: ConfigService,
    private readonly adapters: FrameworkAdapterRegistry,
  ) {
    this.store.add(this.changeEmitter);
    // 索引或显示配置变化时，请求编辑器重新拉取 hint
    this.store.add(this.indexManager.onDidChange(() => this.refresh()));
    this.store.add(this.config.onDidChangeDisplay(() => this.refresh()));
    // 切换 / 新开编辑器时也刷新：宿主的语言服务（如 Volar）可能在扩展激活后才把
    // .vue 的 languageId 从 plaintext 切到 vue，触发一次可见编辑器变化。
    this.store.add(vscode.window.onDidChangeActiveTextEditor(() => this.changeEmitter.fire()));
    this.store.add(vscode.window.onDidChangeVisibleTextEditors(() => this.changeEmitter.fire()));
  }

  /**
   * 主动请求编辑器重新拉取 hint，并在之后的几秒内错峰多补几次。
   *
   * 原因：首次索引常在编辑器已渲染、甚至已发起过 hint 请求之后才完成；
   * 且宿主语言服务启动、VS Code 对变更事件去抖等因素叠加，单次 fire 时常
   * 与「索引进行中 / 语言未就绪」的旧请求相互覆盖，表现为译文迟迟不出现、
   * 需手动滚动才刷新。错峰重发覆盖这段不稳定窗口。
   */
  refresh(): void {
    this.clearTimers();
    this.changeEmitter.fire();
    for (const delay of [300, 1000, 2500]) {
      this.refreshTimers.push(setTimeout(() => this.changeEmitter.fire(), delay));
    }
  }

  private clearTimers(): void {
    for (const t of this.refreshTimers) {
      clearTimeout(t);
    }
    this.refreshTimers = [];
  }

  dispose(): void {
    this.clearTimers();
    this.store.dispose();
  }

  provideInlayHints(
    document: vscode.TextDocument,
    range: vscode.Range,
  ): vscode.InlayHint[] {
    const cfg = this.config.get(document.uri);
    if (!cfg.enabled || !cfg.inlayHints.enabled) {
      return [];
    }
    const scope = this.indexManager.getScope(document.uri);
    if (!scope) {
      return [];
    }
    const adapter = this.adapters.forDocument(document);
    if (!adapter) {
      return [];
    }

    const displayLocale = this.indexManager.resolveDisplayLocale(document.uri);
    const calls = adapter.extractCalls(document, range, {
      functionNames: cfg.translationFunctions,
    });

    const index = this.indexManager.getIndex(document.uri);
    const joiner = displayLocale && /^en/i.test(displayLocale) ? ' ' : '';
    const hints: vscode.InlayHint[] = [];
    for (const call of calls) {
      // 代码里的 key 可能带前缀、可能是扁平 key、也可能是空格分隔的多段 key
      const resolutions = index.resolveKeyPartsDetailed(call.key, call.namespace);
      const resolvedKeys = resolutions?.map((resolution) => resolution.key);
      const entries = resolvedKeys?.map((key) => index.getEntry(key, displayLocale));
      const registered = resolvedKeys && index.getRegisteredKey(resolvedKeys[0]);
      if (registered && !entries?.[0]) {
        const hint = createUntranslatedHint(call.hintPosition, registered, index, cfg.inlayHints);
        if (hint) {
          hints.push(hint);
        }
        continue;
      }
      if (!resolutions || !resolvedKeys || !entries || entries.some((e) => !e)) {
        if (cfg.inlayHints.showWhenMissing) {
          const hint = new vscode.InlayHint(
            call.hintPosition,
            `${cfg.inlayHints.missingIcon} ${call.key}`.trim(),
            vscode.InlayHintKind.Type,
          );
          hint.paddingLeft = true;
          hint.tooltip = new vscode.MarkdownString(
            scope.keyMap
              ? `I18nTrace：key \`${call.key}\` 没有登记在映射表 \`${vscode.workspace.asRelativePath(scope.keyMap)}\` 中，请检查拼写或先登记。`
              : `I18nTrace：语言文件中未找到 key \`${call.key}\`。\n\n` +
              '可运行 **I18nTrace: 显示诊断信息**，确认语言文件是否被扫描；目录结构特殊时可设置 `i18nTrace.localeDirs`。',
          );
          hints.push(hint);
        }
        continue;
      }

      const okEntries = entries as LocaleEntry[];
      const primaryKey = resolvedKeys[0];
      const primary = okEntries[0];
      const composedValue = okEntries.map((e) => e.value).join(joiner);

      // 多段 key 时，任一段漏了某语种就算这条调用漏翻，合并去重后展示
      const missingLocales = [
        ...new Set(resolvedKeys.flatMap((key) => index.getMissingLocales(key))),
      ].sort();
      const incomplete = cfg.inlayHints.showWhenIncomplete && missingLocales.length > 0;

      const tooltip =
        resolvedKeys.length === 1
          ? this.buildTooltip(
              document.uri,
              primaryKey,
              displayLocale,
              resolutions[0].candidates,
              missingLocales,
            )
          : new vscode.MarkdownString(
              resolvedKeys.map((k, i) => `\`${k}\`: ${escapeMd(okEntries[i].value)}`).join('\n\n') +
                (missingLocales.length > 0
                  ? `\n\n缺少语种：${missingLocales.map((l) => `\`${l}\``).join('、')}`
                  : ''),
            );
      // 命中的不是目标显示语种（回落到了其它 locale）时，前面标出实际语种
      const localeTag =
        displayLocale && primary.locale !== displayLocale ? `${primary.locale}: ` : '';
      // 漏翻标记放在最前面，和 localeTag 并存时形如「🌐 en: Save」
      const incompleteTag = incomplete && cfg.inlayHints.incompleteIcon
        ? `${cfg.inlayHints.incompleteIcon} `
        : '';
      const part = new vscode.InlayHintLabelPart(
        `${incompleteTag}${localeTag}${formatText(composedValue, cfg.inlayHints)}`,
      );
      part.tooltip = tooltip;
      // 用 command 而不是 location：location 会让编辑器在该处「转到定义」，
      // 而语言文件里 key 的值没有 TS 定义，点了没反应。command 直接打开文件并定位到该行。
      part.command = createOpenCommand(primary);

      const hint = new vscode.InlayHint(call.hintPosition, [part], vscode.InlayHintKind.Type);
      hint.paddingLeft = true;
      // tooltip 只挂在 part 上；同时挂到 hint 会让悬浮框把同一段内容显示两遍。
      hints.push(hint);
    }
    return hints;
  }

  private buildTooltip(
    resource: vscode.Uri,
    key: string,
    displayLocale: string | undefined,
    candidates: readonly string[],
    missingLocales: readonly string[] = [],
  ): vscode.MarkdownString {
    const index = this.indexManager.getIndex(resource);
    const all = index.getAllForKey(key);
    const registered = index.getRegisteredKey(key);
    const md = new vscode.MarkdownString();
    md.appendMarkdown(
      registered ? `\`${key}\` → \`${registered.sourceKey}\`\n\n` : `\`${key}\`\n\n`,
    );
    if (all) {
      for (const [locale, entry] of [...all.entries()].sort()) {
        // 当前显示语种加实心点，其余空心点
        const marker = locale === displayLocale ? '$(circle-filled)' : '$(circle)';
        md.appendMarkdown(`${marker} \`${locale}\`  ${escapeMd(entry.value)}\n\n`);
      }
    }
    // 漏翻的语种同样逐行列出，和已有译文用同一套排版，一眼能看出缺哪几个
    for (const locale of missingLocales) {
      md.appendMarkdown(`$(circle-slash) \`${locale}\`  *未翻译*\n\n`);
    }
    if (candidates.length > 1) {
      md.appendMarkdown(
        `> 注意：该裸 key 有 ${candidates.length} 个候选，当前展示 \`${key}\`。\n\n`,
      );
    }
    // 底部不再自加「打开语言文件」提示：设了 command 后 VS Code 会自动显示「执行命令 (ctrl + 点击)」
    md.supportThemeIcons = true;
    md.isTrusted = false;
    return md;
  }
}

function createOpenCommand({ uri, range }: Pick<LocaleEntry, 'uri' | 'range'>): vscode.Command {
  return {
    title: '打开定义位置',
    command: 'vscode.open',
    arguments: range ? [uri, { selection: range } as vscode.TextDocumentShowOptions] : [uri],
  };
}

/** 译文或备注在气泡中的写法：截断后加上配置的包裹符。 */
function formatText(text: string, { maxLength, wrap }: InlayHintsConfig): string {
  const [open, close] = wrap?.length === 2 ? [wrap[0], wrap[1]] : ['', ''];
  return `${open}${truncateForHint(text, maxLength)}${close}`;
}

/**
 * 映射表已登记、但语言文件没有译文：有备注时显示备注，否则显示语言文件中的 key，
 * 与「key 写错」区分开。
 *
 * @returns 关闭了缺失提示且没有备注可显示时返回 undefined
 */
function createUntranslatedHint(
  position: vscode.Position,
  mapping: KeyMapping,
  index: I18nIndex,
  cfg: InlayHintsConfig,
): vscode.InlayHint | undefined {
  const comment = index.getFallbackComment(mapping.key);
  if (!comment && !cfg.showWhenMissing) {
    return undefined;
  }
  // 一种语言都没有，说明还没有译文文件，不是这个 key 缺译文，不加漏翻图标
  const hasTranslations = index.getLocales().length > 0;
  const part = new vscode.InlayHintLabelPart(
    [
      hasTranslations && cfg.showWhenMissing ? cfg.incompleteIcon : '',
      comment ? cfg.commentIcon : '',
      comment ? formatText(comment, cfg) : mapping.sourceKey,
    ]
      .filter(Boolean)
      .join(' '),
  );
  part.tooltip = new vscode.MarkdownString(
    `\`${mapping.key}\` → \`${mapping.sourceKey}\`\n\n` +
      (comment ? `${escapeMd(comment)}\n\n以上来自映射表中的备注，可能与实际译文不同。\n\n` : '') +
      (hasTranslations
        ? '已登记，但所有语言文件都没有这个 key 的译文。'
        : '还没有可用的译文文件，请先生成或下载，并确认 `i18nTrace.projects` 中的 `localeDirs`。'),
  );
  part.command = createOpenCommand(mapping);
  const hint = new vscode.InlayHint(position, [part], vscode.InlayHintKind.Type);
  hint.paddingLeft = true;
  return hint;
}

function escapeMd(text: string): string {
  return text.replace(/[\\`*_{}[\]()#+\-.!|]/g, '\\$&').replace(/\n/g, ' ');
}
