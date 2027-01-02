import { execFile } from 'node:child_process';
import { delimiter, isAbsolute, join } from 'node:path';
import {
  ARTIFACT_ATTRIBUTES_FILE,
  ATTRIBUTES_FILE,
  BYTE_SETTINGS,
  IGNORE_FILE,
  LOCAL_FILES,
} from './layout.ts';

export type Environment = Readonly<Record<string, string | undefined>>;
/** effective: 調べた例のすべてで効いている。overridden: 利用者の指定が打ち消している。unverified: Git で確かめられない。 */
export type GitSettingState = 'effective' | 'overridden' | 'unverified';
export type GitSettings = {
  /** キャッシュと一時ファイルが Git に載らない。 */
  readonly localFilesIgnored: GitSettingState;
  /** 成果物と Git の設定ファイルが Git に載る。 */
  readonly artifactsIncluded: GitSettingState;
  /** 生成物が PR で折りたたまれる。 */
  readonly generatedCollapsed: GitSettingState;
  /** 成果物の中身を Git が変えない。 */
  readonly bytesPreserved: GitSettingState;
};

// 実際に作られるファイルの例。拡張子ごとの利用者の指定が打ち消していないかを見る。
export const ARTIFACTS = BYTE_SETTINGS.map(({ example }) => example);
export const GENERATED = ARTIFACTS.filter((path) => path.startsWith('qa/generated/'));

/** 利用者が、Git の探すリポジトリや読む設定を決めるための変数。設定そのものを渡す GIT_CONFIG_ 系のほかに、これだけがある。 */
const USER_VARIABLES = [
  'GIT_ATTR_NOSYSTEM',
  'GIT_CEILING_DIRECTORIES',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM',
];

/** GIT_CONFIG_PARAMETERS は、git -c で渡された、その1回だけの指定。 */
function isInherited(name: string): boolean {
  if (!name.startsWith('GIT_')) return true;
  if (name.startsWith('GIT_CONFIG_')) return name !== 'GIT_CONFIG_PARAMETERS';
  return USER_VARIABLES.includes(name);
}

/** 利用者がふだん使う Git と同じ答えを得るための環境。Hook の中では、呼び出し元の Git が残した変数を除く。 */
export function environmentForGit(env: Environment): Environment {
  return Object.fromEntries(Object.entries(env).filter(([name]) => isInherited(name)));
}

/** code は終了コード。起動できなければ、理由を表す文字列。 */
type GitResult<T = string> = { readonly code: unknown; readonly output: T; readonly stderr?: Buffer };

function execute(
  file: string,
  cwd: string,
  env: Environment,
  args: readonly string[],
): Promise<GitResult<Buffer>> {
  // mutator-disable-next-line BlockStatement: 起動しない誤りは、時間切れとしてしか現れない。
  return new Promise((resolve) => {
    const options = { cwd, env, maxBuffer: Infinity, encoding: 'buffer' as const };
    // mutator-disable-next-line BlockStatement: 結果を返さない誤りは、時間切れとしてしか現れない。
    const child = execFile(file, args, options, (error, stdout, stderr) => {
      resolve({ code: error ? error.code : 0, output: stdout, stderr });
    });
    // 答えを待つ git のラッパーがあっても、止まらないようにする。
    child.stdin?.end();
  });
}

/** 答えが得られなければ undefined。終了コードが 0 でないことも、1つの答えとして返す。 */
export type GitRunner = (args: readonly string[]) => Promise<GitResult<Buffer> | undefined>;

/**
 * 1回の操作の中で使い回す、PATH の絶対パスから git を探して動かす関数。
 * 名前だけで起動すると、Windows では作業ディレクトリが先に探され、ワークスペースに置かれた git.exe が動いてしまう。
 * 操作の途中で別の git に替わらないよう、最初に起動できたパスに固定し、後で起動できなくなっても探し直さない。
 * 最初から並列に呼ばれても、探すのは1回だけにする。後から来た問いは、その結果を待ち、見つかったパスで動かす。
 * 見つからなければ、待っていた問いも undefined を返し、次の呼び出しで探し直す。
 */
