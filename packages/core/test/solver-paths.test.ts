import { mkdir, mkdtemp, readdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix, sep, win32 } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import * as formal from '@veridia/formal';
import { prepareSolver } from '../src/prepare-solver.ts';
import { nodeFileOps } from '../src/file-ops.ts';
import { inspectWorkspaceSolverPaths, isAbsoluteSolverPath, solverTempCandidates } from '../src/artifact-store.ts';
import { STANDARD_DIRECTORIES } from '../src/layout.ts';

afterEach(() => vi.restoreAllMocks());

async function fixture() {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'paths-')));
  const cwd = join(parent, 'work');
  const cache = join(parent, 'cache');
  await mkdir(cwd);
  return { parent, cwd, cache, env: { TMPDIR: parent } };
}

test('allows a shared temporary parent, rejects qa and resolves existing links', async () => {
  const { parent, cwd } = await fixture();
  await mkdir(join(cwd, 'qa'));
  const alias = join(parent, 'alias');
  await symlink(join(cwd, 'qa'), alias, 'junction');
  const { tempDir } = await inspectWorkspaceSolverPaths(cwd, {
    TMPDIR: alias, TEMP: join(cwd, 'absent'), TMP: parent,
  });
  expect(tempDir).toBe(parent);
  const target = join(alias, 'missing', 'cache');
  await expect(inspectWorkspaceSolverPaths(cwd, {
    TMPDIR: parent, VERIDIA_CACHE_DIR: target,
  })).rejects.toMatchObject({
    code: 'SOLVER_CONFIG_INVALID', details: { variable: 'VERIDIA_CACHE_DIR', externalPath: target },
  });
  expect(await readdir(alias)).toEqual([]);
});

test.each(['qa', 'QA', 'Qa/path', 'qa/generated/files'])(
  'protects %s before it exists for explicit and default caches', async (path) => {
    const { cwd, env } = await fixture();
    const target = join(cwd, path);
    await expect(inspectWorkspaceSolverPaths(cwd, { ...env, VERIDIA_CACHE_DIR: target }))
      .rejects.toMatchObject({
        code: 'SOLVER_CONFIG_INVALID',
        details: { variable: 'VERIDIA_CACHE_DIR', externalPath: target },
      });
    const { beforeCacheWrite } = await inspectWorkspaceSolverPaths(cwd, env);
    await expect(beforeCacheWrite(target)).rejects.toHaveProperty('code', 'WORKSPACE_CONFLICT');
    await expect(beforeCacheWrite(target)).rejects.toHaveProperty('details', { externalPath: target });
    expect(await readdir(cwd)).toEqual([]);
  },
);

test.each(['explicit', 'write'])('rejects an overlong cache path inside qa on %s', async (stage) => {
  const { cwd, env } = await fixture();
  const target = join(cwd, 'qa', 'x'.repeat(4096));
  if (stage === 'explicit') {
    await expect(inspectWorkspaceSolverPaths(cwd, { ...env, VERIDIA_CACHE_DIR: target }))
      .rejects.toMatchObject({
        code: 'SOLVER_CONFIG_INVALID', details: { variable: 'VERIDIA_CACHE_DIR', externalPath: target },
      });
  } else {
    const { beforeCacheWrite } = await inspectWorkspaceSolverPaths(cwd, env);
    await expect(beforeCacheWrite(target)).rejects.toMatchObject({
      code: 'WORKSPACE_CONFLICT', details: { externalPath: target },
    });
  }
  expect(await readdir(cwd)).toStrictEqual([]);
});

function simulatePathLimit(overlong: string) {
  // OS ごとに上限が異なるため、上限を超えたパスだけ検査できない状態を再現する。
  const { resolve, kind } = nodeFileOps;
  const error = Object.assign(new Error('ENAMETOOLONG'), { code: 'ENAMETOOLONG' });
  vi.spyOn(nodeFileOps, 'resolve').mockImplementation(async (path) => {
    if (path === overlong) throw error;
    return resolve(path);
  });
  vi.spyOn(nodeFileOps, 'kind').mockImplementation(async (path) => {
    if (path === overlong) throw error;
    return kind(path);
  });
}

