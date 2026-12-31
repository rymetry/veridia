import { randomUUID } from 'node:crypto';
import { basename, dirname, join, parse, posix, relative, resolve, sep } from 'node:path';
import { nodeFileOps, type Attributes, type FileOps } from './file-ops.ts';
import { TEMPORARY_PREFIX, type ArtifactDirectory } from './layout.ts';
import { directoryOf, isManagedPath, type ManagedPath } from './managed-path.ts';
import { interrupted, OperationError } from './operation-error.ts';

/** 読んだときの内容。bytes がなければ、そのファイルはなかった。 */
export type FileSnapshot = { readonly path: ManagedPath; readonly bytes: Uint8Array | undefined };
/** 一覧を取ったときの内容。unexpected は、名前や種類が規則に合わないもの。 */
export type DirectorySnapshot = {
  readonly path: ArtifactDirectory;
  readonly files: readonly ManagedPath[];
  readonly unexpected: readonly string[];
};
/**
 * before は、読んだときの内容。今の内容が before でも bytes でもなければ、書き込みをやめる。
 * 置き換えをやり直す間に変わったときは、先に書いたものが残る。エラーの applied に、その一覧が入る。
 */
export type FileChange = { readonly before: FileSnapshot; readonly bytes: Uint8Array };
export type ChangeSet = {
  readonly writes: readonly FileChange[];
  /** 判断の根拠。変わっていたら書き込みをやめる。一緒に書くファイルを含めてもよい。 */
  readonly basis?: readonly (FileSnapshot | DirectorySnapshot)[];
};

/** 読むだけの入口。検査はこの型だけを受け取る。作業ツリーのほかに、コミットの内容も同じ形で読めるようにするため。 */
export interface ArtifactReader {
  read(path: ManagedPath): Promise<FileSnapshot>;
  list(directory: ArtifactDirectory): Promise<DirectorySnapshot>;
  /** 指定したパスと大文字・小文字だけが異なる兄弟エントリを昇順で返す。 */
  caseVariants(path: ManagedPath): Promise<readonly string[]>;
}
export interface ArtifactStore extends ArtifactReader {
  /** 置き換えたファイルを返す。すでに bytes と同じ内容だったものは、触らないので含まない。 */
  apply(changeSet: ChangeSet): Promise<readonly ManagedPath[]>;
}
export interface InitialStore extends ArtifactStore {
  hasDirectory(path: string): Promise<boolean>;
  /** ワークスペースからのパスが、ワークスペース自身を指すか。どの綴りを同じ名前とみなすかは、ファイルシステムによって違う。 */
  isWorkspace(path: string): Promise<boolean>;
  /** ワークスペースから上へ順に探して、最初に見つかった name の絶対パス。種類は問わない。 */
  findUpward(name: string): Promise<string | undefined>;
  apply(
    changeSet: ChangeSet,
    directories?: readonly ArtifactDirectory[],
  ): Promise<readonly ManagedPath[]>;
}

/** 明示された入力ファイルは管理対象の成果物に限らない。 */
export async function readInputFile(cwd: string, path: string): Promise<Uint8Array> {
  try {
    const bytes = await nodeFileOps.read(resolve(cwd, path));
    if (bytes !== undefined) return bytes;
  } catch (cause) {
    throw new OperationError('READ_FAILED', '入力ファイルを読み取れませんでした。', {}, { cause });
  }
  throw new OperationError('READ_FAILED', '入力ファイルが見つかりません。');
}

export async function openArtifactReader(cwd: string): Promise<ArtifactReader> {
  const { read, list, caseVariants } = await openArtifactStore(cwd, []);
  return { read, list, caseVariants };
}

export type IndexReader = ArtifactReader &
  Pick<InitialStore, 'hasDirectory' | 'findUpward' | 'isWorkspace'>;

export async function openIndexReader(cwd: string): Promise<IndexReader> {
  const { read, list, caseVariants, hasDirectory, findUpward, isWorkspace } =
    await storeForDirectories(cwd, []);
  return { read, list, caseVariants, hasDirectory, findUpward, isWorkspace };
}

