import {randomUUID} from 'node:crypto';
import {realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {nodeFileOps, type FileOps} from './file-ops.ts';
import type {ManagedPath} from './managed-path.ts';
import {OperationError} from './operation-error.ts';

export const TEMPORARY_PREFIX = '.veridia-tmp-';
export type Change =
  | {readonly kind: 'directory'; readonly path: ManagedPath}
  | {readonly kind: 'file'; readonly path: ManagedPath; readonly bytes: Uint8Array; /** 計画を立てたときの内容。違っていれば適用しない。 */ readonly basedOn: Uint8Array | undefined};

/** 読み取りと、変更一式の適用だけを持つ。個別の書き込みは公開しない。 */
export interface ArtifactStore {
  read(path: ManagedPath): Promise<Uint8Array | undefined>;
  list(directory: ManagedPath): Promise<ManagedPath[]>;
  apply(changes: readonly Change[]): Promise<void>;
}

export async function openArtifactStore(cwd: string, ops: FileOps = nodeFileOps): Promise<ArtifactStore> {
  const root = await realpath(cwd);

  async function expectKind(path: string, wanted: 'file' | 'directory'): Promise<'absent' | 'present'> {
    const segments = path.split('/');
    for (let end = 1; end <= segments.length; end++) {
      const current = segments.slice(0, end).join('/');
      const {kind} = await ops.kind(join(root, current));
      if (kind === 'absent') return 'absent';
      const expected = end === segments.length ? wanted : 'directory';
      if (kind !== expected) throw new OperationError('WORKSPACE_CONFLICT', `${current} が通常の${expected === 'file' ? 'ファイル' : 'ディレクトリ'}ではありません。`, {path: current});
    }
    return 'present';
  }
  async function read(path: ManagedPath): Promise<Uint8Array | undefined> {
    return (await expectKind(path, 'file')) === 'absent' ? undefined : ops.read(join(root, path));
  }
  async function makeDirectories(path: string): Promise<void> {
    const segments = path.split('/');
    for (let end = 1; end <= segments.length; end++) {
      const current = segments.slice(0, end).join('/');
      if ((await expectKind(current, 'directory')) === 'absent') await ops.makeDirectory(join(root, current));
    }
  }
  async function assertUnchanged(changes: readonly Change[]): Promise<void> {
    for (const change of changes) {
      if (change.kind === 'directory') { await expectKind(change.path, 'directory'); continue; }
      const current = await read(change.path);
      const same = current === undefined || change.basedOn === undefined ? current === change.basedOn : Buffer.from(current).equals(change.basedOn);
      if (!same) throw new OperationError('WORKSPACE_CONFLICT', `${change.path} が処理中に変更されました。`, {path: change.path});
    }
  }

  return {
    read,
    async list(directory) {
      if ((await expectKind(directory, 'directory')) === 'absent') return [];
      const names = await ops.names(join(root, directory));
      return names.filter((name) => !name.startsWith(TEMPORARY_PREFIX)).sort().map((name) => `${directory}/${name}` as ManagedPath);
    },
    async apply(changes) {
      await assertUnchanged(changes);
      const staged: {temporary: string; path: ManagedPath}[] = [];
      const applied: string[] = [];
      try {
        for (const change of changes) if (change.kind === 'directory') await makeDirectories(change.path);
        for (const change of changes) {
          if (change.kind !== 'file') continue;
          const target = join(root, change.path);
          const temporary = join(target, '..', `${TEMPORARY_PREFIX}${randomUUID()}`);
          staged.push({temporary, path: change.path});
          await ops.writeNew(temporary, change.bytes, (await ops.kind(target)).mode);
        }
        await assertUnchanged(changes);
        for (const {temporary, path} of staged) { await ops.rename(temporary, join(root, path)); applied.push(path); }
      } catch (error) {
        for (const {temporary} of staged) await ops.remove(temporary);
        if (error instanceof OperationError) throw error;
        throw new OperationError('WRITE_FAILED', '変更を書き込めませんでした。', {applied}, {cause: error});
      }
    },
  };
}
