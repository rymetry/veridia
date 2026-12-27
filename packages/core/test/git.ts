import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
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
