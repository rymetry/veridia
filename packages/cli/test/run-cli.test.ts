import { execFileSync } from 'node:child_process';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { expect, test } from 'vitest';
import type { Command, CliContext } from '../src/command.ts';
import { runCli } from '../src/index.ts';
import { createCli } from '../src/run-cli.ts';
import { contextFor, emptyWorkspace, parseLine } from './streams.ts';

async function run(cwd: string, ...argv: string[]) {
  const context = contextFor(cwd);
  const code = await runCli(argv, context);
  return { code, stdout: context.stdout.text, stderr: context.stderr.text };
}
async function runJson(cwd: string, ...argv: string[]) {
  const { stdout, ...rest } = await run(cwd, ...argv);
  return { ...rest, output: parseLine(stdout) };
}

const UNVERIFIED = [
  '.veridia/ と一時ファイルを Git に載せない設定が効いているかを、Git で確かめられませんでした。',
  'qa/ の成果物と Git の設定ファイルを Git に載せることが効いているかを、Git で確かめられませんでした。',
  'qa/generated/ を PR で折りたたむ設定が効いているかを、Git で確かめられませんでした。',
  'qa/ の成果物の中身を Git に変えさせない設定が効いているかを、Git で確かめられませんでした。',
];
const FILES = ['.gitignore', '.gitattributes', 'qa/.gitattributes', 'qa/project.yaml'];

test('init reports what it did as text', async () => {
  const cwd = await emptyWorkspace();
  const report = (status: string) =>
    [
      ...FILES.map((path) => `${status}\t${path}`),
      ...UNVERIFIED.map((warning) => `警告\t${warning}`),
      '',
    ].join('\n');
  expect(await run(cwd, 'init')).toEqual({ code: 0, stdout: report('created'), stderr: '' });
  expect(await run(cwd, 'init')).toEqual({ code: 0, stdout: report('unchanged'), stderr: '' });
  expect(await readFile(join(cwd, 'qa/project.yaml'), 'utf8')).toBe('schemaVersion: 1\n');
});

test.each([[['init', '--json']], [['--json', 'init']]])(
  'init reports what it did as one line of JSON: %j',
  async (argv) => {
    expect(await runJson(await emptyWorkspace(), ...argv)).toEqual({
      code: 0,
      stderr: '',
      output: {
        ok: true,
        command: 'init',
        data: {
          files: FILES.map((path) => ({ path, status: 'created' })),
          git: {
            localFilesIgnored: 'unverified',
            artifactsIncluded: 'unverified',
            generatedCollapsed: 'unverified',
            bytesPreserved: 'unverified',
          },
          warnings: UNVERIFIED,
        },
      },
    });
  },
);

test('init warns about a setting that the user overrides, and only about that one', async () => {
  const cwd = await emptyWorkspace();
  const { PATH, SystemRoot } = process.env;
  const env = { PATH, SystemRoot, HOME: await emptyWorkspace() };
  execFileSync('git', ['init', '-q'], { cwd, env });
  await writeFile(join(cwd, '.gitignore'), '!*.sqlite\n');
  const context = { ...contextFor(cwd), env };
  expect(await runCli(['init', '--json'], context)).toBe(0);
  expect(parseLine(context.stdout.text)).toMatchObject({
    ok: true,
    data: {
      git: {
        localFilesIgnored: 'overridden',
        artifactsIncluded: 'effective',
        generatedCollapsed: 'effective',
        bytesPreserved: 'effective',
      },
      warnings: [
        '.veridia/ と一時ファイルを Git に載せない設定が、既存の Git の指定に打ち消されています。',
      ],
    },
  });
});

const USAGE = '使い方: veridia init [--json]';

test.each([[[]], [['unknown']], [['init', 'extra']], [['']]])(
  'a wrong command is a usage error: %j',
  async (argv) => {
    const cwd = await emptyWorkspace();
    expect(await run(cwd, ...argv)).toEqual({ code: 2, stdout: '', stderr: `USAGE: ${USAGE}\n` });
    expect(await runJson(cwd, ...argv, '--json')).toEqual({
      code: 2,
      output: { ok: false, command: null, error: { code: 'USAGE', message: USAGE, details: {} } },
      stderr: '',
    });
    expect(await readdir(cwd)).toEqual([]);
  },
);