/** 書けるのは directories の直下のファイルだけ。開いてよいのは、コマンドを起動する側だけ（Lint で検査する）。 */
export function openArtifactStore(
  cwd: string,
  directories: readonly ArtifactDirectory[],
): Promise<ArtifactStore> {
  return storeForDirectories(cwd, directories);
}

function storeForDirectories(
  cwd: string,
  directories: readonly ArtifactDirectory[],
): Promise<InitialStore> {
  // 写しを取る。開いた後で呼び出し側が一覧を変えても、書ける場所は変わらない。
  const writable = new Set(directories);
  return createArtifactStore(cwd, nodeFileOps, (path) => {
    const directory = directoryOf(path);
    return directory !== undefined && writable.has(directory);
  });
}

/** 初期化だけが使う。core の外には公開しない。 */
export function openInitialStore(cwd: string): Promise<InitialStore> {
  return createArtifactStore(cwd, nodeFileOps, (path) => directoryOf(path) === undefined);
}

type Staged = {
  readonly change: FileChange;
  readonly target: string;
  readonly temporary: string;
  /** 置き換える前のファイルの属性。ファイルがなければ undefined。 */
  readonly attributes: Attributes | undefined;
};

/** 置き換えに失敗したとき、次に試すまでの時間（ミリ秒）。 */
const RETRY_DELAYS = [10, 20, 40, 80, 160, 320];

function isSame(one: Uint8Array | undefined, other: Uint8Array | undefined): boolean {
  if (one === undefined || other === undefined) return one === other;
  return Buffer.from(one).equals(other);
}

function copyFile({ path, bytes }: FileSnapshot): FileSnapshot {
  return { path, bytes: bytes && Buffer.from(bytes) };
}

function copyListing({ path, files, unexpected }: DirectorySnapshot): DirectorySnapshot {
  return { path, files: [...files], unexpected: [...unexpected] };
}

/** 書き終える前に呼び出し側が変えても、確かめたとおりのものを書くための写し。 */
function copyChanges({ writes, basis = [] }: ChangeSet): Required<ChangeSet> {
  return {
    writes: writes.map(({ before, bytes }) => ({
      before: copyFile(before),
      bytes: Buffer.from(bytes),
    })),
    basis: basis.map((each) => ('files' in each ? copyListing(each) : copyFile(each))),
  };
}

/** written のファイルは比べない。 */
function isSameListing(
  one: DirectorySnapshot,
  other: DirectorySnapshot,
  written: readonly ManagedPath[],
): boolean {
  const [ours, theirs] = [one, other].map(({ files, unexpected }) =>
    JSON.stringify([files.filter((path) => !written.includes(path)), unexpected]),
  );
  return ours === theirs;
}

