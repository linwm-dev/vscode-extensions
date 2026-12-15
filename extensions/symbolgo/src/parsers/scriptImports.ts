import ts from 'typescript';
import { moduleSpecifiers } from './scriptSource.js';

/**
 * 轻量的 import 语句解析。
 *
 * 只需要“本地名 -> 模块路径”这一层信息，用来判断：
 * - 组件是否已经被当前文件 import（决定是否让内置 JS/TS 跳转接管）；
 * - `styles.foo` 中的 `styles` 是否指向某个样式文件；
 * - 当前文件直接关联了哪些样式文件。
 */

export interface ImportBinding {
  /** 本地绑定名；副作用导入没有绑定名 */
  local: string;
  /** 原始模块路径，未做解析 */
  source: string;
  /** import 语句在源码中的偏移，便于排序或调试 */
  offset: number;
}

export interface ScriptImports {
  bindings: ImportBinding[];
  /** 所有被引入的模块路径，含副作用导入 */
  sources: string[];
}

/** 解析脚本中的 import / require，返回绑定表与全部模块路径。 */
export function parseScriptImports(source: string): ScriptImports {
  const bindings: ImportBinding[] = [];
  const file = ts.createSourceFile('script.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const specs = moduleSpecifiers(file);
  const add = (local: string, from: string, offset: number): void => {
    bindings.push({ local, source: from, offset });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const clause = node.importClause;
      const from = node.moduleSpecifier.text;
      const offset = node.getStart(file);
      if (clause?.name) {
        add(clause.name.text, from, offset);
      }
      if (clause?.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          add(clause.namedBindings.name.text, from, offset);
        } else {
          for (const element of clause.namedBindings.elements) {
            add(element.name.text, from, offset);
          }
        }
      }
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      // 只在当前初始化表达式内找模块，避免前一条 const 抢走后一条 import 的绑定。
      const imports = specs.filter((spec) => spec.pos >= node.initializer!.pos && spec.end <= node.initializer!.end);
      if (imports.length === 1) {
        add(node.name.text, imports[0].text, node.getStart(file));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return { bindings, sources: [...new Set(specs.map((spec) => spec.text))] };
}

/**
 * 解析 import 子句中的本地绑定名。
 * 支持 `Foo`、`* as ns`、`{ a, b as c }`、`type` 修饰以及它们的组合。
 */
export function parseImportClause(clause: string): string[] {
  const locals: string[] = [];
  const text = clause.replace(/^\s*type\s+/, '').trim();
  if (!text) {
    return locals;
  }

  const braceStart = text.indexOf('{');
  const head = braceStart === -1 ? text : text.slice(0, braceStart);
  const braces = braceStart === -1 ? '' : text.slice(braceStart + 1, text.lastIndexOf('}'));

  for (const piece of head.split(',')) {
    const t = piece.trim();
    if (!t) {
      continue;
    }
    const ns = /^\*\s+as\s+([A-Za-z0-9_$]+)$/.exec(t);
    if (ns) {
      locals.push(ns[1]);
      continue;
    }
    if (/^[A-Za-z0-9_$]+$/.test(t)) {
      locals.push(t);
    }
  }

  for (const piece of braces.split(',')) {
    const t = piece.trim().replace(/^type\s+/, '');
    if (!t) {
      continue;
    }
    const aliased = /^[\w$]+\s+as\s+([A-Za-z0-9_$]+)$/.exec(t);
    if (aliased) {
      locals.push(aliased[1]);
      continue;
    }
    if (/^[A-Za-z0-9_$]+$/.test(t)) {
      locals.push(t);
    }
  }

  return locals;
}
