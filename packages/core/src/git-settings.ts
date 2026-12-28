import { execFile } from 'node:child_process';
import { delimiter, isAbsolute, join } from 'node:path';
import {
  ARTIFACT_ATTRIBUTES_FILE,
  ARTIFACT_DIRECTORIES,
  ARTIFACT_EXAMPLES,
  ATTRIBUTES_FILE,
  BYTE_SETTINGS,
  IGNORE_FILE,
  PROJECT_FILE,
  TEMPORARY_PREFIX,
  type Setting,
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
const ARTIFACTS = BYTE_SETTINGS.map(({ example }) => example);
const GENERATED = ARTIFACT_DIRECTORIES.filter((directory) =>
  directory.startsWith('qa/generated/'),
).map((directory) => `${directory}/${ARTIFACT_EXAMPLES[directory]}`);
const LOCAL_FILES = [
  '.veridia/index.sqlite',
  '.veridia/index.sqlite-wal',
  '.veridia/index.sqlite-shm',
  ...['.', 'qa', ...ARTIFACT_DIRECTORIES].map(
    (directory) => `${directory}/${TEMPORARY_PREFIX}example`,
  ),
];

/** 標準の名前。上のディレクトリから並べる。 */
const STANDARD_NAMES = [
  IGNORE_FILE,
  ATTRIBUTES_FILE,
  'qa',
  ARTIFACT_ATTRIBUTES_FILE,
  PROJECT_FILE,
  'qa/generated',
  ...ARTIFACT_DIRECTORIES,
];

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
type GitResult = { readonly code: unknown; readonly fields: readonly string[] };

function execute(
  file: string,
  cwd: string,
  env: Environment,
  args: readonly string[],
): Promise<GitResult> {
  // mutator-disable-next-line BlockStatement: 起動しない誤りは、時間切れとしてしか現れない。
  return new Promise((resolve) => {
    // mutator-disable-next-line BlockStatement: 結果を返さない誤りは、時間切れとしてしか現れない。
    const child = execFile(file, args, { cwd, env, maxBuffer: Infinity }, (error, stdout) => {
      resolve({ code: error ? error.code : 0, fields: stdout.split(/[\0\n]/).slice(0, -1) });
    });
    // 答えを待つ git のラッパーがあっても、止まらないようにする。
    child.stdin?.end();
  });
}

/**
 * PATH の絶対パスから git を探して動かす。
 * 名前だけで起動すると、Windows では作業ディレクトリが先に探され、ワークスペースに置かれた git.exe が動いてしまう。
 */
async function runGit(
  cwd: string,
  env: Environment,
  args: readonly string[],
): Promise<GitResult | undefined> {
  // Windows では Path と書かれていることがある。
  const searchPath = Object.entries(env)
    .filter(([name]) => name.toUpperCase() === 'PATH')
    .flatMap(([, value]) => String(value).split(delimiter));
  const inherited = environmentForGit(env);
  for (const directory of searchPath.filter((entry) => isAbsolute(entry))) {
    // ディレクトリでない項目などは、起動する前に例外になる。
    const result = await execute(join(directory, 'git'), cwd, inherited, args).catch(
      () => undefined,
    );
    if (result && typeof result.code !== 'string') return result;
  }
  return undefined;
}

/** 無視されるパス。Git で確かめられなければ undefined。 */
async function findIgnored(
  cwd: string,
  env: Environment,
  args: readonly string[],
): Promise<readonly string[] | undefined> {
  const result = await runGit(cwd, env, ['check-ignore', ...args]);
  // 該当するパスがないと 1 を返す。
  return result?.code === 0 || result?.code === 1 ? result.fields : undefined;
}

/** パスごとに、names の順に並べた属性の値。Git で確かめられなければ undefined。どのパスにも必ず答えが返る。 */
async function readAttributes(
  cwd: string,
  env: Environment,
  names: readonly string[],
  paths: readonly string[],
  options: readonly string[] = [],
): Promise<readonly (readonly string[])[] | undefined> {
  const args = [...options, 'check-attr', '-z', ...names, '--', ...paths];
  const result = await runGit(cwd, env, args);
  if (result?.code !== 0) return undefined;
  // パス、属性名、値の3つ組が、指定した順に並ぶ。
  const values = result.fields.filter((_, index) => index % 3 === 2);
  if (values.length !== paths.length * names.length) return undefined;
  return paths.map((_, index) => values.slice(index * names.length, (index + 1) * names.length));
}

/** どのパスでも、属性が認める値のどれかになっているか。Git で確かめられなければ undefined。 */
async function haveAttributes(
  cwd: string,
  env: Environment,
  paths: readonly string[],
  wanted: Readonly<Record<string, readonly string[]>>,
): Promise<boolean | undefined> {
  const found = await readAttributes(cwd, env, Object.keys(wanted), paths);
  const accepted = Object.values(wanted);
  return found?.every((values) => values.every((value, index) => accepted[index]?.includes(value)));
}

/** standard は標準の名前、recorded は Git が記録している名前。 */
export type RecordedVariant = { readonly standard: string; readonly recorded: string };

/**
 * 標準の名前と大文字・小文字だけが違う、Git が記録している名前。Git で確かめられなければ undefined。
 * core.ignorecase が有効な Git は、ファイルやディレクトリの名前を変えても、前の名前で記録し続ける。新しく足したファイルも、その下に記録する。
 */
export async function findRecordedVariants(
  cwd: string,
  env: Environment,
): Promise<readonly RecordedVariant[] | undefined> {
  const [ignoreCase, tracked] = await Promise.all([
    runGit(cwd, env, ['config', '--type=bool', 'core.ignorecase']),
    runGit(cwd, env, ['ls-files', '-z']),
  ]);
  // 設定がないと 1 を返す。
  if (tracked?.code !== 0 || (ignoreCase?.code !== 0 && ignoreCase?.code !== 1)) return undefined;
  if (ignoreCase.fields[0] !== 'true') return [];
  return STANDARD_NAMES.flatMap((standard) => {
    const depth = standard.split('/').length;
    return tracked.fields
      .map((path) => ({ standard, recorded: path.split('/').slice(0, depth).join('/') }))
      .filter(({ recorded }) => recorded !== standard && recorded.toLowerCase() === standard);
  });
}

/**
 * 改行変換から外す行のうち、足してよいもの。利用者が text や eol を決めている場所は、その指定を残すので含まない。
 * text=auto は、eol が一緒に書かれていても「Git に任せる」指定とみなして足す。中身が変わると、承認が失効する。
 * Git で確かめられなければ undefined。
 */
export async function applicableByteSettings(
  cwd: string,
  env: Environment,
): Promise<readonly Setting[] | undefined> {
  // 足した行は全員で共有するので、実行した人だけの設定では変えない。
  // .git/info/attributes だけは、読ませない方法が Git にない。そこに指定があれば、足さずに警告することになる。
  const shared = ['-c', 'core.attributesFile='];
  const found = await readAttributes(cwd, env, ['text', 'eol', 'crlf'], ARTIFACTS, shared);
  const isUndecided = ([text, eol, crlf]: readonly string[]) => {
    // crlf は text の古い名前で、text がないときだけ効く。
    const conversion = text === 'unspecified' ? crlf : text;
    // unset は、足す行と同じ指定。
    return (
      conversion === 'auto' ||
      conversion === 'unset' ||
      (conversion === 'unspecified' && eol === 'unspecified')
    );
  };
  return found?.flatMap((values, index) =>
    isUndecided(values) ? [BYTE_SETTINGS[index]!.setting] : [],
  );
}

function judge(effective: boolean | undefined): GitSettingState {
  if (effective === undefined) return 'unverified';
  return effective ? 'effective' : 'overridden';
}

export async function inspectGitSettings(cwd: string, env: Environment): Promise<GitSettings> {
  const off = ['unspecified', 'unset'];
  const [ignored, tracked, excluded, collapsed, preserved] = await Promise.all([
    findIgnored(cwd, env, LOCAL_FILES),
    // 一度追跡されたファイルは、無視の指定があっても追跡され続ける。
    runGit(cwd, env, ['ls-files', '.veridia']),
    findIgnored(cwd, env, [IGNORE_FILE, ATTRIBUTES_FILE, ARTIFACT_ATTRIBUTES_FILE, ...ARTIFACTS]),
    haveAttributes(cwd, env, GENERATED, { 'linguist-generated': ['true', 'set'] }),
    // text のほかにも、取り出すときに中身を変える属性がある。
    haveAttributes(cwd, env, ARTIFACTS, {
      text: ['unset'],
      ident: off,
      filter: off,
      'working-tree-encoding': off,
    }),
  ]);
  // 動かない git も 0 や 1 を返すことがある。何も出力しないことを「該当なし」と読んでよいのは、必ず答えが返る属性を答えられたときだけ。
  const answers = collapsed !== undefined && tracked?.code === 0 ? tracked.fields : undefined;
  return {
    localFilesIgnored: judge(
      answers && ignored && ignored.length === LOCAL_FILES.length && answers.length === 0,
    ),
    artifactsIncluded: judge(answers && excluded && excluded.length === 0),
    generatedCollapsed: judge(collapsed),
    bytesPreserved: judge(preserved),
  };
}
