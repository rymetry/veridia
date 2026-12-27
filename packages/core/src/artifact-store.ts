import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { nodeFileOps, type FileOps } from './file-ops.ts';
import { TEMPORARY_PREFIX, type ArtifactDirectory } from './layout.ts';
import { directoryOf, isManagedPath, type ManagedPath } from './managed-path.ts';
import { OperationError } from './operation-error.ts';

/** 読んだときの内容。bytes がなければ、そのファイルはなかった。 */
export type FileSnapshot = { readonly path: ManagedPath; readonly bytes: Uint8Array | undefined };
/** 一覧を取ったときの内容。unexpected は、名前や種類が規則に合わないもの。 */
export type DirectorySnapshot = {
  readonly path: ArtifactDirectory;
  readonly files: readonly ManagedPath[];
  readonly unexpected: readonly string[];
};
/** before は、読んだときの内容。今の内容が before でも bytes でもなければ、何も書かない。 */
export type FileChange = { readonly before: FileSnapshot; readonly bytes: Uint8Array };
export type ChangeSet = {
  readonly writes: readonly FileChange[];
  /** 書かないが、変わっていたら書き込みをやめたいもの。 */
  readonly basis?: readonly (FileSnapshot | DirectorySnapshot)[];
};

/** 読むだけの入口。検査はこの型だけを受け取る。作業ツリーのほかに、コミットの内容も同じ形で読めるようにするため。 */
export interface ArtifactReader {
  read(path: ManagedPath): Promise<FileSnapshot>;
  list(directory: ArtifactDirectory): Promise<DirectorySnapshot>;
}
export interface ArtifactStore extends ArtifactReader {
  /** 置き換えたファイルを返す。すでに bytes と同じ内容だったものは、触らないので含まない。 */
  apply(changeSet: ChangeSet): Promise<readonly ManagedPath[]>;
}
export interface InitialStore extends ArtifactStore {
  apply(
    changeSet: ChangeSet,
    directories?: readonly ArtifactDirectory[],
  ): Promise<readonly ManagedPath[]>;
}

export async function openArtifactReader(cwd: string): Promise<ArtifactReader> {
  const { read, list } = await openArtifactStore(cwd, []);
  return { read, list };
}

/** 書けるのは directories の直下のファイルだけ。開いてよいのは、コマンドを起動する側だけ（Lint で検査する）。 */
export function openArtifactStore(
  cwd: string,
  directories: readonly ArtifactDirectory[],
): Promise<ArtifactStore> {
  return createArtifactStore(cwd, nodeFileOps, (path) =>
    directories.some((directory) => directory === directoryOf(path)),
  );
}

/** 初期化だけが使う。core の外には公開しない。 */
export function openInitialStore(cwd: string): Promise<InitialStore> {
  return createArtifactStore(cwd, nodeFileOps, (path) => directoryOf(path) === undefined);
}

type Staged = {
  readonly change: FileChange;
  readonly target: string;
  readonly temporary: string;
};

/** 置き換えに失敗したとき、次に試すまでの時間（ミリ秒）。 */
const RETRY_DELAYS = [10, 20, 40, 80, 160, 320];

function isSame(one: Uint8Array | undefined, other: Uint8Array | undefined): boolean {
  if (one === undefined || other === undefined) return one === other;
  return Buffer.from(one).equals(other);
}

function isSameListing(one: DirectorySnapshot, other: DirectorySnapshot): boolean {
  return (
    JSON.stringify([one.files, one.unexpected]) === JSON.stringify([other.files, other.unexpected])
  );
}

