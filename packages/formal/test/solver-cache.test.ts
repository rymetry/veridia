import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { expectSolverExit } from '../../../tooling/expect-solver-exit.ts';
import { readSolverArchives } from '../../../tooling/solver-archives.ts';
import { findSolver } from '../src/find-solver.ts';
import { setupSolver } from '../src/index.ts';
import { resolveSolver, verifyStage3Generation } from '../src/resolve-solver.ts';
import {
  PINNED_ARCHIVES_MANIFEST_HASH,
  PINNED_STAGE3_TREE_SHA256,
  sha256,
  type SolverGeneration,
} from '../src/solver-archives.ts';
import { installSolver } from '../src/solver-cache.ts';
import { parseSolverConfig } from '../src/solver-paths.ts';
import type { SolverCandidateInfo, SolverSetupFailed } from '../src/types.ts';

const get = vi.hoisted(() => vi.fn());
const now = vi.hoisted(() => vi.fn(() => performance.now()));
vi.mock('node:https', () => ({ get }));
vi.mock('node:perf_hooks', () => ({ performance: { now } }));
vi.mock('node:child_process', async (original) => {
  const api = await original<typeof import('node:child_process')>();
  return { ...api, spawn: vi.fn(api.spawn) };
});
vi.mock('node:fs/promises', async (original) => {
  const api = await original<typeof import('node:fs/promises')>();
  return {
    ...api, lstat: vi.fn(api.lstat), mkdir: vi.fn(api.mkdir), rm: vi.fn(api.rm), readdir: vi.fn(api.readdir),
    writeFile: vi.fn(api.writeFile), rename: vi.fn(api.rename),
  };
});
const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
const childProcess = await vi.importActual<typeof import('node:child_process')>('node:child_process');

const guidance =
  'npm で z3-solver@5.5.0 を入れるか、別に用意した Z3 を VERIDIA_Z3_PATH か VERIDIA_CACHE_DIR で指定できます。';

let archives: ReadonlyMap<string, Buffer>;
let cwd: string;
let cache: string;
let generations: string;
const beforeCacheWrite = vi.fn(async (_cache: string) => {});

beforeAll(async () => {
  archives = await readSolverArchives();
}, 200_000);

function serve(url: string) {
  const bytes = archives.get(url);
  if (!bytes) throw new Error(`未登録の URL です。 ${url}`);
  const request = Object.assign(new EventEmitter(), { destroy: vi.fn() });
  queueMicrotask(() => {
    const response = Object.assign(new EventEmitter(), { statusCode: 200, destroy: vi.fn() });
    request.emit('response', response);
    response.emit('data', bytes.subarray(0, 7));
    response.emit('data', bytes.subarray(7));
    // 全文受信後の切断を再現する。end を受けても処理が完了しなければ、切断で失敗する。
    response.emit('end');
    request.emit('error', new Error('ECONNRESET'));
  });
  return request;
}

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'cache-'));
  // 一時ディレクトリの祖先にあるパッケージがキャッシュより先に選ばれないようにする。
  await fs.mkdir(join(cwd, 'node_modules', 'z3-solver'), { recursive: true });
  cache = join(cwd, 'local');
  generations = join(cache, 'solver', 'generations');
  get.mockImplementation(serve);
});
afterEach(() => {
  vi.mocked(lstat).mockReset();
  vi.mocked(mkdir).mockReset();
  vi.mocked(writeFile).mockReset();
  vi.mocked(rename).mockReset();
  vi.mocked(rm).mockReset();
  vi.mocked(readdir).mockReset();
  now.mockReset();
  vi.clearAllMocks();
});

function setup() {
  return setupSolver({
    cwd, tempDir: tmpdir(), env: { VERIDIA_CACHE_DIR: cache, SystemRoot: process.env.SystemRoot },
    cacheWrite: { allowInstall: true, beforeCacheWrite },
  });
}

function resolve() {
  const config = parseSolverConfig({ VERIDIA_CACHE_DIR: cache }, process.platform);
  if (!config.ok) throw new Error(config.message);
  return resolveSolver(cwd, config);
}

async function installedDirectory() {
  const names = await readdir(generations);
  expect(names).toHaveLength(1);
  const [name] = names;
  if (!name) throw new Error('世代がありません。');
  expect(name).toMatch(/^v5\.5\.0-74cb195c0791-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);
  return join(generations, name);
}

async function smoke(candidate: SolverCandidateInfo) {
  return { ...candidate, version: '5.5.0' };
}

