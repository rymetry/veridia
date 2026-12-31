import { posix } from 'node:path';
import type { DecisionBaseline, WatchBaseline } from '@veridia/schema';
import { canonicalJson, sha256, type SourceFile } from './gate-inputs.ts';

export type WatchEnvironment =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'unborn' | 'non_git' }
  | {
      readonly kind: 'git';
      readonly source: 'HEAD' | 'base';
      readonly previousPaths: readonly string[] | 'new' | 'unknown';
    };

export type WatchSnapshot = {
  readonly environment: WatchEnvironment;
  /** パスはリポジトリ相対。Git の場合は保存形式への変換を済ませた内容。 */
  readonly files: readonly SourceFile[] | 'unavailable';
};

export type WatchReview =
  | { readonly ok: false; readonly reason: 'environment_unknown' | 'paths_unknown' | 'code_unavailable' }
  | {
      readonly ok: true;
      readonly baseline: WatchBaseline;
      readonly matches: readonly string[];
    };

export function reviewWatchPaths(
  { environment, files }: WatchSnapshot,
  currentPaths: readonly string[],
  previous: readonly { readonly baseline?: DecisionBaseline }[] = [],
  saved?: { readonly baseline?: DecisionBaseline },
): WatchReview {
  if (environment.kind === 'unknown') return { ok: false, reason: 'environment_unknown' };
  if (files === 'unavailable') return { ok: false, reason: 'code_unavailable' };
  let previousPaths: readonly string[] = [];
  if (previous.length) {
    const paths: string[] = [];
    for (const { baseline } of previous) {
      if (!baseline || !('currentPaths' in baseline)) return { ok: false, reason: 'paths_unknown' };
      for (const path of baseline.currentPaths) paths.push(path);
    }
    previousPaths = previous.length === 1 ? paths : [...new Set(paths)].sort();
  } else if (saved) {
    const { baseline } = saved;
    if (!baseline || !('previousPaths' in baseline)) return { ok: false, reason: 'paths_unknown' };
    previousPaths = baseline.previousPaths;
  } else if (environment.kind === 'git') {
    const old = environment.previousPaths;
    if (old === 'unknown') return { ok: false, reason: 'paths_unknown' };
    if (old !== 'new') previousPaths = old;
  }
  const method = environment.kind === 'non_git' ? 'raw' : 'git';
  const patterns = [...previousPaths, ...currentPaths];
  const hashes: Record<string, string> = Object.create(null);
  for (const { path, bytes } of files) {
    if (path.startsWith('qa/') || path.startsWith('.veridia/')) continue;
    if (patterns.some((pattern) => posix.matchesGlob(path, pattern))) hashes[path] = sha256(bytes);
  }
  const digest = sha256(canonicalJson({ method, previousPaths, currentPaths, hashes }));
  return {
    ok: true,
    baseline: { method, previousPaths, currentPaths, digest },
    matches: Object.keys(hashes).sort(),
  };
}
