import {OperationError} from './operation-error.ts';
import type {WorkspaceFiles} from './workspace-files.ts';
declare const validated: unique symbol;
export type ArtifactPath = string & {readonly [validated]: true};
export function artifactPath(text: string): ArtifactPath {
  if (!/^qa(\/[A-Za-z0-9][A-Za-z0-9._-]*)+$/.test(text)) throw new OperationError('WORKSPACE_CONFLICT', `成果物のパスではありません: ${text}`, {path: text});
  return text as ArtifactPath;
}
/** Tier 1 / Tier 2 の唯一の読み書き口。 */
export interface ArtifactStore {
  read(path: ArtifactPath): Promise<Uint8Array | undefined>;
  list(directory: ArtifactPath): Promise<ArtifactPath[]>;
  write(path: ArtifactPath, bytes: Uint8Array): Promise<void>;
}
export function gitArtifactStore(files: WorkspaceFiles): ArtifactStore {
  return {
    read: (path) => files.read(path),
    list: async (directory) => (await files.list(directory)) as ArtifactPath[],
    write: (path, bytes) => files.replace(path, bytes),
  };
}