async function changeOneByte(path: string) {
  const handle = await open(path, 'r+');
  try {
    const data = Buffer.alloc(1);
    await handle.read(data, 0, 1, 0);
    await handle.write(Buffer.from([data.readUInt8() ^ 1]), 0, 1, 0);
  } finally {
    await handle.close();
  }
}

test('does not download or publish when generations cannot be listed', async () => {
  await mkdir(generations, { recursive: true });
  const workspace = join(cwd, 'node_modules', 'z3-solver');
  await writeFile(join(workspace, 'package.json'), '{}');
  const list: (path: string) => Promise<string[]> = readdir;
  vi.mocked(list).mockImplementation(async (path) => {
    if (path === generations) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    return fs.readdir(path);
  });
  await expect(setup()).resolves.toMatchObject({
    ok: false, code: 'SOLVER_SETUP_FAILED', message:
      `ワークスペースの ${workspace} は使いません。z3-solver の package.json が不正です。 ` +
      'ソルバを導入できませんでした。 Error: EACCES',
  });
  expect(get).not.toHaveBeenCalled();
  expect(spawn).not.toHaveBeenCalled();
  expect(await fs.readdir(generations)).toStrictEqual([]);
});

test('reports the unreadable dependency and removes staging on a nested I/O failure', async () => {
  const list: (path: string) => Promise<string[]> = readdir;
  let unreadable = '';
  vi.mocked(list).mockImplementation(async (path) => {
    if (basename(dirname(path)) !== 'node_modules') return fs.readdir(path);
    unreadable = path;
    throw Object.assign(new Error('EIO: ' + path), { code: 'EIO' });
  });
  const result = await installSolver(cache, smoke);
  expect(unreadable).toContain('node_modules' + sep);
  expect(result).toMatchObject({
    ok: false, code: 'SOLVER_SETUP_FAILED', message: `ソルバを導入できませんでした。 Error: EIO: ${unreadable}`,
  });
  expect(await fs.readdir(generations)).toStrictEqual([]);
});

test('installs real WASM, reuses it offline and never starts a second process on a broken JS entry', async () => {
  const installed = await setup();
  expect(installed, JSON.stringify(installed)).toMatchObject({
    ok: true,
    report: { status: 'ready', cache: { directory: cache, action: 'installed' }, smoke: { passed: true } },
  });
  const directory = await installedDirectory();
  const location = join(directory, 'node_modules', 'z3-solver', 'build', 'node.js');
  const solver = {
    kind: 'wasm', source: 'cache-wasm', stage: 'cache',
    packageVersion: '5.5.0', version: expect.stringMatching(/^5\.5\.0(?:$| )/), location,
  };
  expect(installed).toMatchObject({ report: { solver } });
  expect(beforeCacheWrite).toHaveBeenCalledExactlyOnceWith(cache);
  expect(spawn).toHaveBeenCalledOnce();
  expect(get.mock.calls).toStrictEqual([...archives.keys()].map((url) => [url]));
  expect(JSON.parse(await readFile(join(directory, 'ready.json'), 'utf8'))).toMatchObject({
    schemaVersion: 1, z3Version: expect.stringMatching(/^5\.5\.0(?:$| )/), packageVersion: '5.5.0',
    manifestSha256: PINNED_ARCHIVES_MANIFEST_HASH, treeSha256: PINNED_STAGE3_TREE_SHA256,
    files: { 'node_modules/z3-solver/build/node.js': sha256(await readFile(location)) },
  });

  vi.clearAllMocks();
  get.mockImplementation(() => { throw new Error('offline'); });
  const pkg = join(cwd, 'node_modules', 'z3-solver');
  await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: 'z3-solver', version: '4.15.4', main: 'bad.js' }));
  await writeFile(join(pkg, 'bad.js'), 'throw new Error("broken workspace")');
  await writeFile(join(pkg, 'z3-built.wasm'), 'bad bytes');
  const reused = await setup();
  expect(reused, JSON.stringify(reused)).toMatchObject({
    ok: true,
    report: {
      status: 'ready', solver, cache: { directory: cache, action: 'reused' }, smoke: { passed: true },
      attempts: [
        { stage: 'native', status: 'not_found' },
        { stage: 'workspace', status: 'unusable', reason: '固定版 5.5.0 と異なる版の z3-solver です（4.15.4）。' },
        { stage: 'cache', status: 'selected', location },
      ],
    },
  });
  expect(spawn).toHaveBeenCalledOnce();

  // キャッシュ候補を直接選ぶときは findSolver が run を呼ばない。
  const run = vi.fn();
  const cacheOnlyConfig = parseSolverConfig({ VERIDIA_CACHE_DIR: cache }, process.platform);
  if (!cacheOnlyConfig.ok) throw new Error(cacheOnlyConfig.message);
  expect(await findSolver(cwd, cacheOnlyConfig, run)).toMatchObject({
    ok: true,
    solver: { stage: 'cache', source: 'cache-wasm', location },
  });
  expect(run).not.toHaveBeenCalled();

  // 違う版の Z3 が PATH に残っていても、導入済みの固定版を使い続ける。
  const old = join(cwd, process.platform === 'win32' ? 'z3.exe' : 'z3');
  await writeFile(old, '', { mode: 0o755 });
  const config = parseSolverConfig({ PATH: cwd, VERIDIA_CACHE_DIR: cache }, process.platform);
  if (!config.ok) throw new Error(config.message);
  expect(await findSolver(cwd, config, async (candidate) => ({ solver: { ...candidate, version: '4.15.4' } })))
    .toMatchObject({
      solver: { stage: 'cache', location },
      attempts: [
        { stage: 'native', status: 'unusable', location: old },
        { stage: 'workspace', status: 'unusable' },
        { stage: 'cache', status: 'selected', location },
      ],
    });

  vi.mocked(spawn).mockClear();
  await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: 'z3-solver', version: '5.5.0', main: 'bad.js' }));
  expect(await expectSolverExit(setup(), 10_000)).toMatchObject({
    ok: true, report: {
      status: 'solver_error', cache: { action: 'not_needed' },
      solver: { location: expect.stringMatching(/bad\.js$/), stage: 'workspace' },
      attempts: [{ stage: 'native' }, { stage: 'workspace', status: 'selected' }],
    },
  });
  expect(spawn).toHaveBeenCalledOnce();
  expect(get).not.toHaveBeenCalled();
  expect(beforeCacheWrite).not.toHaveBeenCalled();
  expect(await installedDirectory()).toBe(directory);
});

