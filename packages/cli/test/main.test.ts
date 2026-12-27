import { readdir } from 'node:fs/promises';
import { expect, test } from 'vitest';
import { main } from '../src/main.ts';
import { contextFor, emptyWorkspace, parseLine, repository } from './streams.ts';

async function start(
  cwd: () => string,
  env: Record<string, string | undefined>,
  ...argv: string[]
) {
  const { stdin, stdout, stderr } = contextFor('unused');
  const host = {
    argv: ['node', 'veridia', ...argv],
    cwd,
    env,
    stdin,
    stdout,
    stderr,
    exitCode: undefined,
  };
  await main(host as unknown as Parameters<typeof main>[0]);
  return { code: host.exitCode, stdout: stdout.text, stderr: stderr.text };
}

test('the arguments, directory, environment and streams of the process reach the command', async () => {
  const { cwd, env } = await repository();
  const { code, stdout, stderr } = await start(() => cwd, env, 'init', '--json');
  expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
  // PATH が届かなければ Git を起動できず、確かめられない。
  expect(parseLine(stdout)).toMatchObject({
    ok: true,
    command: 'init',
    data: { git: { artifactsIncluded: 'effective' }, warnings: [] },
  });
  expect((await readdir(cwd)).sort()).toEqual(['.git', '.gitattributes', '.gitignore', 'qa']);
});

test('a working directory that is gone is a failure, as text and as JSON', async () => {
  const env = { PATH: await emptyWorkspace() };
  const gone = () => {
    throw new Error('uv_cwd');
  };
  expect(await start(gone, env, 'init')).toEqual({
    code: 3,
    stdout: '',
    stderr: 'INTERNAL: uv_cwd\n',
  });
  const { code, stdout, stderr } = await start(gone, env, 'init', '--json');
  expect({ code, stderr }).toEqual({ code: 3, stderr: '' });
  expect(parseLine(stdout)).toEqual({
    ok: false,
    command: null,
    error: { code: 'INTERNAL', message: 'uv_cwd', details: {} },
  });
});
