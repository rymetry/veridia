import { TextDecoder } from 'node:util';
import {
  isAlias,
  isMap,
  isNode,
  isScalar,
  isSeq,
  LineCounter,
  parseAllDocuments,
  Scalar,
  type Document,
  type Node,
  type ParsedNode,
  type YAMLError,
  type YAMLWarning,
} from 'yaml';

export type YamlDocument = {
  readonly value: unknown;
  /** RFC 6901 JSON Pointer（"" または "/a/0/b"）から 1 始まりの行番号への対応表。 */
  readonly lines: ReadonlyMap<string, number>;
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
  readonly activeAnchors: Set<Node>;
  aliasExpansions: number;
  rootAliasLine: number | null;
};

/** 指数展開によるリソース枯渇（Billion Laughs）を防ぐためのエイリアス展開上限。 */
const MAX_ALIAS_EXPANSIONS = 100;

/**
 * stringKeys: true ではプレーンな空キーや null / ~ キーも文字列として解釈されるため、
 * YAML 1.2 コアスキーマの null 表現に一致するプレーンキーを明示的に拒否する。
 */
const PLAIN_NULL_KEY = /^(?:~|[Nn]ull|NULL)?$/;
const YAML_DIRECTIVE_LINE = /^\uFEFF?%YAML(?:[ \t]|$)/;
const TAG_DIRECTIVE_LINE = /^\uFEFF?%TAG(?:[ \t]|$)/;
const FRONTMATTER_OPEN = /^---\r?\n/;
const FRONTMATTER_IMMEDIATE_CLOSE = /^---(?:\r?\n|$)/;
const FRONTMATTER_CLOSE = /\r?\n---(?:\r?\n|$)/;

