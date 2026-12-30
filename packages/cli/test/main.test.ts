import { open, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough, type Writable } from 'node:stream';
import { expect, test } from 'vitest';
import { main } from '../src/main.ts';
import { contextFor, emptyWorkspace, parseLine, repository, Sink } from './streams.ts';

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

test.each([
  [['check', '--', '--json']],
  [['check', '--scope', '--json']],
  [['--scope', '--json']],
  [['--scope', '--json', 'check']],
  [['status', '--scope', '--', '--json']],
])(
  'a host failure only uses JSON for a separate option before the terminator: %j',
  async (argv) => {
    const cwd = () => {
      throw new Error('uv_cwd');
    };
    expect(await start(cwd, {}, ...argv)).toEqual({
      code: 3,
      stdout: '',
      stderr: 'INTERNAL: uv_cwd\n',
    });
  },
);

test.each([[['status', '--scope', '--json']], [['--scope', '--json', 'init']]])(
  'a host failure still uses JSON after an option unknown to the selected command: %j',
  async (argv) => {
    const result = await start(() => { throw new Error('uv_cwd'); }, {}, ...argv);
    expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 3, stderr: '' });
    expect(parseLine(result.stdout)).toEqual({
      ok: false,
      command: null,
      error: { code: 'INTERNAL', message: 'uv_cwd', details: {} },
    });
  },
);

test.each(['stdin', 'stdout', 'stderr'] as const)(
  'a process whose %s cannot be opened fails, and nothing is written',
  async (name) => {
    const context = contextFor(await emptyWorkspace());
    const host = { ...context, argv: ['node', 'veridia', 'init'], cwd: () => context.cwd };
    const broken = Object.defineProperty({ ...host, exitCode: undefined }, name, {
      // 端末が閉じた後で初めて読み出すと、Node がここで例外を投げる。
      get: () => {
        throw new Error('ERR_TTY_INIT_FAILED');
      },
    });
    await main(broken as unknown as Parameters<typeof main>[0]);
    expect(broken.exitCode).toBe(3);
    expect(context.stderr.text).toBe(name === 'stdin' ? 'INTERNAL: ERR_TTY_INIT_FAILED\n' : '');
    expect(await readdir(context.cwd)).toEqual([]);
  },
);

/** 使い方の誤りを、output に報告させる。もう一方の出力先には何も書かれない。 */
async function reportTo(name: 'stdout' | 'stderr', output: Writable) {
  const context = contextFor(await emptyWorkspace());
  const argv = ['node', 'veridia', ...(name === 'stdout' ? ['--json'] : [])];
  const host = { ...context, argv, cwd: () => context.cwd, [name]: output, exitCode: undefined };
  await main(host as unknown as Parameters<typeof main>[0]);
  expect(context.stdout.text + context.stderr.text).toBe('');
  return host.exitCode;
}

test.each(['stdout', 'stderr'] as const)(
  '%s that is a file gets the whole report, or the run fails',
  async (name) => {
    const path = join(await emptyWorkspace(), 'report');
    const run = async (flags: string) => {
      const file = await open(path, flags);
      // Node の出力先は、途中までしか書けなくても成功と知らせる。書く役は任せない。
      const output = Object.assign(new Sink(), { fd: file.fd, _isStdio: true });
      const code = await reportTo(name, output);
      await file.close();
      return { code, writtenByNode: output.text };
    };
    const written = { code: 2, writtenByNode: '' };
    expect(await run('w')).toEqual(written);
    expect(await run('a')).toEqual(written);
    const [first, ...rest] = (await readFile(path, 'utf8')).split('\n');
    expect(first).toContain('USAGE');
    expect(rest).toEqual([first, '']);
    expect(await run('r')).toEqual({ code: 3, writtenByNode: '' });
  },
);

test('an output that has its own way of writing is written to as it is', async () => {
  const path = join(await emptyWorkspace(), 'report');
  const file = await open(path, 'w');
  const { fd } = file;
  // 標準出力がファイル以外に向いているとき。
  const pipe = Object.assign(new PassThrough({ encoding: 'utf8' }), { fd, _isStdio: true });
  expect(await reportTo('stdout', pipe)).toBe(2);
  expect(parseLine(pipe.read())).toMatchObject({ error: { code: 'USAGE' } });
  // 呼び出し側が、書く位置や量を自分で決めている出力先。
  const own = Object.assign(new Sink(), { fd });
  expect(await reportTo('stdout', own)).toBe(2);
  expect(parseLine(own.text)).toMatchObject({ error: { code: 'USAGE' } });
  // 出力を横取りするために、標準出力の write を差し替えたとき。
  const captured = Object.assign(new Sink(), { fd, _isStdio: true });
  const write = captured.write.bind(captured);
  captured.write = (chunk: string, ...rest: any[]) => write(`captured ${chunk}`, ...rest);
  expect(await reportTo('stderr', captured)).toBe(2);
  expect(captured.text).toMatch(/^captured USAGE/);
  await file.close();
  expect(await readFile(path, 'utf8')).toBe('');
  // 書き始めるまで開かず、それまでは番号を答えられない出力先。
  const unopened = Object.defineProperty(new Sink(), 'fd', {
    get: () => {
      throw new Error('File is not open');
    },
  });
  expect(await reportTo('stdout', unopened)).toBe(2);
  expect(parseLine(unopened.text)).toMatchObject({ error: { code: 'USAGE' } });
});
