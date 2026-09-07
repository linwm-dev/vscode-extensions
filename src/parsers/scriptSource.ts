import ts from 'typescript';
import { parseSfcBlocks } from './vueParser.js';

/** Vue 仅保留脚本，其他区域等长替换为空白，确保语义引擎的位置仍指向原文。 */
export const scriptSource = (path: string, text: string): string => {
  if (!path.toLowerCase().endsWith('.vue')) {
    return text;
  }
  const blocks = parseSfcBlocks(text).filter(
    (block) => block.tag === 'script' && !block.attrs.src
  );
  let offset = 0;
  let result = '';
  for (const block of blocks) {
    result += text.slice(offset, block.contentStart).replace(/[^\r\n]/g, ' ');
    result += text.slice(block.contentStart, block.contentEnd);
    offset = block.contentEnd;
  }
  return result + text.slice(offset).replace(/[^\r\n]/g, ' ');
};

export const scriptKind = (path: string, text: string): ts.ScriptKind => {
  if (path.toLowerCase().endsWith('.vue')) {
    const langs = parseSfcBlocks(text)
      .filter((block) => block.tag === 'script')
      .map((block) => block.attrs.lang);
    return langs.includes('tsx') ? ts.ScriptKind.TSX
      : langs.includes('ts') ? ts.ScriptKind.TS : ts.ScriptKind.JSX;
  }
  return /\.(?:ts|mts|cts)$/i.test(path) ? ts.ScriptKind.TS
    : /\.tsx$/i.test(path) ? ts.ScriptKind.TSX : ts.ScriptKind.JSX;
};

/** 收集真实语法节点中的模块路径，避免把注释、字符串内容误当成 import。 */
export const moduleSpecifiers = (source: ts.SourceFile): ts.StringLiteralLike[] => {
  const result: ts.StringLiteralLike[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
      && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      result.push(node.moduleSpecifier);
    } else if (ts.isCallExpression(node) && node.arguments.length === 1
      && (node.expression.kind === ts.SyntaxKind.ImportKeyword
        || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
      && ts.isStringLiteralLike(node.arguments[0])) {
      result.push(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return result;
};
