import type { IndexReader } from './artifact-store.ts';
import {
  ARTIFACTS,
  createGitRunner,
  GENERATED,
  listIgnored,
  listRecorded,
  readAttributes,
  readGitText,
  type Environment,
  type GitRunner,
  type Place,
  type RecordedFile,
} from './git-settings.ts';
import {
  ARTIFACT_ATTRIBUTES_FILE,
  ATTRIBUTE_SETTINGS,
  ATTRIBUTES_FILE,
  BYTE_SETTINGS,
  IGNORE_FILE,
  PROJECT_FILE,
  STANDARD_DIRECTORIES,
  type Setting,
} from './layout.ts';
import { OperationError } from './operation-error.ts';

/** 書く前に Git から読むこと。どこで止まり、何を足すかは、これと作業ツリーの内容だけで決める。 */
export type GitState = {
  readonly place: Place;
  /** Git に記録されているもののうち、標準の名前と、その下にあるもの。 */
  readonly recorded: readonly RecordedFile[];
  /** 足してよい設定。利用者が決めているかを確かめられなければ undefined。 */
  readonly attributes: AttributeSettings | undefined;
};
export type AttributeSettings = {
  /** 生成物の折りたたみ。 */
  readonly collapse: readonly Setting[];
  /** 成果物の中身を変えない指定。 */
  readonly bytes: readonly Setting[];
};

const FILES = [IGNORE_FILE, ATTRIBUTES_FILE, ARTIFACT_ATTRIBUTES_FILE, PROJECT_FILE];

/** 作業ツリーの中だという答えが得られなければ undefined。 */
async function readPlace(
  git: GitRunner,
  isWorkspace: Place['isWorkspace'],
  optional = false,
): Promise<Place | undefined> {
  const location = await readGitText(git, ['rev-parse', '--is-inside-work-tree', '--show-prefix']);
  if (location?.code !== 0) return undefined;
  const prefix = /true\n([^]*)\n/.exec(location.output)?.[1];
  if (prefix === undefined) return undefined;
  const ignoreCase = await readGitText(git, ['config', '--type=bool', 'core.ignorecase']);
  // 設定がないと 1 を返す。
  if (ignoreCase?.code !== 0 && ignoreCase?.code !== 1) {
    if (optional) return undefined;
    throw unreadable();
  }
  const top = '../'.repeat(prefix.split('/').length - 1);
  return {
    prefix,
    ignoresCase: ignoreCase.output.startsWith('true'),
    isWorkspace: (path) => isWorkspace(top + path),
  };
}

export async function canUseIndex(
  cwd: string,
  env: Environment,
  reader: Pick<IndexReader, 'findUpward' | 'isWorkspace'>,
  paths: readonly string[],
): Promise<boolean> {
  // 待っている間に env が書き換えられても、呼び出したときの内容で動かす。
  const git = createGitRunner(cwd, env);
  if (!(await reader.findUpward('.git'))) return true;
  const place = await readPlace(git, reader.isWorkspace, true);
  if (!place) return false;
  // core.ignorecase が false でも、記録名と実名が同じファイルを指す場合がある。
  const recorded = await listRecorded(git, { ...place, ignoresCase: true }, ['.veridia']);
  if (!recorded) return false;
  if (recorded.length > 0) {
    throw new OperationError('WORKSPACE_CONFLICT', '.veridia 内に Git が追跡するファイルがあります。', {
      path: recorded[0]!.path,
    });
  }
  const ignored = await listIgnored(git, paths);
  return ignored !== undefined && paths.every((path) => ignored.includes(path));
}

/** 何が記録されているか分からないまま書くと、記録された内容を失うことがある。 */
function unreadable(): OperationError {
  return new OperationError(
    'WORKSPACE_CONFLICT',
    'Git に何が記録されているかを読めません。git status が動くようにしてから、もう一度実行してください。',
  );
}

/** 改行を Git に任せているか。text=auto は、eol が一緒に書かれていても任せる指定とみなす。中身が変わると、承認が失効する。 */
function leavesLineEndings([text, eol, crlf]: readonly string[]): boolean {
  // crlf は text の古い名前で、text がないときだけ効く。
  const conversion = text === 'unspecified' ? crlf : text;
  // unset は、足す行と同じ指定。
  return (
    conversion === 'auto' ||
    conversion === 'unset' ||
    (conversion === 'unspecified' && eol === 'unspecified')
  );
}

