import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, parse } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { resolveSolver } from '../src/resolve-solver.ts';
import { parseSolverConfig } from '../src/solver-paths.ts';
import type { SolverEnvironment } from '../src/types.ts';

vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return {
    ...fs, stat: vi.fn(fs.stat), lstat: vi.fn(fs.lstat), readdir: vi.fn(fs.readdir),
    readFile: vi.fn(fs.readFile), realpath: vi.fn(fs.realpath),
  };
});
const os = vi.hoisted(() => ({ platform: process.platform }));
vi.mock('node:process', async (original) => ({
  ...await original<typeof import('node:process')>(),
  get platform() { return os.platform; },
}));

const native = process.platform === 'win32' ? 'z3.exe' : 'z3';
const noNative = { stage: 'native', source: 'path', status: 'not_found' };
const noWorkspace = { stage: 'workspace', source: 'workspace', status: 'not_found' };
const noCache = { stage: 'cache', source: 'cache-wasm', status: 'not_found' };
const pkg = { name: 'z3-solver', version: '5.5.0', main: 'build/node.js' };
let cwd: string;
let root: string;
let directory: string;
let cache: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'resolve-')));
  cwd = join(root, 'src', 'nested');
  directory = join(root, 'node_modules', 'z3-solver');
  cache = join(root, 'cache');
  await mkdir(cwd, { recursive: true });
});

afterEach(() => {
  os.platform = process.platform;
  vi.mocked(stat).mockReset();
  vi.mocked(lstat).mockReset();
  vi.mocked(readdir).mockReset();
  vi.mocked(readFile).mockReset();
  vi.mocked(realpath).mockReset();
});

function resolve(env: SolverEnvironment = {}) {
  const config = parseSolverConfig({ VERIDIA_CACHE_DIR: cache, ...env }, process.platform);
  if (!config.ok) throw new Error(config.message);
  return resolveSolver(cwd, config);
}

async function workspace() {
  await mkdir(join(directory, 'build'), { recursive: true });
  await writeFile(join(directory, 'package.json'), JSON.stringify(pkg));
  await writeFile(join(directory, pkg.main), 'throw new Error("must not execute");');
  await writeFile(join(directory, 'build', 'z3-built.wasm'), 'bad wasm');
}

test('stops the workspace search after a miss at the filesystem root', async () => {
  cwd = parse(root).root;
  vi.mocked(lstat)
    .mockRejectedValueOnce(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))
    .mockRejectedValue(Object.assign(new Error('EIO'), { code: 'EIO' }));
  expect(await resolve({ VERIDIA_CACHE_DIR: undefined })).toStrictEqual({
    ok: true, solver: null, attempts: [noNative, noWorkspace, noCache],
  });
});

test.each(['EACCES', 'ENAMETOOLONG'])('stops at an unreadable workspace on %s', async (code) => {
  await workspace();
  vi.mocked(lstat).mockRejectedValueOnce(Object.assign(new Error(code), { code }));
  vi.mocked(readdir).mockRejectedValueOnce(Object.assign(new Error('EPERM'), { code: 'EPERM' }));
  await expect(resolve()).resolves.toStrictEqual({
    ok: true, solver: null, attempts: [
      noNative,
      {
        stage: 'workspace', source: 'workspace', status: 'unusable',
        location: join(cwd, 'node_modules', 'z3-solver'), reason: 'Error: ' + code,
      },
      {
        stage: 'cache', source: 'cache-wasm', status: 'unusable',
        location: join(cache, 'solver', 'generations'), reason: 'Error: EPERM',
      },
    ],
  });
});

