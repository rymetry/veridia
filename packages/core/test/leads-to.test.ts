import { realpath } from 'node:fs/promises';
import { expect, test, vi } from 'vitest';
import { entryIdentity, nodeFileOps } from '../src/file-ops.ts';

// 開けないときのエラーは、OS と権限によって違う。どこで動かしても、すべて確かめる。
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>()),
  realpath: vi.fn(),
  lstat: async (path: string, options?: { bigint?: boolean }) => {
    const [dev, ino] = path.split('/').map(value => options?.bigint ? BigInt(value) : Number(value));
    return { dev, ino };
  },
}));
const failWith = (code: string) =>
  vi.mocked(realpath).mockRejectedValueOnce(Object.assign(new Error(code), { code }));

test.each(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'])(
  'a path that cannot be opened leads to another place: %s',
  async (code) => {
    failWith(code);
    await expect(nodeFileOps.leadsTo('/work', '/work/other')).resolves.toBe(false);
  },
);

test('a failure of the disk is not taken for another place', async () => {
  failWith('EIO');
  await expect(nodeFileOps.leadsTo('/work', '/work/other')).rejects.toThrow('EIO');
});

test('keeps distinct device and 64-bit file identifiers separate', async () => {
  const paths = ['1/23', '12/3', '1/9007199254740992', '1/9007199254740993'];
  const ids = await Promise.all(paths.map(entryIdentity));
  expect(new Set(ids).size).toBe(4);
});
