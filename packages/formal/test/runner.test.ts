import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { expectSolverExit } from '../../../tooling/expect-solver-exit.ts';
import { runQueryBatch, runWithSolverSession, type RunnerOptions } from '../src/runner.ts';
import { PINNED_Z3_SOLVER_VERSION } from '../src/solver-archives.ts';
import type { QueryAnswer, SmtQuery, SolverCandidateInfo } from '../src/types.ts';

vi.mock('node:child_process', { spy: true });

const nativePath = (process.env.PATH ?? '').split(delimiter)
  .map((dir) => join(dir, process.platform === 'win32' ? 'z3.exe' : 'z3'))
  .find(existsSync);
if (!nativePath) throw new Error('実ソルバテストに必要な z3 が PATH にありません。');
// 違う版では、時間切れなどの分かりにくい形で失敗する。
const nativeVersion = spawnSync(nativePath, ['-version'], { encoding: 'utf8' }).stdout;
if (!nativeVersion.startsWith(`Z3 version ${PINNED_Z3_SOLVER_VERSION} `)) {
  throw new Error(`実ソルバテストには、固定版 ${PINNED_Z3_SOLVER_VERSION} の z3 が必要です: ${nativeVersion}`);
}
const solvers: SolverCandidateInfo[] = [
  { kind: 'native', stage: 'native', source: 'path', location: nativePath, version: null },
  {
    kind: 'wasm', stage: 'workspace', source: 'workspace',
    location: fileURLToPath(import.meta.resolve('z3-solver')), version: null,
  },
];

const typed: SmtQuery = {
  id: 'values',
  script: `(declare-datatypes () ((Color orange blue)))
    (declare-const error Int) (declare-const unsupported Int)
    (declare-const ok Bool) (declare-const v String) (declare-const val Color)
    (assert (= error 18)) (assert (= unsupported (- 10)))
    (assert ok) (assert (= v "one
(reset)
two")) (assert (= val blue))`,
  outputs: [
    { name: 'error', sort: { kind: 'int' } },
    { name: 'unsupported', sort: { kind: 'int' } },
    { name: 'ok', sort: { kind: 'bool' } },
    { name: 'v', sort: { kind: 'string' } },
    { name: 'val', sort: { kind: 'enum', symbols: ['orange', 'blue'] } },
  ],
};
const expected = {
  id: 'values', status: 'sat', values: {
    error: { kind: 'int', value: '18' },
    unsupported: { kind: 'int', value: '-10' },
    ok: { kind: 'bool', value: true },
    v: { kind: 'string', value: 'one\n(reset)\ntwo' },
    val: { kind: 'enum', value: 'blue' },
  },
};
const contradiction = {
  id: 'conflict',
  script: '(declare-const error Bool) (assert (and error (not error)))',
};

