import { TextDecoder } from 'node:util';
import {
  Composer,
  CST,
  isAlias,
  isScalar,
  isSeq,
  LineCounter,
  Parser,
  Scalar,
  type Document,
  type ParsedNode,
  type YAMLError,
  type YAMLWarning,
} from 'yaml';

export type YamlDocument = {
  readonly value: unknown;
  readonly lines: ReadonlyMap<string, number>;
};

export type YamlParseOptions = {
  readonly strictInteger?: (pointer: string) => boolean;
};

export type YamlParseResult =
  | { readonly ok: true; readonly document: YamlDocument }
  | { readonly ok: false; readonly line: number | null; readonly message: string };

type TextYamlParseResult =
  | { readonly ok: true; readonly document: YamlDocument }
  | { readonly ok: false; readonly line: number; readonly message: string };

type DecodeResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly line: null; readonly message: string };

type WalkResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly line: number; readonly message: string };

type WalkContext = {
  readonly doc: Document.Parsed;
  readonly lineCounter: LineCounter;
  readonly lines: Map<string, number>;
  readonly strictInteger: ((pointer: string) => boolean) | undefined;
  readonly activeAnchors: Set<ParsedNode>;
  aliasExpansions: number;
  rootAliasLine: number | null;
};

const MAX_ALIAS_EXPANSIONS = 100;
const EMPTY_YAML_MESSAGE = 'YAML ファイルが空です';
const MAX_SAFE_INTEGER_DIGITS = String(Number.MAX_SAFE_INTEGER);
const MAX_SAFE_INTEGER_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MAX_SAFE_INTEGER_LENGTH = BigInt(MAX_SAFE_INTEGER_DIGITS.length);

/**
 * stringKeys: true ではプレーンな空キーや null / ~ キーも文字列として解釈されるため、
 * YAML 1.2 コアスキーマの null 表現に一致するプレーンキーを明示的に拒否する。
 */
const PLAIN_NULL_KEY = /^(?:~|[Nn]ull|NULL)?$/;
const YAML_DIRECTIVE = /^%YAML(?:[ \t]|$)/;
const TAG_DIRECTIVE = /^%TAG(?:[ \t]|$)/;
// YAML 1.2.2 §5.1 (c-printable) に含まれない生の制御文字と非文字を拒否する。
const DISALLOWED_YAML_CHAR =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u0084\u0086-\u009F\uFFFE\uFFFF]/;
const FRONTMATTER_OPEN = /^---\n/;
const FRONTMATTER_IMMEDIATE_CLOSE = /^---(?:\n|$)/;
const FRONTMATTER_CLOSE = /\n---(?:\n|$)/;
const EXACT_RADIX_INT = /^(?:0o[0-7]+|0x[0-9a-fA-F]+)$/;
const DECIMAL_NUMBER =
  /^[+-]?(?:(?<int>[0-9]+)(?:\.(?<frac>[0-9]*))?|\.(?<fracOnly>[0-9]+))(?:[eE](?<exp>[+-]?[0-9]+))?$/;

export function isExactSafeIntegerSource(source: string): boolean {
  if (EXACT_RADIX_INT.test(source)) {
    return BigInt(source) <= MAX_SAFE_INTEGER_BIGINT;
  }
  const match = DECIMAL_NUMBER.exec(source);
  if (match?.groups === undefined) return false;
  const intPart = match.groups.int ?? '';
  const fracPart = match.groups.frac ?? match.groups.fracOnly ?? '';
  const expPart = match.groups.exp;
  const digits = `${intPart}${fracPart}`.replace(/^0+/, '');
  if (digits.length === 0) return true;
  let trailingZeros = 0;
  for (const ch of digits) {
    trailingZeros = ch === '0' ? trailingZeros + 1 : 0;
  }
  const trimmed = digits.slice(0, digits.length - trailingZeros);
  const exp = expPart === undefined ? 0n : BigInt(expPart);
  const powerOfTen = exp - BigInt(fracPart.length) + BigInt(trailingZeros);
  if (powerOfTen < 0n) return false;
  const totalDigits = BigInt(trimmed.length) + powerOfTen;
  if (totalDigits < MAX_SAFE_INTEGER_LENGTH) return true;
  if (totalDigits > MAX_SAFE_INTEGER_LENGTH) return false;
  // MAX_SAFE_INTEGER は末尾が非ゼロのため、右側を 0 埋めした比較は trimmed との直接比較と一致する。
  return trimmed <= MAX_SAFE_INTEGER_DIGITS;
}

