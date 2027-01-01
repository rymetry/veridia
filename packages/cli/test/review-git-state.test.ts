import { execFileSync } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import type { lstat } from 'node:fs/promises';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { runCli } from '../src/index.ts';
import { contextFor, parseLine, repository } from './streams.ts';

const failures = vi.hoisted(() => new Map<string, string>());
vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>();
  const inspect = async (...args: Parameters<typeof lstat>) => {
    const code = failures.get(String(args[0]));
    if (code) throw Object.assign(new Error(code), { code });
    return fs.lstat(...args);
  };
  return { ...fs, lstat: inspect };
});

const project = {
  schemaVersion: 1, valueProfile: { impact: { 1: '軽微', 2: '小', 3: '中', 4: '大', 5: '重大' } },
  commonAssumptions: [], allowedEnvironments: [], exitCriteria: [],
};
const feature = {
  schemaVersion: 1, featureId: 'FEAT-order', title: '注文', tailoring: 'light-brief', watchPaths: ['src/**'],
  requirements: [{ id: 'REQ-order', summary: '注文を受け付ける', risk: { impact: 1, probability: 2 } }],
};

async function workspace() {
  const { cwd, env } = await repository();
  const root = await realpath(cwd);
  const app = join(root, 'app');
  for (const [path, text] of Object.entries({
    'app/qa/project.yaml': JSON.stringify(project), 'app/qa/features/order.yaml': JSON.stringify(feature),
    'app/src/a.ts': 'a\n', 'docs/readme': 'docs\n',
  })) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, env });
  git('add', '--all');
  async function review(gate: string) {
    const context = { ...contextFor(app), env };
    const code = await runCli(['review', 'FEAT-order', '--gate', gate, '--json'], context);
    expect(context.stderr.text).toBe('');
    return { code, report: parseLine(context.stdout.text) };
  }
  return { root, git, review };
}

test('reviews a workspace beside a tracked name too long to check out', async () => {
  const { git, review } = await workspace();
  const oid = git('rev-parse', ':app/src/a.ts').toString().trim();
  git('update-index', '--add', '--cacheinfo', '100644,' + oid + ',' + 'x'.repeat(300) + '/a.ts');
  for (const gate of ['gate1', 'gate1+2']) {
    const { code, report } = await review(gate);
    expect({ code, report }).toMatchObject({ code: 0, report: { ok: true, command: 'review', data: { diagnostics: [] } } });
    expect(report.data.reviewHash).toMatch(/^[0-9a-f]{64}$/);
  }
});

test.each(['EACCES', 'EPERM'])('reports an unconfirmed Git state for %s on a sibling', async error => {
  const { root, review } = await workspace();
  failures.set(join(root, 'docs'), error);
  const denied = await review('gate1');
  expect(denied.code).toBe(1);
  expect(denied.report).not.toHaveProperty('error');
  expect(denied.report.data.diagnostics).toStrictEqual([{
    code: 'unexpected_file', path: 'qa', pointer: '', line: null, message: 'Git の追跡状態を確認できません',
  }]);
  expect(denied.report.data).not.toHaveProperty('reviewHash');
  failures.clear();
  expect((await review('gate1')).code).toBe(0);
});
