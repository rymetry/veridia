import type { ExecFileOptionsWithBufferEncoding } from 'node:child_process';
import { promisify } from 'node:util';
import { expect, test, vi } from 'vitest';
import { readInputFile } from '../src/input-file.ts';
import { emptyWorkspace } from './workspace.ts';

// 起動時に警告を出す Node で、実際のファイル読取エラーを伝えられるかを調べる。
vi.mock('node:child_process', async (original) => {
  const child = await original<typeof import('node:child_process')>();
  const run = promisify(child.execFile);
  const warning = "--import=data:text/javascript,process.emitWarning('startup')";
  const execFile = Object.assign(child.execFile.bind(null), {
    [promisify.custom]: (file: string, args: string[], options: ExecFileOptionsWithBufferEncoding) =>
      run(file, [warning, ...args], options),
  });
  return { ...child, execFile };
});

test('startup warnings do not contaminate the file error code', async () => {
  const cwd = await emptyWorkspace();
  await expect(readInputFile(cwd, 'absent.json')).rejects.toMatchObject({
    code: 'READ_FAILED', message: '入力ファイルが見つかりません。', cause: { code: 'ENOENT' },
  });
});