test('checks only published generation names in descending order and rejects linked metadata', async () => {
  const generations = join(cache, 'solver', 'generations');
  await mkdir(generations, { recursive: true });
  const prefix = 'v5.5.0-74cb195c0791-';
  const uuid = '12345678-1234-4000-8000-123456789abc';
  const lower = prefix + uuid;
  const higher = prefix + 'b' + uuid.slice(1);
  const outside = join(root, 'outside');
  await mkdir(outside);
  await symlink(outside, join(generations, higher), 'junction');
  await mkdir(join(generations, lower));
  await symlink(outside, join(generations, lower, 'ready.json'), 'junction');
  const entries: (path: string) => Promise<string[]> = readdir;
  vi.mocked(entries).mockResolvedValueOnce([
    higher, prefix + 'x' + uuid, lower + '.tmp', 'v4.15.4-416a479e4bd1-' + uuid, lower,
  ]);
  await expect(resolve()).resolves.toStrictEqual({
    ok: true, solver: null,
    attempts: [noNative, noWorkspace, ...[higher, lower].map((name) => ({
      stage: 'cache', source: 'cache-wasm', status: 'unusable',
      location: join(generations, name), reason: expect.stringContaining('ready.json が不正'),
    }))],
  });
});

test('reads only injected absolute search paths and creates nothing on a miss', async () => {
  await writeFile(join(cwd, native), '', { mode: 0o755 });
  const before = await readdir(root, { recursive: true });
  const missing = { ok: true, solver: null, attempts: [noNative, noWorkspace, noCache] };
  expect(await resolve({ Path: ['.', 'bin', '', join(root, 'missing')].join(delimiter) }))
    .toStrictEqual(missing);
  expect(await resolve({ VERIDIA_CACHE_DIR: undefined })).toStrictEqual(missing);
  expect(await readdir(root, { recursive: true })).toStrictEqual(before);
});

test('selects only the explicit binary, otherwise the first executable before WASM', async () => {
  await workspace();
  const paths = ['directory', 'first', 'second'].map((name) => join(root, name));
  for (const path of paths) await mkdir(path);
  await mkdir(join(root, 'directory', native));
  const first = join(root, 'first', native);
  const second = join(root, 'second', native);
  for (const path of [first, second]) await writeFile(path, '', { mode: 0o755 });
  const PATH = paths.join(delimiter);
  for (const [env, source, location] of [
    [{ PATH }, 'path', first],
    [{ PATH, VERIDIA_Z3_PATH: second }, 'env', second],
  ] as const) {
    expect(await resolve(env)).toStrictEqual({
      ok: true, solver: { stage: 'native', source, location, kind: 'native', version: null },
      attempts: [{ stage: 'native', source, location, status: 'selected' }],
    });
  }
  const invalid = [join(root, 'missing'), join(root, 'directory', native)];
  if (process.platform !== 'win32') {
    await chmod(first, 0o644);
    invalid.push(first);
    expect(await resolve({ PATH })).toMatchObject({ solver: { source: 'path', location: second } });
  }
  for (const path of invalid) {
    expect(await resolve({ PATH, VERIDIA_Z3_PATH: path })).toStrictEqual({
      ok: false, code: 'SOLVER_CONFIG_INVALID', variable: 'VERIDIA_Z3_PATH',
      externalPath: path, message: expect.stringContaining('実行'),
    });
  }
});

test('selects z3.exe without checking POSIX execution bits on Windows', async () => {
  os.platform = 'win32';
  const location = join(cwd, 'z3.exe');
  await writeFile(location, '', { mode: 0o644 });
  await writeFile(join(cwd, 'z3'), '', { mode: 0o755 });
  expect(await resolve({ PATH: cwd })).toStrictEqual({
    ok: true, solver: { stage: 'native', source: 'path', kind: 'native', location, version: null },
    attempts: [{ stage: 'native', source: 'path', status: 'selected', location }],
  });
});

test('examines the nearest workspace package without executing its entry', async () => {
  await workspace();
  const location = join(directory, pkg.main);
  expect(await resolve()).toStrictEqual({
    ok: true,
    solver: {
      stage: 'workspace', source: 'workspace', kind: 'wasm',
      location, version: null, packageVersion: pkg.version,
    },
    attempts: [noNative, { stage: 'workspace', source: 'workspace', status: 'selected', location }],
  });
  const nearer = join(cwd, 'node_modules', 'z3-solver');
  await mkdir(nearer, { recursive: true });
  expect(await resolve()).toMatchObject({
    solver: null,
    attempts: [noNative, { stage: 'workspace', status: 'unusable', location: nearer }, noCache],
  });

  // 最寄りのワークスペースが固定版以外のときも祖先へフォールバックせず、キャッシュへ進む。
  await writeFile(join(nearer, 'package.json'), JSON.stringify({ ...pkg, version: '4.15.4', main: 'node.js' }));
  await writeFile(join(nearer, 'node.js'), 'throw new Error("must not execute");');
  await writeFile(join(nearer, 'z3-built.wasm'), '');
  expect(await resolve()).toStrictEqual({
    ok: true,
    solver: null,
    attempts: [
      noNative,
      {
        stage: 'workspace', source: 'workspace', status: 'unusable', location: nearer,
        reason: '固定版 5.5.0 と異なる版の z3-solver です（4.15.4）。',
      },
      noCache,
    ],
  });
});

