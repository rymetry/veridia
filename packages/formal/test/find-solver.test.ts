import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { beforeEach, expect, test, vi } from 'vitest';
import { findSolver } from '../src/find-solver.ts';
import { PINNED_Z3_SOLVER_VERSION } from '../src/solver-archives.ts';
import { parseSolverConfig } from '../src/solver-paths.ts';
import type { SolverCandidateInfo, SolverEnvironment, SolverErrorReason } from '../src/types.ts';

const run = vi.fn<
  (solver: SolverCandidateInfo) => Promise<{
    solver: SolverCandidateInfo;
    reason?: SolverErrorReason;
    message?: string;
  }>
>();
const noNative = { stage: 'native', source: 'path', status: 'not_found' };
const noWorkspace = { stage: 'workspace', source: 'workspace', status: 'not_found' };
const noCache = { stage: 'cache', source: 'cache-wasm', status: 'not_found' };
let cwd: string;
let paths: string[];
let first: string;

beforeEach(async () => {
  vi.resetAllMocks();
  cwd = await realpath(await mkdtemp(join(tmpdir(), 'find-')));
  paths = ['first', 'second'].map((name) => join(cwd, name));
  const name = process.platform === 'win32' ? 'z3.exe' : 'z3';
  for (const path of paths) {
    await mkdir(path);
    await writeFile(join(path, name), '', { mode: 0o755 });
  }
  first = join(cwd, 'first', name);
});

function answerVersion(version: string) {
  run.mockImplementation(async (solver) => ({ solver: { ...solver, version } }));
}

function find(env: SolverEnvironment) {
  const config = parseSolverConfig(env, process.platform);
  if (!config.ok) throw new Error(config.message);
  return findSolver(cwd, config, run);
}

async function placeWorkspace(version = PINNED_Z3_SOLVER_VERSION) {
  const directory = join(cwd, 'node_modules', 'z3-solver');
  const location = join(directory, 'node.js');
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'package.json'), JSON.stringify({
    name: 'z3-solver', version, main: 'node.js',
  }));
  await writeFile(location, '');
  await writeFile(join(directory, 'z3-built.wasm'), '');
  return { directory, location };
}

test.each(['5.5.0', '5.5.0 - build hashcode 1234567890ab'])(
  'selects the first Z3 on PATH when it reports the pinned version: %s', async (version) => {
    answerVersion(version);
    const solver = { stage: 'native', source: 'path', kind: 'native', location: first, version: null };
    expect(await find({ PATH: paths.join(delimiter) })).toStrictEqual({
      ok: true, solver, attempts: [{ stage: 'native', source: 'path', status: 'selected', location: first }],
      answer: { solver: { ...solver, version } },
    });
    expect(run).toHaveBeenCalledExactlyOnceWith(solver);
  },
);

test.each([
  ['4.15.4', '4.15.4'],
  ['4.15.4\n\u001b[31m', '"4.15.4\\n\\u001b[31m"'],
  ['5.4.0', '5.4.0'],
  ['5.5.1', '5.5.1'],
  ['5.5.0.1', '"5.5.0.1"'],
  ['5.5.0.1 - build fake', '"5.5.0.1 - build fake"'],
  ['5.5.0-rc1', '"5.5.0-rc1"'],
  ['5.5.0alpha', '"5.5.0alpha"'],
  ['5.5.0\n4.15.4', '"5.5.0\\n4.15.4"'],
  ['05.5.0', '"05.5.0"'],
  ['5.05.0', '"5.05.0"'],
  ['5.5.00', '"5.5.00"'],
  ['5.5.01', '"5.5.01"'],
  ['5x5.0', '"5x5.0"'],
  ['5.5x0', '"5.5x0"'],
  ['15.5.0', '15.5.0'],
  ['5.5', '"5.5"'],
  ['z3\n5.5.0', '"z3\\n5.5.0"'],
])(
  'leaves the native stage when the first Z3 on PATH reports another version: %j', async (version, shown) => {
    answerVersion(version);
    const unusable = {
      stage: 'native', source: 'path', status: 'unusable', location: first,
      reason: `固定版 5.5.0 と異なる版の Z3 です（${shown}）。`,
    };
    const env = { PATH: paths.join(delimiter) };
    expect(await find(env)).toStrictEqual({
      ok: true, solver: null, attempts: [unusable, noWorkspace, noCache],
    });

    const { location } = await placeWorkspace();
    expect(await find(env)).toStrictEqual({
      ok: true,
      solver: {
        stage: 'workspace', source: 'workspace', kind: 'wasm', location, version: null, packageVersion: '5.5.0',
      },
      attempts: [unusable, { stage: 'workspace', source: 'workspace', status: 'selected', location }],
    });
    expect(run.mock.calls.map(([solver]) => solver.location)).toStrictEqual([first, first]);
  },
);

