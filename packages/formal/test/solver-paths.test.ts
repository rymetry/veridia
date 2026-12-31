import { expect, test } from 'vitest';
import { buildChildEnv, cacheEntry, inPackage, parseSolverConfig, workspaceSolverPaths } from '../src/solver-paths.ts';

test('uses only absolute search directories and the injected home', () => {
  expect(parseSolverConfig({ Path: '.::/one:two:/three', HOME: '/home/u', USERPROFILE: '/other' }, 'linux')).toEqual({
    ok: true, nativePath: null, cacheDirectory: '/home/u/.veridia', timeoutMs: 10_000,
    install: true, directories: ['/one', '/three'],
  });
  expect(parseSolverConfig({ HOME: 'relative', VERIDIA_SOLVER_INSTALL: '' }, 'darwin')).toEqual({
    ok: true, nativePath: null, cacheDirectory: null, timeoutMs: 10_000, install: true, directories: [],
  });
  expect(parseSolverConfig({
    USERPROFILE: 'D:\\user', HOME: 'D:\\other', Path: ';C:bin;\\bin;C:/bin;\\\\server\\share',
    VERIDIA_Z3_PATH: 'D:\\z3.exe', VERIDIA_SOLVER_INSTALL: '0',
  }, 'win32')).toEqual({
    ok: true, nativePath: 'D:\\z3.exe', cacheDirectory: 'D:\\user\\.veridia', timeoutMs: 10_000,
    install: false, directories: ['C:/bin', '\\\\server\\share'],
  });
  expect(parseSolverConfig({ HOME: 'C:/user' }, 'win32')).toMatchObject({
    cacheDirectory: 'C:\\user\\.veridia',
  });
});

test.each(['1', '999999999'])('accepts the timeout boundary %s', (timeout) => {
  expect(parseSolverConfig({
    VERIDIA_SOLVER_TIMEOUT_MS: timeout, VERIDIA_SOLVER_INSTALL: '1',
    VERIDIA_CACHE_DIR: '/cache', HOME: '/other', VERIDIA_Z3_PATH: '/bin/z3', PATH: '/bin',
  }, 'linux')).toStrictEqual({
    ok: true, nativePath: '/bin/z3', cacheDirectory: '/cache', timeoutMs: Number(timeout),
    install: true, directories: ['/bin'],
  });
});

test.each([
  ...['0', '01', '-1', '1000000000', '1.5', ' 1', '1\n', '', 'x'].map(value =>
    ['VERIDIA_SOLVER_TIMEOUT_MS', value] as const),
  ['VERIDIA_SOLVER_INSTALL', 'yes'],
  ['VERIDIA_CACHE_DIR', 'relative'],
  ['VERIDIA_CACHE_DIR', 'C:cache'],
  ['VERIDIA_CACHE_DIR', 'prefixC:/cache'],
  ['VERIDIA_CACHE_DIR', '//server'],
  ['VERIDIA_Z3_PATH', ''],
  ['VERIDIA_Z3_PATH', '\\z3.exe'],
  ['VERIDIA_Z3_PATH', 'C:/tool.BAT'],
  ['VERIDIA_Z3_PATH', 'C:/tool.cmd'],
  ['VERIDIA_Z3_PATH', 'C:/tool.Ps1'],
  ['VERIDIA_Z3_PATH', 'C:/z3\0.exe'],
] as const)('rejects %s = %j', (variable, value) => {
  const path = variable === 'VERIDIA_CACHE_DIR' || variable === 'VERIDIA_Z3_PATH';
  expect(parseSolverConfig({ [variable]: value }, 'win32')).toEqual({
    ok: false, code: 'SOLVER_CONFIG_INVALID', variable, externalPath: path ? value : undefined,
    message: expect.stringMatching(/./),
  });
});

