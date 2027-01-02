import { lstat, mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, expect, test, vi } from 'vitest';
import { setupSolver } from '../src/index.ts';
import { runWithSolverSession } from '../src/runner.ts';
import { SMOKE_QUERIES } from '../src/smt-protocol.ts';
import { installSolver } from '../src/solver-cache.ts';
import type { QueryAnswer, SolverCandidateInfo, SolverEnvironment } from '../src/types.ts';

vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, lstat: vi.fn(fs.lstat), readdir: vi.fn(fs.readdir) };
});
vi.mock('../src/runner.ts', () => ({ runWithSolverSession: vi.fn() }));
vi.mock('../src/solver-cache.ts', () => ({ installSolver: vi.fn() }));
const runSession = vi.mocked(runWithSolverSession);
const install = vi.mocked(installSolver);
let cwd: string;
let binary: string;
let cache: string;
const beforeCacheWrite = vi.fn(async (_path: string) => {});

beforeEach(async () => {
  vi.resetAllMocks();
  cwd = await mkdtemp(join(tmpdir(), 'setup-'));
  binary = join(cwd, process.platform === 'win32' ? 'z3.exe' : 'z3');
  cache = join(cwd, 'local');
  await writeFile(binary, '', { mode: 0o755 });
});

function setup(env: SolverEnvironment, allowInstall = true) {
  return setupSolver({
    cwd, env, tempDir: tmpdir(), cacheWrite: allowInstall
      ? { allowInstall, beforeCacheWrite } : { allowInstall },
  });
}

test('reports an empty search without starting a process or preparing a cache', async () => {
  for (const [flag, allowed] of [['0', true], ['1', false]] as const) {
    expect(await setup({ VERIDIA_SOLVER_INSTALL: flag }, allowed)).toStrictEqual({
      ok: true, report: {
        status: 'solver_not_found', solver: null, cache: { directory: null, action: 'skipped' },
        smoke: null, attempts: [
          { stage: 'native', source: 'path', status: 'not_found' },
          { stage: 'workspace', source: 'workspace', status: 'not_found' },
          { stage: 'cache', source: 'cache-wasm', status: 'not_found' },
        ],
      },
    });
  }
  expect(await setup({})).toEqual({
    ok: false, code: 'SOLVER_SETUP_FAILED', message: expect.stringContaining('VERIDIA_CACHE_DIR'),
  });
  expect(beforeCacheWrite).not.toHaveBeenCalled();
  expect(runSession).not.toHaveBeenCalled();
  expect(install).not.toHaveBeenCalled();
});

test('propagates a workspace conflict before starting installation', async () => {
  const failure = new Error('workspace conflict');
  beforeCacheWrite.mockRejectedValueOnce(failure);
  await expect(setup({ VERIDIA_CACHE_DIR: cache })).rejects.toBe(failure);
  expect(beforeCacheWrite).toHaveBeenCalledExactlyOnceWith(cache);
  expect(install).not.toHaveBeenCalled();
});

test.each(['workspace', 'cache'])('does not install or report absence when %s lookup fails', async (stage) => {
  const cause = Object.assign(new Error('disk'), { code: 'EIO' });
  const generations = join(cache, 'solver', 'generations');
  if (stage === 'cache') {
    // 祖先に有効なパッケージがあっても、最寄りの候補に WASM がなければキャッシュへ進む。
    const directory = join(cwd, 'node_modules', 'z3-solver');
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'package.json'), JSON.stringify({
      name: 'z3-solver', version: '5.5.0', main: 'node.js',
    }));
    await writeFile(join(directory, 'node.js'), '');
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(readdir).mockImplementation(async (path, options) => {
      if (path === generations) throw cause;
      return fs.readdir(path, options);
    });
  }
  for (const flag of ['0', '1']) {
    if (stage === 'workspace') vi.mocked(lstat).mockRejectedValueOnce(cause);
    await expect(setup({ VERIDIA_CACHE_DIR: cache, VERIDIA_SOLVER_INSTALL: flag })).rejects.toBe(cause);
    if (stage === 'cache') expect(readdir).toHaveBeenCalledWith(generations);
  }
  expect(beforeCacheWrite).not.toHaveBeenCalled();
  expect(install).not.toHaveBeenCalled();
  expect(runSession).not.toHaveBeenCalled();
});

const failureCases = [
  { status: 'solver_timeout', timeoutMs: 123 },
  { status: 'solver_error', reason: 'termination_unconfirmed', timeoutMs: 123 },
  { status: 'solver_error', reason: 'premature_exit' },
] as const;