test.each([
  ['4.15.4', '4.15.4'],
  ['5.5.1', '5.5.1'],
  ['5.5.0-rc1', '"5.5.0-rc1"'],
  ['5.5.0 ', '"5.5.0 "'],
  ['05.5.0', '"05.5.0"'],
  ['4.15.4\nfoo', '"4.15.4\\nfoo"'],
])('rejects a workspace z3-solver whose package version is not pinned: %j', async (version, shown) => {
  await workspace();
  await writeFile(join(directory, 'package.json'), JSON.stringify({ ...pkg, version }));
  await expect(resolve()).resolves.toStrictEqual({
    ok: true,
    solver: null,
    attempts: [
      noNative,
      {
        stage: 'workspace', source: 'workspace', status: 'unusable', location: directory,
        reason: `固定版 5.5.0 と異なる版の z3-solver です（${shown}）。`,
      },
      noCache,
    ],
  });
});

test.each(['node.cjs', 'node.mjs', 'node.js.bak', 'node.xjs'])(
  'checks the entire JavaScript entry extension for %s',
  async (name) => {
    await workspace();
    const main = `build/${name}`;
    const location = join(directory, main);
    await writeFile(location, '');
    await writeFile(join(directory, 'package.json'), JSON.stringify({ ...pkg, main }));
    if (name === 'node.cjs' || name === 'node.mjs') {
      expect(await resolve()).toMatchObject({ solver: { location, stage: 'workspace' } });
    } else {
      expect(await resolve()).toMatchObject({
        solver: null,
        attempts: [noNative, { status: 'unusable', reason: expect.stringContaining('package.json') }, noCache],
      });
    }
  },
);

test.each(['node.cjs', 'node.mjs', 'z3-built.wasm'])(
  'checks the resolved workspace entry when node.js points to %s', async (name) => {
    await workspace();
    const location = join(directory, 'build', name);
    if (name !== 'z3-built.wasm') await writeFile(location, '');
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const inspect: (path: string) => Promise<string> = realpath;
    vi.mocked(inspect).mockImplementation(async (path) =>
      path === join(directory, pkg.main) ? location : fs.realpath(path));
    if (name === 'z3-built.wasm') {
      expect(await resolve()).toStrictEqual({
        ok: true, solver: null, attempts: [
          noNative,
          { stage: 'workspace', source: 'workspace', status: 'unusable', location: directory,
            reason: expect.stringContaining('JavaScript') },
          noCache,
        ],
      });
    } else {
      expect(await resolve()).toStrictEqual({
        ok: true,
        solver: {
          stage: 'workspace', source: 'workspace', kind: 'wasm',
          location, version: null, packageVersion: pkg.version,
        },
        attempts: [noNative, { stage: 'workspace', source: 'workspace', status: 'selected', location }],
      });
    }
  },
);