test.each(['workspace', 'qa'])('rejects an overlong cache path via a %s alias', async (via) => {
  const { cwd, cache, env } = await fixture();
  const qa = join(cwd, 'qa');
  await mkdir(qa);
  await symlink(via === 'qa' ? qa : cwd, cache, 'junction');
  const target = join(cache, via === 'qa' ? 'nested' : 'qa/nested');
  simulatePathLimit(target);
  await expect(inspectWorkspaceSolverPaths(cwd, { ...env, VERIDIA_CACHE_DIR: target }))
    .rejects.toMatchObject({
      code: 'SOLVER_CONFIG_INVALID', details: { variable: 'VERIDIA_CACHE_DIR', externalPath: target },
    });
  const { beforeCacheWrite } = await inspectWorkspaceSolverPaths(cwd, env);
  await expect(beforeCacheWrite(target)).rejects.toMatchObject({
    code: 'WORKSPACE_CONFLICT', details: { externalPath: target },
  });
  expect(await readdir(qa)).toStrictEqual([]);
});

test('allows an overlong cache path outside qa when only generations exceeds the limit', async () => {
  const { cwd, cache, env } = await fixture();
  await mkdir(join(cache, 'solver'), { recursive: true });
  simulatePathLimit(join(cache, 'solver', 'generations'));
  const { beforeCacheWrite } = await inspectWorkspaceSolverPaths(cwd, { ...env, VERIDIA_CACHE_DIR: cache });
  await expect(beforeCacheWrite(cache)).resolves.toBeUndefined();
  expect(await readdir(join(cache, 'solver'))).toStrictEqual([]);
});

test('rejects a cache path inside qa even when a link points outside', async () => {
  const { cwd, cache, env } = await fixture();
  await mkdir(join(cwd, 'qa'));
  await mkdir(cache);
  const link = join(cwd, 'qa', 'reference');
  await symlink(cache, link, 'junction');
  await expect(inspectWorkspaceSolverPaths(cwd, { ...env, VERIDIA_CACHE_DIR: link }))
    .rejects.toMatchObject({
      code: 'SOLVER_CONFIG_INVALID', details: { variable: 'VERIDIA_CACHE_DIR', externalPath: link },
    });
  const { beforeCacheWrite } = await inspectWorkspaceSolverPaths(cwd, env);
  await expect(beforeCacheWrite(link)).rejects.toMatchObject({
    code: 'WORKSPACE_CONFLICT', details: { externalPath: link },
  });
  expect(await readdir(cache)).toStrictEqual([]);
});

test.each(['QA', 'qa/Generated', 'qa/generated/Briefs'])(
  'rejects case variants only on install: %s', async (path) => {
    const { cwd, cache, env } = await fixture();
    await mkdir(join(cwd, path), {recursive: true});
    const { beforeCacheWrite } = await inspectWorkspaceSolverPaths(cwd, env);
    await expect(beforeCacheWrite(cache)).rejects.toMatchObject({
      code: 'WORKSPACE_CONFLICT', details: { path },
    });
  },
);

test.each(STANDARD_DIRECTORIES)('refuses managed links before writes: %s', async (path) => {
  const { parent, cwd, cache, env } = await fixture();
  const link = join(cwd, path);
  await mkdir(join(link, '..'), { recursive: true });
  const target = join(parent, 'external');
  await mkdir(target);
  await symlink(target, link, 'junction');
  const { beforeCacheWrite } = await inspectWorkspaceSolverPaths(cwd, env);
  await expect(beforeCacheWrite(cache)).rejects.toMatchObject({
    code: 'WORKSPACE_CONFLICT', details: { path },
  });
  expect(await readdir(target)).toEqual([]);
});

test('allows unrelated links and sibling prefixes and rejects regular files on the cache path', async () => {
  const { parent, cwd, cache, env } = await fixture();
  await mkdir(join(cwd, 'qa'));
  await symlink(parent, join(cwd, 'qa/reference'), 'junction');
  const { beforeCacheWrite } = await inspectWorkspaceSolverPaths(cwd, env);
  await expect(beforeCacheWrite(join(cwd, 'qa-backup'))).resolves.toBeUndefined();
  await expect(beforeCacheWrite(cwd)).resolves.toBeUndefined();
  await writeFile(cache, 'file');
  await expect(beforeCacheWrite(join(cache, 'missing'))).rejects.toMatchObject({
    code: 'WORKSPACE_CONFLICT', message: expect.stringContaining('ディレクトリ'), details: { externalPath: cache },
  });
});

