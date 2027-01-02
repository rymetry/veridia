import { access, constants, lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { platform } from 'node:process';
import { releaseOf } from './smt-protocol.ts';
import {
  GENERATION_PREFIX,
  PINNED_ARCHIVES_MANIFEST_HASH,
  PINNED_STAGE3_TREE_SHA256,
  PINNED_Z3_SOLVER_VERSION,
  sha256,
  treeSha256,
  type SolverGeneration,
} from './solver-archives.ts';
import { cacheEntry, inPackage, workspaceSolverPaths, type parseSolverConfig } from './solver-paths.ts';
import type {
  SolverCandidateInfo,
  SolverConfigInvalid,
  SolverSource,
  SolverStageAttempt,
} from './types.ts';

export { platform };

export type SolverConfig = Extract<ReturnType<typeof parseSolverConfig>, { ok: true }>;
export type PathSolverCandidate = SolverCandidateInfo & { readonly stage: 'native'; readonly source: 'path' };
export type NonPathSolverCandidate = SolverCandidateInfo & {
  readonly source: Exclude<SolverSource, 'path'>;
};

type Resolution =
  | SolverConfigInvalid
  | {
      readonly ok: true;
      readonly solver: PathSolverCandidate;
      readonly attempts: SolverStageAttempt[];
    }
  | {
      readonly ok: true;
      readonly solver: NonPathSolverCandidate | null;
      readonly attempts: SolverStageAttempt[];
    };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMissing(error: unknown): boolean {
  return isObject(error) && error.code === 'ENOENT';
}

const PATH_ERRORS = ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP', 'ENAMETOOLONG'];
const PACKAGE_ERRORS = [...PATH_ERRORS, 'ERR_FS_FILE_TOO_LARGE', 'ERR_STRING_TOO_LONG'];

function hasErrorCode(error: unknown, codes: readonly string[]): boolean {
  return isObject(error) && codes.includes(String(error.code));
}

class InvalidCandidate extends Error {}

async function readMetadata(path: string): Promise<unknown> {
  // readFile の文字列連結で生じるコードなしの RangeError と区別できるよう、Buffer から一度に復号する。
  const text = (await readFile(path)).toString('utf8');
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) throw new InvalidCandidate(String(error));
    throw error;
  }
}

function unusableReason(error: unknown): string {
  // 候補の欠落・破損と、探索自体ができなかった障害を区別する。
  if (error instanceof InvalidCandidate) return error.message;
  if (hasErrorCode(error, PACKAGE_ERRORS)) return String(error);
  throw error;
}

async function executable(path: string): Promise<boolean> {
  try {
    if (!(await stat(path)).isFile()) return false;
    if (platform !== 'win32') await access(path, constants.X_OK);
    return true;
  } catch (error) {
    if (hasErrorCode(error, PATH_ERRORS)) return false;
    throw error;
  }
}

async function containedFile(root: string, path: string): Promise<string> {
  const physical = await realpath(path);
  if (!inPackage(root, physical, platform) || !(await stat(physical)).isFile()) {
    throw new InvalidCandidate('パッケージ内の通常ファイルが必要です。');
  }
  return physical;
}

async function workspaceSolver(root: string): Promise<NonPathSolverCandidate> {
  const directory = await realpath(root);
  const manifest = await containedFile(directory, join(directory, 'package.json'));
  const pkg = await readMetadata(manifest);
  const jsExtension = /\.[cm]?js$/;
  if (!isObject(pkg) || pkg.name !== 'z3-solver' ||
      typeof pkg.version !== 'string' || !pkg.version.trim() ||
      typeof pkg.main !== 'string' || pkg.main.includes('\0') || !jsExtension.test(pkg.main)) {
    throw new InvalidCandidate('z3-solver の package.json が不正です。');
  }
  if (pkg.version !== PINNED_Z3_SOLVER_VERSION) {
    const shown = releaseOf(pkg.version) === pkg.version ? pkg.version : JSON.stringify(pkg.version);
    throw new InvalidCandidate(`固定版 ${PINNED_Z3_SOLVER_VERSION} と異なる版の z3-solver です（${shown}）。`);
  }
  const location = await containedFile(directory, join(directory, pkg.main));
  if (!jsExtension.test(location)) {
    throw new InvalidCandidate('z3-solver の main の参照先が JavaScript ファイルではありません。');
  }
  const siblings = await readdir(dirname(location), { withFileTypes: true });
  if (!siblings.some((entry) => entry.isFile() && entry.name.endsWith('.wasm'))) {
    throw new InvalidCandidate('z3-solver の WASM が見つかりません。');
  }
  return {
    kind: 'wasm', stage: 'workspace', source: 'workspace', location,
    packageVersion: pkg.version, version: null,
  };
}

export function cacheCandidate(directory: string): NonPathSolverCandidate {
  return {
    kind: 'wasm', stage: 'cache', source: 'cache-wasm',
    location: cacheEntry(directory, platform),
    packageVersion: PINNED_Z3_SOLVER_VERSION, version: null,
  };
}

