import { readdir } from 'node:fs/promises';
import { expect, test } from 'vitest';
import { main } from '../src/main.ts';
import { contextFor, emptyWorkspace, parseLine } from './streams.ts';

async function start(cwd: () => string, home: string, ...argv: string[]) {
  const { stdin, stdout, stderr } = contextFor(home);
  const host = {
    argv: ['node', 'veridia', ...argv],
    cwd,
    env: { PATH: home },
    stdin,
    stdout,
    stderr,
    exitCode: undefined,
  };
  await main(host as unknown as Parameters<typeof main>[0]);
  return { code: host.exitCode, stdout: stdout.text, stderr: stderr.text };
}

test('the arguments, directory and streams of the process reach the command', async () => {
  const cwd = await emptyWorkspace();
  const { code, stdout, stderr } = await start(() => cwd, cwd, 'init', '--json');
  expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
  expect(parseLine(stdout)).toMatchObject({ ok: true, command: 'init' });
  expect((await readdir(cwd)).sort()).toEqual(['.gitattributes', '.gitignore', 'qa']);
});

test('a working directory that is gone is a failure, as text and as JSON', async () => {
  const home = await emptyWorkspace();
  const gone = () => {
    throw new Error('uv_cwd');
  };
  expect(await start(gone, home, 'init')).toEqual({
    code: 3,
    stdout: '',
    stderr: 'INTERNAL: uv_cwd\n',
  });
  const { code, stdout, stderr } = await start(gone, home, 'init', '--json');
  expect({ code, stderr }).toEqual({ code: 3, stderr: '' });
  expect(parseLine(stdout)).toEqual({
    ok: false,
    command: null,
    error: { code: 'INTERNAL', message: 'uv_cwd', details: {} },
  });
});
