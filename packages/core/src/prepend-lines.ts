import type { Setting } from './layout.ts';

const BYTE_ORDER_MARK = Buffer.from([0xef, 0xbb, 0xbf]);
const UTF16_MARKS = [Buffer.from([0xff, 0xfe]), Buffer.from([0xfe, 0xff])];

/** 1バイトの文字で書いた行を足しても壊れないか。UTF-16 は、改行や英数字があれば必ず 0 のバイトを含む。 */
export function isPrependable(existing: Uint8Array): boolean {
  return !existing.includes(0) && !UTF16_MARKS.some((mark) => mark.equals(existing.subarray(0, 2)));
}

/** 足りない行だけを先頭に足す。Git は後の行を優先するので、利用者の指定がそのまま勝つ。足すものがなければ undefined。 */
export function prependMissingLines(
  existing: Uint8Array,
  settings: readonly Setting[],
): Uint8Array | undefined {
  const current = Buffer.from(existing);
  const start = current.subarray(0, 3).equals(BYTE_ORDER_MARK) ? 3 : 0;
  // 1バイトを1文字として読む。UTF-8 でない行があっても失敗しない。
  const text = current.toString('latin1', start);
  const present = new Set(text.split(/\r?\n/));
  const missing = settings
    .filter(({ equivalents }) => !equivalents?.some((line) => present.has(line)))
    .flatMap(({ lines }) => lines.filter((line) => !present.has(line)));
  if (missing.length === 0) return undefined;
  const lineBreak = /^[^\n]*\r\n/.test(text) ? '\r\n' : '\n';
  const added = Buffer.from(missing.map((line) => line + lineBreak).join(''));
  return Buffer.concat([current.subarray(0, start), added, current.subarray(start)]);
}