describe.each(solvers)('$kind runner', (solver) => {
  let options: RunnerOptions;
  beforeEach(() => {
    vi.mocked(spawn).mockClear();
    options = {
      solver, cwd: process.cwd(), tempDir: process.cwd(), timeoutMs: 15_000,
      env: { ...process.env, NODE_V8_COVERAGE: 'unexpected', NODE_OPTIONS: '--invalid' },
    };
  });

  test('round trips a literal Windows path through the query and model', async () => {
    const path = 'C:\\users\\alice';
    const result = await runQueryBatch(options, [{
      id: 'path', script: '(declare-const x String) (assert (= x "' + path + '"))',
      outputs: [{ name: 'x', sort: { kind: 'string' } }],
    }]);
    expect(result).toMatchObject({
      status: 'completed', value: [{ id: 'path', status: 'sat', values: { x: { kind: 'string', value: path } } }],
    });
  });

  test('reads values that depend on a long string the solver is free to choose', async () => {
    const long = {
      id: 'long',
      script: `(declare-const x String) (declare-const y String) (declare-const at Int) (declare-const has Bool)
        (assert (str.prefixof "id-" x)) (assert (= (str.len x) 300))
        (assert (= at (str.indexof x "-" 0))) (assert (= has (str.contains x "k"))) (assert (= y (str.replace x "-" "__")))`,
      outputs: [
        { name: 'x', sort: { kind: 'string' } }, { name: 'y', sort: { kind: 'string' } },
        { name: 'at', sort: { kind: 'int' } }, { name: 'has', sort: { kind: 'bool' } },
      ],
    } as const;
    const result = await runQueryBatch(options, [long, typed, long]);
    expect(result).toMatchObject({ status: 'completed', value: [{ id: 'long' }, expected, { id: 'long' }] });
    const [answer] = result.status === 'completed' ? result.value : [];
    const values = answer?.status === 'sat' ? answer.values : {};
    const text = values.x?.kind === 'string' ? values.x.value : '';
    expect(text.slice(0, 3)).toBe('id-');
    // SMT-LIB の長さは、符号単位ではなく文字で数える。
    expect([...text]).toHaveLength(300);
    expect(values).toStrictEqual({
      x: { kind: 'string', value: text }, y: { kind: 'string', value: text.replace('-', '__') },
      at: { kind: 'int', value: '2' }, has: { kind: 'bool', value: text.includes('k') },
    });
  });

  test('checks three isolated scopes and decodes typed models in one short-lived process', async () => {
    const result = await runQueryBatch(options, [typed, contradiction, typed]);
    expect(result).toStrictEqual({
      status: 'completed', committed: undefined, solver: { ...solver, version: expect.stringMatching(/\S/) },
      value: [expected, { id: 'conflict', status: 'unsat' }, expected],
    });
    expect(spawn).toHaveBeenCalledTimes(1);
    const [executable, argv, config] = vi.mocked(spawn).mock.calls[0]!;
    expect(executable).toBe(solver.kind === 'native' ? solver.location : process.execPath);
    expect(argv).toStrictEqual(solver.kind === 'native'
      ? ['-in', '-smt2']
      : ['-e', expect.stringMatching(/\S/), '--', pathToFileURL(solver.location).href]);
    expect(config).toMatchObject({ cwd: options.cwd, windowsHide: true });
    expect(config?.env).toMatchObject(process.platform === 'win32'
      ? { TMP: options.tempDir, TEMP: options.tempDir, NODE_V8_COVERAGE: '' }
      : { TMPDIR: options.tempDir, NODE_V8_COVERAGE: '' });
    expect(config?.env).not.toHaveProperty('NODE_OPTIONS');
    expect(vi.mocked(spawn).mock.results[0]?.value).toMatchObject({ exitCode: 0, signalCode: null });
  });

  test('commits an independent snapshot before continuing in the same process', async () => {
    type Checks = { answers: QueryAnswer[] };
    let frozen: Checks | undefined;
    const result = await runWithSolverSession<QueryAnswer, Checks>(options, async (session) => {
      const pending = session.query(contradiction);
      expect(() => session.query(typed)).toThrow(Error);
      const first = await pending;
      const checks = { answers: [first, await session.query(typed)] };
      const barrier = session.checkpoint(checks);
      checks.answers.pop();
      frozen = await barrier;
      checks.answers.length = 0;
      expect(() => session.checkpoint(checks)).toThrow(Error);
      return session.query(contradiction);
    });
    expect(result).toMatchObject({
      status: 'completed', committed: { value: { answers: [{ id: 'conflict', status: 'unsat' }, expected] } },
      value: { id: 'conflict', status: 'unsat' },
    });
    expect(result.committed?.value).toBe(frozen);
    expect(Object.isFrozen(result.committed)).toBe(true);
    expect(Object.isFrozen(frozen)).toBe(true);
    expect(Object.isFrozen(frozen?.answers)).toBe(true);
    expect(Object.isFrozen(frozen?.answers[1])).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  test('continues after unknown but cannot commit uncertain checks', async () => {
    const result = await runWithSolverSession<QueryAnswer, number>(options, async (session) => {
      const answer = await session.query({
        id: 'incomplete', script: '(assert (exists ((x Real)) (= (^ 2.0 x) 3.0)))',
      });
      expect(answer).toStrictEqual({
        id: 'incomplete', status: 'solver_unknown', reason: expect.stringMatching(/\S/),
      });
      expect(() => session.checkpoint(2)).toThrow(/判定不能/);
      return session.query(contradiction);
    });
    expect(result).toMatchObject({
      status: 'completed', committed: undefined, value: { id: 'conflict', status: 'unsat' },
    });
    expect(spawn).toHaveBeenCalledTimes(1);
  });
});

const options: RunnerOptions = {
  solver: solvers[0]!, cwd: process.cwd(), tempDir: process.cwd(), env: process.env, timeoutMs: 1_000,
};

test('kills a real solver during a hard pigeonhole query', async () => {
  const names = Array.from({ length: 80 }, (_, i) => 'x' + i);
  const constraints = names.map((x) =>
    `(declare-const ${x} Int) (assert (and (>= ${x} 1) (<= ${x} 79)))`,
  );
  const script = constraints.join('\n') + `\n(assert (distinct ${names.join(' ')}))`;
  const result = await expectSolverExit(runQueryBatch(options, [{ id: 'pigeonhole', script }]), options.timeoutMs);
  expect(result).toMatchObject({
    status: 'solver_timeout', phase: 'before_checkpoint', timeoutMs: options.timeoutMs,
  });
  expect(vi.mocked(spawn).mock.results.at(-1)?.value.killed).toBe(true);
});

test.each([0, 40])('lets the CLI exit without warnings after an unconfirmed kill and %i ms in spawn', (delay) => {
  // 参照中のハンドルだけを再現し、テスト失敗時にも実際の孤児プロセスを残さない。
  const bundle = new URL('../../cli/dist/veridia.mjs', import.meta.url).href;
  const run = `
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import { EventEmitter } from 'node:events';
    import { PassThrough } from 'node:stream';
    import timers from 'node:timers';
    cp.spawn = () => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${delay});
      const handle = setInterval(() => {}, 30000);
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        pid: 42, exitCode: null, signalCode: null,
        kill() {
          // この子プロセス内で回収待ちだけを短縮する。起動からの制限時間は変えない。
          timers.setTimeout = (fn, ms) => setTimeout(fn, Math.min(ms, 5));
          syncBuiltinESMExports();
          return false;
        },
        unref() {
          handle.unref();
          setImmediate(() => {
            for (const target of [child, child.stdin, child.stdout, child.stderr]) {
              target.emit('error', new Error('late'));
            }
          });
        },
      });
      setImmediate(() => child.emit('spawn'));
      return child;
    };
    syncBuiltinESMExports();
    process.argv = [process.execPath, 'cli', 'setup-solver', '--json'];
    await import(${JSON.stringify(bundle)});
  `;
  const cli = spawnSync(process.execPath, ['--input-type=module', '-e', run], {
    env: {
      SystemRoot: process.env.SystemRoot, VERIDIA_Z3_PATH: nativePath,
      VERIDIA_SOLVER_TIMEOUT_MS: '20', TMPDIR: process.cwd(), TEMP: process.cwd(),
    },
    encoding: 'utf8', timeout: 5_000,
  });
  expect(cli.error).toBeUndefined();
  expect(cli.stderr).toBe('');
  expect(cli.status).toBe(3);
  expect(JSON.parse(cli.stdout)).toMatchObject({
    ok: false, command: 'setup-solver',
    error: { code: 'SOLVER_CONFIG_INVALID', details: {
      solverStatus: 'solver_error', solverErrorReason: 'termination_unconfirmed', timeoutMs: 20,
    } },
  });
});

test.each(['early', 'hang'] as const)('reaps a real stub with %s termination', async (mode) => {
  const cp = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  const stub = String.raw`
    const { createInterface } = require('node:readline');
    process.on('SIGTERM', () => {});
    createInterface({ input: process.stdin }).on('line', (line) => {
      const marker = line.match(/^\(echo "([^"]+)"\)$/)?.[1];
      if (!marker) return;
      if (marker.endsWith(':handshake')) {
        process.stdout.write('(:name "Z3")\n(:version "4")\n' + marker + '\n');
      } else if (process.argv[1] === 'early') {
        process.stdin.destroy();
        process.stdout.write('unsat\n' + marker + '\n', () => process.exit(0));
      } else {
        setTimeout(() => process.exit(2), 10000);
      }
    });
  `;
  vi.mocked(spawn).mockImplementationOnce((_file, _args, opts) =>
    cp.spawn(process.execPath, ['-e', stub, mode], opts));
  const result = await expectSolverExit(runQueryBatch(options, [contradiction]), options.timeoutMs);
  if (mode === 'early') {
    expect(result).toMatchObject({ status: 'solver_error', reason: 'premature_exit' });
  } else {
    expect(result).toMatchObject({
      status: 'solver_timeout', phase: 'before_checkpoint', timeoutMs: options.timeoutMs,
    });
    expect(vi.mocked(spawn).mock.results.at(-1)?.value.killed).toBe(true);
  }
  expect(result).not.toHaveProperty('value');
});
