import {lstat, mkdir, open, readdir, readFile, realpath, rename, rm, rmdir, type FileHandle} from 'node:fs/promises';
export type EntryKind = 'absent' | 'file' | 'directory' | 'other';
/** 置き換えるときに引き継ぐ属性。 */
export type Attributes = {readonly mode: number; readonly uid: number; readonly gid: number};
/** ファイル操作の差し替え口。障害注入のテストだけが別の実装を渡す。 */
export interface FileOps {
  resolve(path: string): Promise<string>;
  kind(path: string): Promise<{kind: EntryKind; attributes: Attributes | undefined}>;
  read(path: string): Promise<Uint8Array>;
  names(directory: string): Promise<string[]>;
  /** 自分が作ったら true。 */
  makeDirectory(path: string): Promise<boolean>;
  /** 中身があれば残す。すでになくてもよい。 */
  removeEmptyDirectory(path: string): Promise<void>;
  /** 属性がなければ umask に任せる。 */
  writeNew(path: string, bytes: Uint8Array, attributes: Attributes | undefined): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  remove(path: string): Promise<void>;
}
/** root で動かしたときに、利用者のファイルを root のものに変えない。所有者を変える権限がなければ、実行した人のものになる。 */
async function keepOwner(handle: FileHandle, {uid, gid}: Attributes): Promise<void> {
  try {
    await handle.chown(uid, gid);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EPERM')) throw error;
  }
}
export const nodeFileOps: FileOps = {
  resolve: (path) => realpath(path),
  async kind(path) {
    try {
      const stats = await lstat(path);
      return {kind: stats.isFile() ? 'file' : stats.isDirectory() ? 'directory' : 'other', attributes: {mode: stats.mode & 0o777, uid: stats.uid, gid: stats.gid}};
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return {kind: 'absent', attributes: undefined};
      throw error;
    }
  },
  read: (path) => readFile(path),
  names: (directory) => readdir(directory),
  makeDirectory: async (path) => {
    try {
      await mkdir(path);
      return true;
    } catch (error) {
      // 別の処理が先に作った場合。種類は呼び出し側が確かめる。
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
      return false;
    }
  },
  async removeEmptyDirectory(path) {
    try {
      await rmdir(path);
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && ['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(String(error.code)))) throw error;
    }
  },
  async writeNew(path, bytes, attributes) {
    // 中身を書く前に権限を絞る。後から絞ると、その間だけ他の利用者に読める。
    const handle = await open(path, 'wx', attributes?.mode);
    try {
      if (attributes) {
        const own = await handle.stat();
        if (own.uid !== attributes.uid || own.gid !== attributes.gid) await keepOwner(handle, attributes);
        await handle.chmod(attributes.mode);
      }
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
  },
  rename: (from, to) => rename(from, to),
  remove: (path) => rm(path, {force: true}),
};