function decodeUtf8(bytes: Uint8Array): DecodeResult {
  try {
    // YAML 1.2.2 §5.4 に従い、CRLF と単独 CR をすべて LF へ正規化してから解析する。
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/\r\n?/g, '\n');
    return { ok: true, text };
  } catch {
    return { ok: false, line: null, message: 'UTF-8 として解釈できないバイト列が含まれています' };
  }
}

function offsetToLine(lineCounter: LineCounter, offset: number): number {
  return lineCounter.linePos(offset).line;
}

function nodeLine(node: ParsedNode, lineCounter: LineCounter): number {
  return offsetToLine(lineCounter, node.range[0]);
}

function escapePointerSegment(segment: string): string {
  return segment.replaceAll('~', '~0').replaceAll('/', '~1');
}

function findDisallowedChar(text: string): TextYamlParseResult | null {
  const match = DISALLOWED_YAML_CHAR.exec(text);
  if (match === null) return null;
  const line = text.slice(0, match.index).split('\n').length;
  return {
    ok: false,
    line,
    message: 'YAML 1.2 で許可されていない制御文字が含まれています',
  };
}

function findForbiddenDirective(
  tokens: readonly CST.Token[],
  lineCounter: LineCounter,
): TextYamlParseResult | null {
  for (const token of tokens) {
    if (token.type !== 'directive') continue;
    if (YAML_DIRECTIVE.test(token.source)) {
      return {
        ok: false,
        line: offsetToLine(lineCounter, token.offset),
        message: '%YAML ディレクティブは許可されていません',
      };
    }
    if (TAG_DIRECTIVE.test(token.source)) {
      return {
        ok: false,
        line: offsetToLine(lineCounter, token.offset),
        message: '%TAG ディレクティブは許可されていません',
      };
    }
  }
  return null;
}

type LocatedFailure = {
  readonly offset: number;
  readonly message: string;
};

function findExplicitTag(tokens: readonly CST.Token[]): LocatedFailure | null {
  let found: CST.SourceToken | undefined;
  for (const token of tokens) {
    if (token.type !== 'document') continue;
    CST.visit(token, (item) => {
      const sources = item.sep === undefined ? item.start : [...item.start, ...item.sep];
      found = sources.find((source) => source.type === 'tag');
      if (found !== undefined) return CST.visit.BREAK;
    });
    if (found !== undefined) {
      return {
        offset: found.offset,
        message: '明示的なタグは許可されていません',
      };
    }
  }
  return null;
}

function formatYamlIssue(issue: YAMLError | YAMLWarning): string {
  if (issue.code === 'DUPLICATE_KEY') return 'マッピングのキーが重複しています';
  if (issue.code === 'BAD_DIRECTIVE') return 'YAML ディレクティブは許可されていません';
  return `YAML 構文エラー（${issue.code}）`;
}

function firstYamlIssue(
  errors: readonly YAMLError[],
  warnings: readonly YAMLWarning[],
): LocatedFailure | null {
  let first: YAMLError | YAMLWarning | undefined;
  for (const issue of [...errors, ...warnings]) {
    if (first === undefined || issue.pos[0] < first.pos[0]) {
      first = issue;
    }
  }
  if (first === undefined) return null;
  return {
    offset: first.pos[0],
    message: formatYamlIssue(first),
  };
}