function isGeneration(value: unknown): value is SolverGeneration {
  return isObject(value) && value.schemaVersion === 1 &&
    value.packageVersion === PINNED_Z3_SOLVER_VERSION &&
    value.manifestSha256 === PINNED_ARCHIVES_MANIFEST_HASH &&
    value.treeSha256 === PINNED_STAGE3_TREE_SHA256 &&
    typeof value.z3Version === 'string' && !!value.z3Version.trim() &&
    isObject(value.files) && Object.entries(value.files).every(([path, digest]) =>
      !/[\0\n]/.test(path) && typeof digest === 'string' && /^[0-9a-f]{64}$/.test(digest));
}

export async function verifyStage3Generation(directory: string): Promise<NonPathSolverCandidate> {
  const ready = join(directory, 'ready.json');
  if (!(await lstat(directory)).isDirectory() || !(await lstat(ready)).isFile()) {
    throw new InvalidCandidate('ソルバ世代のディレクトリまたは ready.json が不正です。');
  }
  const generation = await readMetadata(ready);
  if (!isGeneration(generation)) {
    throw new InvalidCandidate('ソルバ世代の情報の形式または版が不正です。');
  }
  if (treeSha256(generation.files) !== PINNED_STAGE3_TREE_SHA256) {
    throw new InvalidCandidate('ソルバ世代の情報が固定版に一致しません。');
  }
  const root = await realpath(directory);
  const { files } = generation;
  const missing = new Set(Object.keys(files));
  async function visit(path: string): Promise<void> {
    const absolute = join(root, path);
    const status = await lstat(absolute);
    if (status.isDirectory()) {
      for (const name of await readdir(absolute)) await visit(`${path}/${name}`);
      return;
    }
    if (!status.isFile() || !missing.delete(path) ||
        sha256(await readFile(await containedFile(root, absolute))) !== files[path]) {
      throw new InvalidCandidate('ソルバ世代の展開内容が固定版に一致しません。');
    }
  }
  await visit('node_modules');
  if (missing.size) throw new InvalidCandidate('ソルバ世代のファイルが不足しています。');
  return cacheCandidate(directory);
}

export async function resolveWorkspaceAndCache(
  cwd: string,
  cacheDirectory: string | null,
): Promise<{ readonly solver: NonPathSolverCandidate | null; readonly attempts: SolverStageAttempt[] }> {
  const attempts: SolverStageAttempt[] = [];
  function selected(solver: NonPathSolverCandidate) {
    const { stage, source, location } = solver;
    attempts.push({ stage, source, status: 'selected', location });
    return { solver, attempts };
  }

  const workspace = { stage: 'workspace', source: 'workspace' } as const;
  for (const location of workspaceSolverPaths(cwd, platform)) {
    try {
      const exists = await lstat(location).catch((error: unknown) => {
        if (isMissing(error) || (isObject(error) && error.code === 'ENOTDIR')) return null;
        throw error;
      });
      if (exists) return selected(await workspaceSolver(location));
    } catch (error) {
      attempts.push({ ...workspace, status: 'unusable', location, reason: unusableReason(error) });
      break;
    }
  }
  if (!attempts.some(({ stage }) => stage === 'workspace')) {
    attempts.push({ ...workspace, status: 'not_found' });
  }

  const cache = { stage: 'cache', source: 'cache-wasm' } as const;
  if (cacheDirectory !== null) {
    const directory = join(cacheDirectory, 'solver', 'generations');
    try {
      const names = (await readdir(directory)).filter((name) =>
        name.startsWith(GENERATION_PREFIX) &&
        /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(name.slice(GENERATION_PREFIX.length)));
      for (const name of names.sort().reverse()) {
        const location = join(directory, name);
        try {
          return selected(await verifyStage3Generation(location));
        } catch (error) {
          attempts.push({ ...cache, status: 'unusable', location, reason: unusableReason(error) });
        }
      }
    } catch (error) {
      if (!isMissing(error)) {
        attempts.push({ ...cache, status: 'unusable', location: directory, reason: unusableReason(error) });
      }
    }
  }
  if (!attempts.some(({ stage }) => stage === 'cache')) attempts.push({ ...cache, status: 'not_found' });
  return { solver: null, attempts };
}

export async function resolveSolver(cwd: string, config: SolverConfig): Promise<Resolution> {
  const { nativePath, directories, cacheDirectory } = config;
  if (nativePath !== null) {
    if (!(await executable(nativePath))) {
      return {
        ok: false, code: 'SOLVER_CONFIG_INVALID', variable: 'VERIDIA_Z3_PATH',
        externalPath: nativePath, message: '指定された Z3 は実行できません。',
      };
    }
    const solver: NonPathSolverCandidate = {
      kind: 'native', stage: 'native', source: 'env', location: nativePath, version: null,
    };
    return {
      ok: true, solver,
      attempts: [{ stage: 'native', source: 'env', status: 'selected', location: nativePath }],
    };
  }
  for (const directory of directories) {
    const location = join(directory, platform === 'win32' ? 'z3.exe' : 'z3');
    if (await executable(location)) {
      const solver: PathSolverCandidate = {
        kind: 'native', stage: 'native', source: 'path', location, version: null,
      };
      return {
        ok: true, solver,
        attempts: [{ stage: 'native', source: 'path', status: 'selected', location }],
      };
    }
  }
  const next = await resolveWorkspaceAndCache(cwd, cacheDirectory);
  return {
    ok: true, solver: next.solver,
    attempts: [{ stage: 'native', source: 'path', status: 'not_found' }, ...next.attempts],
  };
}
