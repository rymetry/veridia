import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { expect, onTestFinished, test, vi } from 'vitest';
import { lockedSolverArchives, readSolverArchives } from '../../../tooling/solver-archives.ts';
import {
  extractPinnedTarball,
  PINNED_ARCHIVES_MANIFEST_HASH,
  PINNED_SOLVER_ARCHIVES,
  PINNED_STAGE3_TREE_SHA256,
  treeSha256,
  unpackArchive,
} from '../src/solver-archives.ts';

vi.mock('node:zlib', async (original) => {
  const api = await original<typeof import('node:zlib')>();
  return { ...api, gunzipSync: vi.fn(api.gunzipSync) };
});

test('pins the complete locked dependency tree and the bytes in each npm archive', async () => {
  const locked = await lockedSolverArchives();
  expect(locked.length).toBeGreaterThan(0);
  expect(PINNED_SOLVER_ARCHIVES).toStrictEqual(locked);
  expect(PINNED_ARCHIVES_MANIFEST_HASH)
    .toBe(createHash('sha256').update(JSON.stringify(locked)).digest('hex'));
  const downloads = await readSolverArchives();
  const files: Record<string, string> = {};
  for (const { name, url, integrity } of locked) {
    const bytes = downloads.get(url);
    if (!bytes) throw new Error(url);
    const extracted = unpackArchive(bytes, integrity);
    expect(extracted.has('package.json')).toBe(true);
    for (const [relative, content] of extracted) {
      files[`node_modules/${name}/${relative}`] = createHash('sha256').update(content).digest('hex');
    }
  }
  const expected = createHash('sha256');
  for (const path of Object.keys(files).sort()) expected.update(`${path}\0${files[path]}\n`);
  expect(PINNED_STAGE3_TREE_SHA256).toBe(expected.digest('hex'));
  expect(treeSha256(files)).toBe(PINNED_STAGE3_TREE_SHA256);
}, 200_000);

test.each(['first', 'last'])('rejects a lockfile whose %s document has a syntax error', async (position) => {
  const text = await readFile(new URL('../../../pnpm-lock.yaml', import.meta.url), 'utf8');
  const line = /^lockfileVersion: .*\r?\n/gm;
  const starts = [...text.matchAll(line)];
  expect(starts).toHaveLength(2);
  const { index, 0: duplicate } = starts[position === 'first' ? 0 : 1]!;
  const directory = await mkdtemp(join(tmpdir(), 'lockfile-'));
  onTestFinished(() => rm(directory, { recursive: true }));
  const file = join(directory, 'pnpm-lock.yaml');
  await writeFile(file, text);
  await expect(lockedSolverArchives(file)).resolves.toStrictEqual(PINNED_SOLVER_ARCHIVES);
  await writeFile(file, text.slice(0, index) + duplicate + text.slice(index));
  await expect(lockedSolverArchives(file)).rejects.toMatchObject({ code: 'DUPLICATE_KEY' });
});

function header(path: string, type = '0', size: number | string = 0, prefix = ''): Buffer {
  const block = Buffer.alloc(512);
  block.write(path);
  block.write(size.toString(8).padStart(11, '0'), 124);
  block.write('        ', 148);
  block.write(type, 156);
  block.write('ustar\0' + '00', 257);
  block.write(prefix, 345);
  const checksum = block.reduce((sum, byte) => sum + byte, 0);
  block.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148);
  return block;
}

const end = Buffer.alloc(1024);
const empty = header('package/empty');

test('accepts ustar directories, prefixed paths and files on either side of a block', () => {
  const data = Buffer.alloc(1024, 20);
  const tar = Buffer.concat([
    header('package/', '5'), header('package/lib/', '5'), empty,
    header('lib/exact', '\0', 512, 'package'), data.subarray(0, 512),
    header('package/lib/next', '0', 513), data, end,
  ]);
  let files: ReadonlyMap<string, Buffer> | undefined;
  expect(() => { files = extractPinnedTarball(tar); }).not.toThrow();
  expect(files).toStrictEqual(new Map([
    ['empty', Buffer.alloc(0)],
    ['lib/exact', Buffer.alloc(512, 20)],
    ['lib/next', Buffer.alloc(513, 20)],
  ]));
});