export async function createArtifactStore(
  cwd: string,
  ops: FileOps,
  isWritable: (path: ManagedPath) => boolean,
): Promise<InitialStore> {
  const root = await ops.resolve(cwd);

  /**
   * 大文字と小文字を区別しない場所では、名前の書き方が違っても見つかる。
   * そのまま書くと、区別する場所の clone では、標準の場所にないことになる。
   */
  async function assertSpelling(path: string): Promise<void> {
    const name = basename(path);
    const actual = await ops.actualName(join(root, path));
    // 確かめている間に消えたり、リンクに変わったりしたものは、ここでは扱わない。
    if (actual === name || actual?.toLowerCase() !== name.toLowerCase()) return;
    const actualPath = posix.join(dirname(path), actual);
    throw new OperationError(
      'WORKSPACE_CONFLICT',
      `${actualPath} と ${path} は、大文字と小文字だけが違います。${path} に名前を変えてください。`,
      { path: actualPath },
    );
  }

  /** あるかどうかを返す。途中のディレクトリも含めて、種類が違えば拒否する。リンクをたどって、ワークスペースの外を読み書きしないため。 */
  async function exists(path: string, wanted: 'file' | 'directory'): Promise<boolean> {
    const segments = path.split('/');
    for (const index of segments.keys()) {
      const current = segments.slice(0, index + 1).join('/');
      const kind = await ops.kind(join(root, current));
      if (kind === 'absent') return false;
      const expected = current === path ? wanted : 'directory';
      if (kind !== expected) {
        const parent = posix.dirname(current);
        const targetName = posix.basename(current);
        const entries = await ops.names(join(root, parent));
        if (!entries.includes(targetName)) {
          const variant = entries.find((entry) => entry.toLowerCase() === targetName.toLowerCase());
          if (variant !== undefined) {
            const actualPath = posix.join(parent, variant);
            throw new OperationError(
              'WORKSPACE_CONFLICT',
              `${actualPath} と ${current} は、大文字と小文字だけが違います。${current} に名前を変えてください。`,
              { path: actualPath },
            );
          }
        }
        const name = expected === 'file' ? 'ファイル' : 'ディレクトリ';
        throw new OperationError(
          'WORKSPACE_CONFLICT',
          `${current} が通常の${name}ではありません。`,
          { path: current },
        );
      }
      await assertSpelling(current);
    }
    return true;
  }

  async function read(path: ManagedPath): Promise<FileSnapshot> {
    await exists(path, 'file');
    return { path, bytes: await ops.read(join(root, path)) };
  }

  async function caseVariants(path: ManagedPath): Promise<readonly string[]> {
    const parent = posix.dirname(path);
    const name = posix.basename(path);
    if (!(await exists(parent, 'directory'))) return [];
    const names = await ops.names(join(root, parent));
    return names
      .filter((entry) => entry !== name && entry.toLowerCase() === name.toLowerCase())
      .sort()
      .map((entry) => `${parent}/${entry}`);
  }

  async function list(directory: ArtifactDirectory): Promise<DirectorySnapshot> {
    const files: ManagedPath[] = [];
    const unexpected: string[] = [];
    await exists(directory, 'directory');
    const names = await ops.names(join(root, directory));
    for (const name of names.filter((text) => !text.startsWith('.')).sort()) {
      const path = `${directory}/${name}`;
      // UTF-8 でない名前は、そのままでは見つからない。消えたものと取り違えないよう、先に名前を確かめる。
      if (!isManagedPath(path)) {
        unexpected.push(path);
        continue;
      }
      const kind = await ops.kind(join(root, path));
      if (kind === 'file') files.push(path);
      // 名前を読んだ後に消えたものは、どちらにも入れない。
      else if (kind !== 'absent') unexpected.push(path);
    }
    return { path: directory, files, unexpected };
  }

  function conflict(path: string): OperationError {
    return new OperationError('WORKSPACE_CONFLICT', `${path} が処理中に変更されました。`, { path });
  }

  /** written は、この適用ですでに書いたファイル。 */
  async function assertBasis(
    basis: NonNullable<ChangeSet['basis']>,
    written: readonly ManagedPath[],
  ): Promise<void> {
    for (const snapshot of basis) {
      const unchanged =
        'files' in snapshot
          ? isSameListing(await list(snapshot.path), snapshot, written)
          : written.includes(snapshot.path) ||
            isSame((await read(snapshot.path)).bytes, snapshot.bytes);
      if (!unchanged) throw conflict(snapshot.path);
    }
  }

  /** 置き換えが要るか。すでに目的の内容なら、誰が書いたものでも触らない。権限も含めて残す。 */
  async function needsWrite({ before, bytes }: FileChange): Promise<boolean> {
    const current = (await read(before.path)).bytes;
    if (isSame(current, bytes)) return false;
    if (isSame(current, before.bytes)) return true;
    throw conflict(before.path);
  }

  /** 用意したものとの置き換えが要るか。用意した後に変えられた権限は、置き換えると元に戻ってしまうので、書かずに止める。 */
  async function needsReplacement({ change, target, attributes }: Staged): Promise<boolean> {
    if (!(await needsWrite(change))) return false;
    const current = await ops.attributes(target);
    if (JSON.stringify(current) === JSON.stringify(attributes)) return true;
    // 比べている間に、ほかの処理が目的の内容を書き終えたのなら、変更ではない。
    if (await needsWrite(change)) throw conflict(change.before.path);
    return false;
  }

  /**
   * 置き換えたら true。すでに目的の内容なら false。
   * Windows では、ほかのプロセスが読んでいるだけでも失敗するので、少し待ってやり直す。待つ間に何かが変わっていたら書かないよう、毎回すべてを確かめ直す。
   */
  async function replace(
    staged: Staged,
    assertUnchanged: () => Promise<void>,
    [delay, ...later]: readonly number[] = RETRY_DELAYS,
  ): Promise<boolean> {
    if (!(await needsReplacement(staged))) return false;
    try {
      await ops.rename(staged.temporary, staged.target);
      return true;
    } catch (error) {
      if (delay === undefined) throw error;
      await ops.wait(delay);
      await assertUnchanged();
      return replace(staged, assertUnchanged, later);
    }
  }

  /** 足りないディレクトリを親から順に作り、作ったものを created に足す。 */
  async function makeDirectories(path: string, created: string[]): Promise<void> {
    const segments = path.split('/');
    for (const index of segments.keys()) {
      const current = segments.slice(0, index + 1).join('/');
      if (await exists(current, 'directory')) continue;
      if (await ops.makeDirectory(join(root, current))) created.push(current);
      else await exists(current, 'directory');
    }
  }

  return {
    read,
    list,
    caseVariants,
    hasDirectory: (path) => exists(path, 'directory'),
    isWorkspace: (path) => ops.leadsTo(root, join(root, path)),
    async findUpward(name) {
      const { root: top } = parse(root);
      const steps = [top, ...relative(top, root).split(sep)];
      const paths = steps.map((_, depth) => join(...steps.slice(0, depth + 1), name));
      const kinds = await Promise.all(paths.map((path) => ops.kind(path)));
      return paths.findLast((_, depth) => kinds[depth] !== 'absent');
    },
    async apply(changeSet, initial = []) {
      const { writes, basis } = copyChanges(changeSet);
      const directories = [...initial];
      for (const { before } of writes) {
        if (!isWritable(before.path)) {
          throw new Error(`${before.path} は、このコマンドが書いてよい場所ではありません。`);
        }
      }
      // Windows と macOS は大文字と小文字を区別しない。
      // mutator-disable-next-line MethodExpression: 大文字にそろえても、重複の判定は同じになる。
      if (new Set(writes.map(({ before }) => before.path.toLowerCase())).size !== writes.length) {
        throw new Error('同じファイルへの書き込みが重複しています。');
      }

      await assertBasis(basis, []);
      const staged: Staged[] = [];
      for (const change of writes) {
        if (!(await needsWrite(change))) continue;
        const target = join(root, change.before.path);
        const temporary = join(dirname(target), `${TEMPORARY_PREFIX}${randomUUID()}`);
        staged.push({ change, target, temporary, attributes: await ops.attributes(target) });
      }

      const applied: ManagedPath[] = [];
      const pending = new Map(staged.map((entry) => [entry.change, entry]));
      const assertUnchanged = async () => {
        await assertBasis(basis, applied);
        for (const change of writes) {
          const { path } = change.before;
          const entry = pending.get(change);
          if (entry) await needsReplacement(entry);
          // 書き終えたものと、書く必要がなかったものは、目的の内容のままのはず。
          else if (!isSame((await read(path)).bytes, change.bytes)) throw conflict(path);
        }
      };
      const temporaries: string[] = [];
      const created: string[] = [];
      try {
        const parents = staged.map(({ change }) =>
          change.before.path.split('/').slice(0, -1).join('/'),
        );
        for (const directory of [...directories, ...parents.filter(Boolean)]) {
          await makeDirectories(directory, created);
        }
        for (const { change, temporary, attributes } of staged) {
          temporaries.push(temporary);
          await ops.writeNew(temporary, change.bytes, attributes);
        }
        await assertUnchanged();
        for (const entry of staged) {
          if (await replace(entry, assertUnchanged)) applied.push(entry.change.before.path);
          else await ops.remove(entry.temporary);
          pending.delete(entry.change);
        }
        return applied;
      } catch (cause) {
        // 後始末の失敗で、元のエラーを隠さない。残りの後始末も止めない。
        const leftovers: string[] = [];
        for (const temporary of temporaries) {
          await ops.remove(temporary).catch(() => leftovers.push(temporary));
        }
        // 自分が作った空のディレクトリだけを、深いほうから消す。
        for (const path of created.reverse().map((directory) => join(root, directory))) {
          await ops.removeEmptyDirectory(path).catch(() => leftovers.push(path));
        }
        throw interrupted(cause, applied, leftovers);
      }
    },
  };
}