test.each([
  ['missing manifest', null, 'ENOENT'],
  ['malformed manifest', '{', 'SyntaxError'],
  ['null manifest', 'null', 'package.json'],
  ['wrong package', JSON.stringify({ ...pkg, name: 'other' }), 'package.json'],
  ['blank version', JSON.stringify({ ...pkg, version: ' ' }), 'package.json'],
  ['numeric version', JSON.stringify({ ...pkg, version: 42 }), 'package.json'],
  ['missing entry', JSON.stringify({ ...pkg, main: 'absent.js' }), 'ENOENT'],
  ['missing main', JSON.stringify({ ...pkg, main: undefined }), 'package.json'],
  ['invalid entry path', JSON.stringify({ ...pkg, main: 'a\0b.js' }), 'package.json'],
  ['non-JS entry', JSON.stringify({ ...pkg, main: 'build/z3-built.wasm' }), 'package.json'],
  ['outside entry', JSON.stringify({ ...pkg, main: '../../foreign.js' }), 'パッケージ内'],
  ['directory entry', JSON.stringify({ ...pkg, main: 'build/folder.js' }), '通常ファイル'],
  ['linked directory', JSON.stringify({ ...pkg, main: 'linked/foreign.js' }), 'パッケージ内'],
  ['missing wasm', JSON.stringify(pkg), 'WASM'],
  ['directory wasm', JSON.stringify(pkg), 'WASM'],
] as const)('reports an unusable workspace package on %s', async (kind, content, reason) => {
  await workspace();
  const manifest = join(directory, 'package.json');
  const wasm = join(directory, 'build', 'z3-built.wasm');
  if (content === null) await rm(manifest);
  else await writeFile(manifest, content);
  await writeFile(join(root, 'foreign.js'), '');
  await writeFile(join(root, 'outside.wasm'), '');
  await mkdir(join(directory, 'build', 'folder.js'));
  if (kind === 'linked directory') await symlink(root, join(directory, 'linked'), 'junction');
  if (kind === 'missing wasm' || kind === 'directory wasm') await rm(wasm);
  if (kind === 'directory wasm') await mkdir(wasm);
  await expect(resolve()).resolves.toStrictEqual({
    ok: true, solver: null, attempts: [
      noNative,
      { stage: 'workspace', source: 'workspace', status: 'unusable', location: directory, reason: expect.stringContaining(reason) },
      noCache,
    ],
  });
});

test.each(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP', 'ENAMETOOLONG'])(
  'skips a non-executable PATH entry but never falls back from an explicit binary on %s', async (code) => {
    const error = Object.assign(new Error(code), { code });
    vi.mocked(stat).mockRejectedValueOnce(error);
    const location = join(cwd, native);
    await writeFile(location, '', { mode: 0o755 });
    const PATH = [root, cwd].join(delimiter);
    await expect(resolve({ PATH })).resolves.toStrictEqual({
      ok: true, solver: { stage: 'native', source: 'path', kind: 'native', location, version: null },
      attempts: [{ stage: 'native', source: 'path', status: 'selected', location }],
    });
    vi.mocked(stat).mockRejectedValueOnce(error);
    await expect(resolve({ PATH, VERIDIA_Z3_PATH: process.execPath })).resolves.toStrictEqual({
      ok: false, code: 'SOLVER_CONFIG_INVALID', variable: 'VERIDIA_Z3_PATH',
      externalPath: process.execPath, message: expect.stringContaining('実行'),
    });
  },
);

test.each([
  Object.assign(new Error('disk'), { code: 'EIO' }), { code: 'EMFILE' }, new Error('stat'), null,
])(
  'propagates an unexpected native lookup failure: %j', async (error) => {
    for (const env of [{ PATH: root }, { VERIDIA_Z3_PATH: process.execPath }]) {
      vi.mocked(stat).mockRejectedValueOnce(error);
      await expect(resolve(env)).rejects.toBe(error);
    }
  },
);

test('continues past a node_modules file to an installed parent workspace solver', async () => {
  await workspace();
  await writeFile(join(cwd, 'node_modules'), 'file');
  const location = join(directory, pkg.main);
  await expect(resolve()).resolves.toMatchObject({
    ok: true, solver: { stage: 'workspace', location },
    attempts: [noNative, { stage: 'workspace', status: 'selected', location }],
  });
});

test('continues only a workspace search on ENOTDIR and still reports a broken cache', async () => {
  const failure = Object.assign(new Error('directory'), { code: 'ENOTDIR' });
  vi.mocked(lstat).mockRejectedValueOnce(failure);
  vi.mocked(readdir).mockRejectedValueOnce(failure);
  await expect(resolve()).resolves.toStrictEqual({
    ok: true, solver: null,
    attempts: [noNative, noWorkspace, {
      stage: 'cache', source: 'cache-wasm', status: 'unusable',
      location: join(cache, 'solver', 'generations'), reason: 'Error: directory',
    }],
  });
});

