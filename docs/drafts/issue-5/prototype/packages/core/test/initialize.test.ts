import {expect, test, vi} from 'vitest';
import {mkdtemp, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {nodeFileOps} from '../src/file-ops.ts';
import {initializeWorkspace} from '../src/index.ts';

const project = Buffer.from('schemaVersion: 1\n');
/** 1段目（.gitignore）の置き換えが終わった直後に action を行う。 */
async function between(cwd: string, action: () => Promise<void>) {
  const real = nodeFileOps.rename; let first = true;
  const spy = vi.spyOn(nodeFileOps, 'rename').mockImplementation(async (from, to) => { await real(from, to); if (first) { first = false; await action(); } });
  try { return await initializeWorkspace(cwd, {}, project).catch((error: unknown) => error); } finally { spy.mockRestore(); }
}
const workspace = () => mkdtemp(join(tmpdir(), 'initialize-'));

test.each(['.gitignore', '.gitattributes', 'qa/project.yaml'])('a file that disappears halfway stops the run, and says what was applied: %s', async (path) => {
  const cwd = await workspace(); await initializeWorkspace(cwd, {}, project); await rm(join(cwd, '.gitignore'));
  expect(await between(cwd, () => rm(join(cwd, path)))).toMatchObject({code: 'WORKSPACE_CONFLICT', details: {path, applied: ['.gitignore']}});
});
test('an edit halfway is kept, and says what was applied', async () => {
  const cwd = await workspace();
  expect(await between(cwd, () => writeFile(join(cwd, '.gitattributes'), 'mine'))).toMatchObject({code: 'WORKSPACE_CONFLICT', details: {path: '.gitattributes', applied: ['.gitignore']}});
  expect(await readFile(join(cwd, '.gitattributes'), 'utf8')).toBe('mine'); expect(await readdir(cwd)).toEqual(['.gitattributes', '.gitignore']);
});
test('a full disk in the second step leaves no directories behind', async () => {
  const cwd = await workspace(); const real = nodeFileOps.writeNew; let calls = 0;
  const spy = vi.spyOn(nodeFileOps, 'writeNew').mockImplementation(async (...args) => { if (++calls === 3) throw new Error('ENOSPC'); await real(...args); });
  try { await expect(initializeWorkspace(cwd, {}, project)).rejects.toMatchObject({code: 'WRITE_FAILED', details: {applied: ['.gitignore'], leftovers: []}}); } finally { spy.mockRestore(); }
  expect(await readdir(cwd)).toEqual(['.gitignore']);
});
test('a file that cannot be used stops the run before the first write', async () => {
  const cwd = await workspace(); await writeFile(join(cwd, 'qa'), '');
  await expect(initializeWorkspace(cwd, {}, project)).rejects.toMatchObject({code: 'WORKSPACE_CONFLICT', details: {path: 'qa'}}); expect(await readdir(cwd)).toEqual(['qa']);
});