test('applies the uncompressed size limit including headers and end blocks', () => {
  const limit = 128 * 1024 * 1024;
  const tar = Buffer.alloc(limit + 512);
  const length = limit - 1536;
  header('package/a', '0', length).copy(tar);
  let actual: number | undefined;
  expect(() => { actual = extractPinnedTarball(tar.subarray(0, limit)).get('a')?.length; }).not.toThrow();
  expect(actual).toBe(length);
  expect(() => extractPinnedTarball(tar)).toThrow('長さ');
});

test.each(['1', '2', '3', '4', '6', '7', 'x', 'g', 'L', 'K'])(
  'rejects unsupported type %s even when its checksum is valid',
  (type) => {
    expect(() => extractPinnedTarball(Buffer.concat([header('package/a', type), end])))
      .toThrow('未対応');
  },
);

test.each([
  ['other/x', 'package/ 外'],
  ['/package/x', 'package/ 外'],
  ['package/', '相対パス'],
  ['package/file/', '相対パス'],
  ['package//absolute', '相対パス'],
  ['package/./file', '相対パス'],
  ['package/../x', '相対パス'],
  ['package/x/../../outside', '相対パス'],
  ['package/x\\..\\file', '相対パス'],
  ['package/D:/file', '相対パス'],
  ['package/a\0x', '相対パス'],
  ['package/a\0x'.padEnd(100, 'x'), '相対パス'],
])('rejects the entry %j', (name, message) => {
  expect(() => extractPinnedTarball(Buffer.concat([header(name), end]))).toThrow(message);
});

test.each([
  ['checksum', [Buffer.from(empty).fill(48, 148, 154), end], 'チェックサム'],
  ['magic', [Buffer.from(empty).fill(0, 257, 262), end], 'ustar'],
  ['directory data', [header('package/dir/', '5', 1), end], '未対応'],
  ['parent directory', [header('package/dir/..', '5'), end], '相対パス'],
  ['bad octal', [header('package/x', '0', '8'), end], '数値'],
  ['bad octal prefix', [header('package/x', '0', '80'), end], '数値'],
  ['interior space in size', [header('package/x', '0', '0000 0000000'), end], '数値'],
  ['truncated data', [header('package/x', '0', 1025), end], 'データが不足'],
  ['duplicate file', [empty, empty, end], '重複'],
  ['absolute prefix', [header('package/a', '0', 0, '/'), end], 'package/ 外'],
  ['interior NUL in prefix', [header('x', '0', 0, 'package/a\0b'.padEnd(155, 'b')), end], '相対パス'],
  ['missing trailer', [empty], '終端がありません'],
  ['misalignment', [empty, end, Buffer.alloc(1)], '長さ'],
  ['short trailer', [empty, Buffer.alloc(512)], '終端が不正'],
  ['trailing bytes', [empty, end, empty], '終端が不正'],
] as const)('rejects %s', (_name, parts, message) => {
  expect(() => extractPinnedTarball(Buffer.concat(parts))).toThrow(message);
});

test('limits decompression before checking the uncompressed tar length', () => {
  const bytes = gzipSync(Buffer.concat([empty, end]));
  const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
  expect(() => unpackArchive(bytes, integrity)).not.toThrow();
  expect(gunzipSync).toHaveBeenLastCalledWith(bytes, { maxOutputLength: 128 * 1024 * 1024 });
});

test('checks the compressed bytes before gunzip', () => {
  vi.mocked(gunzipSync).mockClear();
  expect(() => unpackArchive(Buffer.from('invalid gzip'), 'sha512-forged')).toThrow('SHA-512');
  expect(gunzipSync).not.toHaveBeenCalled();
});
