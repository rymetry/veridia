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

/** 指示を記録するだけのファイル。faults に書いた操作は、その回数だけ失敗する。 */
function fakeFile(
  owner: { uid: number; gid: number },
  faults: Readonly<Record<string, readonly Error[]>> = {},
): void {
  const remaining = new Map(Object.entries(faults).map(([name, errors]) => [name, [...errors]]));
  calls = [];
  let running = 0;
  const record =
    (name: string, result?: unknown) =>
    async (...args: unknown[]) => {
      // 前の指示の終わりを待たずに先へ進んだことも、記録に残す。
      if (running > 0) calls.push(['overlap', name]);
      running += 1;
      await new Promise((resolve) => setImmediate(resolve));
      running -= 1;
      calls.push([name, ...args]);
      const fault = remaining.get(name)?.shift();
      if (fault) throw fault;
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

test.each([
  ['the owner', 'EPERM', 1],
  ['the owner', 'EINVAL', 1],
  ['the owner and the group', 'EPERM', 2],
  ['the owner and the group', 'EINVAL', 2],
])(
  'when %s cannot be changed (%s), the group is still tried, and the file is written',
  async (_, code, times) => {
    fakeFile({ uid: 33, gid: 44 }, { chown: Array.from({ length: times }, () => failure(code)) });
    await expect(nodeFileOps.writeNew('new', content, attributes)).resolves.toBeUndefined();
    expect(calls).toEqual([
      ['open', 'new', 'wx', 0o600],
      ['chown', 11, 22],
      ['chown', 33, 22],
      ['chmod', 0o600],
      ['writeFile', content],
      ['sync'],
      ['close'],
    ]);
  },
);

test.each([
  ['chown', 'EIO', ['open', 'chown', 'close']],
  ['chmod', 'EPERM', ['open', 'chown', 'chmod', 'close']],
  ['writeFile', 'ENOSPC', ['open', 'chown', 'chmod', 'writeFile', 'close']],
  ['sync', 'EIO', ['open', 'chown', 'chmod', 'writeFile', 'sync', 'close']],
])('a failure of %s is reported, and the file is closed', async (name, code, expected) => {
  const error = failure(code);
  fakeFile({ uid: 0, gid: 0 }, { [name]: [error] });
  await expect(nodeFileOps.writeNew('new', content, attributes)).rejects.toBe(error);
  expect(calls.map(([call]) => call)).toEqual(expected);
});

test('a failure to close is reported, unless there is an earlier failure to report', async () => {
  const [full, broken] = [failure('ENOSPC'), failure('EIO')];
  fakeFile({ uid: 11, gid: 22 }, { close: [broken] });
  await expect(nodeFileOps.writeNew('new', content, undefined)).rejects.toBe(broken);
  fakeFile({ uid: 11, gid: 22 }, { writeFile: [full], close: [broken] });
  await expect(nodeFileOps.writeNew('new', content, undefined)).rejects.toBe(full);
  expect(calls.map(([name]) => name)).toEqual(['open', 'writeFile', 'close']);
});