export function createGitRunner(cwd: string, env: Environment): GitRunner {
  // Windows では Path と書かれていることがある。
  const candidates = Object.entries(env)
    .filter(([name]) => name.toUpperCase() === 'PATH')
    .flatMap(([, value]) => String(value).split(delimiter))
    .filter((entry) => isAbsolute(entry))
    .map((directory) => join(directory, 'git'));
  const inherited = { ...environmentForGit(env), GIT_NO_LAZY_FETCH: '1' };
  let resolved: string | undefined;
  let finding: ReturnType<GitRunner> | undefined;
  async function invoke(file: string, args: readonly string[]) {
    // ディレクトリでない項目などは、起動する前に例外になる。
    const result = await execute(file, cwd, inherited, args).catch(() => undefined);
    return result && typeof result.code !== 'string' ? result : undefined;
  }
  async function find(args: readonly string[]) {
    for (const candidate of candidates) {
      const result = await invoke(candidate, args);
      if (result) {
        resolved = candidate;
        return result;
      }
    }
    return undefined;
  }
  return async (args) => {
    if (resolved === undefined) {
      if (!finding) {
        finding = find(args).finally(() => {
          finding = undefined;
        });
        return finding;
      }
      await finding;
    }
    return resolved === undefined ? undefined : invoke(resolved, args);
  };
}

export async function readGitText(
  git: GitRunner,
  args: readonly string[],
): Promise<GitResult | undefined> {
  const result = await git(args);
  return result && { code: result.code, output: result.output.toString() };
}

/** NUL で区切られた答え。名前には改行も使えるので、ほかの文字では区切らない。 */
function fieldsOf({ output }: GitResult): readonly string[] {
  return output.split('\0').slice(0, -1);
}

/** check-ignore の答えの行。何も答えなければ空。Git で確かめられなければ undefined。 */
async function checkIgnore(
  git: GitRunner,
  args: readonly string[],
): Promise<readonly string[] | undefined> {
  // NUL で区切らせるには、入力でパスを渡す必要がある。入力を読むラッパーがあると届かないので、引数で渡す。
  const result = await readGitText(git, ['-c', 'core.quotePath=false', 'check-ignore', ...args]);
  // 該当するパスがないと 1 を返す。
  if (result?.code !== 0 && result?.code !== 1) return undefined;
  return result.output.split('\n').slice(0, -1);
}

/** paths のうち、Git が無視するもの。Git で確かめられなければ undefined。 */
export async function listIgnored(
  git: GitRunner,
  paths: readonly string[],
): Promise<readonly string[] | undefined> {
  const [every, ignored] = await Promise.all([
    checkIgnore(git, ['-v', '-n', ...paths]),
    checkIgnore(git, paths),
  ]);
  // 動かない git も 0 や 1 を返すことがある。何も答えないことを「該当なし」と読んでよいのは、どのパスにも1行を返す問いに答えられたときだけ。
  return every?.length === paths.length ? ignored : undefined;
}

/** パスごとに、names の順に並べた属性の値。Git で確かめられなければ undefined。どのパスにも必ず答えが返る。 */
export async function readAttributes(
  git: GitRunner,
  names: readonly string[],
  paths: readonly string[],
  options: readonly string[] = [],
): Promise<readonly (readonly string[])[] | undefined> {
  const args = [...options, 'check-attr', '-z', ...names, '--', ...paths];
  const result = await readGitText(git, args);
  if (result?.code !== 0) return undefined;
  // パス、属性名、値の3つ組が、指定した順に並ぶ。
  const values = fieldsOf(result).filter((_, index) => index % 3 === 2);
  if (values.length !== paths.length * names.length) return undefined;
  return paths.map((_, index) => values.slice(index * names.length, (index + 1) * names.length));
}

/** どのパスでも、属性が認める値のどれかになっているか。Git で確かめられなければ undefined。 */
async function haveAttributes(
  git: GitRunner,
  paths: readonly string[],
  wanted: Readonly<Record<string, readonly string[]>>,
): Promise<boolean | undefined> {
  const found = await readAttributes(git, Object.keys(wanted), paths);
  const accepted = Object.values(wanted);
  return found?.every((values) => values.every((value, index) => accepted[index]?.includes(value)));
}

