import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { expect, onTestFinished, test, vi } from 'vitest';
import { expectSolverExit } from '../../../tooling/expect-solver-exit.ts';
import * as core from '@veridia/core';
import { OperationError } from '@veridia/core';
import type { Command, CliContext } from '../src/command.ts';
import { createCli, runCli } from '../src/run-cli.ts';
import { contextFor, emptyWorkspace, parseLine, repository } from './streams.ts';

vi.mock('node:child_process', { spy: true });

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
  'Git で確かめられるようにしてから、もう一度 init を実行してください。改行の設定は、確かめられたときだけ足します。',
];
/** Git がないと、qa/.gitattributes は作られない。 */
const FILES = ['.gitignore', '.gitattributes', 'qa/project.yaml'];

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

test.each([
  [
    'localFilesIgnored',
    { '.gitignore': '!*.sqlite\n' },
    '.veridia/ と一時ファイルを Git に載せない設定が、既存の Git の指定に打ち消されています。',
  ],
  [
    'artifactsIncluded',
    { '.gitignore': 'project.yaml\n' },
    'qa/ の成果物と Git の設定ファイルを Git に載せることが、既存の Git の指定に打ち消されています。',
  ],
  [
    'generatedCollapsed',
    { '.gitattributes': 'qa/generated/** -linguist-generated\n' },
    'qa/generated/ を PR で折りたたむ設定が、既存の Git の指定に打ち消されています。',
  ],
  [
    'bytesPreserved',
    { '.gitattributes': '*.yaml text\n' },
    'qa/ の成果物の中身を Git に変えさせない設定が、既存の Git の指定に打ち消されています。',
  ],
])(
  'init warns about a setting that the user overrides, and only about that one: %s',
  async (name, files, warning) => {
    const { cwd, env } = await repository();
    for (const [path, content] of Object.entries(files)) await writeFile(join(cwd, path), content);
    const context = { ...contextFor(cwd), env };
    expect(await runCli(['init', '--json'], context)).toBe(0);
    const { ok, data } = parseLine(context.stdout.text);
    expect({ ok, git: data.git, warnings: data.warnings }).toEqual({
      ok: true,
      git: {
        localFilesIgnored: 'effective',
        artifactsIncluded: 'effective',
        generatedCollapsed: 'effective',
        bytesPreserved: 'effective',
        [name]: 'overridden',
      },
      warnings: [warning],
    });
  },
);

const USAGE = '使い方: veridia init|check|status|setup-solver|review [--json]';