test('rejects edited metadata, missing or extra files, symlinks, and forged file checksums', async () => {
  await installSolver(cache, smoke);
  const directory = await installedDirectory();
  const ready = join(directory, 'ready.json');
  const original: SolverGeneration = JSON.parse(await readFile(ready, 'utf8'));
  const digest = 'a'.repeat(64);
  for (const entry of [
    null, { schemaVersion: 2 }, { packageVersion: '5.5.1' }, { manifestSha256: '0'.repeat(64) },
    { treeSha256: '1'.repeat(64) }, { z3Version: ' ' }, { z3Version: 42 }, { files: [] },
    { files: null }, { files: true }, { files: { good: digest, bad: 123 } },
    { files: { 'a\0b': digest } }, { files: { 'a\nb': digest } },
    { files: { bad: 'a'.repeat(63) } }, { files: { bad: 'a'.repeat(65) } },
    { files: { bad: 'g' + 'a'.repeat(63) } },
  ]) {
    await writeFile(ready, JSON.stringify(entry && { ...original, ...entry }));
    await expect(verifyStage3Generation(directory)).rejects.toThrow('世代の情報の形式');
  }
  for (const files of [{}, { file: digest }]) {
    await writeFile(ready, JSON.stringify({ ...original, files }));
    await expect(verifyStage3Generation(directory)).rejects.toThrow('世代の情報が固定版に一致しません');
  }
  await writeFile(ready, JSON.stringify(original));
  const modules = join(directory, 'node_modules');
  await writeFile(join(modules, 'extra.js'), '');
  await expect(verifyStage3Generation(directory)).rejects.toThrow('展開内容');
  await rm(join(modules, 'extra.js'));
  const outside = await mkdtemp(join(tmpdir(), 'outside-'));
  await symlink(outside, join(modules, 'linked'), 'junction');
  await expect(verifyStage3Generation(directory)).rejects.toThrow('展開内容');
  await rm(join(modules, 'linked'), { recursive: true });
  const path = 'node_modules/z3-solver/build/node.js';
  const target = join(directory, path);
  await rename(target, join(outside, 'node.js'));
  await expect(verifyStage3Generation(directory)).rejects.toThrow('不足');
  await rename(join(outside, 'node.js'), target);
  await changeOneByte(target);
  await expect(verifyStage3Generation(directory)).rejects.toThrow('展開内容');
  const files = { ...original.files, [path]: sha256(await readFile(target)) };
  await writeFile(ready, JSON.stringify({ ...original, files }));
  await expect(verifyStage3Generation(directory)).rejects.toThrow('世代の情報が固定版に一致しません');
  expect(await resolve()).toMatchObject({
    solver: null,
    attempts: [{ stage: 'native' }, { stage: 'workspace' }, { stage: 'cache', status: 'unusable' }],
  });
});

