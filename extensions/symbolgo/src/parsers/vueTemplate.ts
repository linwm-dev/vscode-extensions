import ts from 'typescript';
import { scanTag } from './markupContext.js';
import type { AttrInfo } from './markupContext.js';
import { blockAt, parseSfcBlocks } from './vueParser.js';

interface SourceSpan { start: number; end: number }
interface Binding extends SourceSpan { name: string }
interface TemplateContext {
  expression: SourceSpan;
  bindings: Binding[];
  statements?: boolean;
}

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

/** 从 v-for / v-slot 的绑定模式中取声明名，保留解构别名的原文位置。 */
const parseBindings = (text: string, start: number, end: number): Binding[] => {
  let pattern = text.slice(start, end);
  // v-for 的 (item, index) 转为等长的数组绑定模式。
  pattern = pattern.replace(/^(\s*)\(/, '$1[').replace(/\)(\s*)$/, ']$1');
  const prefix = 'const ';
  const file = ts.createSourceFile('binding.ts', `${prefix}${pattern} = null;`, ts.ScriptTarget.Latest, true);
  const result: Binding[] = [];
  const visit = (node: ts.BindingName): void => {
    if (ts.isIdentifier(node)) {
      const offset = start + node.getStart(file) - prefix.length;
      result.push({ name: node.text, start: offset, end: offset + node.text.length });
    } else {
      for (const element of node.elements) {
        if (ts.isBindingElement(element)) {
          visit(element.name);
        }
      }
    }
  };
  const statement = file.statements[0];
  if (statement && ts.isVariableStatement(statement)) {
    statement.declarationList.declarations.forEach((node) => visit(node.name));
  }
  return result;
};

const forParts = (text: string, attr: AttrInfo): { binding: SourceSpan; source: SourceSpan } | undefined => {
  const value = text.slice(attr.valueStart, attr.valueEnd);
  const match = /\s+(?:in|of)\s+/.exec(value);
  if (!match) {
    return undefined;
  }
  return {
    binding: { start: attr.valueStart, end: attr.valueStart + match.index },
    source: { start: attr.valueStart + match.index + match[0].length, end: attr.valueEnd }
  };
};

/** 插值内跳过字符串和对象花括号，避免字符串中的 `}}` 提前结束表达式。 */
const interpolationEnd = (text: string, start: number, limit: number): number => {
  let depth = 0;
  for (let i = start; i < limit; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      for (i++; i < limit; i++) {
        if (text[i] === '\\') {
          i++;
        } else if (text[i] === quote) {
          break;
        }
      }
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      if (depth === 0 && text[i + 1] === '}') {
        return i;
      }
      depth--;
    }
  }
  return limit;
};

/**
 * 识别 setup 模板中的真实表达式及其局部作用域。
 * 顺序扫描标签栈，v-for / slot 局部名只影响对应子树；普通文本、静态属性和注释不参与。
 */