test.each([[[]], [['unknown']], [['init', 'extra']], [['check', './scope']], [['']]])(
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

test.each([
  [['--json', 'check', '--scope'], /--scope/],
  [['check', '--scope=', '--json'], /--scope.*FEAT-/],
  [['check', '--scope', 'REQ-1', '--json'], /--scope.*FEAT-/],
  [['check', '--scope', 'FEAT-a', '--scope=FEAT-b', '--json'], /--scope.*一度だけ/],
  [['init', '--scope', 'FEAT-a', '--json'], /Unknown option '--scope'/],
  [['status', '--scope=FEAT-a', '--json'], /Unknown option '--scope'/],
  [['status', '--scope', '--json'], /Unknown option '--scope'/],
  [['init', '--scope', '--json'], /Unknown option '--scope'/],
  [['--scope', '--json', 'status'], /Unknown option '--scope'/],
  [['--scope', '--json', '--', 'init'], /Unknown option '--scope'/],
  [['--json', 'status', '--scope'], /Unknown option '--scope'/],
  [['--json', 'init', '--scope', '--json'], /Unknown option '--scope'/],
  [['check', '--scope', '--scope', '--json'], /--scope/],
])('an invalid scope is rejected before running the command: %j', async (argv, message) => {
  const cwd = await emptyWorkspace();
  expect(await runJson(cwd, ...argv)).toEqual({
    code: 2,
    stderr: '',
    output: {
      ok: false,
      command: null,
      error: { code: 'USAGE', message: expect.stringMatching(message), details: {} },
    },
  });
  expect(await readdir(cwd)).toEqual([]);
});

test.each([
  [['check', '--', '--json'], /veridia init\|check\|status/],
  [['check', '--scope', '--json'], /--scope/],
  [['check', '--scope', '--', '--json'], /--scope/],
  [['--scope', '--json', 'check'], /--scope/],
  [['--scope', '--json'], /Unknown option '--scope'/],
  [['unknown', '--scope', '--json'], /Unknown option '--scope'/],
  [['status', '--scope', '--', '--json'], /Unknown option '--scope'/],
])('tokens used as values or after the terminator do not request JSON: %j', async (argv, error) => {
  const cwd = await emptyWorkspace();
  const { code, stdout, stderr } = await run(cwd, ...argv);
  expect({ code, stdout }).toEqual({ code: 2, stdout: '' });
  expect(stderr).toMatch(/^USAGE: /);
  expect(stderr).toMatch(error);
  expect(await readdir(cwd)).toEqual([]);
});

test.each(['check', 'status'])('%s uses the supplied Git environment to decide whether to persist', async (command) => {
  const { cwd, env } = await repository();
  expect(await runCli(['init'], { ...contextFor(cwd), env })).toBe(0);
  const before = await readdir(cwd);
  expect(before).not.toContain('.veridia');
  const exitCode = command === 'check' ? 1 : 0;
  expect(await runCli([command], contextFor(cwd))).toBe(exitCode);
  expect(await readdir(cwd)).toEqual(before);
  expect(await runCli([command], { ...contextFor(cwd), env })).toBe(exitCode);
  expect(await readdir(join(cwd, '.veridia'))).toContain('index.sqlite');
});

test('an omitted scope leaves the options of a custom command empty', async () => {
  const run: Command = async (_, options) => ({
    exitCode: 0, data: { keys: Object.keys(options!) }, text: '',
  });
  const cli = createCli([{ name: 'custom', run }]);
  const context = contextFor(await emptyWorkspace());
  expect(await cli(['custom', '--json'], context)).toBe(0);
  expect(parseLine(context.stdout.text).data).toEqual({ keys: [] });
});

const echoOptions: Command = async (_, options) => ({ exitCode: 0, data: { options }, text: '' });

test('an error reading command options before parsing is reported on stderr', async () => {
  const command = {
    name: 'copy', run: echoOptions,
    get options(): never { throw new Error('options unavailable'); },
  };
  expect(() => createCli([command])).not.toThrow();
  const cli = createCli([command]);
  const context = contextFor(await emptyWorkspace());
  expect(await cli(['copy'], context)).toBe(3);
  expect(context.stderr.text).toBe('INTERNAL: options unavailable\n');
  expect(context.stdout.text).toBe('');
});

const customCli: ReturnType<typeof createCli> = (argv, context) => createCli([
  { name: 'copy', run: echoOptions, options: { target: { type: 'string' }, dry: { type: 'boolean' } } },
  { name: 'show', run: echoOptions, options: { adapter: { type: 'string' } } },
  { name: 'other', run: echoOptions },
])(argv, context);

test.each([
  [['--target', 'show', 'copy', '--dry', '--json'], 'copy', { target: 'show', dry: true }],
  [['show', '--adapter=--json', '--json'], 'show', { adapter: '--json' }],
])('a custom command receives only its declared options: %j', async (argv, command, options) => {
  const context = contextFor(await emptyWorkspace());
  expect(await customCli(argv, context)).toBe(0);
  expect(context.stderr.text).toBe('');
  expect(parseLine(context.stdout.text)).toEqual({ ok: true, command, data: { options } });
});

test.each([
  [['copy', '--target', '--json'], false, /Option '--target'/],
  [['--target', '--json', 'copy'], false, /Option '--target'/],
  [['--target', '--json'], false, /Unknown option '--target'/],
  [['--adapter', '--json'], false, /Unknown option '--adapter'/],
  [['--dry', '--json'], true, /Unknown option '--dry'/],
  [['copy', '--target', '--', '--json'], false, /Option '--target'/],
  [['copy', '--target', '--json', '--json'], true, /Option '--target'/],
  [['copy', '--scope', '--json'], true, /Unknown option '--scope'/],
  [['show', '--target', '--json'], true, /Unknown option '--target'/],
  [['other', '--target', '--json'], true, /Unknown option '--target'/],
  [['--scope', '--json'], true, /Unknown option '--scope'/],
])('a custom CLI interprets --json using its own option definitions: %j', async (argv, json, message) => {
  const context = contextFor(await emptyWorkspace());
  expect(await customCli(argv, context)).toBe(2);
  if (json) {
    expect(context.stderr.text).toBe('');
    expect(parseLine(context.stdout.text)).toEqual({
      ok: false, command: null,
      error: { code: 'USAGE', message: expect.stringMatching(message), details: {} },
    });
  } else {
    expect(context.stdout.text).toBe('');
    expect(context.stderr.text).toMatch(/^USAGE: /);
    expect(context.stderr.text).toMatch(message);
  }
});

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
    [0, ['updated', 'created', 'created']],
    [0, ['created', 'created', 'created']],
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

test('a failure tells as text what was written before it, and what remains', async () => {
  const details = {
    path: 'c',
    applied: ['a', 'b'],
    leftovers: ['/work/qa/.veridia-tmp-1', '/work/qa/features'],
  };
  const cli = createCli([
    {
      name: 'broken',
      run: () => Promise.reject(new OperationError('WRITE_FAILED', 'disk full', details)),
    },
  ]);
  const [text, json] = [contextFor('here'), contextFor('here')];
  expect([await cli(['broken'], text), await cli(['broken', '--json'], json)]).toEqual([3, 3]);
  expect({ stdout: text.stdout.text, stderr: text.stderr.text }).toEqual({
    stdout: '',
    stderr: [
      'WRITE_FAILED: disk full',
      '書き込み済み\ta',
      '書き込み済み\tb',
      '消せずに残ったもの\t/work/qa/.veridia-tmp-1',
      '消せずに残ったもの\t/work/qa/features',
      '',
    ].join('\n'),
  });
  expect(parseLine(json.stdout.text)).toEqual({
    ok: false,
    command: 'broken',
    error: { code: 'WRITE_FAILED', message: 'disk full', details },
  });
});

const incomplete = () =>
  Object.assign(Object.create(OperationError.prototype), { message: 'cut off' });
const revoked = Proxy.revocable({}, {});
revoked.revoke();
test.each([
  ['a text', 'not an error', 'not an error'],
  ['a value without a text', Object.create(null), '理由を読み取れない例外が起きました。'],
  ['a value that cannot be looked at', revoked.proxy, '理由を読み取れない例外が起きました。'],
  ['a failure without details', Object.assign(incomplete(), { code: 'USAGE' }), 'cut off'],
  ['a failure without a code', Object.assign(incomplete(), { details: { path: 'a' } }), 'cut off'],
])('%s that is thrown is a failure too', async (_, thrown, message) => {
  const [text, json] = [contextFor('here'), contextFor('here')];
  const cli = createCli([{ name: 'broken', run: () => Promise.reject(thrown) }]);
  expect([await cli(['broken'], text), await cli(['broken', '--json'], json)]).toEqual([3, 3]);
  expect(text.stderr.text).toBe(`INTERNAL: ${message}\n`);
  expect(parseLine(json.stdout.text)).toEqual({
    ok: false,
    command: 'broken',
    error: { code: 'INTERNAL', message, details: {} },
  });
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
const gone = () => {
  throw new Error('gone');
};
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

/** name を読むと例外になる出力先。from 回目までは読める。 */
function unreadable(name: string, from = 0): Writable {
  const stream = new Writable({ write: (_chunk, _encoding, done) => done() });
  const value: unknown = Reflect.get(stream, name);
  let reads = 0;
  return Object.defineProperty(stream, name, {
    get: () => {
      reads += 1;
      if (reads > from) throw new Error('gone');
      return value;
    },
  });
}

test.each([
  ['writable', 0],
  // 見張り始めるときには読めて、書く直前に読めなくなる。
  ['writable', 1],
  ['_isStdio', 0],
  ['write', 0],
  ['on', 0],
] as const)(
  'an output whose %s cannot be read is a failure, never an exception: from %i',
  async (name, from) => {
    for (const argv of REQUESTS) {
      const context = {
        ...contextFor(await emptyWorkspace()),
        stdout: unreadable(name, from),
        stderr: unreadable(name, from),
      };
      expect(await runCli(argv, context)).toBe(3);
    }
  },
);

test('an output that also throws while it is put away is a failure, never an exception', async () => {
  const stream = Object.assign(new Writable(), { write: gone, destroy: gone });
  const context = { ...contextFor(await emptyWorkspace()), stdout: stream, stderr: stream };
  expect(await runCli(['init'], context)).toBe(3);
});

test.each([
  ['init', 1, 0],
  ['unknown', 1, 2],
  ['init', 0, 3],
] as const)('outputs are taken once, or not at all: %s, %i', async (command, times, code) => {
  const { stdout, stderr, ...rest } = contextFor(await emptyWorkspace());
  const outputs = {
    stdout: [stdout].slice(0, times),
    stderr: [stderr].slice(0, times),
  };
  const take = (name: keyof typeof outputs) => outputs[name].pop() ?? gone();
  const context = {
    ...rest,
    get stdout() {
      return take('stdout');
    },
    get stderr() {
      return take('stderr');
    },
  };
  expect(await runCli([command], context)).toBe(code);
});

test('an output whose listeners cannot be removed does not change the result', async () => {
  const context = contextFor(await emptyWorkspace());
  Object.assign(context.stdout, { removeListener: gone });
  expect(await runCli(['init'], context)).toBe(0);
});

const listeners = (stream: Writable) => [
  stream.listenerCount('error'),
  stream.listenerCount('close'),
];

test.each<[string, () => Writable]>([
  [
    'fails',
    () =>
      new Writable({
        autoDestroy: false,
        write: (_chunk, _encoding, done) => done(new Error('EPIPE')),
      }),
  ],
  ['throws while it writes', () => new Writable({ write: gone })],
  ['throws at once', () => Object.assign(new Writable(), { write: gone })],
])('an output that %s fails every time, and does not pile up listeners', async (_, make) => {
  const stopped = make();
  const context = { ...contextFor(await emptyWorkspace()), stdout: stopped, stderr: stopped };
  const counts = [];
  for (let round = 0; round < 3; round += 1) {
    expect(await runCli(['init'], context)).toBe(3);
    // 書けるように見えたままだと、次の実行が、来ない知らせを待ち続けることがある。
    expect(stopped.writable).toBe(false);
    await settle();
    counts.push(listeners(stopped));
  }
  expect(counts).toEqual([counts[0], counts[0], counts[0]]);
});

/** process.stdout と同じく、閉じても書ける状態に戻る出力先。 */
class Reopening extends Writable {
  override _write(_chunk: unknown, _encoding: BufferEncoding, done: (error: Error) => void): void {
    done(new Error('EPIPE'));
  }
  override _destroy(error: Error | null, done: (error: Error | null) => void): void {
    done(error);
    (this as unknown as { _undestroy(): void })._undestroy();
  }
}

test('an output that can be written to again after a failure keeps no listener', async () => {
  const reopening = new Reopening();
  const context = { ...contextFor(await emptyWorkspace()), stdout: reopening, stderr: reopening };
  const before = listeners(reopening);
  for (let round = 0; round < 3; round += 1) {
    expect(await runCli(['init'], context)).toBe(3);
    await settle();
    expect(reopening.writable).toBe(true);
    expect(listeners(reopening)).toEqual(before);
  }
});

test.each<[string, number, (stream: Writable, done: (error?: Error) => void) => void]>([
  ['fails', 3, (_, done) => done(new Error('EPIPE'))],
  ['throws', 3, gone],
  [
    'is closed right after the write',
    0,
    (stream, done) => {
      done();
      stream.destroy();
    },
  ],
])('a late error event of an output that %s is received', async (_, code, write) => {
  const stream: Writable = new Writable({
    write: (_chunk, _encoding, done) => write(stream, done),
  });
  const context = { ...contextFor(await emptyWorkspace()), stdout: stream };
  expect(await runCli(['init'], context)).toBe(code);
  await settle();
  // 受け手がいなければ、emit がその場で例外を投げる。実際のイベントでは、プロセスが落ちる。
  expect(() => stream.emit('error', new Error('late'))).not.toThrow();
});

test.each([
  ['stdout', 3],
  ['stderr', 0],
] as const)(
  '%s that breaks while the command runs does not end the process',
  async (name, code) => {
    const context = contextFor('here');
    let received = false;
    const breaking: Command = async () => {
      context[name].destroy();
      // 受け手がいなければ、emit がその場で例外を投げる。実際のイベントでは、プロセスが落ちる。
      received = context[name].emit('error', new Error('gone'));
      return { exitCode: 0, data: {}, text: '' };
    };
    const result = await createCli([{ name: 'other', run: breaking }])(['other'], context);
    expect({ result, received }).toEqual({ result: code, received: true });
  },
);

test('stderr that breaks while a failure is reported to stdout does not end the process', async () => {
  const context = contextFor('here');
  let receivers = 0;
  const slow = new Writable({
    write: (_chunk, _encoding, done) =>
      setImmediate(() => {
        receivers = context.stderr.listenerCount('error');
        done();
      }),
  });
  expect(await runCli(['unknown', '--json'], { ...context, stdout: slow })).toBe(2);
  expect(receivers).toBe(1);
});

test('a file that cannot be opened as the output is a failure', async () => {
  const cwd = await emptyWorkspace();
  const absent = createWriteStream(join(cwd, 'absent/report.json'));
  expect(await runCli(['init', '--json'], { ...contextFor(cwd), stdout: absent })).toBe(3);
});

test('a file stream of the caller writes the report where the caller wants it', async () => {
  const path = join(await emptyWorkspace(), 'report');
  await writeFile(path, 'head');
  const stream = createWriteStream(path, { flags: 'r+', start: 4 });
  await once(stream, 'open');
  expect(await runCli(['unknown'], { ...contextFor('here'), stderr: stream })).toBe(2);
  expect(await readFile(path, 'utf8')).toBe(`headUSAGE: ${USAGE}\n`);
});

test.each([['init'], ['unknown']])('outputs that work keep no listener: %s', async (command) => {
  const context = contextFor(await emptyWorkspace());
  const both = () => [context.stdout, context.stderr].map(listeners);
  const before = both();
  await runCli([command], context);
  expect(both()).toEqual(before);
});

test.each<[string, number, (stream: Writable, done: () => void) => void]>([
  ['written', 0, (_, done) => done()],
  ['destroyed without a reason', 3, (stream) => stream.destroy()],
  ['destroyed with an error', 3, (stream) => stream.destroy(new Error('gone'))],
])('the run waits for the output, and ends as soon as it is %s', async (_, code, end) => {
  let finish = () => {};
  const slow = new Writable({
    write: (_chunk, _encoding, done) => {
      finish = done;
    },
  });
  const done: Command = async () => ({ exitCode: 0, data: {}, text: '' });
  const cli = createCli([{ name: 'other', run: done }]);
  const results: number[] = [];
  // 終わらない誤りも比べて見つけるため、終わるのを待たずに結果を見る。
  void cli(['other'], { ...contextFor('here'), stdout: slow }).then((result) => {
    results.push(result);
  });
  await settle();
  expect(results).toEqual([]);
  end(slow, finish);
  await settle();
  expect(results).toEqual([code]);
});

test('setup-solver returns a negative report without installing or touching qa', async () => {
  const cwd = await emptyWorkspace();
  const context = contextFor(cwd);
  const env = { TMPDIR: cwd, VERIDIA_SOLVER_INSTALL: '0', HOME: cwd };
  const code = await runCli(['setup-solver', '--json'], { ...context, env });
  expect(code).toBe(1);
  expect(context.stderr.text).toBe('');
  expect(parseLine(context.stdout.text)).toEqual({
    ok: false, command: 'setup-solver', data: {
      status: 'solver_not_found', solver: null, smoke: null,
      cache: { directory: join(cwd, '.veridia'), action: 'skipped' },
      attempts: [
        { stage: 'native', source: 'path', status: 'not_found' },
        { stage: 'workspace', source: 'workspace', status: 'not_found' },
        { stage: 'cache', source: 'cache-wasm', status: 'not_found' },
      ],
    },
  });
  const text = contextFor(cwd);
  expect(await runCli(['setup-solver'], { ...text, env })).toBe(1);
  expect(text.stdout.text).toBe('ソルバ診断\tsolver_not_found\nキャッシュ\tskipped\nZ3 が見つかりません。\n');
  expect(await readdir(cwd)).toEqual([]);
});

test.each(['--scope', '--invalid', 'extra'])('setup-solver rejects %s without side effects', async (arg) => {
  const cwd = await emptyWorkspace();
  const result = await runJson(cwd, 'setup-solver', arg, '--json');
  expect(result).toMatchObject({
    code: 2, stderr: '', output: { ok: false, command: null, error: { code: 'USAGE', details: {} } },
  });
  expect(await readdir(cwd)).toEqual([]);
});

test('setup-solver rejects explicit cache overlap even when native Z3 is available', async () => {
  const cwd = await emptyWorkspace();
  const context = contextFor(cwd);
  const externalPath = join(cwd, 'QA', 'not-created');
  const env = { TMPDIR: cwd, PATH: process.env.PATH, VERIDIA_CACHE_DIR: externalPath };
  expect(await runCli(['setup-solver', '--json'], { ...context, env })).toBe(3);
  expect(parseLine(context.stdout.text)).toEqual({
    ok: false, command: 'setup-solver', error: {
      code: 'SOLVER_CONFIG_INVALID', message: expect.stringMatching(/qa/),
      details: { variable: 'VERIDIA_CACHE_DIR', externalPath },
    },
  });
  expect(await readdir(cwd)).toEqual([]);
});

test('setup-solver reports the native solver as text and JSON', async () => {
  const cwd = await emptyWorkspace();
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TMPDIR: cwd,
    VERIDIA_SOLVER_INSTALL: '0' };
  const context = contextFor(cwd);
  expect(await runCli(['setup-solver', '--json'], { ...context, env })).toBe(0);
  const { data } = parseLine(context.stdout.text);
  expect(data).toMatchObject({
    status: 'ready', solver: { kind: 'native', version: expect.stringMatching(/^\d+\./) },
    cache: { action: 'not_needed' }, smoke: { passed: true },
  });
  const text = contextFor(cwd);
  expect(await runCli(['setup-solver'], { ...text, env })).toBe(0);
  expect(text.stdout.text).toBe(
    `ソルバ診断\tready\nキャッシュ\tnot_needed\nZ3\tnative\t${data.solver.version}\t${data.solver.location}\n`,
  );
  expect(await readdir(cwd)).toEqual([]);
});

test('does not install into the default cache under QA or a conflicting workspace', async () => {
  const cwd = await emptyWorkspace();
  const context = contextFor(cwd);
  const HOME = join(cwd, 'QA');
  const env = { HOME, TMPDIR: cwd };
  expect(await runCli(['setup-solver', '--json'], { ...context, env })).toBe(3);
  expect(parseLine(context.stdout.text)).toEqual({
    ok: false, command: 'setup-solver', error: {
      code: 'WORKSPACE_CONFLICT', message: expect.stringContaining('qa'),
      details: { externalPath: join(HOME, '.veridia') },
    },
  });
  expect(await readdir(cwd)).toEqual([]);
  const file = join(cwd, 'qa');
  await writeFile(file, 'untouched');
  const conflict = contextFor(cwd);
  expect(await runCli(['setup-solver', '--json'], {
    ...conflict, env: { TMPDIR: cwd, HOME: cwd },
  })).toBe(3);
  expect(parseLine(conflict.stdout.text)).toMatchObject({
    ok: false, command: 'setup-solver', error: { code: 'WORKSPACE_CONFLICT', details: { path: 'qa' } },
  });
  expect(await readdir(cwd)).toEqual(['qa']);
  expect(await readFile(file, 'utf8')).toBe('untouched');
});

test('reports invalid settings and a missing home separately', async () => {
  const cwd = await emptyWorkspace();
  for (const [env, code, details] of [
    [{ VERIDIA_SOLVER_INSTALL: 'no' }, 'SOLVER_CONFIG_INVALID', { variable: 'VERIDIA_SOLVER_INSTALL' }],
    [{}, 'SOLVER_SETUP_FAILED', {}],
  ] as const) {
    const context = contextFor(cwd);
    const exit = await runCli(['setup-solver', '--json'], { ...context, env: { TMPDIR: cwd, ...env } });
    expect(exit).toBe(3);
    expect(parseLine(context.stdout.text)).toEqual({
      ok: false, command: 'setup-solver', error: { code, message: expect.stringMatching(/./), details },
    });
    expect(await readdir(cwd)).toEqual([]);
  }
});

test.each(['missing', 'explicit-timeout', 'path-timeout', 'invalid-reply'] as const)(
  'preserves existing tier files when setup fails: %s', async (mode) => {
    const cwd = await emptyWorkspace();
    const qa = join(cwd, 'qa');
    await mkdir(join(qa, 'generated'), { recursive: true });
    const project = join(qa, 'project.yaml');
    const proof = join(qa, 'generated/proof.json');
    await writeFile(project, 'schemaVersion: 1\n');
    await writeFile(proof, '{"previous":true}\n');
    const timeoutMs = mode === 'invalid-reply' ? 10_000 : 50;
    const env: Record<string, string | undefined> = {
      TMPDIR: cwd, SystemRoot: process.env.SystemRoot,
      VERIDIA_SOLVER_INSTALL: '0', VERIDIA_SOLVER_TIMEOUT_MS: String(timeoutMs),
    };
    if (mode === 'path-timeout') {
      env.PATH = cwd;
      await writeFile(join(cwd, process.platform === 'win32' ? 'z3.exe' : 'z3'), '', { mode: 0o755 });
    } else if (mode !== 'missing') {
      env.VERIDIA_Z3_PATH = process.execPath;
    }
    const cp = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    const stub = String.raw`
      const lines = require('node:readline').createInterface({ input: process.stdin });
      lines.on('line', (line) => {
        if (process.argv[1] !== 'invalid-reply') return;
        const marker = line.match(/^\(echo "([^"]+)"\)$/)?.[1];
        if (!marker) return;
        const text = marker.endsWith(':handshake') ? '(:name "Z3")\n(:version "4")' : 'invalid';
        process.stdout.write(text + '\n' + marker + '\n');
      });
    `;
    if (mode !== 'missing') {
      onTestFinished(() => { vi.mocked(spawn).mockReset(); });
      vi.mocked(spawn).mockImplementationOnce((_file, _args, opts) =>
        cp.spawn(process.execPath, ['-e', stub, mode], opts));
    }
    const context = contextFor(cwd);
    const result = runCli(['setup-solver', '--json'], { ...context, env });
    const exit = await expectSolverExit(result, timeoutMs);
    const output = parseLine(context.stdout.text);
    expect(exit).toBe(mode === 'explicit-timeout' ? 3 : 1);
    if (mode === 'explicit-timeout') {
      expect(output).toEqual({
        ok: false, command: 'setup-solver', error: {
          code: 'SOLVER_CONFIG_INVALID', message: expect.stringMatching(/./),
          details: { variable: 'VERIDIA_Z3_PATH', externalPath: process.execPath, solverStatus: 'solver_timeout', timeoutMs },
        },
      });
    } else {
      const expected = mode === 'invalid-reply'
        ? {
              status: 'solver_error', solver: { source: 'env', version: '4' },
              smoke: { passed: false, reason: 'protocol_error', message: expect.stringMatching(/before_checkpoint.*\[check-sat-using smt\]/) },
            }
        : mode === 'path-timeout'
          ? { status: 'solver_timeout', solver: { source: 'path' }, smoke: { passed: false, timeoutMs } }
          : { status: 'solver_not_found', solver: null };
      expect(output).toMatchObject({ ok: false, command: 'setup-solver', data: expected });
    }
    expect(await readFile(project, 'utf8')).toBe('schemaVersion: 1\n');
    expect(await readFile(proof, 'utf8')).toBe('{"previous":true}\n');
    expect((await readdir(qa)).sort()).toStrictEqual(['generated', 'project.yaml']);
    expect(await readdir(join(qa, 'generated'))).toStrictEqual(['proof.json']);
  },
);

async function placeOldZ3(forbidQueries = false) {
  const cwd = await emptyWorkspace();
  const location = join(cwd, process.platform === 'win32' ? 'z3.exe' : 'z3');
  await writeFile(location, '', { mode: 0o755 });
  const env = { PATH: cwd, SystemRoot: process.env.SystemRoot, TMPDIR: cwd, VERIDIA_SOLVER_INSTALL: '0' };
  const cp = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  const stub = String.raw`
    const forbid = ${JSON.stringify(forbidQueries)};
    const answers = ['sat', 'unsat'];
    require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
      if (line === '(check-sat-using smt)' || line === '(check-sat)') {
        if (forbid) process.exit(2);
        console.log(answers.shift());
      }
      if (line.startsWith('(get-value ')) console.log('((x 42) (ok true) (tag "veridia"))');
      if (line === '(get-info :name)') console.log('(:name "Z3")');
      if (line === '(get-info :version)') console.log('(:version "4.15.4")');
      if (line.includes('max_power_expansion')) console.log('(error "unknown parameter")');
      if (line.startsWith('(echo ')) console.log(line.slice(7, -2));
      if (line === '(exit)') process.exit();
    });
  `;
  onTestFinished(() => { vi.mocked(spawn).mockReset(); });
  vi.mocked(spawn).mockImplementation((_file, _args, opts) => cp.spawn(process.execPath, ['-e', stub], opts));
  return { cwd, location, env };
}

test('uses an older Z3 selected explicitly without sending options it does not know', async () => {
  const { cwd, location, env } = await placeOldZ3();
  const context = contextFor(cwd);
  expect(await runCli(['setup-solver'], { ...context, env: { ...env, VERIDIA_Z3_PATH: location } })).toBe(0);
  expect(context.stderr.text).toBe('');
  expect(context.stdout.text).toBe(
    `ソルバ診断\tready\nキャッシュ\tnot_needed\nZ3\tnative\t4.15.4\t${location}\n`,
  );
});

test('explains in text and JSON why older PATH and workspace solvers are not used without running PATH queries', async () => {
  const { cwd, location, env } = await placeOldZ3(true);
  const workspaceDir = join(cwd, 'node_modules', 'z3-solver');
  await mkdir(workspaceDir, { recursive: true });
  await writeFile(join(workspaceDir, 'package.json'), JSON.stringify({
    name: 'z3-solver', version: '4.15.4', main: 'node.js',
  }));
  await writeFile(join(workspaceDir, 'node.js'), '');
  await writeFile(join(workspaceDir, 'z3-built.wasm'), '');

  const json = contextFor(cwd);
  expect(await runCli(['setup-solver', '--json'], { ...json, env })).toBe(1);
  expect(json.stderr.text).toBe('');
  const pathReason = '固定版 5.5.0 と異なる版の Z3 です（4.15.4）。';
  const workspaceReason = '固定版 5.5.0 と異なる版の z3-solver です（4.15.4）。';
  expect(parseLine(json.stdout.text)).toMatchObject({
    ok: false, command: 'setup-solver', data: {
      status: 'solver_not_found', solver: null, attempts: [
        { stage: 'native', source: 'path', status: 'unusable', location, reason: pathReason },
        { stage: 'workspace', source: 'workspace', status: 'unusable', location: workspaceDir, reason: workspaceReason },
        { stage: 'cache', status: 'not_found' },
      ],
    },
  });
  const text = contextFor(cwd);
  expect(await runCli(['setup-solver'], { ...text, env })).toBe(1);
  expect(text.stderr.text).toBe('');
  expect(text.stdout.text).toBe(
    `ソルバ診断\tsolver_not_found\nキャッシュ\tskipped\n` +
    `使わなかった候補\t${location}\t${pathReason}\n` +
    `使わなかった候補\t${workspaceDir}\t${workspaceReason}\n` +
    'Z3 が見つかりません。\n',
  );
});

test('prints a missing version and sanitizes diagnostics when the handshake fails', async () => {
  const cwd = await emptyWorkspace();
  const prepare = vi.spyOn(core, 'prepareSolver').mockResolvedValueOnce({
    status: 'solver_error',
    solver: { stage: 'native', kind: 'native', source: 'path', location: '/opt/z3', version: null },
    cache: { action: 'not_needed', directory: null }, attempts: [
      { stage: 'native', source: 'path', status: 'unusable', location: '/old\tz3', reason: '版\n（4）' },
    ],
    smoke: { passed: false, reason: 'handshake_failed', message: '応答が不正です。\n終了' },
  });
  try {
    expect(await run(cwd, 'setup-solver')).toStrictEqual({
      code: 1, stderr: '',
      stdout: 'ソルバ診断\tsolver_error\nキャッシュ\tnot_needed\nZ3\tnative\t-\t/opt/z3\n使わなかった候補\t/old\\tz3\t版\\n（4）\n応答が不正です。\\n終了\n',
    });
  } finally {
    prepare.mockRestore();
  }
});
