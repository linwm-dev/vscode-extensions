import ts from 'typescript';
import * as vscode from 'vscode';
import { LineMap } from '../core/lineMap.js';
import { docKindOfPath, isStyleSource } from '../core/languages.js';
import type { PathResolver } from '../core/pathResolver.js';
import { moduleSpecifiers, scriptKind, scriptSource } from '../parsers/scriptSource.js';
import { blockAt, parseSfcBlocks } from '../parsers/vueParser.js';
import { projectTemplate } from '../parsers/vueTemplate.js';
import { VUE_SEMANTIC_TYPES } from '../parsers/vueSemanticTypes.js';
import type { ResolveResult } from './symbolResolver.js';

const SCRIPT_EXTS = ['js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'mts', 'cts', 'vue'];
/** 单次只加载当前脚本的依赖图，循环引用通过 Map 去重，不扫描整个工作区。 */
const MAX_GRAPH_FILES = 64;
const MAX_GRAPH_BYTES = 8 * 1024 * 1024;

interface ScriptFile {
  uri: vscode.Uri;
  text: string;
  source: ts.SourceFile;
  snapshot: ts.IScriptSnapshot;
  kind: ts.ScriptKind;
  modules: Map<string, string>;
  toSource?: (span: ts.TextSpan) => ts.TextSpan | undefined;
}

/** 用独立语义工程解析脚本：保留词法作用域、对象成员、import 别名和 re-export。 */
export class ScriptResolver {
  constructor(private readonly paths: PathResolver) {}

  async resolve(
    document: vscode.TextDocument,
    offset: number,
    maxFileSize: number
  ): Promise<ResolveResult | undefined> {
    const text = document.getText();
    if (Buffer.byteLength(text, 'utf8') > maxFileSize) {
      return undefined;
    }
    const kind = docKindOfPath(document.uri.path);
    const projection = kind === 'vue' ? projectTemplate(text, scriptSource(document.uri.path, text), offset) : undefined;
    if (kind === 'vue') {
      const block = blockAt(parseSfcBlocks(text), offset);
      if (!projection && (block?.tag !== 'script' || block.attrs.src)) {
        return undefined;
      }
    } else if (kind !== 'script') {
      return undefined;
    }

    const files = new Map<string, ScriptFile>();
    const add = (uri: vscode.Uri, content: string, projected?: typeof projection): ScriptFile => {
      const kind = scriptKind(uri.path, content);
      const script = projected?.text ?? scriptSource(uri.path, content);
      const source = ts.createSourceFile(uri.path, script, ts.ScriptTarget.Latest, true, kind);
      const file = {
        uri, text: content, source, kind,
        snapshot: ts.ScriptSnapshot.fromString(script), modules: new Map<string, string>(),
        toSource: projected?.toSource
      };
      files.set(uri.path, file);
      return file;
    };
    const entry = add(document.uri, text, projection);
    offset = projection?.offset ?? offset;
    // 非符号位置（注释、普通字符串、空白）无需读取依赖和启动语义工程。
    let token: ts.Node | undefined;
    const visit = (node: ts.Node): void => {
      if (offset < node.getStart(entry.source) || offset > node.end) {
        return;
      }
      token = node;
      ts.forEachChild(node, visit);
    };
    visit(entry.source);
    const specs = moduleSpecifiers(entry.source);
    const pathToken = specs.find((node) => offset > node.getStart() && offset < node.end - 1);
    if (pathToken) {
      const target = await this.paths.resolve(
        pathToken.text, document.uri,
        isStyleSource(pathToken.text) ? ['css', 'scss', 'sass', 'less'] : SCRIPT_EXTS
      );
      if (!target) {
        return undefined;
      }
      const zero = new vscode.Range(0, 0, 0, 0);
      return {
        origin: new vscode.Range(document.positionAt(pathToken.getStart() + 1), document.positionAt(pathToken.end - 1)),
        label: `模块 ${pathToken.text}`,
        targets: [{ uri: target, range: zero, fullRange: zero }]
      };
    }
    const isMemberKey = token && ts.isStringLiteralLike(token)
      && ts.isElementAccessExpression(token.parent) && token.parent.argumentExpression === token;
    if (!token || (!ts.isIdentifier(token) && !isMemberKey)) {
      return undefined;
    }

    let bytes = Buffer.byteLength(text, 'utf8');
    // Map 迭代会包含后续加入的文件；模块绑定在加载前记录，因此支持循环引用。
    for (const file of files.values()) {
      for (const spec of moduleSpecifiers(file.source)) {
        if (isStyleSource(spec.text)) {
          continue;
        }
        const uri = await this.paths.resolve(spec.text, file.uri, SCRIPT_EXTS);
        if (!uri || !['script', 'vue'].includes(docKindOfPath(uri.path) ?? '')) {
          continue;
        }
        if (!files.has(uri.path)) {
          if (files.size >= MAX_GRAPH_FILES || bytes >= MAX_GRAPH_BYTES) {
            continue;
          }
          // 当前工程只补齐本地源码，避免递归解析第三方包及其全部依赖。
          if (uri.path.split('/').includes('node_modules')) {
            continue;
          }
          const content = await this.readText(uri, Math.min(maxFileSize, MAX_GRAPH_BYTES - bytes));
          if (content === undefined) {
            continue;
          }
          bytes += Buffer.byteLength(content, 'utf8');
          add(uri, content);
        }
        file.modules.set(spec.text, uri.path);
      }
    }

    // 只对 import 'vue' 提供响应式类型桥接，业务源码同名函数不受影响。
    const vueTypesPath = `${document.uri.path}.symbolgo-vue.d.ts`;
    const vueTypesSnapshot = ts.ScriptSnapshot.fromString(VUE_SEMANTIC_TYPES);
    const service = ts.createLanguageService({
      getCompilationSettings: () => ({
        allowJs: true, checkJs: true, noLib: true, allowNonTsExtensions: true,
        target: ts.ScriptTarget.Latest, module: ts.ModuleKind.ESNext,
        jsx: ts.JsxEmit.Preserve
      }),
      getScriptFileNames: () => [...files.keys(), vueTypesPath],
      getScriptVersion: () => '1',
      getScriptKind: (name) => name === vueTypesPath ? ts.ScriptKind.TS : files.get(name)?.kind ?? ts.ScriptKind.JS,
      getScriptSnapshot: (name) => name === vueTypesPath ? vueTypesSnapshot : files.get(name)?.snapshot,
      getCurrentDirectory: () => '/',
      getDefaultLibFileName: () => '',
      fileExists: (name) => name === vueTypesPath || files.has(name),
      readFile: (name) => name === vueTypesPath ? VUE_SEMANTIC_TYPES : files.get(name)?.source.text,
      resolveModuleNames: (names, from) => names.map((name) => {
        if (name === 'vue') {
          return { resolvedFileName: vueTypesPath, extension: ts.Extension.Dts };
        }
        const resolvedFileName = files.get(from)?.modules.get(name);
        // 被 import 的 .vue 不是 TS 原生扩展名，必须显式声明其脚本方言。
        const kind = resolvedFileName ? files.get(resolvedFileName)?.kind : undefined;
        const extension = kind === ts.ScriptKind.TS ? ts.Extension.Ts
          : kind === ts.ScriptKind.TSX ? ts.Extension.Tsx
            : kind === ts.ScriptKind.JSX ? ts.Extension.Jsx : ts.Extension.Js;
        return resolvedFileName ? { resolvedFileName, extension } : undefined;
      })
    });
    try {
      const result = service.getDefinitionAndBoundSpan(document.uri.path, offset);
      if (!result?.definitions?.length) {
        return undefined;
      }
      const targets = result.definitions.flatMap((definition) => {
        const file = files.get(definition.fileName);
        if (!file) {
          return [];
        }
        const span = file.toSource ? file.toSource(definition.textSpan) : definition.textSpan;
        if (!span) {
          return [];
        }
        const map = new LineMap(file.text);
        const start = map.positionAt(span.start);
        const end = map.positionAt(span.start + span.length);
        const range = new vscode.Range(start.line, start.character, end.line, end.character);
        return [{ uri: file.uri, range, fullRange: range }];
      });
      const origin = entry.toSource ? entry.toSource(result.textSpan) : result.textSpan;
      return targets.length && origin ? {
        origin: new vscode.Range(
          document.positionAt(origin.start),
          document.positionAt(origin.start + origin.length)
        ),
        label: `脚本符号 ${token.getText(entry.source)}`,
        targets
      } : undefined;
    } finally {
      service.dispose();
    }
  }

  private async readText(uri: vscode.Uri, limit: number): Promise<string | undefined> {
    const open = vscode.workspace.textDocuments.find((doc) => doc.uri.toString() === uri.toString());
    if (open) {
      const text = open.getText();
      return Buffer.byteLength(text, 'utf8') <= limit ? text : undefined;
    }
    try {
      if ((await vscode.workspace.fs.stat(uri)).size > limit) {
        return undefined;
      }
      const bytes = await vscode.workspace.fs.readFile(uri);
      return bytes.byteLength <= limit ? new TextDecoder().decode(bytes) : undefined;
    } catch {
      // 文件删除或暂时不可读只影响该模块，仍可解析当前文件的局部符号。
      return undefined;
    }
  }
}