function isEmptyScalar(contents: ParsedNode): boolean {
  return isScalar(contents) && contents.value === null && contents.source === '';
}

function walkNode(node: ParsedNode | null, pointer: string, ctx: WalkContext): WalkResult {
  if (node === null) {
    return { ok: true, value: null };
  }
  if (isAlias(node)) {
    const aliasLine = nodeLine(node, ctx.lineCounter);
    // Composer が構築した Document.Parsed 内のアンカー参照先は常に ParsedNode である。
    const target = node.resolve(ctx.doc) as ParsedNode | undefined;
    if (target === undefined) {
      return {
        ok: false,
        line: aliasLine,
        message: '未定義のエイリアスは参照できません',
      };
    }
    if (ctx.activeAnchors.has(target)) {
      return {
        ok: false,
        line: aliasLine,
        message: '循環エイリアスは許可されていません',
      };
    }
    ctx.aliasExpansions += 1;
    const reportLine = ctx.rootAliasLine ?? aliasLine;
    if (ctx.aliasExpansions > MAX_ALIAS_EXPANSIONS) {
      return {
        ok: false,
        line: reportLine,
        message: `エイリアスの展開回数が上限（${MAX_ALIAS_EXPANSIONS}）を超えました`,
      };
    }
    const previousRootAliasLine = ctx.rootAliasLine;
    if (previousRootAliasLine === null) {
      ctx.rootAliasLine = aliasLine;
    }
    const expanded = walkNode(target, pointer, ctx);
    ctx.rootAliasLine = previousRootAliasLine;
    return expanded;
  }
  if (isScalar(node)) {
    if (
      typeof node.value === 'number' &&
      ctx.strictInteger?.(pointer) === true &&
      !isExactSafeIntegerSource(node.source)
    ) {
      return { ok: true, value: Number.NaN };
    }
    return { ok: true, value: node.value };
  }
  if (isSeq<ParsedNode>(node)) {
    ctx.activeAnchors.add(node);
    try {
      const items: unknown[] = [];
      for (const [index, item] of node.items.entries()) {
        const itemPointer = `${pointer}/${index}`;
        ctx.lines.set(itemPointer, nodeLine(item, ctx.lineCounter));
        const itemResult = walkNode(item, itemPointer, ctx);
        if (!itemResult.ok) return itemResult;
        items.push(itemResult.value);
      }
      return { ok: true, value: items };
    } finally {
      ctx.activeAnchors.delete(node);
    }
  }
  ctx.activeAnchors.add(node);
  try {
    const obj: Record<string, unknown> = {};
    for (const pair of node.items) {
      // stringKeys: true のパースで doc.errors が空なら、すべてのマップキーは文字列スカラーになる。
      const keyNode = pair.key as Scalar.Parsed;
      const entryLine = nodeLine(keyNode, ctx.lineCounter);

      if (keyNode.type === Scalar.PLAIN && PLAIN_NULL_KEY.test(keyNode.source)) {
        return {
          ok: false,
          line: entryLine,
          message: '空または null のマッピングキーは許可されていません',
        };
      }
      const key = String(keyNode.value);
      const entryPointer = `${pointer}/${escapePointerSegment(key)}`;
      ctx.lines.set(entryPointer, entryLine);
      const valueResult = walkNode(pair.value, entryPointer, ctx);
      if (!valueResult.ok) return valueResult;

      // __proto__ 等の特殊キーがプロトタイプ汚染や欠落を起こさないよう自前プロパティとして定義する。
      Object.defineProperty(obj, key, {
        value: valueResult.value,
        enumerable: true,
      });
    }
    return { ok: true, value: obj };
  } finally {
    ctx.activeAnchors.delete(node);
  }
}

