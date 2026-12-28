import { execFileSync } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { expect } from 'vitest';
import { runCli as unboundedCli, type CliContext } from '../src/index.ts';
import { createCli as createUnboundedCli } from '../src/run-cli.ts';

/** 書かれたものを溜める出力先。 */
export class Sink extends Writable {
  text = '';
  override _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void): void {
    this.text += chunk.toString();
    done();
  }
}

/** 終わらない誤りを、時間切れではなく値の違いとして見つける。 */
export function withinTime<T>(result: Promise<T>): Promise<T | 'still pending'> {
  return Promise.race([
    result,
    new Promise<'still pending'>((resolve) => setTimeout(resolve, 3000, 'still pending')),
  ]);
}
const bounded =
  (cli: typeof unboundedCli) =>
  (...request: Parameters<typeof cli>) =>
    withinTime(cli(...request));
export const runCli = bounded(unboundedCli);
export const createCli = (...table: Parameters<typeof createUnboundedCli>) =>
  bounded(createUnboundedCli(...table));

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