test('reinstalls on a one-byte WASM change without overwriting the damaged generation', async () => {
  await installSolver(cache, smoke);
  const directory = await installedDirectory();
  const wasm = join(directory, 'node_modules', 'z3-solver', 'build', 'z3-built.wasm');
  await changeOneByte(wasm);
  const damaged = sha256(await readFile(wasm));
  vi.clearAllMocks();
  const reinstalled = await setup();
  expect(reinstalled, JSON.stringify(reinstalled)).toMatchObject({
    ok: true, report: {
      status: 'ready', cache: { action: 'installed' }, smoke: { passed: true },
      attempts: [{ stage: 'native' }, { stage: 'workspace' }, { stage: 'cache', status: 'unusable' }],
    },
  });
  expect(beforeCacheWrite).toHaveBeenCalledExactlyOnceWith(cache);
  expect(spawn).toHaveBeenCalledOnce();
  expect(get).toHaveBeenCalledTimes(archives.size);
  expect(await readdir(generations)).toHaveLength(2);
  expect(sha256(await readFile(wasm))).toBe(damaged);
});

test.each([null, 'ENAMETOOLONG', 'EIO'])('checks the longest published path before promotion: %s', async (code) => {
  const physical = await fs.realpath(await mkdtemp(join(cwd, 'longer-cache-target-')));
  await symlink(physical, cache, 'junction');
  // 固定版で最長のファイルが公開先の上限に収まる場合と、1 バイト超える場合を再現する。
  const longest = join(physical, 'solver', 'generations', 'v5.5.0-74cb195c0791-' + 'a'.repeat(36),
    'node_modules/z3-solver/build/low-level/wrapper.__GENERATED__.d.ts');
  const limit = Buffer.byteLength(longest) - (code ? 1 : 0);
  vi.mocked(lstat).mockImplementation(async (path, options) => {
    if (typeof path === 'string' && Buffer.byteLength(path) > limit) {
      throw Object.assign(new Error(code ?? 'ENAMETOOLONG'), { code: code ?? 'ENAMETOOLONG' });
    }
    return fs.lstat(path, options);
  });

  const installed = await installSolver(cache, smoke);
  if (code) {
    expect(installed).toMatchObject({
      ok: false, code: 'SOLVER_SETUP_FAILED', message: `ソルバを導入できませんでした。 Error: ${code}`,
    });
    expect(rename).not.toHaveBeenCalled();
    expect(await readdir(generations)).toStrictEqual([]);
  } else {
    const location = join(await installedDirectory(), 'node_modules/z3-solver/build/node.js');
    expect(installed).toMatchObject({ stage: 'cache', location });
    expect(await resolve()).toMatchObject({ solver: { stage: 'cache', location } });
  }
});

test('does not promote a generation altered during smoke', async () => {
  const result = await installSolver(cache, async (candidate) => {
    await changeOneByte(candidate.location);
    return smoke(candidate);
  });
  expect(result).toMatchObject({
    ok: false, code: 'SOLVER_SETUP_FAILED', message:
      'ソルバを導入できませんでした。 Error: ソルバ世代の展開内容が固定版に一致しません。',
  });
  expect(await readdir(generations)).toStrictEqual([]);
});