function parseYamlText(
  text: string,
  options?: YamlParseOptions,
): TextYamlParseResult {
  const disallowedChar = findDisallowedChar(text);
  if (disallowedChar !== null) return disallowedChar;

  const lineCounter = new LineCounter();
  const tokens = Array.from(new Parser(lineCounter.addNewLine).parse(text));
  const composer = new Composer({
    stringKeys: true,
  });
  const docs = Array.from(composer.compose(tokens));

  if (docs.length === 0) {
    const directiveFailure = findForbiddenDirective(tokens, lineCounter);
    if (directiveFailure !== null) return directiveFailure;
    const streamInfo = composer.streamInfo();
    const issue = firstYamlIssue(streamInfo.errors, streamInfo.warnings);
    if (issue !== null) {
      return {
        ok: false,
        line: offsetToLine(lineCounter, issue.offset),
        message: issue.message,
      };
    }
    return { ok: false, line: 1, message: EMPTY_YAML_MESSAGE };
  }

  const [doc, secondDoc] = docs;
  if (secondDoc !== undefined) {
    return {
      ok: false,
      line: offsetToLine(lineCounter, secondDoc.range[0]),
      message: '複数の YAML ドキュメントは許可されていません',
    };
  }

  const directiveFailure = findForbiddenDirective(tokens, lineCounter);
  if (directiveFailure !== null) return directiveFailure;

  const issue = firstYamlIssue(doc!.errors, doc!.warnings);
  const explicitTag = findExplicitTag(tokens);
  const firstFailure =
    explicitTag !== null && (issue === null || explicitTag.offset <= issue.offset)
      ? explicitTag
      : issue;
  if (firstFailure !== null) {
    return {
      ok: false,
      line: offsetToLine(lineCounter, firstFailure.offset),
      message: firstFailure.message,
    };
  }

  if (doc!.contents === null || isEmptyScalar(doc!.contents)) {
    return { ok: false, line: 1, message: EMPTY_YAML_MESSAGE };
  }

  const lines = new Map<string, number>();
  lines.set('', nodeLine(doc!.contents, lineCounter));

  const walkResult = walkNode(doc!.contents, '', {
    doc: doc!,
    lineCounter,
    lines,
    strictInteger: options?.strictInteger,
    activeAnchors: new Set<ParsedNode>(),
    aliasExpansions: 0,
    rootAliasLine: null,
  });
  if (!walkResult.ok) return walkResult;

  return {
    ok: true,
    document: {
      value: walkResult.value,
      lines,
    },
  };
}

export function parseYamlBytes(bytes: Uint8Array, options?: YamlParseOptions): YamlParseResult {
  const decoded = decodeUtf8(bytes);
  if (!decoded.ok) return decoded;
  return parseYamlText(decoded.text, options);
}

export function parseFrontmatterBytes(
  bytes: Uint8Array,
  options?: YamlParseOptions,
): YamlParseResult {
  const decoded = decodeUtf8(bytes);
  if (!decoded.ok) return decoded;

  const openMatch = FRONTMATTER_OPEN.exec(decoded.text);
  if (openMatch === null) {
    return {
      ok: false,
      line: 1,
      message: 'frontmatter は1行目の --- で開始する必要があります',
    };
  }

  const rest = decoded.text.slice(openMatch[0].length);
  let frontmatterText: string;
  if (FRONTMATTER_IMMEDIATE_CLOSE.test(rest)) {
    frontmatterText = '';
  } else {
    const closeMatch = FRONTMATTER_CLOSE.exec(rest);
    if (closeMatch === null) {
      return {
        ok: false,
        line: 1,
        message: 'frontmatter の閉じ区切り --- が見つかりません',
      };
    }
    frontmatterText = rest.slice(0, closeMatch.index);
  }

  const parsed = parseYamlText(frontmatterText, options);
  if (!parsed.ok) {
    return {
      ok: false,
      line: parsed.line + 1,
      message: parsed.message,
    };
  }

  const shiftedLines = new Map<string, number>();
  for (const [pointer, line] of parsed.document.lines) {
    shiftedLines.set(pointer, line + 1);
  }
  return {
    ok: true,
    document: {
      value: parsed.document.value,
      lines: shiftedLines,
    },
  };
}