test.each(['solver', 'solver/generations'])('checks both directions at %s', async (part) => {
  const { cwd, parent, env } = await fixture();
  const dir = join(parent, 'shared', part);
  await mkdir(dir, { recursive: true });
  await symlink(cwd, join(dir, 'work'), 'junction');
  const nested = join(dir, 'nested');
  await mkdir(nested);
  const cache = join(parent, 'shared');
  await expect(inspectWorkspaceSolverPaths(nested, { ...env, VERIDIA_CACHE_DIR: cache }))
    .rejects.toMatchObject({ code: 'SOLVER_CONFIG_INVALID', details: { externalPath: join(cache, 'solver') } });
  await mkdir(join(cwd, 'qa'));
  await symlink(dir, join(cwd, 'qa/generated'), 'junction');
  await expect(inspectWorkspaceSolverPaths(cwd, { ...env, VERIDIA_CACHE_DIR: cache }))
    .rejects.toMatchObject({ code: 'SOLVER_CONFIG_INVALID' });
});

test('checks generations even when the solver directory itself is separate', async () => {
  const { cwd, cache, env } = await fixture();
  const generated = join(cwd, 'qa/generated');
  await mkdir(generated, { recursive: true });
  await mkdir(join(cache, 'solver'), { recursive: true });
  const link = join(cache, 'solver/generations');
  await symlink(generated, link, 'junction');
  await expect(inspectWorkspaceSolverPaths(cwd, { ...env, VERIDIA_CACHE_DIR: cache }))
    .rejects.toMatchObject({ code: 'SOLVER_CONFIG_INVALID', details: { externalPath: link } });
  const { beforeCacheWrite } = await inspectWorkspaceSolverPaths(cwd, env);
  await expect(beforeCacheWrite(cache)).rejects.toMatchObject({
    code: 'WORKSPACE_CONFLICT', details: { externalPath: link },
  });
  expect(await readdir(generated)).toStrictEqual([]);
});

test('skips relative, invalid and non-directory locations in temporary directory order', async () => {
  const { cwd, parent, cache } = await fixture();
  await writeFile(cache, '');
  for (const TMPDIR of ['.', '', cwd + '\0', cache]) {
    const result = await inspectWorkspaceSolverPaths(cwd, { TMPDIR, TEMP: parent, TMP: cwd });
    expect(result.tempDir).toBe(parent);
  }
  expect((await inspectWorkspaceSolverPaths(cwd, { TMPDIR: cwd, TEMP: parent })).tempDir).toBe(cwd);
});

test('protects the resolved target of generated even outside the workspace', async () => {
  const { cwd, cache, parent, env } = await fixture();
  await mkdir(join(cwd, 'qa'));
  await mkdir(cache);
  await symlink(cache, join(cwd, 'qa/generated'), 'junction');
  await expect(inspectWorkspaceSolverPaths(cwd, { ...env, VERIDIA_CACHE_DIR: join(cache, 'entry') }))
    .rejects.toMatchObject({ code: 'SOLVER_CONFIG_INVALID' });
  const result = await inspectWorkspaceSolverPaths(cwd, { TMPDIR: cache, TEMP: parent });
  expect(result.tempDir).toBe(parent);
});

test.each(['qa', 'QA', 'qa/generated'])('reports a broken managed target at %s', async (path) => {
  const { cwd, cache, env } = await fixture();
  await mkdir(join(cwd, posix.dirname(path)), { recursive: true });
  await symlink(cache, join(cwd, path), 'junction');
  await expect(inspectWorkspaceSolverPaths(cwd, env)).rejects.toMatchObject({
    code: 'WORKSPACE_CONFLICT', message: expect.stringContaining('実パス'),
    details: { path }, cause: expect.objectContaining({ code: 'ENOENT' }),
  });
});

