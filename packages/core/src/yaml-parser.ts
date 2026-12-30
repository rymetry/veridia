import { TextDecoder } from 'node:util';
import {
  Composer,
  isAlias,
  isScalar,
  isSeq,
  LineCounter,
  Parser,
  Scalar,
  type Alias,
  type CST,
  type Document,
  type ParsedNode,
  type YAMLError,
  type YAMLMap,
  type YAMLSeq,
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
  | { readonly ok: false; readonly offset: number; readonly message: string };

type WalkContext = {
  readonly doc: Document.Parsed;
  readonly lineCounter: LineCounter;
  readonly lines: Map<string, number>;
  readonly strictInteger: YamlParseOptions['strictInteger'];
};

type CollectionFrame = {
  readonly pointer: string;
  readonly rootAliasOffset: number | null;
  index: number;
} & (
  | { readonly kind: 'sequence'; readonly node: YAMLSeq.Parsed; readonly value: unknown[] }
  | { readonly kind: 'map'; readonly node: YAMLMap.Parsed; readonly value: Record<string, unknown> }
);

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
// YAML 1.2.2 §5.1・§5.2 に従い、引用符内（nb-json）は生 C0 制御文字のみ拒否し、
// 引用符外（c-printable - c-byte-order-mark）は DEL・C1（NEL 除く）・BOM・非文字も拒否する。
const DISALLOWED_QUOTED_CHAR = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/;
const DISALLOWED_UNQUOTED_CHAR =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u0084\u0086-\u009F\uFEFF\uFFFE\uFFFF]/;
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

type LocatedFailure = {
  readonly offset: number;
  readonly message: string;
};

type CstScanResult = {
  readonly disallowedChar: LocatedFailure | null;
  readonly forbiddenDirective: LocatedFailure | null;
  readonly explicitTag: LocatedFailure | null;
};

function earliestFailure(
  ...candidates: readonly (LocatedFailure | null)[]
): LocatedFailure | null {
  let first: LocatedFailure | null = null;
  for (const candidate of candidates) {
    if (candidate !== null && (first === null || candidate.offset < first.offset)) {
      first = candidate;
    }
  }
  return first;
}

function recordDisallowedChar(
  current: LocatedFailure | null,
  source: string,
  baseOffset: number,
  pattern: RegExp,
): LocatedFailure | null {
  const match = pattern.exec(source);
  if (match === null) return current;
  return earliestFailure(current, {
    offset: baseOffset + match.index,
    message: 'YAML 1.2 で許可されていない制御文字が含まれています',
  });
}

function scanCst(tokens: readonly CST.Token[]): CstScanResult {
  let disallowedChar: LocatedFailure | null = null;
  let forbiddenDirective: LocatedFailure | null = null;
  let explicitTag: LocatedFailure | null = null;

  const queue: CST.Token[] = [...tokens];
  function enqueue(children: readonly CST.Token[] | undefined): void {
    if (children === undefined) return;
    for (const child of children) queue.push(child);
  }

  for (const token of queue) {
    if (token.type === 'document') {
      enqueue(token.start);
      if (token.value !== undefined) queue.push(token.value);
      enqueue(token.end);
      continue;
    }
    if (
      token.type === 'block-map' ||
      token.type === 'block-seq' ||
      token.type === 'flow-collection'
    ) {
      for (const item of token.items) {
        enqueue(item.start);
        if (item.key !== undefined && item.key !== null) queue.push(item.key);
        enqueue(item.sep);
        if (item.value !== undefined) queue.push(item.value);
      }
      if (token.type === 'flow-collection') {
        enqueue(token.end);
      }
      continue;
    }
    if (token.type === 'block-scalar') {
      let sourceOffset = token.offset;
      for (const prop of token.props) {
        queue.push(prop);
        sourceOffset += (prop as CST.SourceToken).source.length;
      }
      disallowedChar = recordDisallowedChar(
        disallowedChar,
        token.source,
        sourceOffset,
        DISALLOWED_UNQUOTED_CHAR,
      );
      continue;
    }
    if (token.type === 'single-quoted-scalar' || token.type === 'double-quoted-scalar') {
      disallowedChar = recordDisallowedChar(
        disallowedChar,
        token.source,
        token.offset,
        DISALLOWED_QUOTED_CHAR,
      );
      enqueue(token.end);
      continue;
    }
    if (token.type === 'directive') {
      if (YAML_DIRECTIVE.test(token.source)) {
        forbiddenDirective = earliestFailure(forbiddenDirective, {
          offset: token.offset,
          message: '%YAML ディレクティブは許可されていません',
        });
      } else if (TAG_DIRECTIVE.test(token.source)) {
        forbiddenDirective = earliestFailure(forbiddenDirective, {
          offset: token.offset,
          message: '%TAG ディレクティブは許可されていません',
        });
      }
    } else if (token.type === 'tag') {
      explicitTag = earliestFailure(explicitTag, {
        offset: token.offset,
        message: '明示的なタグは許可されていません',
      });
    }
    disallowedChar = recordDisallowedChar(
      disallowedChar,
      token.source,
      token.offset,
      DISALLOWED_UNQUOTED_CHAR,
    );
    if ('end' in token) enqueue(token.end);
  }

  return { disallowedChar, forbiddenDirective, explicitTag };
}

function formatYamlIssue(issue: YAMLError | YAMLWarning): string {
  if (issue.code === 'DUPLICATE_KEY') return 'マッピングのキーが重複しています';
  if (issue.code === 'BAD_DIRECTIVE') return 'YAML ディレクティブは許可されていません';
  return `YAML 構文エラー（${issue.code}）`;
}