test.each([null, new SyntaxError('filesystem'), { code: 'EMFILE' }])(
  'propagates unexpected workspace lookup failures: %j', async (cause) => {
    await workspace();
    vi.mocked(lstat).mockRejectedValueOnce(cause);
    await expect(resolve()).rejects.toBe(cause);
  },
);

test.each([
  ['workspace', 'EIO'], ['cache', 'EIO'],
  ['workspace', 'ERR_FS_FILE_TOO_LARGE'], ['cache', 'ERR_FS_FILE_TOO_LARGE'],
  ['workspace', 'ERR_STRING_TOO_LONG'], ['cache', 'ERR_STRING_TOO_LONG'],
] as const)('classifies %s metadata read errors: %s', async (stage, code) => {
  await workspace();
  const name = 'v5.5.0-74cb195c0791-12345678-1234-4000-8000-123456789abc';
  const generation = join(cache, 'solver', 'generations', name);
  const target = stage === 'workspace' ? join(directory, 'package.json') : join(generation, 'ready.json');
  if (stage === 'cache') {
    // 祖先のパッケージに左右されず、最寄りの package.json を読んでからキャッシュへ進む。
    await rm(join(directory, 'build', 'z3-built.wasm'));
    await mkdir(generation, { recursive: true });
    await writeFile(target, '{}');
  }
  const cause = Object.assign(new Error(code), { code });
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  vi.mocked(readFile).mockImplementation(async (path, options) => {
    if (path !== target) return fs.readFile(path, options);
    if (code !== 'ERR_STRING_TOO_LONG') throw cause;
    // 実際に数百 MiB を割り当てず、Node の読み取り方法による例外の違いを再現する。
    if (typeof options === 'string' || options?.encoding) throw new RangeError('Invalid string length');
    return Object.assign(Buffer.alloc(0), { toString() { throw cause; } });
  });
  if (code === 'EIO') {
    await expect(resolve()).rejects.toBe(cause);
  } else {
    await expect(resolve()).resolves.toStrictEqual({
      ok: true, solver: null,
      attempts: [
        noNative,
        {
          stage: 'workspace', source: 'workspace', status: 'unusable', location: directory,
          reason: expect.stringContaining(stage === 'workspace' ? code : 'WASM'),
        },
        stage === 'workspace' ? noCache : {
          stage: 'cache', source: 'cache-wasm', status: 'unusable', location: generation,
          reason: expect.stringContaining(code),
        },
      ],
    });
  }
});

test('does not label a decoder failure as corrupt solver metadata', async () => {
  await workspace();
  const cause = new RangeError('Invalid string length');
  vi.mocked(readFile).mockRejectedValueOnce(cause);
  await expect(resolve()).rejects.toBe(cause);
  const parse = JSON.parse;
  const metadata = JSON.stringify(pkg);
  const decoder = vi.spyOn(JSON, 'parse').mockImplementation((text, reviver) => {
    if (text === metadata) throw cause;
    return parse(text, reviver);
  });
  try {
    await expect(resolve()).rejects.toBe(cause);
  } finally {
    decoder.mockRestore();
  }
});

test.each([
  ['', 'ENAMETOOLONG'], ['package.json', 'ENAMETOOLONG'], [pkg.main, 'ENAMETOOLONG'],
  [pkg.main, 'EIO'], [pkg.main, null],
] as const)('classifies a workspace path failure (%s, %s)', async (file, code) => {
  await workspace();
  const cause = code && Object.assign(new Error(code), { code });
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const inspect: (path: string) => Promise<string> = realpath;
  vi.mocked(inspect).mockImplementation(async (path) => {
    if (path === join(directory, file)) throw cause;
    return fs.realpath(path);
  });
  if (code === 'ENAMETOOLONG') {
    await expect(resolve()).resolves.toMatchObject({
      solver: null, attempts: [
        noNative, { stage: 'workspace', status: 'unusable', reason: expect.stringContaining(code) }, noCache,
      ],
    });
  } else {
    await expect(resolve()).rejects.toBe(cause);
  }
});