test('reports distinct spellings even when the canonical directory exists', async () => {
  const { cwd, cache, env } = await fixture();
  const { beforeCacheWrite } = await inspectWorkspaceSolverPaths(cwd, env);
  await mkdir(join(cwd, 'qa/generated'), { recursive: true });
  const { names } = nodeFileOps;
  vi.spyOn(nodeFileOps, 'names').mockImplementation(async (path) =>
    path === join(cwd, 'qa') ? ['generated', 'gENERATED', 'Generated'] : names(path));
  await expect(beforeCacheWrite(cache)).rejects.toMatchObject({
    code: 'WORKSPACE_CONFLICT', message: expect.stringContaining('綴り'),
    details: { path: 'qa/Generated' },
  });
});

test.each(['ENOENT', 'ENOTDIR', 'EPERM', 'EACCES', 'ELOOP', 'ENAMETOOLONG', 'EIO'])(
  'checks the next temporary candidate for a known filesystem failure: %s', async (code) => {
    const { cwd, cache, parent } = await fixture();
    const { resolve } = nodeFileOps;
    const error = Object.assign(new Error(code), { code });
    vi.spyOn(nodeFileOps, 'resolve').mockImplementation(async (path) => {
      if (path === cache) throw error;
      return resolve(path);
    });
    const result = inspectWorkspaceSolverPaths(cwd, { TMPDIR: cache, TEMP: parent });
    if (code === 'EIO') await expect(result).rejects.toBe(error);
    else await expect(result).resolves.toMatchObject({ tempDir: parent });
  },
);

test('requires a safe temporary directory even if the system fallback points into qa', async () => {
  const { cwd, parent } = await fixture();
  const system = join(parent, 'system');
  const fallback = process.platform === 'win32' ? join(system, 'Temp') : '/tmp';
  if (process.platform === 'win32') await mkdir(fallback, { recursive: true });
  const env = { SystemRoot: system };
  await expect(inspectWorkspaceSolverPaths(cwd, env)).resolves.toMatchObject({
    tempDir: await realpath(fallback), beforeCacheWrite: expect.any(Function),
  });
  await symlink(fallback, join(cwd, 'qa'), 'junction');
  await expect(inspectWorkspaceSolverPaths(cwd, env)).rejects.toMatchObject({
    code: 'SOLVER_CONFIG_INVALID', message: expect.stringContaining('一時ディレクトリ'),
    details: { variable: 'TMPDIR' },
  });
});

test('refuses to write when an existing cache ancestor changes its target', async () => {
  const { cwd, cache, env } = await fixture();
  await mkdir(cache);
  const { beforeCacheWrite } = await inspectWorkspaceSolverPaths(cwd, env);
  const { leadsTo } = nodeFileOps;
  vi.spyOn(nodeFileOps, 'leadsTo').mockImplementation((place, path) =>
    path === cache ? Promise.resolve(false) : leadsTo(place, path));
  await expect(beforeCacheWrite(cache)).rejects.toMatchObject({
    code: 'WORKSPACE_CONFLICT', details: { externalPath: cache }, message: expect.stringContaining('変更'),
  });
  expect(await readdir(cache)).toEqual([]);
});

test.each(['0', '1', undefined])('gives formal the cache write capability only when allowed: %s', async (flag) => {
  const { parent, cwd, env } = await fixture();
  const settings = { ...env, VERIDIA_SOLVER_INSTALL: flag };
  const setup = vi.spyOn(formal, 'setupSolver').mockResolvedValue({
    ok: false, code: 'SOLVER_SETUP_FAILED', message: '回収失敗',
    externalPath: parent, solverStatus: 'solver_error', solverErrorReason: 'termination_unconfirmed', timeoutMs: 50,
  });
  await expect(prepareSolver(cwd, settings)).rejects.toMatchObject({
    code: 'SOLVER_SETUP_FAILED', message: '回収失敗',
    details: { externalPath: parent, solverStatus: 'solver_error', solverErrorReason: 'termination_unconfirmed', timeoutMs: 50 },
  });
  expect(setup).toHaveBeenCalledExactlyOnceWith({
    cwd, env: settings, tempDir: parent,
    cacheWrite: flag === '0' ? { allowInstall: false } : { allowInstall: true, beforeCacheWrite: expect.any(Function) },
  });
});

