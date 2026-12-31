import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { expect, test } from 'vitest';
import { readJsonInput } from '../src/json-input.ts';
import { contextFor, emptyWorkspace } from './streams.ts';

test('input sources are explicit even when the same text is a file name and valid JSON', async () => {
  const cwd = await emptyWorkspace();
  await writeFile(join(cwd, 'null'), '{"source":"file"}');
  await writeFile(join(cwd, 'broken'), 'true');
  const context = { ...contextFor(cwd), stdin: Readable.from(['{"source":', '"stdin"}']) };
  await expect(readJsonInput(context, { file: 'null' })).resolves.toEqual({ source: 'file' });
  await expect(readJsonInput(context, { inline: 'null' })).resolves.toBeNull();
  await expect(readJsonInput(context, { inline: 'broken' })).rejects.toMatchObject({
    code: 'USAGE', cause: expect.any(SyntaxError),
  });
  await expect(readJsonInput(context, { file: 'true' })).rejects.toMatchObject({
    code: 'READ_FAILED', message: '入力ファイルが見つかりません。',
  });
  await expect(readJsonInput(context, { file: '.' })).rejects.toMatchObject({
    code: 'READ_FAILED', message: '入力ファイルを読み取れませんでした。',
    cause: expect.objectContaining({ code: expect.any(String) }),
  });
  await expect(readJsonInput(context, 'stdin')).resolves.toEqual({ source: 'stdin' });
});

test('a multibyte character may straddle two chunks of stdin', async () => {
  const bytes = Buffer.from('["質問"]');
  const context = { ...contextFor(''), stdin: Readable.from([bytes.subarray(0, 3), bytes.subarray(3)]) };
  await expect(readJsonInput(context, 'stdin')).resolves.toEqual(['質問']);
});

test('a surrogate pair in text stdin can span two chunks', async () => {
  const stdin = Readable.from(['"\ud83d', '\ude03"']);
  await expect(readJsonInput({ cwd: '', stdin }, 'stdin')).resolves.toBe('😃');
});

test('a string cannot complete a truncated byte sequence in stdin', async () => {
  const stdin = Readable.from([Buffer.from([34, 0xe3]), 'text', Buffer.from([0x81, 0x82, 34])]);
  await expect(readJsonInput({ cwd: '', stdin }, 'stdin')).rejects.toMatchObject({ code: 'USAGE' });
});

test.each([
  Buffer.from(''), Buffer.from('{}[]'), Buffer.from('\uFEFF{}'),
  Buffer.from([34, 0xff, 34]), Buffer.from([123, 125, 0xe3]),
])(
  'files and stdin reject malformed JSON or UTF-8: %j',
  async (bytes) => {
    const cwd = await emptyWorkspace();
    await writeFile(join(cwd, 'input.json'), bytes);
    const context = { ...contextFor(cwd), stdin: Readable.from([bytes]) };
    for (const source of [{ file: 'input.json' }, 'stdin'] as const) {
      await expect(readJsonInput(context, source)).rejects.toMatchObject({
        code: 'USAGE', message: '入力には UTF-8 の JSON を指定してください。',
      });
    }
  },
);

test('a stream error discards even a syntactically complete prefix', async () => {
  const cause = new Error('broken stream');
  const stdin = Readable.from((async function* () {
    yield '{}';
    throw cause;
  })());
  await expect(readJsonInput({ cwd: '', stdin }, 'stdin')).rejects.toMatchObject({
    code: 'READ_FAILED', message: '標準入力を読み取れませんでした。', cause,
  });
});
