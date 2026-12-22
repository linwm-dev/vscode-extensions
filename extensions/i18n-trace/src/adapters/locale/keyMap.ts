import * as vscode from 'vscode';
import { KeyMapping } from '../../core/types';
import { maskComments } from '../../util/comments';
import { findObjectLiteralStart } from './JsModuleParser';

/**
 * 解析 key 映射表：嵌套对象的路径是代码中使用的 key，字符串叶子是语言文件中的 key。
 *
 * ```ts
 * export const MESSAGE_KEYS = {
 *   common: { confirm: 'button_confirm_text' }, // t('common.confirm') → button_confirm_text
 * } as const;
 * ```
 *
 * 不复用语言文件的 JSON5 解析：映射表是跳转目标，同名 key 会出现在不同分组里，需要准确的位置；
 * 并且单个无法静态确定的值（展开、函数调用、拼接）只应跳过自己，不能让整张表失效。
 *
 * @returns 找不到完整的对象字面量时返回 undefined（如正在编辑、括号未配平），调用方应保留上一次的结果
 */
export function parseKeyMap(
  uri: vscode.Uri,
  source: string,
  keySeparator: string,
): KeyMapping[] | undefined {
  // 屏蔽注释不改变长度，下面的偏移量可以直接对应原文
  const text = maskComments(source);
  const start = /\.json[c5]?$/i.test(uri.path) ? text.indexOf('{') : findObjectLiteralStart(text);
  if (start === undefined || start < 0) {
    return undefined;
  }

  const mappings: KeyMapping[] = [];
  const toPosition = createPositionResolver(source);
  const end = readObject(text, start, [], (keyPath, sourceKey, from, to) => {
    mappings.push({
      key: keyPath.join(keySeparator),
      sourceKey,
      uri,
      range: new vscode.Range(toPosition(from), toPosition(to)),
      comment: readTrailingComment(source, text, from, to),
    });
  });
  return end === undefined ? undefined : mappings;
}

/**
 * 读取一项行尾的 `//` 备注。
 *
 * 只有这一项独占一行（长 key 可以折行）时，才能确定备注说的是它；
 * 同一行还有其它项或括号时无法判断归属，不读取。
 *
 * @param text 屏蔽注释后的 source，两者偏移量一致
 */
function readTrailingComment(
  source: string,
  text: string,
  from: number,
  to: number,
): string | undefined {
  const lineStart = text.lastIndexOf('\n', from - 1) + 1;
  const newline = text.indexOf('\n', to);
  const lineEnd = newline === -1 ? text.length : newline;
  // 值后面只允许类型断言和逗号
  const code = /^\s*(?:(?:as|satisfies)\s[^,{}]*)?,?/.exec(text.slice(to, lineEnd))?.[0] ?? '';
  if (text.slice(lineStart, from).trim() || text.slice(to + code.length, lineEnd).trim()) {
    return undefined;
  }
  // 没有逗号时 code 会把被屏蔽的备注当成空白一并匹配，因此从最后一个代码字符之后开始找
  const rest = source.slice(to + code.trimEnd().length, lineEnd);
  return /^\s*\/\/+\s*(.*?)\s*$/.exec(rest)?.[1] || undefined;
}

type OnMapping = (keyPath: string[], sourceKey: string, from: number, to: number) => void;

/** 读取 openIndex 处的对象，返回 `}` 之后的位置；括号未配平时返回 undefined。 */
function readObject(
  text: string,
  openIndex: number,
  parents: string[],
  onMapping: OnMapping,
): number | undefined {
  let i = openIndex + 1;
  while (i < text.length) {
    if (/[\s,]/.test(text[i])) {
      i++;
      continue;
    }
    if (text[i] === '}') {
      return i + 1;
    }

    const keyStart = i;
    const key = readKey(text, i);
    const colon = key && skipSpaces(text, key.end);
    if (!key || colon === undefined || text[colon] !== ':') {
      // 展开、计算属性、简写属性、方法：没有静态的 key 或值
      i = skipToNextProperty(text, key ? key.end : i);
      continue;
    }

    const valueStart = skipSpaces(text, colon + 1);
    if (text[valueStart] === '{') {
      const end = readObject(text, valueStart, [...parents, key.value], onMapping);
      if (end === undefined) {
        return undefined;
      }
      i = skipToNextProperty(text, end);
      continue;
    }

    const value = readString(text, valueStart);
    if (value && isValueEnd(text, value.end)) {
      onMapping([...parents, key.value], value.value, keyStart, value.end);
    }
    i = skipToNextProperty(text, value ? value.end : valueStart);
  }
  return undefined;
}

function readKey(text: string, index: number): { value: string; end: number } | undefined {
  const identifier = /[\w$\u0080-\uffff]+/y;
  identifier.lastIndex = index;
  const match = identifier.exec(text);
  return match ? { value: match[0], end: identifier.lastIndex } : readString(text, index);
}

/** 读取字符串字面量；含插值的模板串和未闭合的字符串返回 undefined。 */
function readString(text: string, index: number): { value: string; end: number } | undefined {
  const quote = text[index];
  if (quote !== '"' && quote !== "'" && quote !== '`') {
    return undefined;
  }
  let value = '';
  for (let i = index + 1; i < text.length; i++) {
    if (text[i] === quote) {
      return { value, end: i + 1 };
    }
    if (quote === '`' ? text[i] === '$' && text[i + 1] === '{' : text[i] === '\n') {
      return undefined;
    }
    if (text[i] === '\\') {
      // key 中只会出现引号、反斜杠这类转义，取转义后的字符即可
      i++;
    }
    value += text[i] ?? '';
  }
  return undefined;
}

/** 字符串后面直接结束（允许 `as const` 等类型断言）才是完整的值；`'a' + b` 只是表达式的一部分。 */
function isValueEnd(text: string, index: number): boolean {
  return /^\s*(?:(?:as|satisfies)\s[^,}]*)?[,}]/.test(text.slice(index, index + 200));
}

/** 跳到当前属性之后的 `,` 或所在对象的 `}`，忽略字符串和嵌套括号中的内容。 */
function skipToNextProperty(text: string, index: number): number {
  let depth = 0;
  for (let i = index; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      i = skipQuoted(text, i);
    } else if (ch === '{' || ch === '(' || ch === '[') {
      depth++;
    } else if (depth > 0 && (ch === '}' || ch === ')' || ch === ']')) {
      depth--;
    } else if (depth === 0 && (ch === ',' || ch === '}')) {
      return i;
    }
  }
  return text.length;
}

/** 返回闭合引号的位置 */
function skipQuoted(text: string, index: number): number {
  let i = index + 1;
  while (i < text.length && text[i] !== text[index]) {
    i += text[i] === '\\' ? 2 : 1;
  }
  return i;
}

function skipSpaces(text: string, index: number): number {
  let i = index;
  while (i < text.length && /\s/.test(text[i])) {
    i++;
  }
  return i;
}

/** 偏移量按递增顺序查询，逐行向前推进即可，不需要二分。 */
function createPositionResolver(text: string): (offset: number) => vscode.Position {
  let line = 0;
  let lineStart = 0;
  return (offset) => {
    for (;;) {
      const next = text.indexOf('\n', lineStart);
      if (next === -1 || next >= offset) {
        return new vscode.Position(line, offset - lineStart);
      }
      line++;
      lineStart = next + 1;
    }
  };
}