function fail(candidate: SolverCandidateInfo, failure: typeof failureCases[number], handshake: boolean) {
  const solver = handshake ? candidate : { ...candidate, version: '5.5.0' };
  const phase = handshake ? 'handshake' : 'before_checkpoint';
  const message = 'ソルバの異常';
  if (failure.status === 'solver_timeout') return { ...failure, solver, phase, message } as const;
  return { ...failure, solver, phase, message, exitCode: null, signal: null } as const;
}

test.each(failureCases)('preserves diagnostics and distinguishes the explicit handshake: %j', async (failure) => {
  const env = { VERIDIA_Z3_PATH: binary, VERIDIA_SOLVER_TIMEOUT_MS: '123' };
  const solver = { kind: 'native', stage: 'native', source: 'env', location: binary, version: null } as const;
  const { status, ...details } = failure;
  runSession.mockResolvedValueOnce(fail(solver, failure, true));
  const diagnostics = {
    solverStatus: status,
    solverErrorReason: 'reason' in failure ? failure.reason : undefined,
    timeoutMs: 'timeoutMs' in failure ? failure.timeoutMs : undefined,
  };
  expect(await setup(env)).toEqual({
    ok: false, code: 'SOLVER_CONFIG_INVALID', variable: 'VERIDIA_Z3_PATH',
    message: 'ソルバの異常', externalPath: binary, ...diagnostics,
  });
  runSession.mockResolvedValueOnce(fail(solver, failure, false));
  expect(await setup(env)).toEqual({
    ok: true, report: {
      status, solver: { ...solver, version: '5.5.0' }, cache: { directory: null, action: 'not_needed' },
      attempts: [{ stage: 'native', source: 'env', status: 'selected', location: binary }],
      smoke: { passed: false, message: 'ソルバの異常', ...details },
    },
  });
  expect(runSession.mock.calls[0]?.[0]).toStrictEqual({ solver, cwd, tempDir: tmpdir(), timeoutMs: 123, env });
  runSession.mockResolvedValueOnce(fail({ ...solver, source: 'path' }, failure, true));
  expect(await setup({ PATH: cwd })).toMatchObject({
    ok: true, report: { status, solver: { source: 'path', version: null }, smoke: { passed: false, ...details } },
  });
  // PATH の Z3 の版は検算と同じ実行で確かめ、同じ候補を起動し直さない。
  expect(runSession).toHaveBeenCalledTimes(3);
  expect(install).not.toHaveBeenCalled();
  const staging = { ...solver, source: 'cache-wasm', stage: 'cache', kind: 'wasm', location: cache } as const;
  runSession.mockResolvedValueOnce(fail(staging, failure, true));
  install.mockImplementationOnce((_root, smoke) => smoke(staging));
  expect(await setup({ VERIDIA_CACHE_DIR: cache })).toEqual({
    ok: false, code: 'SOLVER_SETUP_FAILED', message: 'ソルバの異常', externalPath: cache, ...diagnostics,
  });
});

test.each(['solver_unknown', 'unsat'] as const)('rejects an unexpected smoke answer: %s', async (status) => {
  const solver = { kind: 'native', stage: 'native', source: 'path', location: binary, version: '5.5.0' } as const;
  const answer = {
    status: 'completed', solver, committed: undefined,
    value: [{ id: 'smoke-sat', status }, { id: 'smoke-isolation', status: 'unsat' }],
  } as const;
  runSession.mockResolvedValue(answer);
  const unknown = status === 'solver_unknown';
  const solverStatus = unknown ? status : 'solver_error';
  expect(await setup({ PATH: cwd })).toMatchObject({
    ok: true, report: {
      status: solverStatus, solver,
      smoke: { passed: false, reason: unknown ? 'unknown_result' : 'protocol_error', message: expect.stringMatching(/./) },
    },
  });
  install.mockImplementationOnce((_root, smoke) => smoke(solver));
  expect(await setup({ VERIDIA_CACHE_DIR: cache })).toEqual({
    ok: false, code: 'SOLVER_SETUP_FAILED', message: expect.stringMatching(/./),
    solverStatus, externalPath: binary, solverErrorReason: unknown ? undefined : 'protocol_error',
  });
});

const smokeAnswers: readonly QueryAnswer[] = [
  {
    id: 'smoke-sat', status: 'sat', values: {
      x: { kind: 'int', value: '42' }, ok: { kind: 'bool', value: true }, tag: { kind: 'string', value: 'veridia' },
    },
  },
  { id: 'smoke-isolation', status: 'unsat' },
];

