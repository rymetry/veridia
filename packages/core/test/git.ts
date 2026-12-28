import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Environment } from '../src/index.ts';
import { workspaceWith, type Files } from './workspace.ts';

/**
 * 実行する人の Git の設定に左右されない環境。
 * 環境変数をすべて渡すと、変異テストは、無関係な変数が変わっただけで前回の結果を捨てる。
 */
export function gitEnvironment(home = mkdtempSync(join(tmpdir(), 'home-'))): Environment {
  const { PATH, SystemRoot } = process.env;
  return { PATH, SystemRoot, HOME: home, XDG_CONFIG_HOME: join(home, 'config') };
}

const IDENTITY = ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid'];

export function git(cwd: string, ...args: readonly string[]): string {
  const env = { ...gitEnvironment(), GIT_CONFIG_NOSYSTEM: '1' };
  return execFileSync('git', [...IDENTITY, ...args], { cwd, env, encoding: 'utf8' });
}

export async function repositoryWith(files: Files): Promise<string> {
  const root = await workspaceWith(files);
  git(root, 'init', '-q');
  return root;
}

/** 成果物の標準の名前。設計文書の「利用側リポジトリ内の境界」の表から読む。利用者は、この名前に合わせて指定を書く。 */
export async function readStandardNames(): Promise<readonly string[]> {
  const url = new URL('../../../docs/architecture/overview.md', import.meta.url);
  const cells = (await readFile(url, 'utf8')).split('\n').map((line) => line.split('|')[1] ?? '');
  const patternsIn = (start: string) =>
    [...(cells.find((cell) => cell.startsWith(start)) ?? '').matchAll(/`([^`]*\*[^`]*)`/g)].map(
      ([, pattern]) => pattern!,
    );
  return [
    ...patternsIn(' `qa/project.yaml`'),
    ...patternsIn(' `qa/generated/`').map((pattern) => `qa/generated/${pattern}`),
  ];
}
