import {execFile} from 'node:child_process';
import {ARTIFACT_DIRECTORIES, ARTIFACT_EXAMPLES, BYTE_SETTINGS, GIT_FILES, TEMPORARY_PREFIX, type Setting} from './layout.ts';
type Environment = Readonly<Record<string, string | undefined>>;
/** effective: 調べた例のすべてで効いている。overridden: 利用者の指定が打ち消している。unverified: Git で確かめられない。 */
export type GitSettingState = 'effective' | 'overridden' | 'unverified';
export type GitSettings = {
  readonly localFilesIgnored: GitSettingState; readonly artifactsIncluded: GitSettingState;
  readonly generatedCollapsed: GitSettingState; readonly bytesPreserved: GitSettingState;
};
// 実際に作られるファイルの例。拡張子ごとの利用者の指定が打ち消していないかを見る。
const LOCAL = ['.veridia/index.sqlite', '.veridia/index.sqlite-wal', '.veridia/index.sqlite-shm', ...['', 'qa/', ...ARTIFACT_DIRECTORIES.map((directory) => `${directory}/`)].map((directory) => `${directory}${TEMPORARY_PREFIX}example`)];
const ARTIFACTS = BYTE_SETTINGS.map(({example}) => example);
const GENERATED = ARTIFACT_DIRECTORIES.filter((directory) => directory.startsWith('qa/generated/')).map((directory) => `${directory}/${ARTIFACT_EXAMPLES[directory]}`);

function git(cwd: string, env: Environment, ...args: string[]): Promise<{code: number | string | null | undefined; fields: string[]}> {
  // Hook から呼ばれると、別のリポジトリを指す変数が残っていることがある。
  const clean = Object.fromEntries(Object.entries(env).filter(([name]) => !name.toUpperCase().startsWith('GIT_')));
  return new Promise((resolve) => {
    execFile('git', args, {cwd, env: clean}, (error, out) => resolve({code: error ? error.code : 0, fields: out.split(/[\0\n]/).slice(0, -1)}));
  });
}
/** パスごとの属性の値。Git で確かめられなければ undefined。 */
async function readAttributes(cwd: string, env: Environment, names: readonly string[], paths: readonly string[]): Promise<Record<string, string>[] | undefined> {
  const {code, fields} = await git(cwd, env, 'check-attr', '-z', ...names, '--', ...paths);
  if (code !== 0) return undefined;
  // パス、属性名、値の3つ組が、パスごとに属性の数だけ並ぶ。
  return paths.map((_, index) => Object.fromEntries(names.map((name, offset) => [name, fields[(index * names.length + offset) * 3 + 2] ?? ''])));
}
/** 改行変換から外す行のうち、足すもの。利用者が text や eol を決めている場所は、その指定を残すので含まない。 */
export async function missingByteSettings(cwd: string, env: Environment): Promise<readonly Setting[]> {
  const attributes = await readAttributes(cwd, env, ['text', 'eol'], ARTIFACTS);
  const undecided = (index: number) => {
    const found = attributes?.[index];
    return found === undefined || found['text'] === 'auto' || (found['text'] === 'unspecified' && found['eol'] === 'unspecified');
  };
  return BYTE_SETTINGS.filter((_, index) => undecided(index)).map(({setting}) => setting);
}
export async function inspectGitSettings(cwd: string, env: Environment): Promise<GitSettings> {
  const attribute = async (paths: readonly string[], wanted: Readonly<Record<string, readonly string[]>>): Promise<GitSettingState> => {
    const attributes = await readAttributes(cwd, env, Object.keys(wanted), paths);
    if (attributes === undefined) return 'unverified';
    return attributes.every((found) => Object.entries(wanted).every(([name, values]) => values.includes(found[name] ?? ''))) ? 'effective' : 'overridden';
  };
  const ignored = await git(cwd, env, 'check-ignore', '--no-index', ...LOCAL);
  // 一度追跡されたファイルは、無視の指定があっても追跡され続ける。
  const tracked = await git(cwd, env, 'ls-files', '-z', '--', '.veridia');
  const excluded = await git(cwd, env, 'check-ignore', ...GIT_FILES, ...ARTIFACTS);
  // check-ignore は、該当がないと1を返す。
  const answered = ({code}: {code: unknown}) => code === 0 || code === 1;
  const off = ['unspecified', 'unset'];
  return {
    localFilesIgnored: !answered(ignored) || tracked.code !== 0 ? 'unverified' : ignored.fields.length === LOCAL.length && tracked.fields.length === 0 ? 'effective' : 'overridden',
    artifactsIncluded: !answered(excluded) ? 'unverified' : excluded.fields.length === 0 ? 'effective' : 'overridden',
    generatedCollapsed: await attribute(GENERATED, {'linguist-generated': ['true', 'set']}),
    // text のほかにも、チェックアウトのときに中身を変える属性がある。
    bytesPreserved: await attribute(ARTIFACTS, {text: ['unset'], ident: off, filter: off, 'working-tree-encoding': off}),
  };
}
