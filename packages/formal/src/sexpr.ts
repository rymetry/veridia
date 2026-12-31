import type { SmtExpectedOutput, SmtExpectedSort, SmtScalarValue } from './types.ts';

export type SExpr = string | { readonly text: string } | SExpr[];

const RESERVED = new Set([
  '!', '_', 'as', 'BINARY', 'DECIMAL', 'exists', 'HEXADECIMAL', 'forall',
  'let', 'match', 'NUMERAL', 'par', 'STRING', 'true', 'false',
]);

export function isSimpleSmtIdentifier(name: string): boolean {
  // Z3 は先頭の - と直後の数字を負数として読み、未宣言でも get-value に答える。
  return /^(?!-\d)[A-Za-z~!@$%^&*_=+<>.?/-][A-Za-z0-9~!@$%^&*_=+<>.?/-]*$/.test(name) &&
    !RESERVED.has(name);
}

function decodeString(literal: string): string {
  // バックスラッシュ自身の復号結果を再度エスケープとして解釈しない。
  return literal.slice(1, -1).replace(/""|\\u(?:\{([0-9a-fA-F]{1,5})\}|([0-9a-fA-F]{4}))?/g,
    (token: string, braced: string | undefined, short: string | undefined) => {
      if (token === '""') return '"';
      const code = Number.parseInt(String(braced ?? short), 16);
      if (Number.isNaN(code) || code > 0x2ffff) {
        throw new SyntaxError('SMT 文字列の Unicode エスケープが不正です。');
      }
      return String.fromCodePoint(code);
    });
}

export function parseSExprs(text: string): SExpr[] {
  const parents: SExpr[][] = [];
  let current: SExpr[] = [];
  const token = /[ \t\r\n]|[()]|"[^"\0]*(?:""[^"\0]*)*"|[A-Za-z0-9~!@$%^&*_=+<>.?:#/-]+/gy;
  let consumed = 0;
  for (const [word] of text.matchAll(token)) {
    consumed += word.length;
    if (/^[ \t\r\n]/.test(word)) continue;
    if (word === '(') {
      parents.push(current);
      current = [];
    } else if (word === ')') {
      const parent = parents.pop();
      if (!parent) throw new SyntaxError('SMT の閉じ括弧が過剰です。');
      parent.push(current);
      current = parent;
    } else {
      current.push(word[0] === '"' ? { text: decodeString(word) } : word);
    }
  }
  if (consumed !== text.length) throw new SyntaxError('SMT の字句が不正です。');
  if (parents.length) throw new SyntaxError('SMT の閉じ括弧が不足しています。');
  return current;
}

export function parseSingle(text: string): SExpr {
  const [value, ...extra] = parseSExprs(text);
  if (value === undefined || extra.length) throw new SyntaxError('SMT 応答は S 式 1 個に限ります。');
  return value;
}

export function pairValue(expr: SExpr | undefined, key: string): SExpr {
  if (!Array.isArray(expr)) throw new SyntaxError('SMT 応答には名前と値の組が必要です。');
  const [name, value, ...extra] = expr;
  if (name !== key || value === undefined || extra.length) {
    throw new SyntaxError('SMT 応答の名前と値の組が不正です。');
  }
  return value;
}

function decodeValue(expr: SExpr, sort: SmtExpectedSort): SmtScalarValue {
  const { kind } = sort;
  switch (kind) {
    case 'int': {
      const negative = Array.isArray(expr);
      const digits = negative ? pairValue(expr, '-') : expr;
      if (typeof digits === 'string' && /^(?:0|[1-9]\d*)$/.test(digits)) {
        return { kind, value: negative && digits !== '0' ? '-' + digits : digits };
      }
      break;
    }
    case 'bool':
      if (expr === 'true' || expr === 'false') return { kind, value: expr === 'true' };
      break;
    case 'string':
      if (typeof expr === 'object' && 'text' in expr) return { kind, value: expr.text };
      break;
    case 'enum':
      if (typeof expr === 'string' && isSimpleSmtIdentifier(expr) && sort.symbols.includes(expr)) {
        return { kind, value: expr };
      }
  }
  throw new SyntaxError('モデル値が要求した型に一致しません。');
}

export function decodeTypedModelValues(
  text: string,
  outputs: readonly SmtExpectedOutput[],
): Readonly<Record<string, SmtScalarValue>> {
  const pairs = parseSingle(text);
  if (!Array.isArray(pairs) || pairs.length !== outputs.length) {
    throw new SyntaxError('モデル値の個数が要求と一致しません。');
  }
  return Object.fromEntries(outputs.map(({ name, sort }, index) =>
    [name, decodeValue(pairValue(pairs[index], name), sort)]));
}
