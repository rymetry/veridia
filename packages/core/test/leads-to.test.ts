import { realpath } from 'node:fs/promises';
import { expect, test, vi } from 'vitest';
import { nodeFileOps } from '../src/file-ops.ts';

// ファイルの下を開こうとしたときのエラーは、OS によって違う。どの OS でも、両方を確かめる。
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>()),
  realpath: vi.fn(),
}));
const failWith = (code: string) =>
  vi.mocked(realpath).mockRejectedValueOnce(Object.assign(new Error(code), { code }));

test.each(['ENOENT', 'ENOTDIR'])('a path that is not there leads nowhere: %s', async (code) => {
  failWith(code);
  expect(await nodeFileOps.leadsTo('/work', '/work/other')).toBe(false);
});

test('a path that cannot be read is not taken for another place', async () => {
  failWith('EIO');
  await expect(nodeFileOps.leadsTo('/work', '/work/other')).rejects.toThrow('EIO');
});
