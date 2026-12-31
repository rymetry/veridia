import { execFile } from 'node:child_process';
import native from 'node:path';
import { execPath } from 'node:process';
import { promisify } from 'node:util';
import { OperationError } from './operation-error.ts';

const run = promisify(execFile);

// POSIX では別名であっても、同一プロセスでファイルを開閉すると SQLite の排他が外れる。
// パスは引数で渡し、プリロードの出力が入力に混ざらないよう環境を引き継がない。
const READ = `
  require('node:fs/promises').readFile(process.argv[1]).then(
    bytes => process.stdout.write(bytes),
    error => { process.stderr.write(error.code); process.exitCode = 1; }
  );`;

export function inputFilePath(cwd: string, path: string, { isAbsolute, sep } = native): string {
  if (!path) throw new OperationError('USAGE', '入力ファイルのパスを指定してください。');
  if (!isAbsolute(cwd)) {
    throw new OperationError('READ_FAILED', '作業ディレクトリには絶対パスが必要です。');
  }
  // join や resolve で .. を先に消すと、リンクや存在しないディレクトリを飛ばしてしまう。
  return isAbsolute(path) ? path : cwd + sep + path;
}

export async function readInputFile(cwd: string, path: string): Promise<Uint8Array> {
  const file = inputFilePath(cwd, path);
  try {
    const reading = run(execPath, ['-e', READ, file], {
      encoding: 'buffer', env: {}, maxBuffer: Infinity,
    });
    reading.child.stdin?.end();
    return (await reading).stdout;
  } catch (error) {
    const code = error instanceof Error && 'stderr' in error ? String(error.stderr) : undefined;
    const cause = code ? Object.assign(new Error(code), { code }) : error;
    const message = code === 'ENOENT'
      ? '入力ファイルが見つかりません。'
      : '入力ファイルを読み取れませんでした。';
    throw new OperationError('READ_FAILED', message, {}, { cause });
  }
}
