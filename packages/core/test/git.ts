import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { readFile, rename, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openInitialStore } from '../src/artifact-store.ts';
import { readGitState, type GitState } from '../src/git-state.ts';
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

export async function stateOf(root: string, env = gitEnvironment()): Promise<GitState | undefined> {
  return readGitState(root, env, (await openInitialStore(root)).isWorkspace);
}

/** 上のディレクトリの名前だけを変える。前の名前では開けないファイルシステムでは、リンクを作り、開けるところと同じ状態にする。 */
export async function respell(root: string, recorded: string, actual: string): Promise<void> {
  await rename(join(root, recorded), join(root, actual));
  await openAs(root, recorded, actual);
}

export async function openAs(root: string, other: string, actual: string): Promise<void> {
  // Windows では、ジャンクションなら権限がなくても作れる。
  if (!existsSync(join(root, other)))
    await symlink(join(root, actual), join(root, other), 'junction');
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
