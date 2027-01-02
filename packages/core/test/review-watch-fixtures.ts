import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { expect, onTestFinished } from 'vitest';
import { calculateReview, openArtifactReader, readReviewInput, type Environment } from '../src/index.ts';
import { featureText, now, plan, project } from './gate-fixtures.ts';
import { copyTemplateGit, gitEnvironment, removeTree } from './git.ts';
import { emptyWorkspace, put, type Files } from './workspace.ts';

export const featurePath = 'qa/features/order.yaml';
export const oldFeaturePath = 'qa/features/old-order.yaml';

export function feature(paths: readonly string[], featureId = plan.featureId): string {
  return JSON.stringify({ ...JSON.parse(featureText), featureId, watchPaths: paths });
}

export async function workspace(files: Files = {}, path = 'workspace') {
  const root = await emptyWorkspace();
  onTestFinished(() => removeTree(root));
  const cwd = join(root, path);
  await put(cwd, { 'qa/project.yaml': JSON.stringify(project), [featurePath]: featureText, ...files });
  const env = {
    ...gitEnvironment(root),
    GIT_ATTR_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(root, 'empty-config'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_SYSTEM: join(root, 'empty-config'),
  };
  function git(...args: string[]): Buffer {
    return execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { cwd, env });
  }
  function init() {
    copyTemplateGit(cwd, { 'core.autocrlf': 'false' });
  }
  function commit() {
    git('add', '--all');
    git('commit', '-qm', 'test fixture');
  }
  return { cwd, root, env, git, init, commit };
}

export async function review(cwd: string, env: Environment) {
  const input = await readReviewInput(await openArtifactReader(cwd), { cwd, env, featureId: plan.featureId, gate: 'gate1+2' });
  return calculateReview(input, now);
}

export function issued(result: Awaited<ReturnType<typeof review>>) {
  expect(result).toHaveProperty('reviewHash');
  expect(result.reviewHash).toMatch(/^[0-9a-f]{64}$/);
  return result.reviewHash;
}