function decodeUtf8(bytes: Uint8Array): DecodeResult {
  try {
    return { ok: true, text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
  } catch {
    return { ok: false, line: null, message: 'UTF-8 として解釈できないバイト列が含まれています' };
  }
}

function offsetToLine(lineCounter: LineCounter, offset: number | undefined): number {
  if (offset === undefined || offset < 0) return 1;
  const { line } = lineCounter.linePos(offset);
  return line >= 1 ? line : 1;
}

function nodeLine(node: Node, lineCounter: LineCounter): number {
  return offsetToLine(lineCounter, node.range?.[0]);
}

function escapePointerSegment(segment: string): string {
  // RFC 6901: ~ を先にエスケープしないと、/ から変換した ~1 の ~ が二重に置換される。
  return segment.replaceAll('~', '~0').replaceAll('/', '~1');
}

function findDirectiveLine(text: string, limitOffset: number, pattern: RegExp): number | null {
  const preludeLines = text.slice(0, limitOffset).split(/\r?\n/);
  for (const [index, lineText] of preludeLines.entries()) {
    if (pattern.test(lineText)) return index + 1;
  }
  return null;
}

function checkDirectives(
  text: string,
  limitOffset: number,
  directives: Document.Parsed['directives'],
): TextYamlParseResult | null {
  if (directives.yaml.explicit === true) {
    return {
      ok: false,
      line: findDirectiveLine(text, limitOffset, YAML_DIRECTIVE_LINE) ?? 1,
      message: '%YAML ディレクティブは許可されていません',
    };
  }
  // %TAG !! tag:yaml.org,2002: のような既定ハンドルの再定義は directives.tags に差分が残らないため、
  // 文書開始前の行を直接走査して検出する。
  const tagLine = findDirectiveLine(text, limitOffset, TAG_DIRECTIVE_LINE);
  if (tagLine !== null) {
    return {
      ok: false,
      line: tagLine,
      message: '%TAG ディレクティブは許可されていません',
    };
  }
  return null;
}

function firstYamlIssue(
  errors: readonly YAMLError[],
  warnings: readonly YAMLWarning[],
  lineCounter: LineCounter,
): TextYamlParseResult | null {
  const issue = errors[0] ?? warnings[0];
  if (issue === undefined) return null;
  return {
    ok: false,
    line: offsetToLine(lineCounter, issue.pos[0]),
    message: issue.message,
  };
}

function isEmptyScalar(contents: ParsedNode): boolean {
  return (
    isScalar(contents) &&
    contents.value === null &&
    contents.type === Scalar.PLAIN &&
    contents.source === ''
  );
}

function walkNode(node: unknown, pointer: string, ctx: WalkContext): WalkResult {
  if (node === null) {
    return { ok: true, value: null };
  }
  if (isNode(node) && node.tag !== undefined) {
    return {
      ok: false,
      line: nodeLine(node, ctx.lineCounter),
      message: `明示的なタグ ${node.tag} は許可されていません`,
    };
  }
  if (isAlias(node)) {
    const aliasLine = nodeLine(node, ctx.lineCounter);
    const target = node.resolve(ctx.doc);
    if (target === undefined) {
      return {
        ok: false,
        line: aliasLine,
        message: `未定義のエイリアス *${node.source} は参照できません`,
      };
    }
    if (ctx.activeAnchors.has(target)) {
      return {
        ok: false,
        line: aliasLine,
        message: `循環エイリアス *${node.source} は許可されていません`,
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
    return { ok: true, value: node.value };
  }
  if (isSeq(node)) {
    ctx.activeAnchors.add(node);
    try {
      const items: unknown[] = [];
      for (const [index, item] of node.items.entries()) {
        const itemPointer = `${pointer}/${index}`;
        if (isNode(item)) {
          ctx.lines.set(itemPointer, nodeLine(item, ctx.lineCounter));
        }
        const itemResult = walkNode(item, itemPointer, ctx);
        if (!itemResult.ok) return itemResult;
        items.push(itemResult.value);
      }
      return { ok: true, value: items };
    } finally {
      ctx.activeAnchors.delete(node);
    }
  }
  if (isMap(node)) {
    ctx.activeAnchors.add(node);
    try {
      const obj: Record<string, unknown> = {};
      const seenKeys = new Set<string>();
      for (const pair of node.items) {
        const keyNode = pair.key;
        const entryLine =
          isNode(keyNode) && keyNode.range != null
            ? offsetToLine(ctx.lineCounter, keyNode.range[0])
            : isNode(pair.value) && pair.value.range != null
              ? offsetToLine(ctx.lineCounter, pair.value.range[0])
              : nodeLine(node, ctx.lineCounter);

        if (!isScalar(keyNode) || typeof keyNode.value !== 'string') {
          return {
            ok: false,
            line: entryLine,
            message: 'マッピングのキーはスカラー文字列である必要があります',
          };
        }
        if (keyNode.tag !== undefined) {
          return {
            ok: false,
            line: entryLine,
            message: `明示的なタグ ${keyNode.tag} は許可されていません`,
          };
        }
        if (keyNode.type === Scalar.PLAIN && PLAIN_NULL_KEY.test(keyNode.source ?? '')) {
          return {
            ok: false,
            line: entryLine,
            message: '空または null のマッピングキーは許可されていません',
          };
        }
        const key = keyNode.value;
        if (seenKeys.has(key)) {
          return {
            ok: false,
            line: entryLine,
            message: `マッピングのキー "${key}" が重複しています`,
          };
        }
        seenKeys.add(key);

        const entryPointer = `${pointer}/${escapePointerSegment(key)}`;
        ctx.lines.set(entryPointer, entryLine);
        const valueResult = walkNode(pair.value, entryPointer, ctx);
        if (!valueResult.ok) return valueResult;

        // __proto__ 等の特殊キーがプロトタイプ汚染や欠落を起こさないよう自前プロパティとして定義する。
        Object.defineProperty(obj, key, {
          value: valueResult.value,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return { ok: true, value: obj };
    } finally {
      ctx.activeAnchors.delete(node);
    }
  }
  return {
    ok: false,
    line: 1,
    message: 'サポートされていない YAML ノードが含まれています',
  };
}

function parseYamlText(text: string): TextYamlParseResult {
  const lineCounter = new LineCounter();
  const docs = parseAllDocuments(text, {
    lineCounter,
    prettyErrors: false,
    strict: true,
    stringKeys: true,
    uniqueKeys: true,
    logLevel: 'silent',
    schema: 'core',
    resolveKnownTags: false,
  });

  if ('empty' in docs) {
    const directiveFailure = checkDirectives(text, text.length, docs.directives);
    if (directiveFailure !== null) return directiveFailure;
    const issue = firstYamlIssue(docs.errors, docs.warnings, lineCounter);
    if (issue !== null) return issue;
    return { ok: false, line: 1, message: 'YAML ファイルが空です' };
  }

  const [doc, secondDoc] = docs;
  if (doc === undefined) {
    return { ok: false, line: 1, message: 'YAML ファイルが空です' };
  }
  if (secondDoc !== undefined) {
    return {
      ok: false,
      line: offsetToLine(lineCounter, secondDoc.range[0]),
      message: '複数の YAML ドキュメントは許可されていません',
    };
  }

  const directiveFailure = checkDirectives(text, doc.range[0], doc.directives);
  if (directiveFailure !== null) return directiveFailure;

  const issue = firstYamlIssue(doc.errors, doc.warnings, lineCounter);
  if (issue !== null) return issue;

  if (doc.contents === null || isEmptyScalar(doc.contents)) {
    return { ok: false, line: 1, message: 'YAML ファイルが空です' };
  }

  const lines = new Map<string, number>();
  lines.set('', nodeLine(doc.contents, lineCounter));

  const walkResult = walkNode(doc.contents, '', {
    doc,
    lineCounter,
    lines,
    activeAnchors: new Set<Node>(),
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

export function parseYamlBytes(bytes: Uint8Array): YamlParseResult {
  const decoded = decodeUtf8(bytes);
  if (!decoded.ok) return decoded;
  return parseYamlText(decoded.text);
}

export function parseFrontmatterBytes(bytes: Uint8Array): YamlParseResult {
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

  const parsed = parseYamlText(frontmatterText);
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
