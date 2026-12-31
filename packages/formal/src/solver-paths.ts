import { posix, win32 } from 'node:path';
import type { SolverConfigInvalid, SolverEnvironment } from './types.ts';

function pathsFor(platform: string) {
  return platform === 'win32' ? win32 : posix;
}

export function workspaceSolverPaths(cwd: string, platform: string) {
  const path = pathsFor(platform);
  const { root } = path.parse(cwd);
  const parts = [root, ...path.relative(root, cwd).split(path.sep).filter(Boolean)];
  return parts.map((_, depth) =>
    path.join(...parts.slice(0, depth + 1), 'node_modules', 'z3-solver')).reverse();
}

export function cacheEntry(directory: string, platform: string) {
  return pathsFor(platform).join(directory, 'node_modules', 'z3-solver', 'build', 'node.js');
}

export function inPackage(root: string, file: string, platform: string) {
  const path = pathsFor(platform);
  const local = path.relative(root, file);
  return !path.isAbsolute(local) && local.split(path.sep)[0] !== '..';
}

function absolute(path: string, windows: boolean): boolean {
  if (path.includes('\0')) return false;
  // win32.isAbsolute はドライブの決まらない \foo も受け入れる。
  return windows
    ? /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/])/i.test(path)
    : posix.isAbsolute(path);
}

function invalid(variable: string, message: string, externalPath?: string): SolverConfigInvalid {
  return { ok: false, code: 'SOLVER_CONFIG_INVALID', variable, message, externalPath };
}

export function parseSolverConfig(env: SolverEnvironment, platform: string) {
  const windows = platform === 'win32';
  const path = pathsFor(platform);
  const nativePath = env.VERIDIA_Z3_PATH;
  if (nativePath !== undefined &&
      (!absolute(nativePath, windows) || (windows && /\.(?:bat|cmd|ps1)$/i.test(nativePath)))) {
    return invalid('VERIDIA_Z3_PATH', 'Z3 実行ファイルの絶対パスを指定してください。', nativePath);
  }
  const cache = env.VERIDIA_CACHE_DIR;
  if (cache !== undefined && !absolute(cache, windows)) {
    return invalid('VERIDIA_CACHE_DIR', 'キャッシュの絶対パスを指定してください。', cache);
  }
  const timeout = env.VERIDIA_SOLVER_TIMEOUT_MS;
  if (timeout !== undefined && !/^[1-9]\d{0,8}$/.test(timeout)) {
    return invalid('VERIDIA_SOLVER_TIMEOUT_MS', '制限時間は 1〜999999999 の整数で指定してください。');
  }
  const install = env.VERIDIA_SOLVER_INSTALL;
  if (install && install !== '0' && install !== '1') {
    return invalid('VERIDIA_SOLVER_INSTALL', '自動導入には 0 または 1 を指定してください。');
  }

  const home = (windows ? [env.USERPROFILE, env.HOME] : [env.HOME])
    .find((entry) => entry !== undefined && absolute(entry, windows));
  const directories = (env.PATH ?? env.Path)?.split(path.delimiter)
    .filter((entry) => absolute(entry, windows)) ?? [];
  return {
    ok: true as const,
    nativePath: nativePath ?? null,
    cacheDirectory: cache ?? (home ? path.join(home, '.veridia') : null),
    timeoutMs: timeout === undefined ? 10_000 : Number(timeout),
    install: install !== '0',
    directories,
  };
}

export function buildChildEnv(
  env: SolverEnvironment,
  tempDir: string,
  platform: string,
): Record<string, string> {
  // キーを省くと Node と libuv が親プロセスの値を補完する。
  if (platform !== 'win32') return { TMPDIR: tempDir, NODE_V8_COVERAGE: '' };
  const system = env.SystemRoot ?? env.SYSTEMROOT ?? env.WINDIR ?? '';
  const profile = env.USERPROFILE && absolute(env.USERPROFILE, true) ? env.USERPROFILE : tempDir;
  const drive = win32.parse(profile).root.slice(0, -1);
  return {
    HOMEDRIVE: drive,
    HOMEPATH: profile.slice(drive.length),
    LOGONSERVER: env.LOGONSERVER ?? '',
    PATH: '',
    SYSTEMDRIVE: env.SystemDrive ?? env.SYSTEMDRIVE ?? win32.parse(system).root.slice(0, -1),
    SYSTEMROOT: system,
    TEMP: tempDir,
    USERDOMAIN: env.USERDOMAIN ?? '',
    USERNAME: env.USERNAME ?? '',
    USERPROFILE: profile,
    WINDIR: env.WINDIR ?? system,
    TMP: tempDir,
    COMSPEC: env.ComSpec ?? env.COMSPEC ?? '',
    PATHEXT: env.PATHEXT ?? '',
    NODE_V8_COVERAGE: '',
  };
}
