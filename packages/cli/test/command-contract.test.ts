import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { expect, test } from 'vitest';
import {
  checkWorkspaceWithIndex,
  managedPath,
  OperationError,
  queryWorkspaceStatus,
} from '@veridia/core';
import { isNonBlankString, isValidId } from '@veridia/schema';
import { readJsonInput } from '../src/json-input.ts';
import { createCli, runCli } from '../src/run-cli.ts';
import { contextFor, emptyWorkspace, parseLine } from './streams.ts';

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

test('conflicting option types cannot redirect a call to a different command', async () => {
  const run = async () => result({});
  const cli = createCli([
    { name: 'show', options: { mode: { type: 'string' } }, run },
    { name: 'copy', options: { mode: { type: 'boolean' } }, run },
  ]);
  expect(await invoke(cli, '', ['--mode', 'show', 'copy'])).toEqual({
    code: 2, ok: false, command: null,
    error: { code: 'USAGE', message: '使い方: veridia show|copy [--json]', details: {} },
  });
});

const cli = createCli([
  {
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
      if (!positional || !isValidId(positional, 'question')) {
        throw new OperationError('USAGE', '質問 ID が不正です。');
      }
      const operation = options['operation-id'];
      if (typeof operation !== 'string' || !isNonBlankString(operation)) {
        throw new OperationError('USAGE', '操作 ID が不正です。');
      }
      const file = options['audit-summary'];
      const audit = typeof file === 'string' ? await readJsonInput(context, { file }) : null;
      return async (store) => {
        const path = managedPath(`qa/questions/${positional}.yaml`);
        const before = await store.read(path);
        const written = await store.apply({ writes: [{ before, bytes: Buffer.from(operation) }] });
        return result({ positional, options, audit, written });
      };
    },
  },
  {
    name: 'inspect',
    positional: 'optional',
    access: 'read',
    prepare({ cwd, now }, { positional }) {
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
  },
  {
    name: 'parse',
    access: 'none',
    options: { input: { type: 'string', required: true } },
    async prepare(context, { options }) {
      const input = options.input;
      if (typeof input !== 'string') throw new OperationError('USAGE', '入力が必要です。');
      const value = await readJsonInput(context, input === '-' ? 'stdin' : { file: input });
      return async (...artifacts) => result({ count: artifacts.length, value });
    },
  },
]);

async function snapshot(cwd: string) {
  const entries = await readdir(cwd, { recursive: true, withFileTypes: true });
  const files = await Promise.all(entries.map(async (entry) => {
    const path = join(entry.parentPath, entry.name);
    return [path, entry.isDirectory() ? null : await readFile(path, 'base64')];
  }));
  return Object.fromEntries(files);
}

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
  ];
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

test('write access is limited to the declared directories', async () => {
  const cwd = await emptyWorkspace();
  const restricted = createCli([{
    name: 'restricted', access: 'write', directories: ['qa/questions'],
    prepare: () => async (store) => {
      const before = await store.read(managedPath('qa/decisions/GATE1-pay.yaml'));
      await store.apply({ writes: [{ before, bytes: Buffer.from('denied') }] });
      return result({});
    },
  }]);
  expect(await invoke(restricted, cwd, ['restricted'])).toEqual({
    code: 3, ok: false, command: 'restricted',
    error: {
      code: 'INTERNAL', details: {},
      message: 'qa/decisions/GATE1-pay.yaml は、このコマンドが書いてよい場所ではありません。',
    },
  });
  expect(await readdir(cwd)).toEqual([]);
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
