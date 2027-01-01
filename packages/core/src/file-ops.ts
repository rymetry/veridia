import {
  constants,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  type FileHandle,
} from 'node:fs/promises';
import { basename } from 'node:path';
import { setTimeout } from 'node:timers/promises';

export type EntryKind = 'absent' | 'file' | 'directory' | 'other';
/** 置き換えるときに引き継ぐ属性。 */
export type Attributes = { readonly mode: number; readonly uid: number; readonly gid: number };

/** ファイル操作の差し替え口。障害注入のテストだけが別の実装を渡す。 */
export interface FileOps {
  resolve(path: string): Promise<string>;
  /** path が place と同じ場所を指すか。place は、resolve の答え。 */
  leadsTo(place: string, path: string): Promise<boolean>;
  kind(path: string): Promise<EntryKind>;
  /** ディスク上の名前。大文字と小文字を区別しない場所では、path の書き方と違うことがある。なければ undefined。 */
  actualName(path: string): Promise<string | undefined>;
  /** なければ undefined。 */
  attributes(path: string): Promise<Attributes | undefined>;
  /** なければ undefined。 */
  read(path: string): Promise<Uint8Array | undefined>;
  /** なければ空。 */
  names(directory: string): Promise<string[]>;
  /** 自分が作ったら true。 */
  makeDirectory(path: string): Promise<boolean>;
  /** 中身があれば残す。すでになくてもよい。 */
  removeEmptyDirectory(path: string): Promise<void>;
  /** 属性がなければ umask に任せる。 */
  writeNew(path: string, bytes: Uint8Array, attributes: Attributes | undefined): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  remove(path: string): Promise<void>;
  wait(milliseconds: number): Promise<void>;
}

/** 想定した種類のエラーなら fallback を返し、ほかは呼び出し元へ伝える。 */
async function unless<T>(
  codes: readonly string[],
  fallback: T,
  action: () => Promise<T>,
): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof Error && 'code' in error && codes.includes(String(error.code)))
      return fallback;
    throw error;
  }
}

/** 変えられたら true。権限がないときと、名前空間に対応する利用者がいないとき（EINVAL）は false。 */
function changeOwner(handle: FileHandle, uid: number, gid: number): Promise<boolean> {
  return unless(['EPERM', 'EINVAL'], false, async () => {
    await handle.chown(uid, gid);
    return true;
  });
}

/** root で動かしたときに、利用者のファイルを root のものに変えない。所有者を変えられなければ、共有できるようにグループだけでも保つ。 */
async function keepOwner(handle: FileHandle, { uid, gid }: Attributes): Promise<void> {
  const own = await handle.stat();
  if (own.uid === uid && own.gid === gid) return;
  if (!(await changeOwner(handle, uid, gid))) await changeOwner(handle, own.uid, gid);
}

/** 照合対象でないリンクが、監視対象のディレクトリを隠していないかだけを調べる。 */
export function pointsToFile(path: string) {
  return unless(['ENOENT'], false, async () => (await stat(path)).isFile());
}

/** なければ undefined。長すぎてこの環境では作れない名前は、削除と区別できるよう null。 */
export function entryIdentity(path: string) {
  return unless<string | null | undefined>(['ENAMETOOLONG'], null, () =>
    unless<string | undefined>(['ENOENT', 'ENOTDIR'], undefined, async () => {
      const { dev, ino, mode } = await lstat(path, { bigint: true });
      return [dev, ino, mode & BigInt(constants.S_IFMT)].join(':');
    }));
}

export const nodeFileOps: FileOps = {
  resolve: (path) => realpath(path),
  leadsTo: (place, path) =>
    // place は開けている。開けない path が指すのは、ほかの場所。
    unless(
      ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'],
      false,
      async () => (await realpath(path)) === place,
    ),
  kind: (path) =>
    unless<EntryKind>(['ENOENT'], 'absent', async () => {
      const stats = await lstat(path);
      if (stats.isFile()) return 'file';
      return stats.isDirectory() ? 'directory' : 'other';
    }),
  actualName: (path) =>
    unless<string | undefined>(['ENOENT'], undefined, async () => basename(await realpath(path))),
  attributes: (path) =>
    unless<Attributes | undefined>(['ENOENT'], undefined, async () => {
      const { mode, uid, gid } = await lstat(path);
      return { mode: mode & 0o777, uid, gid };
    }),
  read: (path) => unless<Uint8Array | undefined>(['ENOENT'], undefined, () => readFile(path)),
  names: (directory) => unless<string[]>(['ENOENT'], [], () => readdir(directory)),
  makeDirectory: (path) =>
    // EEXIST は、別の処理が先に作った場合。種類は呼び出し側が確かめる。
    unless(['EEXIST'], false, async () => {
      await mkdir(path);
      return true;
    }),
  removeEmptyDirectory: (path) => unless(['ENOENT', 'ENOTEMPTY'], undefined, () => rmdir(path)),
  async writeNew(path, bytes, attributes) {
    // 中身を書く前に権限を絞る。後から絞ると、その間だけ他の利用者に読める。
    const handle = await open(path, 'wx', attributes?.mode);
    try {
      if (attributes) {
        await keepOwner(handle, attributes);
        // open の権限には umask がかかり、chown は一部のビットを落とす。
        await handle.chmod(attributes.mode);
      }
      await handle.writeFile(bytes);
      await handle.sync();
    } catch (error) {
      // 続けて閉じるのにも失敗したら、書けなかった理由のほうを伝える。このファイルは、呼び出し側が消す。
      await handle.close().catch(() => {});
      throw error;
    }
    await handle.close();
  },
  rename: (from, to) => rename(from, to),
  remove: (path) => rm(path, { force: true }),
  wait: (milliseconds) => setTimeout(milliseconds),
};
