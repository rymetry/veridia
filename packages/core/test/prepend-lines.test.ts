import { expect, test } from 'vitest';
import type { Setting } from '../src/layout.ts';
import { isPrependable, prependMissingLines } from '../src/prepend-lines.ts';

const SETTINGS: readonly Setting[] = [
  { lines: ['one', 'two'], equivalents: ['either', 'or'] },
  { lines: ['three'], equivalents: [] },
];

function prepend(existing: string, encoding: BufferEncoding = 'utf8'): string | undefined {
  const result = prependMissingLines(Buffer.from(existing, encoding), SETTINGS);
  return result && Buffer.from(result).toString(encoding);
}

test.each([
  ['an empty file', '', 'one\ntwo\nthree\n'],
  ['existing lines, which stay last so that they win', 'mine\n', 'one\ntwo\nthree\nmine\n'],
  ['a file without a final line break', 'mine', 'one\ntwo\nthree\nmine'],
  ['CRLF in the first line', 'mine\r\nyours\n', 'one\r\ntwo\r\nthree\r\nmine\r\nyours\n'],
  ['CRLF only after the first line', 'mine\nyours\r\n', 'one\ntwo\nthree\nmine\nyours\r\n'],
  ['a carriage return inside the first line', 'mi\rne\n', 'one\ntwo\nthree\nmi\rne\n'],
  ['a byte order mark, which stays first', '\ufeffmine\n', '\ufeffone\ntwo\nthree\nmine\n'],
  ['some of the lines', 'two\n', 'one\nthree\ntwo\n'],
  ['some of the lines with CRLF', 'mine\r\ntwo\r\n', 'one\r\nthree\r\nmine\r\ntwo\r\n'],
  ['a line after a byte order mark', '\ufeffone\n', '\ufefftwo\nthree\none\n'],
  ['an equivalent line', 'mine\nor\n', 'three\nmine\nor\n'],
  ['a line that only contains a setting', '# one\n three\n', 'one\ntwo\nthree\n# one\n three\n'],
])('missing lines are added before %s', (_, existing, expected) => {
  expect(prepend(existing)).toBe(expected);
});

test.each(['three\none\ntwo\n', 'three\r\neither', '\ufeffone\ntwo\nthree\nmine'])(
  'a file that has every setting needs no change: %j',
  (existing) => {
    expect(prepend(existing)).toBeUndefined();
  },
);

test('bytes that are not UTF-8 are kept as they are', () => {
  // Shift_JIS の「設定」。
  const comment = Buffer.from([0x23, 0x90, 0xdd, 0x92, 0xe8, 0x0a]);
  const result = prependMissingLines(comment, SETTINGS);
  expect(Buffer.from(result!)).toEqual(Buffer.concat([Buffer.from('one\ntwo\nthree\n'), comment]));
});

test.each([
  ['an empty file', Buffer.of(), true],
  ['UTF-8 with a byte order mark', Buffer.from('\ufeffmine\n'), true],
  ['one byte of a UTF-16 mark', Buffer.from([0xff]), true],
  ['a UTF-16 mark that is not at the start', Buffer.from([0x23, 0xff, 0xfe]), true],
  ['UTF-16 little endian without a zero byte', Buffer.from([0xff, 0xfe, 0x42, 0x30]), false],
  ['UTF-16 big endian without a zero byte', Buffer.from([0xfe, 0xff, 0x30, 0x42]), false],
  ['UTF-16 without a mark', Buffer.from('dist\n', 'utf16le'), false],
  ['a zero byte at the start', Buffer.from('\0a'), false],
])('whether lines can be added to %s', (_, content, expected) => {
  expect(isPrependable(content)).toBe(expected);
});
