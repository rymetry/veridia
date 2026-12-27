import { mkdtemp } from 'node:fs/promises';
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
