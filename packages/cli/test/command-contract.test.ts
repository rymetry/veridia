import { mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { expect, expectTypeOf, test } from 'vitest';
import {
  checkWorkspaceWithIndex,
  managedPath,
  OperationError,
  queryWorkspaceStatus,
} from '@veridia/core';
import { isNonBlankString, isValidId } from '@veridia/schema';
import { readJsonInput } from '../src/json-input.ts';
import { defineCommand, type NamedCommand, type Prepare } from '../src/command.ts';
import { createCli, runCli } from '../src/run-cli.ts';
import { contextFor, emptyWorkspace, parseLine, snapshot } from './streams.ts';

const result = (data: object) => ({ exitCode: 0 as const, data, text: '' });

async function invoke(
  cli: ReturnType<typeof createCli>,
  cwd: string,
  argv: string[],
  stdin = Readable.from([]),
) {
  const context = { ...contextFor(cwd), stdin };
  const code = await cli([...argv, '--json'], context);
  expect(context.stderr.text).toBe('');
  return { code, ...parseLine(context.stdout.text) };
}

test('a repeated JSON flag must not initialize the workspace', async () => {
  const cwd = await emptyWorkspace();
  expect(await invoke(runCli, cwd, ['--json', 'init'])).toEqual({
    code: 2, ok: false, command: null,
    error: { code: 'USAGE', message: '--json は一度だけ指定できます。', details: {} },
  });
  expect(await readdir(cwd)).toEqual([]);
});

test('conflicting option types are rejected in either order before dispatch', () => {
  const prepare = () => async () => result({});
  const show = {
    name: 'show', access: 'read', positional: 'required',
    options: { mode: { type: 'boolean' } }, prepare,
  } as const;
  const copy = {
    name: 'copy', access: 'write', directories: ['qa/questions'],
    options: { mode: { type: 'string' } }, prepare,
  } as const;
  for (const commands of [[show, copy], [copy, show]]) {
    expect(() => createCli(commands)).toThrow('--mode の型がコマンド間で異なります。');
  }
});

test.each(['boolean', 'string'] as const)('commands cannot redefine --json as %s', (type) => {
  const run = async () => result({});
  expect(() => createCli([{ name: 'show', options: { json: { type } }, run }]))
    .toThrow('--json は共通オプションです。');
});

test('unsupported aliases cannot change which command gets write access', () => {
  const mode = { type: 'boolean', short: 'm' } as const;
  const target = { type: 'string', short: 'm' } as const;
  const show = defineCommand({
    name: 'show', access: 'read', positional: 'required', options: { mode },
    prepare: () => async (reader) => result({ canWrite: 'apply' in reader }),
  });
  const copy = defineCommand({
    name: 'copy', access: 'write', directories: ['qa/questions'], options: { target },
    prepare: () => async (store) => result({ canWrite: 'apply' in store }),
  });
  expect(() => createCli([show, copy])).toThrow(/--mode.*short/);
  expect(() => createCli([copy, show])).toThrow(/--target.*short/);
});

test.each(['multiple', 'default', 'unknown'])('registration rejects the option property %s', (key) => {
  const value = { type: 'string', required: true, [key]: true } as const;
  const command = defineCommand({
    name: 'test', access: 'no-store', options: { value },
    prepare: (_, { options }) => async () => result({ value: options.value.trim() }),
  });
  expect(() => createCli([command])).toThrow(new RegExp('--value.*' + key));
});

test('registration rejects an option whose value parseArgs discards', () => {
  const options = { ['__proto__']: { type: 'string', required: true } } as const;
  expect(() => createCli([{ name: 'test', options, run: async () => result({}) }]))
    .toThrow(/--__proto__/);
});

test('registration rejects a non-enumerable required option alongside visible options', () => {
  const options = { dry: { type: 'boolean' }, 'operation-id': { type: 'string', required: true } } as const;
  Object.defineProperty(options, 'operation-id', { enumerable: false });
  expect(() => createCli([{ name: 'record', options, run: async () => result({}) }]))
    .toThrow(/--operation-id.*列挙/);
});

test('registration rejects an option literal that sets the prototype', () => {
  const options = { __proto__: { type: 'string', required: true } } as const;
  expect(() => createCli([{ name: 'record', options, run: async () => result({}) }]))
    .toThrow(/プロトタイプ/);
});

test('a null-prototype option table preserves required options', async () => {
  const options = { 'operation-id': { type: 'string', required: true } } as const;
  Object.setPrototypeOf(options, null);
  const record = defineCommand({
    name: 'record', access: 'no-store', options,
    prepare: (_, args) => async () => result(args.options),
  });
  expect(() => createCli([record])).not.toThrow();
  const custom = createCli([record]);
  expect(await invoke(custom, '', ['record'])).toEqual({
    code: 2, ok: false, command: null,
    error: { code: 'USAGE', message: '--operation-id を指定してください。', details: {} },
  });
  expect(await invoke(custom, '', ['record', '--operation-id', 'op'])).toEqual({
    code: 0, ok: true, command: 'record', data: { 'operation-id': 'op' },
  });
});

test('options named after Object methods are undefined when omitted and keep supplied values', async () => {
  const custom = createCli([defineCommand({
    name: 'show', access: 'no-store',
    options: { constructor: { type: 'string' }, toString: { type: 'boolean' } },
    prepare: (_, { options }) => async () => result({
      missing: [options.constructor === undefined, options.toString === undefined],
      options,
    }),
  })]);
  expect(await invoke(custom, '', ['show'])).toEqual({
    code: 0, ok: true, command: 'show', data: { missing: [true, true], options: {} },
  });
  expect(await invoke(custom, '', ['show', '--constructor', 'item', '--toString'])).toEqual({
    code: 0, ok: true, command: 'show',
    data: { missing: [false, false], options: { constructor: 'item', toString: true } },
  });
});

test.each([
  ['type', { type: 'number' }],
  ['required', { type: 'boolean', required: 'false' }],
] as const)('registration rejects an invalid %s from JavaScript', (key, mode) => {
  const command = { name: 'show', options: { mode }, run: async () => result({}) };
  // @ts-expect-error JavaScript から渡された宣言にも同じ制約を適用する
  expect(() => createCli([command])).toThrow(new RegExp('--mode.*' + key));
});

test('a command name cannot select different permissions in a different order', () => {
  const prepare = () => async () => result({});
  const read = { name: 'same', access: 'read', prepare } as const;
  const write = { name: 'same', access: 'write', directories: ['qa/questions'], prepare } as const;
  expect(() => createCli([read, write])).toThrow(/same.*重複/);
  expect(() => createCli([write, read])).toThrow(/same.*重複/);
});

test('registration rejects missing entries with a definition error', () => {
  expect(() => createCli(new Array<NamedCommand>(1))).toThrow(/コマンド定義/);
});

test('registration preserves the receiver of prototype methods', async () => {
  class Legacy {
    readonly name = 'legacy';
    #value = 23;
    async run() { return result({ value: this.#value }); }
  }
  class Prepared {
    readonly name = 'prepared';
    readonly access = 'no-store';
    #value = 42;
    prepare() { return async () => result({ value: this.#value }); }
  }
  class Reader {
    readonly name = 'reader';
    readonly access = 'read';
    #value = 56;
    prepare() { return async () => result({ value: this.#value }); }
  }
  class Writer {
    readonly name = 'writer';
    readonly access = 'write';
    readonly directories = ['qa/questions'] as const;
    #value = 94;
    prepare() { return async () => result({ value: this.#value }); }
  }
  const custom = createCli([new Legacy(), new Prepared(), new Reader(), new Writer()]);
  expect(await invoke(custom, '', ['legacy'])).toEqual({
    code: 0, ok: true, command: 'legacy', data: { value: 23 },
  });
  expect(await invoke(custom, '', ['prepared'])).toEqual({
    code: 0, ok: true, command: 'prepared', data: { value: 42 },
  });
  const cwd = await emptyWorkspace();
  expect(await invoke(custom, cwd, ['reader'])).toEqual({
    code: 0, ok: true, command: 'reader', data: { value: 56 },
  });
  expect(await invoke(custom, cwd, ['writer'])).toEqual({
    code: 0, ok: true, command: 'writer', data: { value: 94 },
  });
});

test('check validates scope without accessing unused stdin', async () => {
  const cwd = await emptyWorkspace();
  const context = {
    ...contextFor(cwd),
    get stdin(): never { throw new Error('unused stdin'); },
  };
  expect(await runCli(['check', '--scope=Q-1', '--json'], context)).toBe(2);
  expect(parseLine(context.stdout.text)).toEqual({
    ok: false, command: null,
    error: { code: 'USAGE', message: '--scope には有効な FEAT-* の ID を指定してください。', details: {} },
  });
  expect(context.stderr.text).toBe('');
  expect(await readdir(cwd)).toEqual([]);
});

test('a no-store command receives its declared positional and named arguments', async () => {
  const custom = createCli([defineCommand({
    name: 'show', access: 'no-store', positional: 'required',
    options: { name: { type: 'string', required: true } },
    prepare: (_, { positional, options }) => async () => result({ id: positional, name: options.name }),
  })]);
  expect(await invoke(custom, '', ['show', 'FEAT-pay', '--name', 'Ada'])).toEqual({
    code: 0, ok: true, command: 'show', data: { id: 'FEAT-pay', name: 'Ada' },
  });
});

test('shared option types keep per-command requiredness and cannot be changed after registration', async () => {
  const mode: { type: 'string' | 'boolean' } = { type: 'string' };
  const prepare = () => async () => result({});
  const shared = [
    { name: 'show', access: 'read', options: { mode }, prepare },
    { name: 'copy', access: 'write', directories: ['qa/questions'],
      options: { mode: { type: 'string', required: true } }, prepare },
  ] as const;
  expect(() => createCli(shared)).not.toThrow();
  const custom = createCli(shared);
  mode.type = 'boolean';
  const cwd = await emptyWorkspace();
  for (const name of ['show', 'copy']) {
    expect(await invoke(custom, cwd, ['--mode', 'show', name])).toEqual({
      code: 0, ok: true, command: name, data: {},
    });
  }
  expect(await invoke(custom, cwd, ['show'])).toEqual({ code: 0, ok: true, command: 'show', data: {} });
  expect(await invoke(custom, cwd, ['copy'])).toEqual({
    code: 2, ok: false, command: null,
    error: { code: 'USAGE', message: '--mode を指定してください。', details: {} },
  });
});

const commands = [
  defineCommand({
    name: 'record',
    access: 'write',
    directories: ['qa/questions'],
    positional: 'required',
    options: {
      'operation-id': { type: 'string', required: true },
      'expected-answer-hash': { type: 'string' },
      'review-hash': { type: 'string' },
      'audit-summary': { type: 'string' },
      dry: { type: 'boolean' },
    },
    async prepare(context, { positional, options }) {
      expectTypeOf(positional).toEqualTypeOf<string>();
      expectTypeOf(options['operation-id']).toEqualTypeOf<string>();
      expectTypeOf(options['review-hash']).toEqualTypeOf<string | undefined>();
      if (!isValidId(positional, 'question')) {
        throw new OperationError('USAGE', '質問 ID が不正です。');
      }
      const operation = options['operation-id'];
      if (!isNonBlankString(operation)) {
        throw new OperationError('USAGE', '操作 ID が不正です。');
      }
      const file = options['audit-summary'];
      const audit = file !== undefined ? await readJsonInput(context, { file }) : null;
      return async (store) => {
        const path = managedPath(`qa/questions/${positional}.yaml`);
        const before = await store.read(path);
        const written = await store.apply({ writes: [{ before, bytes: Buffer.from(operation) }] });
        return result({ positional, options, audit, written });
      };
    },
  }),
  defineCommand({
    name: 'inspect',
    positional: 'optional',
    access: 'read',
    prepare({ cwd, now }, { positional }) {
      expectTypeOf(positional).toEqualTypeOf<string | undefined>();
      if (positional !== undefined && !isValidId(positional, 'feature')) {
        throw new OperationError('USAGE', '機能 ID が不正です。');
      }
      return async (reader) => {
        const options = { reader, now: now() };
        const check = await checkWorkspaceWithIndex(cwd, { ...options, scope: positional });
        const status = await queryWorkspaceStatus(cwd, options);
        return result({
          canWrite: 'apply' in reader,
          scope: check.scope,
          features: status.features.map((feature) => feature.title),
        });
      };
    },
  }),
  defineCommand({
    name: 'parse',
    access: 'no-store',
    options: { input: { type: 'string', required: true } },
    async prepare(context, { options }) {
      const input = options.input;
      const value = await readJsonInput(context, input === '-' ? 'stdin' : { file: input });
      return async (...artifacts) => result({ count: artifacts.length, value });
    },
  }),
];

const cli: ReturnType<typeof createCli> = (argv, context) => createCli(commands)(argv, context);

async function indexedWorkspace() {
  const cwd = await emptyWorkspace();
  expect((await invoke(runCli, cwd, ['init'])).code).toBe(0);
  const path = join(cwd, 'qa/features/pay.yaml');
  const feature = 'schemaVersion: 1\nfeatureId: FEAT-pay\ntitle: ';
  await writeFile(path, feature + 'old\n');
  await writeFile(join(cwd, 'qa/generated/proofs/pay.json'), '{}');
  expect((await invoke(runCli, cwd, ['status'])).code).toBe(0);
  expect((await readdir(join(cwd, '.veridia'))).sort()).toEqual(['index.lock', 'index.sqlite']);
  await writeFile(path, feature + 'new\n');
  return cwd;
}

test('usage errors precede store access and leave all artifacts, the stale DB and lock intact', async () => {
  const cwd = await indexedWorkspace();
  const invalid = join(cwd, 'invalid.json');
  await writeFile(invalid, '{');
  const before = await snapshot(cwd);
  const record = ['record', 'Q-1', '--operation-id', 'op'];
  const cases: [string[], RegExp][] = [
    [['record', '--operation-id=op'], /使い方/],
    [[...record, 'Q-2'], /使い方/],
    [['record', 'Q-1'], /--operation-id を指定/],
    [[...record, '--other'], /Unknown option '--other'/],
    [[...record, '--operation-id=op'], /--operation-id は一度だけ/],
    [[...record, '--dry', '--dry'], /--dry は一度だけ/],
    [[...record, '--json'], /--json は一度だけ/],
    [['record', 'FEAT-x', '--operation-id=op'], /質問 ID/],
    [['record', 'Q-1', '--operation-id= '], /操作 ID/],
    [[...record, '--audit-summary', invalid], /UTF-8 の JSON/],
    [['inspect', 'FEAT-pay', 'FEAT-x'], /使い方/],
    [['inspect', 'Q-1'], /機能 ID/],
    [['parse', 'extra', '--input=-'], /使い方/],
    [['parse', '--input='], /入力ファイルのパス/],
  ];
  expect(cases.length).toBeGreaterThan(0);
  for (const [argv, message] of cases) {
    const failure = {
      code: 2, ok: false, command: null,
      error: { code: 'USAGE', message: expect.stringMatching(message), details: {} },
    };
    expect(await invoke(cli, cwd, argv), argv.join(' ')).toEqual(failure);
    expect(await snapshot(cwd)).toEqual(before);
    expect(await invoke(cli, join(cwd, 'missing'), argv)).toEqual(failure);
  }
});

test.skipIf(process.platform === 'win32')('workspace snapshots preserve dangling link targets', async () => {
  const cwd = await emptyWorkspace();
  await symlink('missing', join(cwd, 'alias'));
  expect(await snapshot(cwd)).toMatchObject({ alias: { target: 'missing', bytes: null } });
});

test('the writer receives the positional argument, operation ID, both hashes and explicit audit file', async () => {
  const cwd = await emptyWorkspace();
  await writeFile(join(cwd, 'audit.json'), '{"iterationCount":2}');
  const answer = 'a'.repeat(64);
  const review = 'b'.repeat(64);
  const response = await invoke(cli, cwd, [
    '--operation-id', 'inspect', 'record', '--review-hash=' + review, 'Q-1',
    '--expected-answer-hash', answer, '--audit-summary', 'audit.json',
  ]);
  expect(response).toEqual({
    code: 0, ok: true, command: 'record',
    data: {
      positional: 'Q-1',
      options: {
        'operation-id': 'inspect',
        'expected-answer-hash': answer,
        'review-hash': review,
        'audit-summary': 'audit.json',
      },
      audit: { iterationCount: 2 },
      written: ['qa/questions/Q-1.yaml'],
    },
  });
  expect(await readFile(join(cwd, 'qa/questions/Q-1.yaml'), 'utf8')).toBe('inspect');
  expect((await readdir(cwd)).sort()).toEqual(['audit.json', 'qa']);
});

test('write access stays limited to the registered directories across invocations', async () => {
  const directories: ['qa/questions' | 'qa/decisions'] = ['qa/questions'];
  const custom = createCli([{
    name: 'restricted', access: 'write', directories,
    prepare() {
      directories[0] = 'qa/decisions';
      return async (store) => {
        const before = await store.read(managedPath('qa/decisions/GATE1-pay.yaml'));
        return result({ written: await store.apply({ writes: [{ before, bytes: Buffer.from('no') }] }) });
      };
    },
  }]);
  const cwd = await emptyWorkspace();
  for (let i = 0; i < 2; i++) {
    expect(await invoke(custom, cwd, ['restricted'])).toEqual({
      code: 3, ok: false, command: 'restricted',
      error: {
        code: 'INTERNAL', details: {},
        message: 'qa/decisions/GATE1-pay.yaml は、このコマンドが書いてよい場所ではありません。',
      },
    });
    expect(await readdir(cwd)).toEqual([]);
  }
});

test('reader-only commands scan current data in memory without creating or updating an index', async () => {
  const cold = await emptyWorkspace();
  await mkdir(join(cold, 'qa'));
  const before = await snapshot(cold);
  expect(await invoke(cli, cold, ['inspect'])).toEqual({
    code: 0, ok: true, command: 'inspect', data: { canWrite: false, scope: null, features: [] },
  });
  expect(await snapshot(cold)).toEqual(before);

  const warm = await indexedWorkspace();
  const indexed = await snapshot(warm);
  expect(await invoke(cli, warm, ['inspect', 'FEAT-pay'])).toEqual({
    code: 0, ok: true, command: 'inspect',
    data: { canWrite: false, scope: 'FEAT-pay', features: ['new'] },
  });
  expect(await snapshot(warm)).toEqual(indexed);
});

test('a command without a store reads the selected file or injected stdin only', async () => {
  const cwd = await emptyWorkspace();
  await writeFile(join(cwd, 'input.json'), '{"input":1}');
  const stdin = Readable.from(['{"input":2}']);
  expect(await invoke(cli, cwd, ['parse', '--input=input.json'], stdin)).toEqual({
    code: 0, ok: true, command: 'parse', data: { count: 0, value: { input: 1 } },
  });
  expect(await invoke(cli, join(cwd, 'missing'), ['parse', '--input', '-'], stdin)).toEqual({
    code: 0, ok: true, command: 'parse', data: { count: 0, value: { input: 2 } },
  });
  expect(await readdir(cwd)).toEqual(['input.json']);
});

test('read errors in prepare keep the selected command and leave the workspace untouched', async () => {
  const cwd = await indexedWorkspace();
  const before = await snapshot(cwd);
  const broken = Readable.from((async function* () {
    yield '{}';
    throw new Error('broken');
  })());
  for (const [file, message] of [
    ['missing.json', '入力ファイルが見つかりません。'],
    ['.', '入力ファイルを読み取れませんでした。'],
    ['-', '標準入力を読み取れませんでした。'],
  ] as const) {
    expect(await invoke(cli, cwd, ['parse', '--input', file], broken)).toEqual({
      code: 3, ok: false, command: 'parse', error: { code: 'READ_FAILED', message, details: {} },
    });
    expect(await snapshot(cwd)).toEqual(before);
  }
});

test('an unexpected preparation failure identifies the selected command', async () => {
  const custom = createCli([{
    name: 'early', access: 'read', prepare() { throw new Error('early failure'); },
  }]);
  expect(await invoke(custom, '', ['early'])).toEqual({
    code: 3, ok: false, command: 'early',
    error: { code: 'INTERNAL', message: 'early failure', details: {} },
  });
});

test('read and write access stay bound to the original workspace and declared roots', async () => {
  const cwd = await emptyWorkspace();
  const other = await emptyWorkspace();
  const context = contextFor(cwd);
  const roots: ['qa/decisions' | 'qa/questions'] = ['qa/decisions'];
  const custom = createCli([
    {
      name: 'save', access: 'write', directories: roots,
      prepare() {
        roots[0] = 'qa/questions';
        Object.assign(context, { cwd: other });
        return async (store) => {
          const before = await store.read(managedPath('qa/decisions/GATE1-pay.yaml'));
          return result({ written: await store.apply({ writes: [{ before, bytes: Buffer.from('one') }] }) });
        };
      },
    },
    {
      name: 'load', access: 'read',
      prepare() {
        Object.assign(context, { cwd: other });
        return async (reader) => {
          const entry = await reader.read(managedPath('qa/decisions/GATE1-pay.yaml'));
          return result({ value: entry.bytes?.toString() });
        };
      },
    },
  ]);
  expect(await custom(['save', '--json'], context)).toBe(0);
  expect(parseLine(context.stdout.text)).toEqual({
    ok: true, command: 'save', data: { written: ['qa/decisions/GATE1-pay.yaml'] },
  });
  expect(await readFile(join(cwd, 'qa/decisions/GATE1-pay.yaml'), 'utf8')).toBe('one');
  Object.assign(context, contextFor(cwd));
  expect(await custom(['load', '--json'], context)).toBe(0);
  expect(parseLine(context.stdout.text)).toEqual({ ok: true, command: 'load', data: { value: 'one' } });
  expect(await readdir(other)).toEqual([]);
});

test('a writer can use every declared root in the same change set', async () => {
  const cwd = await emptyWorkspace();
  const paths = ['qa/questions/Q-1.yaml', 'qa/decisions/GATE1-pay.yaml'];
  expect(paths).toHaveLength(2);
  const custom = createCli([{
    name: 'batch', access: 'write', directories: ['qa/questions', 'qa/decisions'],
    prepare: () => async (store) => {
      const writes = await Promise.all(paths.map(async (path) => ({
        before: await store.read(managedPath(path)), bytes: Buffer.from(path),
      })));
      return result({ written: await store.apply({ writes }) });
    },
  }]);
  expect(await invoke(custom, cwd, ['batch'])).toEqual({
    code: 0, command: 'batch', ok: true, data: { written: paths },
  });
  for (const path of paths) expect(await readFile(join(cwd, path), 'utf8')).toBe(path);
});

test('scope follows the declared option type even when it is a flag', async () => {
  type Writer = Extract<NamedCommand, { access: 'write' }>;
  expectTypeOf<[]>().not.toMatchTypeOf<Writer['directories']>();
  expectTypeOf<Parameters<Awaited<ReturnType<Prepare<void>>>>>().toEqualTypeOf<[]>();
  const custom = createCli([defineCommand({
    name: 'probe', access: 'no-store',
    options: { scope: { type: 'boolean' }, trace: { type: 'boolean', required: true } },
    prepare(_, { options, positional }) {
      expectTypeOf(positional).toEqualTypeOf<undefined>();
      expectTypeOf(options.scope).toEqualTypeOf<boolean | undefined>();
      expectTypeOf(options.trace).toEqualTypeOf<boolean>();
      return async () => result(options);
    },
  })]);
  expect(await invoke(custom, '', ['probe', '--scope', '--trace'])).toEqual({
    code: 0, ok: true, command: 'probe', data: { scope: true, trace: true },
  });
});

test('prepare and its reader share one cwd even if the caller supplies a getter', async () => {
  const cwd = await emptyWorkspace();
  const other = await emptyWorkspace();
  const custom = createCli([{
    name: 'show', access: 'read',
    prepare: ({ cwd }) => async (reader) => result({
      cwd, files: (await reader.list('qa/questions')).files,
    }),
  }]);
  await mkdir(join(cwd, 'qa/questions'), { recursive: true });
  await writeFile(join(cwd, 'qa/questions/Q-2.yaml'), 'data');
  const context = contextFor(cwd);
  const roots = [cwd, other];
  const code = await custom(['show', '--json'], {
    ...context,
    get cwd() { return roots.shift() ?? other; },
  });
  expect(code).toBe(0);
  expect(parseLine(context.stdout.text)).toEqual({
    ok: true, command: 'show', data: { cwd, files: ['qa/questions/Q-2.yaml'] },
  });
});
