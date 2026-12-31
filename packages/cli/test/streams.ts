import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { expect } from 'vitest';
import type { CliContext } from '../src/index.ts';

/** 書かれたものを溜める出力先。 */
export class Sink extends Writable {
  text = '';
  override _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void): void {
    this.text += chunk.toString();
    done();
  }
}

export function emptyWorkspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'cli-'));
}

/** 空のリポジトリと、実行する人の Git の設定に左右されない環境。 */
export async function repository() {
  const [cwd, HOME] = [await emptyWorkspace(), await emptyWorkspace()];
  const { PATH, SystemRoot } = process.env;
  const env = { PATH, SystemRoot, HOME };
  execFileSync('git', ['init', '-q'], { cwd, env });
  return { cwd, env };
}

type TestContext = Omit<CliContext, 'stdout' | 'stderr'> & { stdout: Sink; stderr: Sink };

/** Git がない環境。Git での効き方は core のテストで確かめる。 */
export function contextFor(cwd: string): TestContext {
  return {
    cwd,
    now: () => new Date(0),
    env: { PATH: cwd },
    stdin: Readable.from([]),
    stdout: new Sink(),
    stderr: new Sink(),
  };
}

/** 1行の JSON だけが出たことを確かめてから読む。 */
export function parseLine(output: string): Record<string, any> {
  expect(output).toMatch(/^\{.+\}\n$/);
  return JSON.parse(output);
}

/** 同じ内容の再書込や空のロックファイルの再作成も区別する。 */
export async function snapshot(cwd: string) {
  const paths = await readdir(cwd, { recursive: true });
  return Object.fromEntries(await Promise.all(paths.map(async (name) => {
    const path = join(cwd, name);
    const info = await stat(path, { bigint: true });
    const bytes = info.isDirectory() ? null : await readFile(path, 'base64');
    return [name, { ino: info.ino, mtimeNs: info.mtimeNs, bytes }];
  })));
}