function firstYamlIssue(doc: Document.Parsed): LocatedFailure | null {
  let first: YAMLError | YAMLWarning | undefined;
  for (const issues of [doc.errors, doc.warnings]) {
    for (const issue of issues) {
      if (first === undefined || issue.pos[0] < first.pos[0]) {
        first = issue;
      }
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

function walkNode(root: ParsedNode, ctx: WalkContext): WalkResult {
  const stack: CollectionFrame[] = [];
  let aliasExpansions = 0;

  function startNode(
    node: ParsedNode | null,
    pointer: string,
    rootAliasOffset: number | null,
  ): WalkResult {
    if (node === null) return { ok: true, value: null };
    if (isAlias(node)) {
      const aliasOffset = node.range[0];
      // Composer が構築した文書内の参照先は、解析済みのスカラーかコレクションに限られる。
      const target = node.resolve(ctx.doc) as Exclude<ParsedNode, Alias> | undefined;
      if (target === undefined) {
        return {
          ok: false,
          offset: aliasOffset,
          message: '未定義のエイリアスは参照できません',
        };
      }
      if (stack.some((frame) => frame.node === target)) {
        return {
          ok: false,
          offset: aliasOffset,
          message: '循環エイリアスは許可されていません',
        };
      }
      rootAliasOffset ??= aliasOffset;
      aliasExpansions += 1;
      if (aliasExpansions > MAX_ALIAS_EXPANSIONS) {
        return {
          ok: false,
          offset: rootAliasOffset,
          message: `エイリアスの展開回数が上限（${MAX_ALIAS_EXPANSIONS}）を超えました`,
        };
      }
      node = target;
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
      const value: unknown[] = [];
      stack.push({ kind: 'sequence', node, value, pointer, rootAliasOffset, index: 0 });
      return { ok: true, value };
    }
    const value: Record<string, unknown> = {};
    stack.push({ kind: 'map', node, value, pointer, rootAliasOffset, index: 0 });
    return { ok: true, value };
  }

  const result = startNode(root, '', null);
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.index === frame.node.items.length) {
      stack.pop();
      continue;
    }

    const index = frame.index++;
    if (frame.kind === 'sequence') {
      const item = frame.node.items[index]!;
      const pointer = `${frame.pointer}/${index}`;
      ctx.lines.set(pointer, nodeLine(item, ctx.lineCounter));
      const child = startNode(item, pointer, frame.rootAliasOffset);
      if (!child.ok) return child;
      frame.value.push(child.value);
      continue;
    }

    const pair = frame.node.items[index]!;
    // stringKeys: true のパースで doc.errors が空なら、すべてのマップキーは文字列スカラーになる。
    const keyNode = pair.key as Scalar.Parsed;
    if (keyNode.type === Scalar.PLAIN && PLAIN_NULL_KEY.test(keyNode.source)) {
      return {
        ok: false,
        offset: keyNode.range[0],
        message: '空または null のマッピングキーは許可されていません',
      };
    }
    const key = String(keyNode.value);
    const pointer = `${frame.pointer}/${escapePointerSegment(key)}`;
    ctx.lines.set(pointer, nodeLine(keyNode, ctx.lineCounter));
    const child = startNode(pair.value, pointer, frame.rootAliasOffset);
    if (!child.ok) return child;

    // __proto__ 等の特殊キーがプロトタイプ汚染や欠落を起こさないよう自前プロパティとして定義する。
    Object.defineProperty(frame.value, key, { value: child.value, enumerable: true });
  }
  return result;
}

function parseYamlText(
  text: string,
  options?: YamlParseOptions,
): TextYamlParseResult {
  const lineCounter = new LineCounter();
  const tokens = Array.from(new Parser(lineCounter.addNewLine).parse(text));
  const composer = new Composer({
    stringKeys: true,
    resolveKnownTags: false,
  });
  const docs = Array.from(composer.compose(tokens, true, text.length));
  // forceDoc を指定すると空の入力でも先頭の文書が生成される。
  const firstDoc = docs[0]!;
  const lines = new Map<string, number>();
  let walkResult: WalkResult | null = null;
  if (
    firstDoc.errors.length === 0 &&
    firstDoc.contents !== null &&
    !isEmptyScalar(firstDoc.contents)
  ) {
    lines.set('', nodeLine(firstDoc.contents, lineCounter));
    walkResult = walkNode(firstDoc.contents, {
      doc: firstDoc,
      lineCounter,
      lines,
      strictInteger: options?.strictInteger,
    });
  }

  const cst = scanCst(tokens);
  const secondDoc = docs[1];
  const secondDocFailure: LocatedFailure | null =
    secondDoc === undefined
      ? null
      : {
          offset: secondDoc.range[0],
          message: '複数の YAML ドキュメントは許可されていません',
        };
  const yamlIssue = firstYamlIssue(firstDoc);

  const walkFailure: LocatedFailure | null =
    walkResult !== null && !walkResult.ok
      ? { offset: walkResult.offset, message: walkResult.message }
      : null;

  const firstFailure = earliestFailure(
    cst.disallowedChar,
    cst.forbiddenDirective,
    cst.explicitTag,
    secondDocFailure,
    yamlIssue,
    walkFailure,
  );
  if (firstFailure !== null) {
    return {
      ok: false,
      line: offsetToLine(lineCounter, firstFailure.offset),
      message: firstFailure.message,
    };
  }

  if (walkResult === null || !walkResult.ok) {
    return { ok: false, line: 1, message: EMPTY_YAML_MESSAGE };
  }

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