test.each([null, '5.5.0'])(
  'reports a failure without trying another candidate unless the version differs: %s', async (version) => {
    const solver = { stage: 'native', source: 'path', kind: 'native', location: first, version: null } as const;
    const answer = { solver: { ...solver, version }, message: '応答なし' };
    run.mockResolvedValueOnce(answer);
    expect(await find({ PATH: paths.join(delimiter) })).toStrictEqual({
      ok: true, solver, answer,
      attempts: [{ stage: 'native', source: 'path', status: 'selected', location: first }],
    });
    expect(run).toHaveBeenCalledOnce();
  },
);

test('leaves another version on a confirmed failure and keeps its failure in the reason', async () => {
  run.mockImplementationOnce(async (solver) => ({
    solver: { ...solver, version: '4.15.4' },
    reason: 'nonzero_exit',
    message: 'ソルバの実行に失敗しました（nonzero_exit）。',
  }));
  expect(await find({ PATH: paths.join(delimiter) })).toStrictEqual({
    ok: true, solver: null, attempts: [
      {
        stage: 'native', source: 'path', status: 'unusable', location: first,
        reason: '固定版 5.5.0 と異なる版の Z3 です（4.15.4）。ソルバの実行に失敗しました（nonzero_exit）。',
      },
      noWorkspace, noCache,
    ],
  });
});

test('does not fall back when another version ends with termination_unconfirmed', async () => {
  await placeWorkspace();
  const solver = { stage: 'native', source: 'path', kind: 'native', location: first, version: null } as const;
  const answer = {
    solver: { ...solver, version: '4.15.4' },
    reason: 'termination_unconfirmed' as const,
    message: 'ソルバの終了を確認できません。',
  };
  run.mockResolvedValueOnce(answer);
  expect(await find({ PATH: paths.join(delimiter) })).toStrictEqual({
    ok: true, solver, answer,
    attempts: [{ stage: 'native', source: 'path', status: 'selected', location: first }],
  });
  expect(run).toHaveBeenCalledExactlyOnceWith(solver);
});

test('uses explicit and workspace solvers without invoking run', async () => {
  answerVersion('4.15.4');
  expect(await find({ VERIDIA_Z3_PATH: first, PATH: paths.join(delimiter) })).toStrictEqual({
    ok: true, solver: { stage: 'native', source: 'env', kind: 'native', location: first, version: null },
    attempts: [{ stage: 'native', source: 'env', status: 'selected', location: first }],
  });

  const { location: workspaceLocation } = await placeWorkspace();
  expect(await find({})).toStrictEqual({
    ok: true,
    solver: {
      stage: 'workspace', source: 'workspace', kind: 'wasm',
      location: workspaceLocation, version: null, packageVersion: '5.5.0',
    },
    attempts: [noNative, { stage: 'workspace', source: 'workspace', status: 'selected', location: workspaceLocation }],
  });
  expect(run).not.toHaveBeenCalled();
});
