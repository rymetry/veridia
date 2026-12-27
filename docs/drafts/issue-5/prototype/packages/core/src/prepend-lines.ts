import type {Setting} from './layout.ts';
const BYTE_ORDER_MARK = Buffer.from([0xef, 0xbb, 0xbf]);
/** UTF-16 など、1バイトの行を足すと壊れる内容。UTF-8 には 0xfe と 0xff が現れない。 */
export const isPrependable = (existing: Uint8Array | undefined) => existing === undefined || !(existing.includes(0) || existing[0] === 0xfe || existing[0] === 0xff);
/** 足りない行だけを先頭に足す。後に書かれた利用者の指定が優先される。変更が要らなければ undefined。 */
export function prependMissingLines(existing: Uint8Array | undefined, settings: readonly Setting[]): Uint8Array | undefined {
  const current = Buffer.from(existing ?? []);
  const start = current.subarray(0, 3).equals(BYTE_ORDER_MARK) ? 3 : 0;
  // 1バイトを1文字として読むと、UTF-8 でない行があっても失わない。
  const present = new Set(current.subarray(start).toString('latin1').split(/\r?\n/));
  const missing = settings.flatMap(({lines, equivalents}) => (equivalents.some((line) => present.has(line)) ? [] : lines.filter((line) => !present.has(line))));
  if (missing.length === 0) return undefined;
  const firstBreak = current.indexOf(0x0a);
  const lineBreak = firstBreak > 0 && current[firstBreak - 1] === 0x0d ? '\r\n' : '\n';
  return Buffer.concat([current.subarray(0, start), Buffer.from(missing.map((line) => line + lineBreak).join('')), current.subarray(start)]);
}
