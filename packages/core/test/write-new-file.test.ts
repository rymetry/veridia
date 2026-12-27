import type { FileHandle } from 'node:fs/promises';
import { open } from 'node:fs/promises';
import { beforeEach, expect, test, vi } from 'vitest';
import { nodeFileOps } from '../src/file-ops.ts';

// 権限を絞ってから中身を書くこと、置き換える前にディスクへ届けることは、ファイルの最終状態からは分からない。
// ファイルシステムへの指示の順番で確かめる。
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>()),
  open: vi.fn(),
}));

const content = Buffer.from('content');
const attributes = { mode: 0o600, uid: 11, gid: 22 };
let calls: unknown[][];

/** 指示を記録するだけのファイル。faults に書いた操作は失敗する。 */
function fakeFile(owner: { uid: number; gid: number }, faults: Record<string, Error> = {}): void {
  calls = [];
  const record =
    (name: string, result?: unknown) =>
    async (...args: unknown[]) => {
      // 終わりを待たずに先へ進むと、記録の順番が変わるか、記録が残らない。
      await new Promise((resolve) => setImmediate(resolve));
      calls.push([name, ...args]);
      if (faults[name]) throw faults[name];
      return result;
    };
  const handle = {
    stat: async () => owner,
    chown: record('chown'),
    chmod: record('chmod'),
    writeFile: record('writeFile'),
    sync: record('sync'),
    close: record('close'),
  };
  vi.mocked(open).mockImplementation(record('open', handle) as () => Promise<FileHandle>);
}

const failure = (code: string) => Object.assign(new Error(`${code}: refused`), { code });

beforeEach(() => fakeFile({ uid: 11, gid: 22 }));

test('a new file is written and synced before it is closed', async () => {
  await nodeFileOps.writeNew('new', content, undefined);
  expect(calls).toEqual([
    ['open', 'new', 'wx', undefined],
    ['writeFile', content],
    ['sync'],
    ['close'],
  ]);
});

test('a replacement is private before it has any content', async () => {
  await nodeFileOps.writeNew('new', content, attributes);
  expect(calls).toEqual([
    ['open', 'new', 'wx', 0o600],
    ['chmod', 0o600],
    ['writeFile', content],
    ['sync'],
    ['close'],
  ]);
});

test.each([
  ['user', { uid: 0, gid: 22 }],
  ['group', { uid: 11, gid: 0 }],
])(
  'a different %s is kept, and the mode is set after that because chown can drop bits',
  async (_, owner) => {
    fakeFile(owner);
    await nodeFileOps.writeNew('new', content, attributes);
    expect(calls.map(([name]) => name)).toEqual([
      'open',
      'chown',
      'chmod',
      'writeFile',
      'sync',
      'close',
    ]);
    expect(calls[1]).toEqual(['chown', 11, 22]);
  },
);

test('without the right to change the owner, the file is still written', async () => {
  fakeFile({ uid: 0, gid: 0 }, { chown: failure('EPERM') });
  await nodeFileOps.writeNew('new', content, attributes);
  expect(calls.map(([name]) => name)).toEqual([
    'open',
    'chown',
    'chmod',
    'writeFile',
    'sync',
    'close',
  ]);
});

test.each([
  ['chown', 'EIO', ['open', 'chown', 'close']],
  ['chmod', 'EPERM', ['open', 'chown', 'chmod', 'close']],
  ['writeFile', 'ENOSPC', ['open', 'chown', 'chmod', 'writeFile', 'close']],
  ['sync', 'EIO', ['open', 'chown', 'chmod', 'writeFile', 'sync', 'close']],
])('a failure of %s is reported, and the file is closed', async (name, code, expected) => {
  const error = failure(code);
  fakeFile({ uid: 0, gid: 0 }, { [name]: error });
  await expect(nodeFileOps.writeNew('new', content, attributes)).rejects.toBe(error);
  expect(calls.map(([call]) => call)).toEqual(expected);
});
