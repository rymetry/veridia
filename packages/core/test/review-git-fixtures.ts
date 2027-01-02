import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { rename } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, onTestFinished } from 'vitest';
import type { GateKind } from '@veridia/schema';
import { calculateReview, openArtifactReader, readReviewInput, reviewWatchPaths, type ReviewResult } from '../src/index.ts';
import { featureText, now, plan, project } from './gate-fixtures.ts';
import { copyTemplateGit, gitEnvironment, removeTree, touchesDotGit } from './git.ts';
import { emptyWorkspace, put, type Files } from './workspace.ts';

export const featurePath = 'qa/features/order.yaml';

export function feature(...watchPaths: string[]): string {
  return JSON.stringify({ ...JSON.parse(featureText), watchPaths });
}

export async function repository(files: Files = {}, path = '.', config: Readonly<Record<string, string>> = {}) {
  const home = await emptyWorkspace();
  onTestFinished(() => removeTree(home));
  const root = join(home, 'repo');
  const cwd = join(root, path);
  const env = { ...gitEnvironment(home), GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1' };
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'protocol.file.allow=always', ...args,
  ], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const settings = { 'core.autocrlf': 'false', 'core.ignorecase': 'true', ...config };
  const contents = { 'qa/project.yaml': JSON.stringify(project), [featurePath]: featureText, ...files };
  // .git を複製すると、指定された内容と衝突するか、複製した設定を上書きされるので、実際の git init に任せる。
  if (touchesDotGit(root, cwd, contents)) {
    await put(cwd, contents);
    git('init', '-q', '--template=');
    for (const [name, value] of Object.entries(settings)) git('config', name, value);
  } else {
    copyTemplateGit(root, settings);
    await put(cwd, contents);
  }
  function commit() {
    git('add', '--all');
    git('commit', '-qm', 'fixture');
  }
  async function read(gate: GateKind, at = cwd) {
    return readReviewInput(await openArtifactReader(at), { cwd: at, env, featureId: plan.featureId, gate });
  }
  const review = async (gate: GateKind, at = cwd) => calculateReview(await read(gate, at), now);
  return { home, root, cwd, env, git, commit, read, review };
}

export async function move(root: string, from: string, to: string) {
  await rename(join(root, from), join(root, 'moving'));
  await rename(join(root, 'moving'), join(root, to));
}

export const foldsCase = (root: string) => existsSync(join(root, 'QA'));

export function issued(result: ReviewResult, matches?: readonly string[]) {
  expect(result.diagnostics).toStrictEqual([]);
  if (matches) expect(result.watch).toMatchObject({ ok: true, matches });
  expect(result.reviewHash).toMatch(/^[0-9a-f]{64}$/);
  return result.reviewHash;
}

export function refused(result: ReviewResult, reason: string) {
  expect(result.watch).toStrictEqual({ ok: false, reason });
  expect(result).not.toHaveProperty('reviewHash');
}

export function expectStored(result: ReviewResult, paths: readonly string[], stored: Readonly<Record<string, Uint8Array>>) {
  expect(result.watch).toStrictEqual(reviewWatchPaths({
    environment: { kind: 'git', source: 'HEAD', previousPaths: paths },
    files: Object.entries(stored).map(([path, bytes]) => ({ path, bytes })),
  }, paths));
  issued(result, Object.keys(stored));
}