/** 利用者が反対の指定をしている場所には、足さない。Git で確かめられなければ undefined。 */
async function chooseAttributeSettings(
  git: GitRunner,
  prefix: string,
): Promise<AttributeSettings | undefined> {
  // 足した行は全員で共有するので、実行した人だけの設定では変えない。
  // .git/info/attributes だけは、読ませない方法が Git にない。そこに指定があれば、足さずに警告することになる。
  const shared = ['-c', 'core.attributesFile='];
  const names = ['text', 'eol', 'crlf', 'linguist-generated'];
  const attributes = await readAttributes(git, names, ARTIFACTS, shared);
  if (!attributes) return undefined;
  // 属性の答えからは、どのファイルの指定かが分からない。最上位なら、足す行と同じファイルか、それに勝つファイルにしかない。
  const isCollapsible =
    prefix === '' ||
    GENERATED.every((path) => {
      const [, , , generated] = attributes[ARTIFACTS.indexOf(path)]!;
      return ['unspecified', 'set', 'true'].includes(generated!);
    });
  return {
    collapse: isCollapsible ? ATTRIBUTE_SETTINGS : [],
    bytes: BYTE_SETTINGS.filter((_, index) => leavesLineEndings(attributes[index]!)).map(
      ({ setting }) => setting,
    ),
  };
}

/** 作業ツリーの中だという答えが得られなければ undefined。リポジトリの外のほか、Git を起動できないときや、所有者の違い、壊れた設定でもそうなる。 */
export async function readGitState(
  git: GitRunner,
  isWorkspace: (path: string) => Promise<boolean>,
): Promise<GitState | undefined> {
  const place = await readPlace(git, isWorkspace);
  if (!place) return undefined;
  const [recorded, attributes] = await Promise.all([
    listRecorded(git, place, [IGNORE_FILE, ATTRIBUTES_FILE, 'qa']),
    chooseAttributeSettings(git, place.prefix),
  ]);
  if (!recorded) throw unreadable();
  return { place, recorded, attributes };
}

// 上のディレクトリも、今と違う綴りで記録されていることがある。伝えるパスは、記録された名前のまま、最上位から書く。

/** 何も付けない git restore と git rm は、パスを検索の式として読む。記号のある名前だと、隣のディレクトリの未保存の編集まで消える。 */
const LITERAL_GIT = 'git --literal-pathspecs';

/**
 * 標準の名前と大文字・小文字だけが違う名前で記録されていれば、止める。
 * core.ignorecase が有効な Git は、名前を変えても前の綴りで記録し続け、新しいファイルもその下に記録する。有効なときだけ呼ぶ。
 */
export function assertStandardNames(recorded: readonly RecordedFile[]): void {
  for (const { prefix, path } of recorded) {
    for (const standard of [...STANDARD_DIRECTORIES, ...FILES]) {
      const name = path.split('/').slice(0, standard.split('/').length).join('/');
      if (name === standard || name.toLowerCase() !== standard) continue;
      const [from, to] = [prefix + name, prefix + standard];
      throw new OperationError(
        'WORKSPACE_CONFLICT',
        `Git が ${to} を ${from} という名前で記録しています。リポジトリの最上位で、git mv で ${from} を別の名前に変え、もう一度 git mv で ${to} に変えてください。手元にないときは、先に ${LITERAL_GIT} restore か git sparse-checkout add で戻してください。`,
        { path: name },
      );
    }
  }
}

/** 手元にないものが Git に記録されていれば、止める。ないものとして作ると、記録された内容を初期値に変えたり、消したりすることになる。 */
export function assertNotRecorded(
  recorded: readonly RecordedFile[],
  isMissing: (path: string) => boolean,
): void {
  const found = recorded.find(({ path }) => isMissing(path));
  if (!found) return;
  const { tag, prefix, path } = found;
  const advice = /s/i.test(tag)
    ? `手元に展開しない指定になっています。リポジトリの最上位で、git sparse-checkout add で展開するか、git update-index --no-skip-worktree で指定を外してから ${LITERAL_GIT} restore で戻し、`
    : `手元にありません。リポジトリの最上位で、${LITERAL_GIT} restore で戻すか、要らなければ ${LITERAL_GIT} rm で記録を消してから、`;
  throw new OperationError(
    'WORKSPACE_CONFLICT',
    `${prefix}${path} は Git に記録されていますが、${advice}もう一度実行してください。`,
    { path },
  );
}

/** これから変えるファイルの変更が Git から隠されていれば、止める。設定を足しても、ほかの人に届かない。 */
export function assertVisible(recorded: readonly RecordedFile[], changed: readonly string[]): void {
  const found = recorded.find(({ tag, path }) => /[a-zS]/.test(tag) && changed.includes(path));
  if (!found) return;
  const { prefix, path } = found;
  throw new OperationError(
    'WORKSPACE_CONFLICT',
    `${prefix}${path} の変更は、Git から見えない指定になっています。リポジトリの最上位で、git update-index の --no-skip-worktree か --no-assume-unchanged で指定を外してから、もう一度実行してください。`,
    { path },
  );
}