export async function createArtifactStore(
  cwd: string,
  ops: FileOps,
  isWritable: (path: ManagedPath) => boolean,
): Promise<InitialStore> {
  const root = await ops.resolve(cwd);

  /** 途中のディレクトリも含めて種類を確かめる。リンクをたどって、ワークスペースの外を読み書きしないため。 */
  async function exists(path: string, wanted: 'file' | 'directory'): Promise<boolean> {
    const segments = path.split('/');
    for (const index of segments.keys()) {
      const current = segments.slice(0, index + 1).join('/');
      const kind = await ops.kind(join(root, current));
      if (kind === 'absent') return false;
      const expected = current === path ? wanted : 'directory';
      if (kind !== expected) {
        const name = expected === 'file' ? 'ファイル' : 'ディレクトリ';
        throw new OperationError(
          'WORKSPACE_CONFLICT',
          `${current} が通常の${name}ではありません。`,
          {
            path: current,
          },
        );
      }
    }
    return true;
  }

  async function read(path: ManagedPath): Promise<FileSnapshot> {
    return {
      path,
      bytes: (await exists(path, 'file')) ? await ops.read(join(root, path)) : undefined,
    };
  }

  async function list(directory: ArtifactDirectory): Promise<DirectorySnapshot> {
    const files: ManagedPath[] = [];
    const unexpected: string[] = [];
    const names = (await exists(directory, 'directory'))
      ? await ops.names(join(root, directory))
      : [];
    for (const name of names.filter((text) => !text.startsWith('.')).sort()) {
      const path = `${directory}/${name}`;
      if (isManagedPath(path) && (await ops.kind(join(root, path))) === 'file') files.push(path);
      else unexpected.push(path);
    }
    return { path: directory, files, unexpected };
  }

  function conflict(path: string): OperationError {
    return new OperationError('WORKSPACE_CONFLICT', `${path} が処理中に変更されました。`, { path });
  }

  async function assertBasis(basis: NonNullable<ChangeSet['basis']>): Promise<void> {
    for (const snapshot of basis) {
      const unchanged =
        'files' in snapshot
          ? isSameListing(await list(snapshot.path), snapshot)
          : isSame((await read(snapshot.path)).bytes, snapshot.bytes);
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

  /**
   * 置き換えたら true。すでに目的の内容なら false。
   * Windows では、ほかのプロセスが読んでいるだけでも失敗するので、少し待ってやり直す。待つ間の編集を消さないよう、毎回確かめ直す。
   */
  async function replace(
    staged: Staged,
    [delay, ...later]: readonly number[] = RETRY_DELAYS,
  ): Promise<boolean> {
    if (!(await needsWrite(staged.change))) return false;
    try {
      await ops.rename(staged.temporary, staged.target);
      return true;
    } catch (error) {
      if (delay === undefined) throw error;
      await ops.wait(delay);
      return replace(staged, later);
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
    async apply({ writes, basis = [] }, directories = []) {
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

      // mutator-disable-next-line MissingAwait: 待たない誤りは、未処理の例外としてしか現れない。
      await assertBasis(basis);
      const staged: Staged[] = [];
      for (const change of writes) {
        const target = join(root, change.before.path);
        const temporary = join(dirname(target), `${TEMPORARY_PREFIX}${randomUUID()}`);
        if (await needsWrite(change)) staged.push({ change, target, temporary });
      }

      const applied: ManagedPath[] = [];
      const temporaries: string[] = [];
      const created: string[] = [];
      try {
        const parents = staged.map(({ change }) =>
          change.before.path.split('/').slice(0, -1).join('/'),
        );
        for (const directory of [...directories, ...parents.filter(Boolean)]) {
          await makeDirectories(directory, created);
        }
        for (const { change, target, temporary } of staged) {
          const attributes = await ops.attributes(target);
          temporaries.push(temporary);
          await ops.writeNew(temporary, change.bytes, attributes);
        }
        await assertBasis(basis);
        for (const change of writes) await needsWrite(change);
        for (const entry of staged) {
          if (await replace(entry)) applied.push(entry.change.before.path);
          else await ops.remove(entry.temporary);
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
        const known = cause instanceof OperationError ? cause : undefined;
        throw new OperationError(
          known?.code ?? 'WRITE_FAILED',
          known?.message ?? '変更を書き込めませんでした。',
          { ...known?.details, applied, leftovers },
          { cause },
        );
      }
    },
  };
}