/** リポジトリの中でのワークスペースの位置。 */
export type Place = {
  /** 最上位からのパス。最上位なら空で、ほかは / で終わる。 */
  readonly prefix: string;
  /** 大文字と小文字だけが違う名前を、同じものとして扱うか。 */
  readonly ignoresCase: boolean;
  /** prefix と同じ書き方のパスが、ワークスペースを指すか。 */
  readonly isWorkspace: (prefix: string) => Promise<boolean>;
};
export type RecordedFile = {
  /** Git が付ける印。ふだんは H で、変更を隠す指定があると S か小文字になる。 */
  readonly tag: string;
  /** ワークスペースの、記録された名前。書き方は prefix と同じ。 */
  readonly prefix: string;
  /** ワークスペースからのパス。 */
  readonly path: string;
};

/** Git に記録されているもののうち、ワークスペースの直下の names と、その下にあるもの。Git で確かめられなければ undefined。 */
export async function listRecorded(
  git: GitRunner,
  { prefix, ignoresCase, isWorkspace }: Place,
  names: readonly string[],
): Promise<readonly RecordedFile[] | undefined> {
  const depth = prefix.split('/').length - 1;
  // 上のディレクトリの名前は、前の綴りで記録されていることがある。同じ深さのものをすべて探して、後で場所を確かめる。
  const magic = ignoresCase ? 'top,glob,icase' : 'top,glob';
  const paths = names
    .flatMap((name) => [name, `${name}/**`])
    .map((name) => `:(${magic})${'*/'.repeat(depth)}${name}`);
  const result = await readGitText(git, ['ls-files', '-v', '-z', '--full-name', ...paths]);
  if (result?.code !== 0) return undefined;
  const files = fieldsOf(result).map((field) => {
    const segments = field.slice(2).split('/');
    return {
      tag: field.slice(0, 1),
      prefix: segments
        .slice(0, depth)
        .map((segment) => `${segment}/`)
        .join(''),
      path: segments.slice(depth).join('/'),
    };
  });
  const own = new Set<string>();
  for (const candidate of new Set(files.map((file) => file.prefix))) {
    if (await isWorkspace(candidate)) own.add(candidate);
  }
  return files.filter((file) => own.has(file.prefix));
}

function judge(effective: boolean | undefined): GitSettingState {
  if (effective === undefined) return 'unverified';
  return effective ? 'effective' : 'overridden';
}

export const UNVERIFIED: GitSettings = {
  localFilesIgnored: 'unverified',
  artifactsIncluded: 'unverified',
  generatedCollapsed: 'unverified',
  bytesPreserved: 'unverified',
};

export async function inspectGitSettings(
  git: GitRunner,
  place: Place,
): Promise<GitSettings> {
  const off = ['unspecified', 'unset'];
  const settingsFiles = [IGNORE_FILE, ATTRIBUTES_FILE, ARTIFACT_ATTRIBUTES_FILE];
  const [ignored, tracked, excluded, collapsed, preserved] = await Promise.all([
    listIgnored(git, LOCAL_FILES),
    // 一度追跡されたファイルは、無視の指定があっても追跡され続ける。
    listRecorded(git, place, ['.veridia']),
    listIgnored(git, [...settingsFiles, ...ARTIFACTS]),
    haveAttributes(git, GENERATED, { 'linguist-generated': ['true', 'set'] }),
    // text のほかにも、取り出すときに中身を変える属性がある。
    haveAttributes(git, ARTIFACTS, {
      text: ['unset'],
      ident: off,
      filter: off,
      'working-tree-encoding': off,
    }),
  ]);
  return {
    localFilesIgnored: judge(
      ignored && tracked && ignored.length === LOCAL_FILES.length && tracked.length === 0,
    ),
    artifactsIncluded: judge(excluded && excluded.length === 0),
    generatedCollapsed: judge(collapsed),
    bytesPreserved: judge(preserved),
  };
}
