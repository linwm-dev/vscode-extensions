import * as assert from 'assert';
import * as path from 'path';
import * as vscode from 'vscode';
import { ConfigService } from '../config/ConfigService';
import { ProjectScanner } from '../config/ProjectScanner';
import { LocaleParserRegistry } from '../adapters/locale/registry';
import { FrameworkAdapterRegistry } from '../adapters/framework/registry';
import { IndexManager } from '../core/IndexManager';
import { I18nTraceInlayHintsProvider } from '../features/InlayHintsProvider';

function fixture(relative: string): vscode.Uri {
  const folder = vscode.workspace.workspaceFolders!.find((f) => f.name === 'project-monorepo')!;
  return vscode.Uri.file(path.join(folder.uri.fsPath, relative));
}

interface Hint {
  label: string;
  tooltip: string;
  target?: string;
  line?: number;
}

function describeHint(hint: vscode.InlayHint): Hint {
  if (typeof hint.label === 'string') {
    return { label: hint.label, tooltip: (hint.tooltip as vscode.MarkdownString).value };
  }
  const [part] = hint.label;
  const [uri, options] = part.command?.arguments ?? [];
  return {
    label: part.value,
    tooltip: (part.tooltip as vscode.MarkdownString).value,
    target: uri?.toString(),
    // 经 VS Code 命令取回的气泡，位置会转换为内部格式，这里不读取
    line: options?.selection?.start?.line,
  };
}

/** 替换整个文档（不保存），执行完用例后还原 */
async function withContent(
  uri: vscode.Uri,
  change: (text: string) => string,
  run: () => Promise<void>,
): Promise<void> {
  const doc = await vscode.workspace.openTextDocument(uri);
  const original = doc.getText();
  const write = async (text: string): Promise<void> => {
    const edit = new vscode.WorkspaceEdit();
    edit.replace(uri, new vscode.Range(0, 0, doc.lineCount, 0), text);
    assert.ok(await vscode.workspace.applyEdit(edit));
  };
  try {
    await write(change(original));
    await run();
  } finally {
    await write(original);
  }
}