test('skips smoke queries after handshake when PATH Z3 is another version, but runs them for pinned PATH and explicit Z3', async () => {
  const query = vi.fn(async (q) => smokeAnswers.find(({ id }) => id === q.id)!);
  const checkpoint = vi.fn();
  const runCallback = (version: string) =>
    runSession.mockImplementationOnce(async (options, fn) => {
      const solver = { ...options.solver, version };
      const value = await fn({ solver, query, checkpoint });
      return { status: 'completed', solver, value, committed: undefined };
    });

  // PATH の異版はハンドシェイク直後にクエリを送らず終了する。
  runCallback('4.15.4');
  expect(await setup({ PATH: cwd }, false)).toMatchObject({
    ok: true, report: {
      status: 'solver_not_found',
      attempts: [
        {
          stage: 'native', source: 'path', status: 'unusable', location: binary,
          reason: '固定版 5.5.0 と異なる版の Z3 です（4.15.4）。',
        },
        { stage: 'workspace', source: 'workspace', status: 'not_found' },
        { stage: 'cache', source: 'cache-wasm', status: 'not_found' },
      ],
    },
  });
  expect(query).not.toHaveBeenCalled();

  // PATH の固定版（ビルド情報付きを含む）は同じセッションでスモーククエリを実行する。
  for (const version of ['5.5.0', '5.5.0 - build hashcode 1234567890ab']) {
    query.mockClear();
    runCallback(version);
    expect(await setup({ PATH: cwd }, false)).toMatchObject({
      ok: true, report: { status: 'ready', solver: { version } },
    });
    expect(query.mock.calls.map(([q]) => q)).toStrictEqual([...SMOKE_QUERIES]);
  }

  // 明示指定は異版でもスモーククエリを実行する。
  query.mockClear();
  runCallback('4.15.4');
  expect(await setup({ VERIDIA_Z3_PATH: binary }, false)).toMatchObject({ ok: true, report: { status: 'ready' } });
  expect(query.mock.calls.map(([q]) => q)).toStrictEqual([...SMOKE_QUERIES]);
});

test('does not hide termination_unconfirmed on a different PATH Z3 version behind workspace or install', async () => {
  const workspaceDir = join(cwd, 'node_modules', 'z3-solver');
  await mkdir(workspaceDir, { recursive: true });
  await writeFile(join(workspaceDir, 'package.json'), JSON.stringify({
    name: 'z3-solver', version: '5.5.0', main: 'node.js',
  }));
  await writeFile(join(workspaceDir, 'node.js'), '');
  await writeFile(join(workspaceDir, 'z3-built.wasm'), '');

  const old = { kind: 'native', stage: 'native', source: 'path', location: binary, version: '4.15.4' } as const;
  runSession.mockResolvedValueOnce({
    status: 'solver_error', phase: 'shutdown', reason: 'termination_unconfirmed',
    solver: old, exitCode: null, signal: null, timeoutMs: 321,
    message: 'ソルバの終了を確認できません。初期異常は solver_timeout です。',
  });
  expect(await setup({ PATH: cwd, VERIDIA_CACHE_DIR: cache, VERIDIA_SOLVER_TIMEOUT_MS: '321' })).toStrictEqual({
    ok: true, report: {
      status: 'solver_error', solver: old,
      cache: { directory: cache, action: 'not_needed' },
      attempts: [{ stage: 'native', source: 'path', status: 'selected', location: binary }],
      smoke: {
        passed: false, reason: 'termination_unconfirmed', timeoutMs: 321,
        message: 'ソルバの終了を確認できません。初期異常は solver_timeout です。',
      },
    },
  });
  expect(runSession).toHaveBeenCalledOnce();
  expect(install).not.toHaveBeenCalled();
});

