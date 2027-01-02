import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { expect, test } from 'vitest';
import { type JsonSource, readJsonInput } from '../src/json-input.ts';
import { contextFor, emptyWorkspace } from './streams.ts';

const invalidJson = {
  code: 'USAGE', message: '入力には UTF-8 の JSON を指定してください。',
  cause: expect.any(SyntaxError),
};
const invalidBytes = {
  code: 'USAGE', message: '入力には UTF-8 の JSON を指定してください。',
  cause: expect.objectContaining({ name: 'TypeError', code: 'ERR_ENCODING_INVALID_ENCODED_DATA' }),
};

test('input sources are explicit even when the same text is a file name and valid JSON', async () => {
  const cwd = await emptyWorkspace();
  await writeFile(join(cwd, 'null'), '{"source":"file"}');
  await writeFile(join(cwd, 'broken'), 'true');
  const context = { ...contextFor(cwd), stdin: Readable.from(['{"source":', '"stdin"}']) };
  await expect(readJsonInput(context, { file: 'null' })).resolves.toEqual({ source: 'file' });
  await expect(readJsonInput(context, { inline: 'null' })).resolves.toBeNull();
  await expect(readJsonInput(context, { inline: 'broken' })).rejects.toMatchObject(invalidJson);
  await expect(readJsonInput(context, { file: 'true' })).rejects.toMatchObject({
    code: 'READ_FAILED', message: '入力ファイルが見つかりません。',
    cause: { code: 'ENOENT' },
  });
  await expect(readJsonInput(context, { file: '.' })).rejects.toMatchObject({
    code: 'READ_FAILED', message: '入力ファイルを読み取れませんでした。',
    cause: { code: 'EISDIR' },
  });
  await expect(readJsonInput(context, 'stdin')).resolves.toEqual({ source: 'stdin' });
});

test('reusing a stdin buffer cannot turn malformed input into valid JSON', async () => {
  const stdin = Readable.from((function* () {
    const bytes = Buffer.from('x');
    yield bytes;
    bytes.write('1');
    yield bytes;
  })(), { highWaterMark: 0 });
  await expect(readJsonInput({ cwd: '', stdin }, 'stdin')).rejects.toMatchObject(invalidJson);
});

test.each([
  { chunks: ['1', undefined, '2'] },
  { chunks: [{ a: 1 }] },
  { chunks: [new Uint16Array([0x7d7b])] },
])('stdin rejects a non-text, non-byte chunk: $chunks', async ({ chunks }) => {
  const stdin = Readable.from(chunks);
  await expect(readJsonInput({ cwd: '', stdin }, 'stdin')).rejects.toMatchObject({
    code: 'READ_FAILED', message: '標準入力を読み取れませんでした。',
    cause: { name: 'TypeError', message: expect.stringContaining('Uint8Array') },
  });
});

test('stdin accepts text interleaved with Uint8Array and Buffer chunks', async () => {
  const stdin = Readable.from([new Uint8Array([34, 97]), '日', Buffer.from('本"')]);
  await expect(readJsonInput({ cwd: '', stdin }, 'stdin')).resolves.toBe('a日本');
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

test.each(['stdin', 'inline'])('%s rejects raw lone surrogates but allows JSON escapes', async (kind) => {
  const read = (text: string) => readJsonInput(
    { cwd: '', stdin: Readable.from([text]) },
    kind === 'stdin' ? 'stdin' : { inline: text },
  );
  for (const unit of ['\ud800', '\udfff']) {
    await expect(read('"' + unit + '"')).rejects.toMatchObject({
      code: 'USAGE', message: '入力には UTF-8 の JSON を指定してください。',
      cause: { name: 'TypeError', message: expect.stringContaining('サロゲート') },
    });
    await expect(read(JSON.stringify(unit))).resolves.toBe(unit);
  }
});

test('a string cannot complete a truncated byte sequence in stdin', async () => {
  const stdin = Readable.from([Buffer.from([34, 0xe3]), 'text', Buffer.from([0x81, 0x82, 34])]);
  await expect(readJsonInput({ cwd: '', stdin }, 'stdin')).rejects.toMatchObject(invalidBytes);
});

test.each([
  [Buffer.from(''), invalidJson],
  [Buffer.from('{}[]'), invalidJson],
  [Buffer.from('\uFEFF{}'), invalidJson],
  [Buffer.from([34, 0xff, 34]), invalidBytes],
  [Buffer.from([123, 125, 0xe3]), invalidBytes],
])(
  'files and stdin reject malformed JSON or UTF-8: %j',
  async (bytes, expected) => {
    const cwd = await emptyWorkspace();
    await writeFile(join(cwd, 'input.json'), bytes);
    const context = { ...contextFor(cwd), stdin: Readable.from([bytes]) };
    for (const source of [{ file: 'input.json' }, 'stdin'] satisfies JsonSource[]) {
      await expect(readJsonInput(context, source)).rejects.toMatchObject(expected);
    }
  },
);

test.each(['{}', Buffer.from([0xff])])('a stream error takes priority over the prefix: %j', async (prefix) => {
  const cause = new Error('broken stream');
  const stdin = Readable.from((async function* () {
    yield prefix;
    throw cause;
  })(), { highWaterMark: 0 });
  await expect(readJsonInput({ cwd: '', stdin }, 'stdin')).rejects.toMatchObject({
    code: 'READ_FAILED', message: '標準入力を読み取れませんでした。', cause,
  });
});

test('a later text chunk cannot replace a byte decoding error with a JSON syntax error', async () => {
  const stdin = Readable.from([Buffer.from([0xff]), '{}']);
  await expect(readJsonInput({ cwd: '', stdin }, 'stdin')).rejects.toMatchObject(invalidBytes);
});

test('preserves standard JSON number parsing by default and rejects rounded non-integers only when strictInteger is enabled', async () => {
  const cwd = await emptyWorkspace();
  const text = '{"zero":1e-324,"two":2.00000000000000001,"big":9007199254740992,"ok":9007199254740991,"frac":0.5,"text":"1e-324"}';
  await writeFile(join(cwd, 'nums.json'), text);
  const context = { ...contextFor(cwd), stdin: Readable.from([text]) };
  await expect(readJsonInput(context, { inline: text })).resolves.toStrictEqual({
    zero: 0, two: 2, big: 9007199254740992, ok: 9007199254740991, frac: 0.5, text: '1e-324',
  });
  for (const source of [{ inline: text }, { file: 'nums.json' }, 'stdin'] satisfies JsonSource[]) {
    const strict = await readJsonInput({ ...context, stdin: Readable.from([text]) }, source, { strictInteger: true });
    expect(strict).toStrictEqual({
      zero: Number.NaN, two: Number.NaN, big: Number.NaN, ok: 9007199254740991, frac: Number.NaN, text: '1e-324',
    });
  }
});
