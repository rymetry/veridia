import { execFile } from 'node:child_process';
import { isAbsolute, sep } from 'node:path';
import { execPath } from 'node:process';
import { OperationError } from './operation-error.ts';

// POSIX では別名であっても、同一プロセスでファイルを開閉すると SQLite の排他が外れる。
// パスは引数で渡し、プリロードの出力が入力に混ざらないよう環境を引き継がない。
const READ = `
  require('node:fs/promises').readFile(process.argv[1]).then(
    bytes => process.stdout.write(bytes),
    error => { process.stderr.write(error.code); process.exitCode = 1; }
  );`;

export async function readInputFile(cwd: string, path: string): Promise<Uint8Array> {
  if (!path) throw new OperationError('USAGE', '入力ファイルのパスを指定してください。');
  if (!isAbsolute(cwd)) {
    throw new OperationError('READ_FAILED', '作業ディレクトリには絶対パスが必要です。');
  }
  // join や resolve で .. を先に消すと、リンクや存在しないディレクトリを飛ばしてしまう。
  const file = isAbsolute(path) ? path : cwd + sep + path;
  try {
    const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
    const options = { encoding: 'buffer', env: {}, maxBuffer: Infinity } as const;
    execFile(execPath, ['-e', READ, file], options, (error, bytes, stderr) => {
      if (error) {
        const code = stderr.toString();
        reject(code ? Object.assign(new Error(code), { code }) : error);
      } else {
        resolve(bytes);
      }
    });
    return await promise;
  } catch (cause) {
    const missing = cause instanceof Error && 'code' in cause && cause.code === 'ENOENT';
    const message = missing ? '入力ファイルが見つかりません。' : '入力ファイルを読み取れませんでした。';
    throw new OperationError('READ_FAILED', message, {}, { cause });
  }
}
