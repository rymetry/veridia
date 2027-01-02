import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { get } from 'node:https';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { clearTimeout, setTimeout } from 'node:timers';
import { cacheCandidate, verifyStage3Generation } from './resolve-solver.ts';
import {
  GENERATION_PREFIX,
  PINNED_ARCHIVES_MANIFEST_HASH,
  PINNED_SOLVER_ARCHIVES,
  PINNED_STAGE3_TREE_SHA256,
  PINNED_Z3_SOLVER_VERSION,
  sha256,
  unpackArchive,
  type SolverGeneration,
} from './solver-archives.ts';
import type { SolverCandidateInfo, SolverSetupFailed, VerifiedSolverInfo } from './types.ts';

const MAX_COMPRESSED = 64 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const DOWNLOAD_GUIDANCE =
  `npm で z3-solver@${PINNED_Z3_SOLVER_VERSION} を入れるか、別に用意した Z3 を VERIDIA_Z3_PATH か VERIDIA_CACHE_DIR で指定できます。`;

// 元の例外は認証情報を含みうるので、cause にも残さない。
class DownloadError extends Error {}

function redactCredentials(text: string): string {
  const end = text.lastIndexOf('@');
  if (end === -1) return text;
  const start = text.slice(0, end).indexOf('//');
  return start === -1 ? text : `${text.slice(0, start)}//***${text.slice(end)}`;
}

async function fetchArchive(url: string, deadline: number): Promise<Buffer> {
  const timeout = new Error('ソルバの取得が制限時間を超えました。');
  const remaining = deadline - performance.now();
  if (remaining <= 0) throw timeout;

  const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
  const request = get(url);
  const timer = setTimeout(() => reject(timeout), Math.ceil(remaining));
  let response: { destroy(): void } | undefined;
  request.on('error', reject);
  request.once('response', (stream) => {
    response = stream;
    stream.on('error', reject);
    if (stream.statusCode !== 200) {
      reject(new Error(`ソルバの取得に失敗しました（HTTP ${stream.statusCode}）。`));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    stream.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_COMPRESSED) {
        reject(new Error('ソルバの受信量が上限を超えました。'));
        return;
      }
      chunks.push(chunk);
    });
    stream.once('end', () => resolve(Buffer.concat(chunks)));
  });

  try {
    const bytes = await promise;
    // 長い同期処理でタイマーの通知が遅れた場合も、期限後の結果を受理しない。
    if (performance.now() >= deadline) throw timeout;
    return bytes;
  } catch (error) {
    request.destroy();
    response?.destroy();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function download(url: string, deadline: number): Promise<Buffer> {
  return fetchArchive(url, deadline).catch((error: unknown) => {
    throw new DownloadError(redactCredentials(String(error)));
  });
}

async function unpackAll(directory: string): Promise<SolverGeneration['files']> {
  const deadline = performance.now() + DOWNLOAD_TIMEOUT_MS;
  const files: Record<string, string> = {};
  for (const { name, url, integrity } of PINNED_SOLVER_ARCHIVES) {
    const archive = unpackArchive(await download(url, deadline), integrity);
    for (const [path, content] of archive) {
      const local = `node_modules/${name}/${path}`;
      const target = join(directory, local);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content, { flag: 'wx' });
      files[local] = sha256(content);
    }
  }
  return files;
}

function failed(externalPath: string, error: unknown): SolverSetupFailed {
  const detail = error instanceof DownloadError ? `${error.message} ${DOWNLOAD_GUIDANCE}` : String(error);
  return {
    ok: false, code: 'SOLVER_SETUP_FAILED', externalPath,
    message: `ソルバを導入できませんでした。 ${detail}`,
  };
}

export async function installSolver(
  cacheRoot: string,
  smoke: (candidate: SolverCandidateInfo) => Promise<VerifiedSolverInfo | SolverSetupFailed>,
): Promise<VerifiedSolverInfo | SolverSetupFailed> {
  const directory = join(cacheRoot, 'solver', 'generations');
  const id = randomUUID();
  const staging = join(directory, `.tmp-${id}`);
  const generation = GENERATION_PREFIX + id;
  const destination = join(directory, generation);
  try {
    await mkdir(directory, { recursive: true });
    // 書き込めても一覧を読めないと、次回の探索で公開済みの世代を見つけられない。
    await readdir(directory);
    await mkdir(staging);
  } catch (error) {
    return failed(staging, error);
  }

  let failure: SolverSetupFailed | undefined;
  try {
    const files = await unpackAll(staging);
    const result = await smoke(cacheCandidate(staging));
    if ('ok' in result) {
      failure = result;
    } else {
      const ready: SolverGeneration = {
        schemaVersion: 1,
        packageVersion: PINNED_Z3_SOLVER_VERSION,
        manifestSha256: PINNED_ARCHIVES_MANIFEST_HASH,
        treeSha256: PINNED_STAGE3_TREE_SHA256,
        z3Version: result.version,
        files,
      };
      await writeFile(join(staging, 'ready.json'), JSON.stringify(ready), { flag: 'wx' });
      await verifyStage3Generation(staging);
      // 公開名は一時名より長い。再利用時と同じ実パスで、展開物（ASCII 限定）の最長パスを OS に確認する。
      const longest = Object.keys(files).reduce((a, b) => a.length > b.length ? a : b);
      await lstat(join(await realpath(directory), generation, longest)).catch((error: unknown) => {
        // 公開前なので、ファイルがまだ存在しないことだけは正常。
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      });
      await rename(staging, destination);
      return { ...cacheCandidate(destination), version: result.version };
    }
  } catch (error) {
    failure = failed(staging, error);
  } finally {
    if (failure) {
      try {
        await rm(staging, { recursive: true, force: true });
      } catch {
        failure = { ...failure, leftovers: [staging] };
      }
    }
  }
  return failure;
}
