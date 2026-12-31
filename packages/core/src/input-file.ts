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
    error => { process.stderr.write(String(error?.code ?? '')); process.exitCode = 1; }
  );`;

export function inputFilePath(cwd: string, path: string, { parse, sep } = native): string {
  if (!path) throw new OperationError('USAGE', '入力ファイルのパスを指定してください。');
  // Windows の完全な根は D:\ または UNC 共有。単独の \ や D: はドライブや作業場所を補う必要がある。
  const minimumRoot = sep === '\\' ? 3 : 1;
  if (parse(cwd).root.length < minimumRoot) {
    throw new OperationError('READ_FAILED', '作業ディレクトリには絶対パスが必要です。');
  }
  const { root } = parse(path);
  if (root.length >= minimumRoot) return path;
  if (root) throw new OperationError('USAGE', 'ドライブに依存する入力パスは指定できません。');
  // join や resolve で .. を先に消すと、リンクや存在しないディレクトリを飛ばしてしまう。
  return cwd + (cwd.endsWith('/') || cwd.endsWith(sep) ? '' : sep) + path;
}

export async function readInputFile(cwd: string, path: string): Promise<Uint8Array> {
  const file = inputFilePath(cwd, path);
  try {
    const reading = run(execPath, ['--no-warnings', '-e', READ, file], {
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