test.each([
  ['archive directory', 'ENOSPC', 0],
  ['archive file', 'EEXIST', 0],
  ['ready.json', 'EEXIST', 1],
  ['publication', 'EBUSY', 1],
] as const)('discards staging on %s failure', async (step, code, smokes) => {
  if (step === 'archive directory') {
    vi.mocked(mkdir).mockImplementation(async (path, options) => {
      if (get.mock.calls.length) throw new Error(code);
      return fs.mkdir(path, options);
    });
  } else if (step === 'publication') {
    vi.mocked(rename).mockRejectedValueOnce(new Error(code));
  } else {
    vi.mocked(writeFile).mockImplementation(async (path, data, options) => {
      if (typeof path === 'string' && (basename(path) === 'ready.json') === (step === 'ready.json')) {
        await fs.writeFile(path, 'existing', { flag: 'wx' });
      }
      return fs.writeFile(path, data, options);
    });
  }
  const callback = vi.fn(smoke);
  const result = await installSolver(cache, callback);
  // 既存ファイルとの衝突は OS のエラーなので、実際に投げられた文言と照合する。
  const collision = vi.mocked(writeFile).mock.settledResults.find(({ type }) => type === 'rejected');
  const reason = collision ? collision.value.message : code;
  expect(reason).toMatch(new RegExp(`^${code}`));
  expect(result).toMatchObject({
    ok: false, code: 'SOLVER_SETUP_FAILED', message: `ソルバを導入できませんでした。 Error: ${reason}`,
  });
  expect(callback).toHaveBeenCalledTimes(smokes);
  expect(await readdir(generations)).toStrictEqual([]);
});

test('waits for staging to exist before starting any download', async () => {
  const pending = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  vi.mocked(mkdir).mockImplementation(async (path, options) => {
    if (typeof path === 'string' && dirname(path) === generations) {
      pending.resolve();
      await release.promise;
    }
    return fs.mkdir(path, options);
  });
  get.mockImplementation(() => { throw new Error('offline'); });
  const done = installSolver(cache, smoke);
  await Promise.race([pending.promise, done]);
  const earlyDownloads = get.mock.calls.length;
  release.resolve();
  expect(await done).toMatchObject({
    ok: false, code: 'SOLVER_SETUP_FAILED', message: `ソルバを導入できませんでした。 Error: offline ${guidance}`,
    externalPath: expect.stringContaining(join(generations, '.tmp-')),
  });
  expect(earlyDownloads).toBe(0);
  expect(get).toHaveBeenCalledOnce();
  expect(await readdir(generations)).toStrictEqual([]);
});

test('does not start the next archive when unpacking uses up the shared deadline', async () => {
  now.mockReturnValue(1_234);
  vi.mocked(mkdir).mockImplementation(async (path, options) => {
    if (get.mock.calls.length) now.mockReturnValue(61_234);
    return fs.mkdir(path, options);
  });
  const callback = vi.fn(smoke);
  expect(await installSolver(cache, callback)).toMatchObject({
    ok: false, code: 'SOLVER_SETUP_FAILED', message:
      `ソルバを導入できませんでした。 Error: ソルバの取得が制限時間を超えました。 ${guidance}`,
  });
  expect(get).toHaveBeenCalledOnce();
  expect(callback).not.toHaveBeenCalled();
  expect(await readdir(generations)).toStrictEqual([]);
});

test('does not report leftovers when staging has already disappeared', async () => {
  const failure: SolverSetupFailed = {
    ok: false, code: 'SOLVER_SETUP_FAILED', externalPath: cache,
    message: '検算が失敗しました。', solverStatus: 'solver_unknown',
  };
  const result = await installSolver(cache, async () => {
    await rm(generations, { recursive: true });
    return failure;
  });
  expect(result).toStrictEqual(failure);
  expect(await readdir(join(cache, 'solver'))).toStrictEqual([]);
});

test('preserves smoke failure details and reports a staging directory left after a cleanup error', async () => {
  const failure: SolverSetupFailed = {
    ok: false, code: 'SOLVER_SETUP_FAILED', externalPath: cache, message: '停止を確認できません。',
    solverStatus: 'solver_error', solverErrorReason: 'termination_unconfirmed', timeoutMs: 123,
  };
  vi.mocked(rm).mockRejectedValueOnce(new Error('EBUSY'));
  const result = await installSolver(cache, async () => failure);
  const names = await readdir(generations);
  expect(names).toStrictEqual([expect.stringMatching(/^\.tmp-/)]);
  expect(result).toStrictEqual({ ...failure, leftovers: names.map((name) => join(generations, name)) });
  expect(await resolve()).toMatchObject({
    solver: null,
    attempts: [{ stage: 'native' }, { stage: 'workspace' }, { stage: 'cache', status: 'not_found' }],
  });
});

