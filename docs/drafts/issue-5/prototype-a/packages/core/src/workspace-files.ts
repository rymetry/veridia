import {randomUUID} from 'node:crypto';
import {realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {nodeFileOps, type FileOps} from './file-ops.ts';
import {OperationError} from './operation-error.ts';

export const TEMPORARY_PREFIX = '.veridia-tmp-';

/** ワークスペースの根を一度だけ解決し、以後の読み書きをその中に閉じ込める。 */
export class WorkspaceFiles {
  readonly #root: string;
  readonly #ops: FileOps;
  private constructor(root: string, ops: FileOps) { this.#root = root; this.#ops = ops; }

  static async open(cwd: string, ops: FileOps = nodeFileOps): Promise<WorkspaceFiles> {
    return new WorkspaceFiles(await realpath(cwd), ops);
  }

  async read(path: string): Promise<Uint8Array | undefined> {
    return (await this.#expect(path, 'file')) === 'absent' ? undefined : this.#ops.read(join(this.#root, path));
  }

  async ensureDirectory(path: string): Promise<boolean> {
    let created = false;
    const segments = path.split('/');
    for (let end = 1; end <= segments.length; end++) {
      const current = segments.slice(0, end).join('/');
      if ((await this.#expect(current, 'directory')) === 'absent') { await this.#ops.makeDirectory(join(this.#root, current)); created = true; }
    }
    return created;
  }

  /** 旧内容か新内容のどちらかだけが見えるように置き換える。 */
  async replace(path: string, bytes: Uint8Array): Promise<void> {
    await this.#expect(path, 'file');
    const target = join(this.#root, path);
    const {mode} = await this.#ops.kind(target);
    const temporary = join(target, '..', `${TEMPORARY_PREFIX}${randomUUID()}`);
    try {
      await this.#ops.writeNew(temporary, bytes, mode);
      await this.#ops.rename(temporary, target);
    } catch (error) {
      await this.#ops.remove(temporary);
      throw new OperationError('WRITE_FAILED', `${path} を書き込めませんでした。`, {path}, {cause: error});
    }
  }

  async list(directory: string): Promise<string[]> {
    if ((await this.#expect(directory, 'directory')) === 'absent') return [];
    const names = await this.#ops.names(join(this.#root, directory));
    return names.filter((name) => !name.startsWith(TEMPORARY_PREFIX)).sort().map((name) => `${directory}/${name}`);
  }

  /** 途中のディレクトリがリンクなら、ワークスペースの外へ出るため拒否する。 */
  async #expect(path: string, wanted: 'file' | 'directory'): Promise<'absent' | 'present'> {
    const segments = path.split('/');
    for (let end = 1; end <= segments.length; end++) {
      const current = segments.slice(0, end).join('/');
      const {kind} = await this.#ops.kind(join(this.#root, current));
      if (kind === 'absent') return 'absent';
      const expected = end === segments.length ? wanted : 'directory';
      if (kind !== expected) throw new OperationError('WORKSPACE_CONFLICT', `${current} が通常の${expected === 'file' ? 'ファイル' : 'ディレクトリ'}ではありません。`, {path: current});
    }
    return 'present';
  }
}