test('selects the system temporary directory using only the injected platform and environment', () => {
  const env = { TMPDIR: 'one', TEMP: 'two', TMP: 'three', SystemRoot: 'C:\\Windows' };
  expect(solverTempCandidates(env, posix)).toEqual(['one', 'two', 'three', '/tmp']);
  expect(solverTempCandidates(env, win32)).toEqual(['one', 'two', 'three', 'C:\\Windows\\Temp']);
  expect(solverTempCandidates({ SYSTEMROOT: 'D:\\Win' }, win32).at(-1)).toBe('D:\\Win\\Temp');
  expect(solverTempCandidates({}, win32).at(-1)).toBeUndefined();
});

test('does not treat an unreadable cache as a missing directory', async () => {
  const { cwd, cache, env } = await fixture();
  const { resolve } = nodeFileOps;
  const error = Object.assign(new Error('disk'), { code: 'EIO' });
  vi.spyOn(nodeFileOps, 'resolve').mockImplementation(async (path) => {
    if (path === cache) throw error;
    return resolve(path);
  });
  await expect(inspectWorkspaceSolverPaths(cwd, { ...env, VERIDIA_CACHE_DIR: cache })).rejects.toBe(error);
});

test('does not scan unrelated subdirectories of generated', async () => {
  const { cwd, cache, env } = await fixture();
  const generated = join(cwd, 'qa/generated');
  await mkdir(generated, { recursive: true });
  await mkdir(cache);
  await symlink(cache, join(generated, 'generated'), 'junction');
  await expect(inspectWorkspaceSolverPaths(cwd, { ...env, VERIDIA_CACHE_DIR: cache }))
    .resolves.toMatchObject({ tempDir: env.TMPDIR });
});

test('protects a linked generated directory under a solver cache even if qa is separate', async () => {
  const { cwd, cache, env } = await fixture();
  await mkdir(join(cwd, 'qa'));
  const target = join(cache, 'solver', 'backups');
  await mkdir(target, { recursive: true });
  await symlink(target, join(cwd, 'qa/generated'), 'junction');
  await expect(inspectWorkspaceSolverPaths(cwd, { ...env, VERIDIA_CACHE_DIR: cache }))
    .rejects.toMatchObject({
      code: 'SOLVER_CONFIG_INVALID', details: { externalPath: join(cache, 'solver') },
    });
});

test.each([
  ['\\qa', false], ['/qa', false], ['\\\\server', false], ['//server/', false],
  ['///server/share', false], ['//s/x', true], ['//s//x', false], ['1:/tmp', false],
  ['C:cache', false], ['C:\\Temp', true], ['c:/cache', true], ['prefixC:/cache', false],
  ['\\\\server\\share', true], ['//server/share', true], ['D:\\tmp\0', false],
] as const)('checks the Windows drive or share before probing %j', (path, valid) => {
  expect(isAbsoluteSolverPath(path, win32)).toBe(valid);
});

test('does not inspect invalid explicit paths or invalid temporary candidates', async () => {
  const { cwd, parent } = await fixture();
  const resolve = vi.spyOn(nodeFileOps, 'resolve');
  const invalid = process.platform === 'win32' ? ['\\qa', '/qa', '\\\\server'] : ['tmp', 'C:tmp'];
  for (const value of [...invalid, parent + '\0']) {
    const paths = await inspectWorkspaceSolverPaths(cwd, {
      VERIDIA_CACHE_DIR: value, TMPDIR: value, TEMP: parent,
    });
    expect(paths.tempDir).toBe(parent);
    expect(resolve).not.toHaveBeenCalledWith(value);
  }
});

