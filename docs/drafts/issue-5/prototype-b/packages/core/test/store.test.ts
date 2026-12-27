import {expect, test} from 'vitest';
import {mkdir, mkdtemp, readdir, readFile, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {managedPath, nodeFileOps, openArtifactStore, type FileOps} from '../src/index.ts';
const faults: Record<string, Partial<FileOps>> = {
  write: {writeNew: async (path, bytes, mode) => { await nodeFileOps.writeNew(path, bytes.subarray(0, 1), mode); throw new Error('ENOSPC'); }},
  rename: {rename: async () => { throw new Error('EPERM'); }},
};
test.each(Object.entries(faults))('%s failure keeps the old file', async (_, fault) => {
  const root = await mkdtemp(join(tmpdir(), 'store-')); await mkdir(join(root, 'qa')); await writeFile(join(root, 'qa/a'), 'old');
  const store = await openArtifactStore(root, {...nodeFileOps, ...fault});
  const change = {kind: 'file', path: managedPath('qa/a'), bytes: Buffer.from('new'), basedOn: Buffer.from('old')} as const;
  await expect(store.apply([change])).rejects.toMatchObject({code: 'WRITE_FAILED'});
  await expect(store.apply([{...change, basedOn: Buffer.from('other')}])).rejects.toMatchObject({code: 'WORKSPACE_CONFLICT'});
  expect(await readdir(join(root, 'qa'))).toEqual(['a']); expect(await readFile(join(root, 'qa/a'), 'utf8')).toBe('old');
});