describe('单仓子项目与 key 映射表（设置写在 .vscode/settings.json）', () => {
  const MAPPED = 'apps/mapped/src/demo.ts';
  const PLAIN = 'apps/plain/src/demo.ts';
  const KEY_MAP = 'apps/mapped/src/i18n/messageKeys.ts';
  let config: ConfigService;
  let manager: IndexManager;
  let provider: I18nTraceInlayHintsProvider;

  const getHints = async (relative: string): Promise<Hint[]> => {
    const doc = await vscode.workspace.openTextDocument(fixture(relative));
    return provider
      .provideInlayHints(doc, new vscode.Range(0, 0, doc.lineCount, 0))
      .map(describeHint);
  };

  before(async () => {
    config = new ConfigService();
    const parsers = new LocaleParserRegistry();
    manager = new IndexManager(config, parsers, new ProjectScanner(parsers));
    provider = new I18nTraceInlayHintsProvider(manager, config, new FrameworkAdapterRegistry());
    await manager.rebuild();
  });

  after(() => {
    provider.dispose();
    manager.dispose();
    config.dispose();
  });

  it('按映射表显示译文，并区分漏翻、没有译文和未登记', async () => {
    const [confirm, onlyChinese, untranslated, typo, sourceKey, commentOnly] =
      await getHints(MAPPED);
    assert.strictEqual(confirm.label, '确认');
    assert.ok(confirm.tooltip.includes('`common.confirm` → `button_confirm_text`'));
    assert.ok(confirm.tooltip.includes('Confirm'));
    // 跳到映射表中 common 分组的那一行，不是 faq 分组的同名 key
    assert.strictEqual(confirm.target, fixture(KEY_MAP).toString());
    assert.strictEqual(confirm.line, 6);
    const doc = await vscode.workspace.openTextDocument(fixture(MAPPED));
    const [hint] = provider.provideInlayHints(doc, new vscode.Range(0, 0, doc.lineCount, 0));
    const { command, arguments: args = [] } = (hint.label as vscode.InlayHintLabelPart[])[0].command!;
    await vscode.commands.executeCommand(command, ...args);
    assert.strictEqual(vscode.window.activeTextEditor?.document.uri.fsPath, fixture(KEY_MAP).fsPath);
    assert.strictEqual(vscode.window.activeTextEditor?.selection.start.line, 6);

    assert.strictEqual(onlyChinese.label, '🌐 仅中文');
    assert.strictEqual(untranslated.label, '🌐 not_in_any_locale');
    assert.ok(untranslated.tooltip.includes('已登记'));
    assert.strictEqual(untranslated.line, 8);

    assert.strictEqual(typo.label, '⚠️ comon.confirm');
    assert.ok(typo.tooltip.includes('没有登记在映射表'));
    assert.strictEqual(sourceKey.label, '⚠️ button_confirm_text', '代码中不能直接使用语言文件的 key');

    // 有备注时显示备注，但仍标出缺译文
    assert.strictEqual(commentOnly.label, '🌐 💬 等待翻译');
    assert.ok(commentOnly.tooltip.includes('`common.commentOnly` → `waiting_for_translation`'));
    assert.ok(commentOnly.tooltip.includes('来自映射表中的备注'));
    assert.ok(commentOnly.tooltip.includes('已登记'));
    assert.strictEqual(commentOnly.line, 9);
  });

  it('子项目与同仓其它应用互不影响，反查得到代码中的 key', async () => {
    assert.deepStrictEqual((await getHints(PLAIN)).map((h) => h.label), ['确认（普通应用）']);
    assert.deepStrictEqual(manager.getIndex(fixture(MAPPED)).getLocales(), ['en', 'zh-CN']);
    assert.deepStrictEqual(manager.getIndex(fixture(PLAIN)).getLocales(), ['zh-CN']);
    assert.deepStrictEqual(
      manager.getIndex(fixture(MAPPED)).findKeysByTranslation('确认', 'zh-CN'),
      ['common.confirm'],
    );
    assert.ok(manager.buildNestedScopeExcludeGlob(fixture(PLAIN)).endsWith('apps/mapped/**'));
    assert.strictEqual(manager.buildNestedScopeExcludeGlob(fixture(MAPPED)), '');
    const report = manager.buildDiagnosticsReport(
      await vscode.workspace.openTextDocument(fixture(MAPPED)),
    );
    assert.ok(report.includes('没有译文的 key：common.untranslated → not_in_any_locale'), report);
  });

  it('映射表未保存的修改立即生效；暂时无法解析时保留上一次的结果', async () => {
    const uri = fixture(KEY_MAP);
    const getFirst = async (): Promise<string> => (await getHints(MAPPED))[0].label;
    await withContent(uri, (text) => text.replace('button_confirm_text', 'only_chinese'), async () => {
      await manager.updateFile(uri);
      assert.strictEqual(await getFirst(), '🌐 仅中文');
    });
    await withContent(uri, (text) => text.replace(/\n}[^}]*$/, ''), async () => {
      await manager.updateFile(uri);
      assert.strictEqual(await getFirst(), '🌐 仅中文');
    });
    await manager.updateFile(uri);
    assert.strictEqual(await getFirst(), '确认');
  });

  it('译文文件删除后显示备注或语言文件的 key，恢复后重新显示译文', async () => {
    const locales = ['zh-CN', 'en'].map((l) => fixture(`apps/mapped/.i18n-cache/${l}.json`));
    locales.forEach((uri) => manager.removeFile(uri));
    const [confirm, onlyChinese] = await getHints(MAPPED);
    assert.strictEqual(confirm.label, '💬 确认');
    assert.ok(confirm.tooltip.includes('还没有可用的译文文件'));
    assert.strictEqual(onlyChinese.label, 'only_chinese');
    assert.deepStrictEqual(
      manager.getIndex(fixture(MAPPED)).findKeysByTranslation('确认'),
      ['common.confirm'],
    );
    for (const uri of locales) {
      await manager.updateFile(uri);
    }
    assert.strictEqual((await getHints(MAPPED))[0].label, '确认');
  });

  it('关闭备注、更换图标、关闭缺失提示后立即生效', async () => {
    const uri = fixture(MAPPED);
    const getCommentOnly = async (): Promise<string | undefined> =>
      (await getHints(MAPPED)).find((h) => h.target && h.line === 9)?.label;
    const update = (key: string, value: unknown): Thenable<void> =>
      vscode.workspace
        .getConfiguration('i18nTrace', uri)
        .update(key, value, vscode.ConfigurationTarget.Workspace);
    try {
      await update('inlayHints.commentIcon', '');
      assert.strictEqual(await getCommentOnly(), '🌐 等待翻译');
      await update('inlayHints.showWhenMissing', false);
      assert.strictEqual(await getCommentOnly(), '等待翻译', '备注不是缺失提示，仍然显示');
      await update('keyMapComments', false);
      assert.strictEqual(await getCommentOnly(), undefined);
      await update('inlayHints.showWhenMissing', undefined);
      assert.strictEqual(await getCommentOnly(), '🌐 waiting_for_translation');
    } finally {
      for (const key of ['inlayHints.commentIcon', 'inlayHints.showWhenMissing', 'keyMapComments']) {
        await update(key, undefined);
      }
    }
  });

  it('保存 i18n 目录中的普通代码文件不会被当成语言文件', async () => {
    const uri = fixture('apps/plain/src/i18n/setup.ts');
    await manager.updateFile(uri);
    assert.strictEqual(manager.isTrackedLocaleFile(uri), false);
    assert.deepStrictEqual(manager.getIndex(uri).getLocales(), ['zh-CN']);
  });

  it('已激活的扩展监听磁盘变化：新增、删除译文文件后自动刷新', async () => {
    const extension = vscode.extensions.all.find((e) => e.packageJSON?.name === 'i18n-trace');
    await extension!.activate();
    await vscode.commands.executeCommand('i18nTrace.reindex');
    const doc = await vscode.workspace.openTextDocument(fixture(MAPPED));
    const waitForTooltip = async (isReady: (tooltip: string) => boolean): Promise<void> => {
      const deadline = Date.now() + 8000;
      let tooltip = '';
      while (Date.now() < deadline) {
        const hints = await vscode.commands.executeCommand<vscode.InlayHint[]>(
          'vscode.executeInlayHintProvider',
          doc.uri,
          new vscode.Range(0, 0, doc.lineCount, 0),
        );
        tooltip = hints?.[0] ? describeHint(hints[0]).tooltip : '';
        if (isReady(tooltip)) {
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      assert.fail(`等待刷新超时：${tooltip}`);
    };

    const added = fixture('apps/mapped/.i18n-cache/ja.json');
    try {
      await vscode.workspace.fs.writeFile(added, Buffer.from('{ "button_confirm_text": "確認" }'));
      await waitForTooltip((tooltip) => tooltip.includes('確認'));
    } finally {
      await vscode.workspace.fs.delete(added);
    }
    await waitForTooltip((tooltip) => tooltip.includes('Confirm') && !tooltip.includes('確認'));
  });

  it('切换显示语种后在该目录生效', async () => {
    const uri = fixture(MAPPED);
    await config.setDisplayLocale('en', uri);
    try {
      assert.strictEqual(manager.resolveDisplayLocale(uri), 'en');
      assert.strictEqual((await getHints(MAPPED))[0].label, 'Confirm');
    } finally {
      await vscode.workspace
        .getConfiguration('i18nTrace', uri)
        .update('displayLocale', undefined, vscode.ConfigurationTarget.Workspace);
    }
  });
});