export const vueTemplateContext = (text: string, offset: number): TemplateContext | undefined => {
  const blocks = parseSfcBlocks(text);
  const template = blockAt(blocks, offset);
  if (template?.tag !== 'template' || (template.attrs.lang && template.attrs.lang !== 'html')
    || !blocks.some((block) => block.tag === 'script' && 'setup' in block.attrs)) {
    return undefined;
  }
  const stack: { name: string; bindings: Binding[]; verbatim: boolean }[] = [];
  const inherited = (): Binding[] => stack.flatMap((entry) => entry.bindings);
  for (let i = template.contentStart; i <= offset && i < template.contentEnd;) {
    if (text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 4);
      i = end < 0 ? template.contentEnd : end + 3;
      continue;
    }
    const verbatim = stack.some((entry) => entry.verbatim);
    if (!verbatim && text.startsWith('{{', i)) {
      const end = interpolationEnd(text, i + 2, template.contentEnd);
      if (offset >= i + 2 && offset <= end) {
        return { expression: { start: i + 2, end }, bindings: inherited() };
      }
      i = end + 2;
      continue;
    }
    if (text[i] !== '<') {
      i++;
      continue;
    }
    const tag = scanTag(text, i);
    if (!tag) {
      i++;
      continue;
    }
    if (tag.closing) {
      const last = stack.map((entry) => entry.name).lastIndexOf(tag.name);
      if (last >= 0) {
        stack.length = last;
      }
      i = tag.tagEnd + 1;
      continue;
    }
    const skip = verbatim || tag.attrs.some((attr) => attr.name === 'v-pre');
    const loopBindings: Binding[] = [];
    const slotBindings: Binding[] = [];
    for (const attr of tag.attrs) {
      if (attr.name === 'v-for') {
        const parts = forParts(text, attr);
        if (parts) {
          loopBindings.push(...parseBindings(text, parts.binding.start, parts.binding.end));
        }
      } else if (attr.name.startsWith('#') || attr.name === 'v-slot' || attr.name.startsWith('v-slot:')) {
        slotBindings.push(...parseBindings(text, attr.valueStart, attr.valueEnd));
      }
    }
    if (!skip) {
      const attr = tag.attrs.find((attr) => attr.wrapper !== 'none'
        && offset >= attr.valueStart && offset <= attr.valueEnd
        && /^(?:v-|:|@|#)/.test(attr.name));
      if (attr) {
        const parts = attr.name === 'v-for' ? forParts(text, attr) : undefined;
        const source = parts && offset >= parts.source.start ? parts.source : undefined;
        // Vue 3 的 v-if 先于同节点 v-for，不能访问该循环的局部名。
        const isSlot = attr.name.startsWith('#') || attr.name === 'v-slot' || attr.name.startsWith('v-slot:');
        // slot 变量作用于插槽内容，不能遮蔽组件自身其他属性的表达式。
        const bindings = source || attr.name === 'v-if' ? inherited()
          : [...inherited(), ...loopBindings, ...(isSlot ? slotBindings : [])];
        return {
          expression: source ?? { start: attr.valueStart, end: attr.valueEnd },
          bindings,
          statements: attr.name.startsWith('@') || attr.name.startsWith('v-on:')
        };
      }
    }
    if (text[tag.tagEnd - 1] !== '/' && !VOID_TAGS.has(tag.name.toLowerCase())) {
      stack.push({ name: tag.name, bindings: [...loopBindings, ...slotBindings], verbatim: skip });
    }
    i = tag.tagEnd + 1;
  }
  return undefined;
};

export interface TemplateProjection {
  text: string;
  offset: number;
  toSource: (span: ts.TextSpan) => ts.TextSpan | undefined;
}

/** 模板表达式追加到独立作用域，所有复制片段都记录原文映射，绝不把合成代码位置返回编辑器。 */
export const projectTemplate = (source: string, script: string, offset: number): TemplateProjection | undefined => {
  const context = vueTemplateContext(source, offset);
  if (!context) {
    return undefined;
  }
  const file = ts.createSourceFile('setup.ts', script, ts.ScriptTarget.Latest, true);
  const wrappers = new Set<string>();
  for (const statement of file.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)
      && statement.moduleSpecifier.text === 'vue') {
      const imports = statement.importClause?.namedBindings;
      if (imports && ts.isNamedImports(imports)) {
        for (const spec of imports.elements) {
          if (['ref', 'shallowRef', 'computed', 'toRef'].includes((spec.propertyName ?? spec.name).text)) {
            wrappers.add(spec.name.text);
          }
        }
      }
    }
  }
  const refs: Binding[] = [];
  for (const statement of file.statements) {
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        const init = declaration.initializer;
        if (ts.isIdentifier(declaration.name) && init && ts.isCallExpression(init)
          && ts.isIdentifier(init.expression) && wrappers.has(init.expression.text)) {
          refs.push({ name: declaration.name.text, start: declaration.name.getStart(file), end: declaration.name.end });
        }
      }
    }
  }
  let unwrap = '__symbolgo_template_unref';
  while (script.includes(unwrap)) {
    unwrap += '_';
  }
  let text = `${script}\nimport { unref as ${unwrap} } from 'vue';\n;((`;
  const mappings: { generated: number; original: number; length: number }[] = [];
  // IIFE 参数接收解包后的 ref；参数定义映射回原始 const，成员则继续追溯源对象属性。
  for (const [index, ref] of refs.entries()) {
    if (index > 0) {
      text += ', ';
    }
    mappings.push({ generated: text.length, original: ref.start, length: ref.end - ref.start });
    text += ref.name;
  }
  text += ') => {\n{\n';
  if (context.statements) {
    // 原生事件提供的 $event 没有源码声明，不能误指向同名脚本变量。
    text += 'let $event;\n';
  }
  // 内层同名局部变量遮蔽外层，避免误跳回 script 中的同名变量。
  const bindings = new Map(context.bindings.map((binding) => [binding.name, binding]));
  for (const binding of bindings.values()) {
    text += 'let ';
    mappings.push({ generated: text.length, original: binding.start, length: binding.end - binding.start });
    text += `${binding.name};\n`;
  }
  if (!context.statements) {
    text += 'void (';
  }
  const generated = text.length;
  const { start, end } = context.expression;
  mappings.push({ generated, original: start, length: end - start });
  text += `${source.slice(start, end)}${context.statements ? '' : ');'}\n}\n})(`;
  text += refs.map((ref) => `${unwrap}(${ref.name})`).join(', ');
  text += ');';
  return {
    text,
    offset: generated + offset - start,
    toSource: (span) => {
      if (span.start + span.length <= script.length) {
        return span;
      }
      const mapping = mappings.find((item) => span.start >= item.generated
        && span.start + span.length <= item.generated + item.length);
      return mapping ? { start: mapping.original + span.start - mapping.generated, length: span.length } : undefined;
    }
  };
};
