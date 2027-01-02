import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { readFile, rename, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, relative } from 'node:path';
import { openInitialStore } from '../src/artifact-store.ts';
import { createGitRunner } from '../src/git-settings.ts';
import { readGitState, type GitState } from '../src/git-state.ts';
import type { Environment } from '../src/index.ts';
import { emptyWorkspace, put, type Files } from './workspace.ts';

const searchPaths = new Map<string, string>();

/**
 * 製品コードが選ぶ Git のディレクトリを先頭に置いた PATH。製品コードは、操作ごとに PATH を先頭から順に試すので、空振りの起動が減る。
 * 壊れた Git も、製品コードと同じくそこで選ぶ。読み飛ばすと、別の Git を検証することになる。
 */
function searchPathFrom(rawPath: string, SystemRoot: string | undefined): string {
  const cached = searchPaths.get(rawPath);
  if (cached !== undefined) return cached;
  const entries = rawPath.split(delimiter);
  const directory = entries
    .filter((entry) => isAbsolute(entry))
    .find((entry) => {
      const env = { PATH: rawPath, SystemRoot };
      const options = { cwd: tmpdir(), env, stdio: 'ignore' } as const;
      return !spawnSync(join(entry, 'git'), ['--version'], options).error;
    });
  const searchPath =
    directory === undefined || directory === entries[0]
      ? rawPath
      : [directory, rawPath].join(delimiter);
  searchPaths.set(rawPath, searchPath);
  return searchPath;
}

/**
 * 実行する人の Git の設定に左右されない環境。
 * 環境変数をすべて渡すと、変異テストは、無関係な変数が変わっただけで前回の結果を捨てる。
 */
export function gitEnvironment(home = mkdtempSync(join(tmpdir(), 'home-'))): Environment {
  const { PATH, SystemRoot } = process.env;
  return {
    PATH: PATH === undefined ? undefined : searchPathFrom(PATH, SystemRoot),
    SystemRoot,
    HOME: home,
    XDG_CONFIG_HOME: join(home, 'config'),
  };
}

const IDENTITY = ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid'];

export function git(cwd: string, ...args: readonly string[]): string {
  const env = { ...gitEnvironment(), GIT_CONFIG_NOSYSTEM: '1' };
  return execFileSync('git', [...IDENTITY, ...args], { cwd, env, encoding: 'utf8' });
}

const templates = new Map<string, string>();

function templateGit(config: Readonly<Record<string, string>>): string {
  // Git は設定名の大文字と小文字を区別しないので、並べ替えると、後の指定で上書きする順序が変わりうる。
  const settings = Object.entries(config);
  const key = JSON.stringify(settings);
  const cached = templates.get(key);
  if (cached !== undefined) return cached;
  const home = mkdtempSync(join(tmpdir(), 'template-'));
  const cwd = join(home, 'repo');
  mkdirSync(cwd);
  const absent = join(home, 'absent');
  const env = {
    ...gitEnvironment(home),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: absent,
    GIT_CONFIG_SYSTEM: absent,
  };
  execFileSync('git', ['init', '-q', '--template='], { cwd, env });
  for (const [name, value] of settings) execFileSync('git', ['config', name, value], { cwd, env });
  const path = join(cwd, '.git');
  templates.set(key, path);
  return path;
}

/** 実際の Git で作った初期状態の .git を複製する。テストごとに git init と git config を起動すると遅い。 */
export function copyTemplateGit(
  targetDir: string,
  config: Readonly<Record<string, string>> = {},
): void {
  const target = join(targetDir, '.git');
  if (existsSync(target)) throw new Error(`${target} がすでにあります。`);
  const template = templateGit(config);
  mkdirSync(targetDir, { recursive: true });
  cpSync(template, target, { recursive: true });
}

/** Windows では、終わったばかりのプロセスが、少しの間ファイルを開いていることがある。 */
export function removeTree(path: string): Promise<void> {
  return rm(path, { force: true, recursive: true, maxRetries: 10, retryDelay: 100 });
}

/**
 * cwd を基準とするファイルに、root 直下の .git か、その配下へ書き込むものがあるか。
 * 大文字と小文字を区別しないファイルシステムでは .GIT も同じ場所を指すので、どこでも区別せずに比べる。
 */
export function touchesDotGit(root: string, cwd: string, files: Files): boolean {
  return Object.keys(files).some((file) => {
    const path = relative(root, join(cwd, file)).replaceAll('\\', '/').toLowerCase();
    return path === '.git' || path.startsWith('.git/');
  });
}

export async function repositoryWith(files: Files): Promise<string> {
  const root = await emptyWorkspace();
  // .git を複製すると、指定された内容と衝突するか、複製した設定を上書きされるので、実際の git init に任せる。
  if (touchesDotGit(root, root, files)) {
    await put(root, files);
    git(root, 'init', '-q');
  } else {
    copyTemplateGit(root);
    await put(root, files);
  }
  return root;
}

export async function stateOf(root: string, env = gitEnvironment()): Promise<GitState | undefined> {
  return readGitState(createGitRunner(root, env), (await openInitialStore(root)).isWorkspace);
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
