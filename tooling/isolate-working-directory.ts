import { existsSync, mkdtempSync, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll } from 'vitest';

function findRepository(path: string): string | undefined {
  const repository = join(path, '.git');
  if (existsSync(repository)) return repository;
  return dirname(path) === path ? undefined : findRepository(dirname(path));
}

const outside = tmpdir();
const repository = findRepository(realpathSync.native(outside));
if (repository) {
  throw new Error(
    `${repository} があるので、リポジトリの外での動作を確かめられません。一時ディレクトリ（TMPDIR など）を、リポジトリの外に変えてください。`,
  );
}
const directory = mkdtempSync(join(outside, 'test-run-'));

function useTemporaryDirectory(path: string): void {
  // os.tmpdir() が見る変数。Windows では TEMP と TMP。
  for (const name of ['TMPDIR', 'TEMP', 'TMP']) process.env[name] = path;
}

// テストが作るものを1か所に集めて、まとめて消す。残すと、変異テストを繰り返すうちにディスクが埋まる。
useTemporaryDirectory(directory);
// 変異したコードが壊れたパスへ書いても、リポジトリを汚さない。
process.chdir(directory);

afterAll(async () => {
  process.chdir(outside);
  useTemporaryDirectory(outside);
  // Windows では、終わったばかりのプロセスが、少しの間ファイルを開いていることがある。
  await rm(directory, { recursive: true, maxRetries: 10, retryDelay: 100 });
});