test.each(['', 'solver', 'solver/generations'])('rejects a dangling cache link at %s', async (part) => {
  const { cwd, cache, env } = await fixture();
  const link = join(cache, part);
  await mkdir(join(link, '..'), { recursive: true });
  await symlink(join(cwd, 'qa'), link, 'junction');
  await expect(inspectWorkspaceSolverPaths(cwd, { ...env, VERIDIA_CACHE_DIR: cache }))
    .rejects.toMatchObject({
      code: 'SOLVER_CONFIG_INVALID', details: { variable: 'VERIDIA_CACHE_DIR', externalPath: link },
      message: expect.stringContaining('実パス'), cause: expect.objectContaining({ code: 'ENOENT' }),
    });
  const { beforeCacheWrite } = await inspectWorkspaceSolverPaths(cwd, env);
  const error = await beforeCacheWrite(cache).catch((cause: unknown) => cause);
  expect(error).toMatchObject({ code: 'WORKSPACE_CONFLICT', message: expect.stringContaining('実パス') });
  expect(error).toHaveProperty('details', { externalPath: link });
  expect(await readdir(cwd)).toStrictEqual([]);
});

test.each(['qa/generated', 'QA/Generated'])('reports the logical spelling of a broken %s', async (path) => {
  const { cwd, cache, parent, env } = await fixture();
  await mkdir(cache);
  await symlink(cache, join(cwd, posix.dirname(path)), 'junction');
  await symlink(join(parent, 'missing'), join(cache, posix.basename(path)), 'junction');
  await expect(inspectWorkspaceSolverPaths(cwd, env)).rejects.toMatchObject({
    code: 'WORKSPACE_CONFLICT', details: { path },
  });
});

test.each([Object.assign(new Error('disk'), { code: 'EIO' }), new Error('unknown'), null])(
  'does not walk past a cache ancestor that cannot be inspected: %s', async (failure) => {
    const { cwd, cache, env } = await fixture();
    const { kind } = nodeFileOps;
    vi.spyOn(nodeFileOps, 'kind').mockImplementation(async path => {
      if (path === cache) throw failure;
      return kind(path);
    });
    await expect(inspectWorkspaceSolverPaths(cwd, { ...env, VERIDIA_CACHE_DIR: cache })).rejects.toBe(failure);
  },
);

test('rejects a cyclic cache link without reporting a missing directory', async () => {
  const { cwd, cache, env } = await fixture();
  await symlink(join(cwd, 'missing'), cache, 'junction');
  const { resolve } = nodeFileOps;
  const cause = Object.assign(new Error('cycle'), { code: 'ELOOP' });
  vi.spyOn(nodeFileOps, 'resolve').mockImplementation(async (path) => {
    if (path === cache) throw cause;
    return resolve(path);
  });
  await expect(inspectWorkspaceSolverPaths(cwd, { ...env, VERIDIA_CACHE_DIR: cache }))
    .rejects.toMatchObject({ code: 'SOLVER_CONFIG_INVALID', cause });
});

test.each(['', sep, sep + 'sub', sep + '.veridia'])('refuses a cycle at the cache or its ancestor: %j', async (suffix) => {
  const { cwd, cache, env, parent } = await fixture();
  const other = join(parent, 'other');
  await symlink(other, cache, 'junction');
  await symlink(cache, other, 'junction');
  const target = cache + suffix;
  await expect(inspectWorkspaceSolverPaths(cwd, { ...env, VERIDIA_CACHE_DIR: target }))
    .rejects.toMatchObject({
      code: 'SOLVER_CONFIG_INVALID', details: { variable: 'VERIDIA_CACHE_DIR', externalPath: cache },
    });
  const { beforeCacheWrite } = await inspectWorkspaceSolverPaths(cwd, env);
  await expect(beforeCacheWrite(target)).rejects.toMatchObject({
    code: 'WORKSPACE_CONFLICT', details: { externalPath: cache },
  });
  expect(await readdir(cwd)).toStrictEqual([]);
});

test('reports the first broken spelling in a stable order', async () => {
  const { cwd, cache, env } = await fixture();
  await symlink(cache, join(cwd, 'QA'), 'junction');
  vi.spyOn(nodeFileOps, 'names').mockResolvedValueOnce(['qa', 'QA']);
  await expect(inspectWorkspaceSolverPaths(cwd, env)).rejects.toMatchObject({
    code: 'WORKSPACE_CONFLICT', details: { path: 'QA' },
  });
});