test('installs the pinned solver when PATH or workspace has another version and explains unusable candidates on failure', async () => {
  const old = { kind: 'native', stage: 'native', source: 'path', location: binary, version: '4.15.4' } as const;
  const installed = {
    kind: 'wasm', stage: 'cache', source: 'cache-wasm', location: cache, version: '5.5.0',
  } as const;
  runSession.mockResolvedValue({ status: 'completed', solver: old, value: [], committed: undefined });
  install.mockResolvedValueOnce(installed);
  const attempts = [
    { stage: 'native', source: 'path', status: 'unusable', location: binary, reason: '固定版 5.5.0 と異なる版の Z3 です（4.15.4）。' },
    { stage: 'workspace', source: 'workspace', status: 'not_found' },
    { stage: 'cache', source: 'cache-wasm', status: 'not_found' },
  ];
  const env = { PATH: cwd, VERIDIA_CACHE_DIR: cache, VERIDIA_SOLVER_TIMEOUT_MS: '321' };
  expect(await setup(env)).toStrictEqual({
    ok: true, report: {
      status: 'ready', solver: installed, attempts, smoke: { passed: true },
      cache: { directory: cache, action: 'installed' },
    },
  });
  expect(beforeCacheWrite).toHaveBeenCalledExactlyOnceWith(cache);
  expect(runSession).toHaveBeenCalledOnce();
  expect(runSession.mock.calls[0]?.[0]).toStrictEqual({
    solver: { ...old, version: null }, cwd, tempDir: tmpdir(), timeoutMs: 321, env,
  });
  expect(await setup(env, false)).toStrictEqual({
    ok: true, report: {
      status: 'solver_not_found', solver: null, attempts, smoke: null,
      cache: { directory: cache, action: 'skipped' },
    },
  });
  expect(install).toHaveBeenCalledOnce();

  // 導入に失敗したときも、PATH の確認済み終了異常とワークスペースの不採用理由が分かり、キャッシュ破損は含めない。
  runSession.mockResolvedValue({
    status: 'solver_error', phase: 'shutdown', reason: 'nonzero_exit', solver: old,
    committed: undefined, exitCode: 1, signal: null, message: 'ソルバの実行に失敗しました（nonzero_exit）。',
  });
  const workspaceDir = join(cwd, 'node_modules', 'z3-solver');
  await mkdir(workspaceDir, { recursive: true });
  await writeFile(join(workspaceDir, 'package.json'), JSON.stringify({
    name: 'z3-solver', version: '4.15.4', main: 'node.js',
  }));
  await writeFile(join(workspaceDir, 'node.js'), '');
  await writeFile(join(workspaceDir, 'z3-built.wasm'), '');
  const brokenGen = join(
    cache, 'solver', 'generations',
    'v5.5.0-74cb195c0791-12345678-1234-4000-8000-123456789abc',
  );
  await mkdir(brokenGen, { recursive: true });
  await writeFile(join(brokenGen, 'ready.json'), '{}');

  const pathNote = `PATH の ${binary} は使いません。固定版 5.5.0 と異なる版の Z3 です（4.15.4）。` +
    'ソルバの実行に失敗しました（nonzero_exit）。';
  const workspaceNote = `ワークスペースの ${workspaceDir} は使いません。固定版 5.5.0 と異なる版の z3-solver です（4.15.4）。`;
  const note = `${pathNote} ${workspaceNote} `;
  const failure = { ok: false, code: 'SOLVER_SETUP_FAILED', externalPath: cache } as const;
  install.mockResolvedValueOnce({ ...failure, message: '取得に失敗しました。' });
  expect(await setup(env)).toStrictEqual({ ...failure, message: note + '取得に失敗しました。' });
  expect(await setup({ PATH: cwd })).toStrictEqual({
    ok: false, code: 'SOLVER_SETUP_FAILED',
    message: note + '導入先を決定できません。VERIDIA_CACHE_DIR に絶対パスを指定してください。',
  });
  expect(await setup({})).toStrictEqual({
    ok: false, code: 'SOLVER_SETUP_FAILED',
    message: `${workspaceNote} 導入先を決定できません。VERIDIA_CACHE_DIR に絶対パスを指定してください。`,
  });
  // 導入前の検査の失敗には書き足さない。書き換えられない例外でも、元のまま伝わる。
  const conflict = Object.freeze(new Error('workspace conflict'));
  beforeCacheWrite.mockRejectedValueOnce(conflict);
  await expect(setup(env)).rejects.toBe(conflict);
});

test('uses one process when the Z3 on PATH is the pinned version', async () => {
  const solver = { kind: 'native', stage: 'native', source: 'path', location: binary, version: '5.5.0' } as const;
  runSession.mockResolvedValueOnce({
    status: 'completed', solver, committed: undefined, value: smokeAnswers,
  });
  expect(await setup({ PATH: cwd })).toStrictEqual({
    ok: true, report: {
      status: 'ready', solver, smoke: { passed: true }, cache: { directory: null, action: 'not_needed' },
      attempts: [{ stage: 'native', source: 'path', status: 'selected', location: binary }],
    },
  });
  expect(runSession).toHaveBeenCalledOnce();
});

test('invalid configuration never starts a process or writes to the workspace', async () => {
  await mkdir(join(cwd, 'qa/generated'), { recursive: true });
  const before = await readdir(cwd, { recursive: true });
  for (const env of [{ VERIDIA_Z3_PATH: cache }, { VERIDIA_SOLVER_TIMEOUT_MS: '0' }]) {
    expect(await setup(env)).toMatchObject({ ok: false, code: 'SOLVER_CONFIG_INVALID' });
  }
  expect(await readdir(cwd, { recursive: true })).toEqual(before);
  expect(runSession).not.toHaveBeenCalled();
  expect(install).not.toHaveBeenCalled();
});
