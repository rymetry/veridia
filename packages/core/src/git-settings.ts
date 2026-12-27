import { execFile } from 'node:child_process';
import {
  ARTIFACT_ATTRIBUTES_FILE,
  ARTIFACT_DIRECTORIES,
  ARTIFACT_EXAMPLES,
  ATTRIBUTES_FILE,
  BYTE_SETTINGS,
  IGNORE_FILE,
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

type GitResult = { readonly code: unknown; readonly fields: readonly string[] };

function runGit(cwd: string, env: Environment, args: readonly string[]): Promise<GitResult> {
  // Hook から呼ばれると、別のリポジトリを指す変数が残っていることがある。
  const clean = Object.fromEntries(
    Object.entries(env).filter(([name]) => !name.startsWith('GIT_')),
  );
  return new Promise((resolve) => {
    // mutator-disable-next-line StringLiteral, BlockStatement: 空の名前は Node が TypeError で拒否し、結果を返さない誤りは時間切れになる。どちらも、期待との比較では検出できない。
    execFile('git', args, { cwd, env: clean }, (error, stdout) => {
      resolve({ code: error ? error.code : 0, fields: stdout.split(/[\0\n]/).slice(0, -1) });
    });
  });
}

/** 無視されるパス。Git で確かめられなければ undefined。 */
async function findIgnored(
  cwd: string,
  env: Environment,
  args: readonly string[],
): Promise<readonly string[] | undefined> {
  const { code, fields } = await runGit(cwd, env, ['check-ignore', ...args]);
  // 該当するパスがないと 1 を返す。
  return code === 0 || code === 1 ? fields : undefined;
}

/** パスごとに、names の順に並べた属性の値。Git で確かめられなければ undefined。 */
async function readAttributes(
  cwd: string,
  env: Environment,
  names: readonly string[],
  paths: readonly string[],
): Promise<readonly (readonly string[])[] | undefined> {
  const { code, fields } = await runGit(cwd, env, ['check-attr', '-z', ...names, '--', ...paths]);
  if (code !== 0) return undefined;
  // パス、属性名、値の3つ組が、指定した順に並ぶ。
  const values = fields.filter((_, index) => index % 3 === 2);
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

/** 改行変換から外す行のうち、足してよいもの。利用者が text や eol を決めている場所は、その指定を残すので含まない。 */
export async function applicableByteSettings(
  cwd: string,
  env: Environment,
): Promise<readonly Setting[]> {
  const found = await readAttributes(cwd, env, ['text', 'eol'], ARTIFACTS);
  const isUndecided = ([text, eol]: readonly string[]) =>
    // auto は「Git に任せる」指定。unset は、足す行と同じ指定。
    text === 'auto' || text === 'unset' || (text === 'unspecified' && eol === 'unspecified');
  const settings = BYTE_SETTINGS.map(({ setting }) => setting);
  return found ? settings.filter((_, index) => isUndecided(found[index]!)) : settings;
}

function judge(effective: boolean | undefined): GitSettingState {
  if (effective === undefined) return 'unverified';
  return effective ? 'effective' : 'overridden';
}

export async function inspectGitSettings(cwd: string, env: Environment): Promise<GitSettings> {
  const off = ['unspecified', 'unset'];
  const [ignored, tracked, excluded, collapsed, preserved] = await Promise.all([
    findIgnored(cwd, env, ['--no-index', ...LOCAL_FILES]),
    // 一度追跡されたファイルは、無視の指定があっても追跡され続ける。
    runGit(cwd, env, ['ls-files', '--', '.veridia']),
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
  const isLocalOnly =
    tracked.code === 0 && ignored
      ? ignored.length === LOCAL_FILES.length && tracked.fields.length === 0
      : undefined;
  return {
    localFilesIgnored: judge(isLocalOnly),
    artifactsIncluded: judge(excluded && excluded.length === 0),
    generatedCollapsed: judge(collapsed),
    bytesPreserved: judge(preserved),
  };
}