test('publishes concurrent generations independently and selects the highest valid name', async () => {
  const installed = await Promise.all([installSolver(cache, smoke), installSolver(cache, smoke)]);
  const names = (await readdir(generations)).sort().reverse();
  expect(names).toHaveLength(2);
  const locations = names.map((name) => join(generations, name, 'node_modules/z3-solver/build/node.js'));
  expect(installed.map((result) => 'ok' in result ? result : result.location).sort().reverse())
    .toStrictEqual(locations);
  expect(await resolve()).toMatchObject({ solver: { location: locations[0] } });
  const [first] = locations;
  if (!first) throw new Error('先頭世代がありません。');
  const list: (path: string) => Promise<string[]> = readdir;
  vi.mocked(list).mockImplementation(async (path) => {
    if (basename(dirname(path)) === names[0] && basename(path) === 'node_modules') {
      throw Object.assign(new Error('ENAMETOOLONG'), { code: 'ENAMETOOLONG' });
    }
    return fs.readdir(path);
  });
  await expect(resolve()).resolves.toMatchObject({
    solver: { location: locations[1] },
    attempts: [
      { stage: 'native' }, { stage: 'workspace' },
      { stage: 'cache', status: 'unusable', reason: expect.stringContaining('ENAMETOOLONG') },
      { stage: 'cache', status: 'selected' },
    ],
  });
  vi.mocked(list).mockReset();
  await writeFile(join(dirname(first), 'extra'), '');
  expect(await resolve()).toMatchObject({
    solver: { location: locations[1] },
    attempts: [
      { stage: 'native' }, { stage: 'workspace' },
      { stage: 'cache', status: 'unusable' }, { stage: 'cache', status: 'selected' },
    ],
  });
});

test('reports a cache directory collision before any download or smoke', async () => {
  await writeFile(cache, '');
  const callback = vi.fn();
  const result = await installSolver(cache, callback);
  const [failure] = vi.mocked(mkdir).mock.settledResults;
  if (failure?.type !== 'rejected') throw new Error('mkdir が失敗していません。');
  expect(result).toMatchObject({
    ok: false, code: 'SOLVER_SETUP_FAILED', externalPath: expect.stringContaining(cache),
    message: `ソルバを導入できませんでした。 Error: ${failure.value.message}`,
  });
  expect(get).not.toHaveBeenCalled();
  expect(callback).not.toHaveBeenCalled();
});

test('explains unusable candidates, the redacted proxy error and the alternatives in that order', async () => {
  const binary = join(cwd, process.platform === 'win32' ? 'z3.exe' : 'z3');
  await writeFile(binary, '', { mode: 0o755 });
  const workspace = join(cwd, 'node_modules', 'z3-solver');
  await writeFile(join(workspace, 'package.json'), JSON.stringify({ name: 'z3-solver', version: '4.15.4', main: 'node.js' }));
  // どの OS でも同じように起動できるよう、異版の Z3 の応答を Node で再現する。
  const oldZ3 = `require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
    if (line === '(get-info :name)') console.log('(:name "Z3")');
    else if (line === '(get-info :version)') console.log('(:version "4.15.4")');
    else if (line === '(exit)') process.exit();
    else console.log(line.match(/"(.+)"/)[1]);
  })`;
  vi.mocked(spawn).mockImplementationOnce((_command, _args, options) =>
    childProcess.spawn(process.execPath, ['-e', oldZ3], options));
  get.mockImplementation(() => {
    const request = Object.assign(new EventEmitter(), { destroy: vi.fn() });
    queueMicrotask(() => request.emit('error', new Error(
      'tunnel via http://user:p@ss@127.0.0.1:8080/: HTTP/1.1 407 Proxy Authentication Required',
    )));
    return request;
  });
  expect(await setupSolver({
    cwd, tempDir: tmpdir(),
    env: { PATH: cwd, VERIDIA_CACHE_DIR: cache, SystemRoot: process.env.SystemRoot },
    cacheWrite: { allowInstall: true, beforeCacheWrite },
  })).toMatchObject({
    ok: false, code: 'SOLVER_SETUP_FAILED',
    message: `PATH の ${binary} は使いません。固定版 5.5.0 と異なる版の Z3 です（4.15.4）。 ` +
      `ワークスペースの ${workspace} は使いません。固定版 5.5.0 と異なる版の z3-solver です（4.15.4）。 ` +
      'ソルバを導入できませんでした。 Error: tunnel via http://***@127.0.0.1:8080/: ' +
      `HTTP/1.1 407 Proxy Authentication Required ${guidance}`,
  });
  expect(vi.mocked(spawn).mock.calls.map(([command]) => command)).toStrictEqual([binary]);
  expect(await readdir(generations)).toStrictEqual([]);
});
