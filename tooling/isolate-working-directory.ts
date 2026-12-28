import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

const outside = tmpdir();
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