test.each([[['init', '--unknown']], [['init', '--json=yes']], [['init', '-x']]])(
  'a wrong option is a usage error, and nothing is written: %j',
  async (argv) => {
    const cwd = await emptyWorkspace();
    const { code, stdout, stderr } = await run(cwd, ...argv);
    expect({ code, stdout }).toEqual({ code: 2, stdout: '' });
    expect(stderr).toMatch(/^USAGE: (Unknown option|Option) '/);
    expect(stderr).toContain(argv[1]!.split('=')[0]);
    expect(await readdir(cwd)).toEqual([]);
  },
);

test('a workspace that cannot be used is a failure with the reason', async () => {
  const cwd = await emptyWorkspace();
  await writeFile(join(cwd, 'qa'), '');
  const message = 'qa が通常のディレクトリではありません。';
  expect(await run(cwd, 'init')).toEqual({
    code: 3,
    stdout: '',
    stderr: `WORKSPACE_CONFLICT: ${message}\n`,
  });
  expect(await runJson(cwd, 'init', '--json')).toEqual({
    code: 3,
    output: {
      ok: false,
      command: 'init',
      error: { code: 'WORKSPACE_CONFLICT', message, details: { path: 'qa' } },
    },
    stderr: '',
  });
  expect(await readdir(cwd)).toEqual(['qa']);
});

test('an unexpected error is a failure, never an exception', async () => {
  const cwd = await emptyWorkspace();
  await rm(cwd, { recursive: true });
  expect(await runJson(cwd, 'init', '--json')).toEqual({
    code: 3,
    output: {
      ok: false,
      command: 'init',
      error: { code: 'INTERNAL', message: expect.stringContaining('ENOENT'), details: {} },
    },
    stderr: '',
  });
});

test('workspaces do not interfere in one process, one after another or at the same time', async () => {
  const [first, second, third] = [
    await emptyWorkspace(),
    await emptyWorkspace(),
    await emptyWorkspace(),
  ];
  await writeFile(join(first, '.gitignore'), 'first\n');
  await writeFile(join(third, 'qa'), '');
  const before = process.cwd();
  const together = await Promise.all(
    [first, second, third].map((cwd) => runJson(cwd, 'init', '--json')),
  );
  const statuses = ({ code, output }: Awaited<ReturnType<typeof runJson>>) => [
    code,
    output['data']?.files.map(({ status }: { status: string }) => status),
  ];
  expect(together.map(statuses)).toEqual([
    [0, ['updated', 'created', 'created', 'created']],
    [0, ['created', 'created', 'created', 'created']],
    [3, undefined],
  ]);
  expect((await run(third, 'init')).code).toBe(3);
  expect(statuses(await runJson(first, 'init', '--json'))).toEqual([
    0,
    FILES.map(() => 'unchanged'),
  ]);
  expect(await readFile(join(first, '.gitignore'), 'utf8')).toMatch(/\nfirst\n$/);
  expect(await readFile(join(second, '.gitignore'), 'utf8')).not.toContain('first');
  expect(await readdir(third)).toEqual(['qa']);
  expect(process.cwd()).toBe(before);
});

// コマンドの表との約束

test('a command gets the context it was started with', async () => {
  const received: CliContext[] = [];
  const cli = createCli([
    {
      name: 'other',
      run: async (context) => {
        received.push(context);
        return { exitCode: 0, data: {}, text: '' };
      },
    },
  ]);
  const context = contextFor('here');
  expect(await cli(['other'], context)).toBe(0);
  expect(received).toEqual([context]);
});

test('a negative verdict is 1, and is not reported as a failure to run', async () => {
  const negative: Command = async () => ({ exitCode: 1, data: { issues: 2 }, text: '2 issues' });
  const cli = createCli([{ name: 'verify', run: negative }]);
  const [text, json] = [contextFor('here'), contextFor('here')];
  expect([await cli(['verify'], text), text.stdout.text]).toEqual([1, '2 issues\n']);
  expect(await cli(['verify', '--json'], json)).toBe(1);
  expect(parseLine(json.stdout.text)).toEqual({
    ok: false,
    command: 'verify',
    data: { issues: 2 },
  });
  expect([text.stderr.text, json.stderr.text]).toEqual(['', '']);
});

test('something other than an error that is thrown is a failure too', async () => {
  const context = contextFor('here');
  const cli = createCli([{ name: 'broken', run: () => Promise.reject('not an error') }]);
  expect(await cli(['broken'], context)).toBe(3);
  expect(context.stderr.text).toBe('INTERNAL: not an error\n');
});

test('the usage names every command', async () => {
  const done: Command = async () => ({ exitCode: 0, data: {}, text: '' });
  const context = contextFor('here');
  const cli = createCli([
    { name: 'one', run: done },
    { name: 'two', run: done },
  ]);
  expect(await cli([], context)).toBe(2);
  expect(context.stderr.text).toBe('USAGE: 使い方: veridia one|two [--json]\n');
});

// 出力先の失敗

const settle = () => new Promise((resolve) => setImmediate(resolve));
const REQUESTS = [['init', '--json'], ['init'], ['unknown', '--json'], ['unknown']];

test('an output that says it cannot be written to is not written to', async () => {
  const context = contextFor(await emptyWorkspace());
  Object.defineProperty(context.stdout, 'writable', { value: false });
  expect(await runCli(['init'], context)).toBe(3);
  expect(context.stdout.text).toBe('');
});

test.each(REQUESTS)(
  'an output that fails is a failure, whatever the result was: %s %s',
  async (...argv) => {
    const broken = () =>
      new Writable({ write: (_chunk, _encoding, done) => done(new Error('EPIPE')) });
    const context = { ...contextFor(await emptyWorkspace()), stdout: broken(), stderr: broken() };
    const code = await runCli(argv.filter(Boolean), context);
    // error イベントが後から届いても、受け手がいなければプロセスごと落ちる。
    await settle();
    expect(code).toBe(3);
  },
);

test.each(REQUESTS)('an output that throws at once is a failure: %s %s', async (...argv) => {
  const throwing = () => {
    const stream = new Writable();
    stream.write = () => {
      throw new Error('gone');
    };
    return stream;
  };
  const context = { ...contextFor(await emptyWorkspace()), stdout: throwing(), stderr: throwing() };
  expect(await runCli(argv.filter(Boolean), context)).toBe(3);
});

test('repeated failures of one output do not pile up listeners', async () => {
  const stopped = new Writable({
    autoDestroy: false,
    write: (_chunk, _encoding, done) => done(new Error('EPIPE')),
  });
  const context = { ...contextFor(await emptyWorkspace()), stdout: stopped, stderr: stopped };
  for (let round = 0; round < 3; round += 1) {
    expect(await runCli(['init'], context)).toBe(3);
    await settle();
  }
  expect(stopped.listenerCount('error')).toBe(1);
});

test('an output that works keeps no listener', async () => {
  const context = contextFor(await emptyWorkspace());
  expect(await runCli(['init'], context)).toBe(0);
  expect(context.stdout.listenerCount('error')).toBe(0);
});
