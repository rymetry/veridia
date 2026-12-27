import {expect, test} from 'vitest';
import {mkdir, mkdtemp, readdir, readFile, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {nodeFileOps, WorkspaceFiles, type FileOps} from '../src/index.ts';
const faults: Record<string, Partial<FileOps>> = {
  write: {writeNew: async (path, bytes, mode) => { await nodeFileOps.writeNew(path, bytes.subarray(0, 1), mode); throw new Error('ENOSPC'); }},
  rename: {rename: async () => { throw new Error('EPERM'); }},
};
test.each(Object.entries(faults))('%s failure keeps the old file', async (_, fault) => {
  const root = await mkdtemp(join(tmpdir(), 'store-')); await mkdir(join(root, 'qa')); await writeFile(join(root, 'qa/a'), 'old');
  const files = await WorkspaceFiles.open(root, {...nodeFileOps, ...fault});
  await expect(files.replace('qa/a', Buffer.from('new'))).rejects.toMatchObject({code: 'WRITE_FAILED'});
  expect(await readdir(join(root, 'qa'))).toEqual(['a']); expect(await readFile(join(root, 'qa/a'), 'utf8')).toBe('old');
});