test('isolates child processes and explicitly supplies libuv required variables', () => {
  const env = { NODE_OPTIONS: '--inspect', NODE_V8_COVERAGE: '/parent', EXTRA: 'unknown', PATH: '/bin' };
  expect(buildChildEnv(env, '/safe', 'darwin')).toStrictEqual({
    TMPDIR: '/safe', NODE_V8_COVERAGE: '',
  });
  expect(buildChildEnv({}, 'D:\\tmp', 'win32')).toStrictEqual({
    HOMEDRIVE: 'D:', HOMEPATH: '\\tmp', LOGONSERVER: '', PATH: '', SYSTEMDRIVE: '',
    SYSTEMROOT: '', TEMP: 'D:\\tmp', USERDOMAIN: '', USERNAME: '', USERPROFILE: 'D:\\tmp',
    WINDIR: '', TMP: 'D:\\tmp', COMSPEC: '', PATHEXT: '', NODE_V8_COVERAGE: '',
  });
  expect(buildChildEnv({
    ...env, USERPROFILE: 'Z:\\profile', LOGONSERVER: 'server', SystemRoot: 'C:\\Windows',
    USERDOMAIN: 'domain', USERNAME: 'user', WINDIR: 'C:\\other', ComSpec: 'cmd.exe', PATHEXT: '.EXE',
  }, 'D:\\tmp', 'win32')).toStrictEqual({
    HOMEDRIVE: 'Z:', HOMEPATH: '\\profile', LOGONSERVER: 'server', PATH: '', SYSTEMDRIVE: 'C:',
    SYSTEMROOT: 'C:\\Windows', TEMP: 'D:\\tmp', USERDOMAIN: 'domain', USERNAME: 'user',
    USERPROFILE: 'Z:\\profile', WINDIR: 'C:\\other', TMP: 'D:\\tmp', COMSPEC: 'cmd.exe',
    PATHEXT: '.EXE', NODE_V8_COVERAGE: '',
  });
});

test('allows a script suffix inside a file name and honors injected Windows system settings', () => {
  expect(parseSolverConfig({ VERIDIA_Z3_PATH: 'C:/z3.cmd.exe' }, 'win32'))
    .toMatchObject({ ok: true, nativePath: 'C:/z3.cmd.exe' });
  expect(buildChildEnv({
    SYSTEMROOT: 'D:/Windows', SystemDrive: 'E:', USERPROFILE: 'relative', COMSPEC: 'cmd.exe',
  }, 'F:/temp', 'win32')).toMatchObject({
    SYSTEMROOT: 'D:/Windows', SYSTEMDRIVE: 'E:', USERPROFILE: 'F:/temp', COMSPEC: 'cmd.exe',
  });
});

test('finds the nearest package through the drive or filesystem root exactly once', () => {
  expect(workspaceSolverPaths('D:\\work\\sub', 'win32')).toStrictEqual([
    'D:\\work\\sub\\node_modules\\z3-solver',
    'D:\\work\\node_modules\\z3-solver',
    'D:\\node_modules\\z3-solver',
  ]);
  expect(workspaceSolverPaths('/', 'linux')).toStrictEqual(['/node_modules/z3-solver']);
  expect(workspaceSolverPaths('/one/two', 'linux')).toStrictEqual([
    '/one/two/node_modules/z3-solver', '/one/node_modules/z3-solver', '/node_modules/z3-solver',
  ]);
  expect(cacheEntry('D:\\cache', 'win32')).toBe('D:\\cache\\node_modules\\z3-solver\\build\\node.js');
  expect(cacheEntry('/cache', 'darwin')).toBe('/cache/node_modules/z3-solver/build/node.js');
});

test('keeps entries in the package even across drives, sibling prefixes and parent links', () => {
  expect(inPackage('C:\\pkg', 'D:\\pkg\\node.js', 'win32')).toBe(false);
  expect(inPackage('C:\\pkg', 'c:\\PKG\\build\\node.js', 'win32')).toBe(true);
  expect(inPackage('/pkg', '/pkg-extra/index.js', 'linux')).toBe(false);
  expect(inPackage('/pkg', '/', 'linux')).toBe(false);
  expect(inPackage('/pkg', '/pkg/..file.js', 'linux')).toBe(true);
});
