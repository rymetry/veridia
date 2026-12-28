import {
  ARTIFACTS,
  checkIgnore,
  GENERATED,
  listRecorded,
  LOCAL_FILES,
  readAttributes,
  runGit,
  type Environment,
  type Place,
  type RecordedFile,
} from './git-settings.ts';
import {
  ARTIFACT_ATTRIBUTES_FILE,
  ATTRIBUTE_SETTINGS,
  ATTRIBUTES_FILE,
  BYTE_SETTINGS,
  IGNORE_FILE,
  IGNORE_SETTINGS,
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
  /** 足してよい設定。確かめられなければ undefined。 */
  readonly ignore: readonly Setting[] | undefined;
  readonly attributes: AttributeSettings | undefined;
};
export type AttributeSettings = {
  /** 生成物の折りたたみ。 */
  readonly collapse: readonly Setting[];
  /** 成果物の中身を変えない指定。 */
  readonly bytes: readonly Setting[];
};

const FILES = [IGNORE_FILE, ATTRIBUTES_FILE, ARTIFACT_ATTRIBUTES_FILE, PROJECT_FILE];

/** 作業ツリーの中でなければ undefined。 */
async function readPlace(cwd: string, env: Environment): Promise<Place | undefined> {
  const question = ['rev-parse', '--is-inside-work-tree', '--show-prefix'];
  const location = await runGit(cwd, { ...env, LC_ALL: 'C' }, question);
  // リポジトリがないときのほか、所有者が違うときや、設定が壊れているときも、128 を返す。
  if (location?.code === 128 && !location.reason.includes('not a git repository (')) {
    throw unreadable();
  }
  if (location?.code !== 0) return undefined;
  const prefix = /true\n([^]*)\n$/.exec(location.output)?.[1];
  if (prefix === undefined) return undefined;
  const ignoreCase = await runGit(cwd, env, ['config', '--type=bool', 'core.ignorecase']);
  // 設定がないと 1 を返す。
  if (ignoreCase?.code !== 0 && ignoreCase?.code !== 1) throw unreadable();
  return { prefix, ignoresCase: ignoreCase.output.startsWith('true') };
}

/** 何が記録されているか分からないまま書くと、記録された内容を失うことがある。 */
function unreadable(): OperationError {
  return new OperationError(
    'WORKSPACE_CONFLICT',
    'Git に何が記録されているかを読めません。git status が動くようにしてから、もう一度実行してください。',
  );
}

/** ワークスペースより上の .gitignore が無視しないと決めているものには、足さない。Git で確かめられなければ undefined。 */
async function chooseIgnoreSettings(
  cwd: string,
  env: Environment,
  prefix: string,
): Promise<readonly Setting[] | undefined> {
  const directories = prefix.split('/').slice(0, -1);
  const above = directories.map((_, depth) => {
    const source = [...directories.slice(0, depth), IGNORE_FILE].join('/');
    const quoted = JSON.stringify(source);
    // Git は、引用符や改行を含む名前だけを、引用符で囲んで答える。
    return quoted === `"${source}"` ? source : quoted;
  });
  // 自分や下のディレクトリの指定は、先頭に足す行に勝つので数えない。
  const keeps = (answer: string) =>
    above.some(
      (source) =>
        answer.startsWith(`${source}:`) &&
        answer
          .slice(source.length + 1)
          .split(':')[1]
          ?.startsWith('!'),
    );
  // 索引を見ないように頼まないと、追跡されているパスには答えない。頼むと、手元に展開していない .gitignore を読まないので、後にする。
  const questions = prefix === '' ? [] : [[], ['--no-index']];
  const answers = await Promise.all(
    // パスごとに1行で「ファイル:行番号:指定」と答える。どの指定にも一致しなければ、3つとも空になる。
    questions.map((options) => checkIgnore(cwd, env, ['-v', '-n', ...options, ...LOCAL_FILES])),
  );
  if (answers.some((lines) => lines?.length !== LOCAL_FILES.length)) return undefined;
  const kept = LOCAL_FILES.filter((_, index) => {
    const matched = answers
      .map((lines) => lines?.[index])
      .find((answer) => answer?.startsWith('::') === false);
    return matched !== undefined && keeps(matched);
  });
  return IGNORE_SETTINGS.filter(
    ({ examples }) => !examples.some((path) => kept.includes(path)),
  ).map(({ setting }) => setting);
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
  cwd: string,
  env: Environment,
  prefix: string,
): Promise<AttributeSettings | undefined> {
  // 足した行は全員で共有するので、実行した人だけの設定では変えない。
  // .git/info/attributes だけは、読ませない方法が Git にない。そこに指定があれば、足さずに警告することになる。
  const shared = ['-c', 'core.attributesFile='];
  const names = ['text', 'eol', 'crlf', 'linguist-generated'];
  const attributes = await readAttributes(cwd, env, names, ARTIFACTS, shared);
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

/** リポジトリの外などで、Git に問い合わせられなければ undefined。 */
export async function readGitState(cwd: string, env: Environment): Promise<GitState | undefined> {
  const place = await readPlace(cwd, env);
  if (!place) return undefined;
  const [recorded, ignore, attributes] = await Promise.all([
    listRecorded(cwd, env, place, [IGNORE_FILE, ATTRIBUTES_FILE, 'qa']),
    chooseIgnoreSettings(cwd, env, place.prefix),
    chooseAttributeSettings(cwd, env, place.prefix),
  ]);
  if (!recorded) throw unreadable();
  return { place, recorded, ignore, attributes };
}

// 上のディレクトリも、今と違う綴りで記録されていることがある。伝えるパスは、記録された名前のまま、最上位から書く。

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
        `Git が ${to} を ${from} という名前で記録しています。リポジトリの最上位で、git mv で ${from} を別の名前に変え、もう一度 git mv で ${to} に変えてください。手元にないときは、先に git restore か git sparse-checkout add で戻してください。`,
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
    ? '手元に展開しない指定になっています。リポジトリの最上位で、git sparse-checkout add で展開するか、git update-index --no-skip-worktree で指定を外してから git restore で戻し、'
    : '手元にありません。リポジトリの最上位で、git restore で戻すか、要らなければ git rm で記録を消してから、';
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
