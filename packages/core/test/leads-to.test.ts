import { realpath } from 'node:fs/promises';
import { expect, test, vi } from 'vitest';
import { nodeFileOps } from '../src/file-ops.ts';

// 開けないときのエラーは、OS と権限によって違う。どこで動かしても、すべて確かめる。
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>()),
  realpath: vi.fn(),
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
