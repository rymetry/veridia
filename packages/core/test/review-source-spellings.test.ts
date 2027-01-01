import type { ExecFileOptions } from 'node:child_process';
import { rm, symlink } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import * as fileOps from '../src/file-ops.ts';
import { calculateReview, openArtifactReader, readReviewInput } from '../src/index.ts';
import { featureText, now, plan, project } from './gate-fixtures.ts';
import { issued } from './review-git-fixtures.ts';
import { workspaceWith } from './workspace.ts';

const respond = vi.hoisted(() => vi.fn<(args: readonly string[]) => string>());
vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(),
  execFile(_file: string, args: readonly string[], _options: ExecFileOptions, done: (error: null, stdout: Buffer, stderr: Buffer) => void) {
    done(null, Buffer.from(respond(args)), Buffer.alloc(0));
    return {};
  },
}));

const oid = 'a'.repeat(40);
const gitlink = (path: string) => 'H 160000 ' + oid + ' 0\t' + path + '\0';
const omitted = (path: string) => 'S 100644 ' + oid + ' 0\t' + path + '\0';
const problem = (path: string, message: string) => ({ code: 'unexpected_file', path, pointer: '', line: null, message });
const separate = (path: string) => problem(path, '別の Git リポジトリにある正本は確認できません');
const unexpanded = (path: string) => problem(path, 'Git の追跡対象が未展開です');

async function workspace(ignorecase: boolean) {
  const root = await workspaceWith({
    '.git/HEAD': '', 'qa/project.yaml': JSON.stringify(project), 'qa/features/order.yaml': featureText,
    'qa/questions/.gitkeep': '', 'src/a.ts': 'a',
  });
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  async function review(index: string) {
    respond.mockReset().mockImplementation(args => {
      if (args.includes('--show-toplevel')) return 'true\n' + root + '\n\n';
      if (args.includes('--stage')) return index;
      return args.includes('core.ignorecase') && ignorecase ? 'true\n' : 'false\n';
    });
    const input = await readReviewInput(await openArtifactReader(root), {
      cwd: root, env: { PATH: join(root, 'bin') }, gate: 'gate1', featureId: plan.featureId,
    });
    return calculateReview(input, now);
  }
  return { root, review };
}

/** 大小文字の違いと ſ・s を同一視するディスクか、区別するディスク（別表記の項目がある・ない）にそろえる。 */
function simulateDisk(root: string, other: 'same' | 'separate' | 'absent') {
  const identity = fileOps.entryIdentity;
  const spy = vi.spyOn(fileOps, 'entryIdentity').mockImplementation(async path => {
    const name = relative(root, path);
    const usual = name.replaceAll('\u017f', 's').toLowerCase();
    if (name === usual || other === 'same') return identity(join(root, usual));
    return other === 'separate' ? identity(join(root, 'src')) : undefined;
  });
  onTestFinished(() => { spy.mockRestore(); });
}

test.each([
  [true, 'same'], [true, 'separate'], [true, 'absent'], [false, 'same'], [false, 'separate'], [false, 'absent'],
] as const)('takes another spelling for a source only if Git or the disk does (ignorecase=%s, other entry: %s)', async (ignorecase, other) => {
  const { root, review } = await workspace(ignorecase);
  simulateDisk(root, other);
  const onDisk = other === 'same';
  const byCase = ignorecase || onDisk;
  for (const [tracked, source, known] of [
    ['qa/questions', 'qa/questions', true], ['QA/questions', 'qa/questions', byCase], ['qa/Questions', 'qa/questions', byCase],
    ['qa/que\u017ftions', 'qa/questions', onDisk], ['QA/que\u017ftions', 'qa/questions', onDisk],
    // 置き場所がまだなければ、実体は比べられない。
    ['qa/incompleteness', 'qa/incompleteness', true], ['qa/Incompleteness', 'qa/incompleteness', byCase],
    ['qa/que\u017ftion', '', false], ['qa/que\u017ftions-old', '', false], ['qa/defects', '', false], ['src/questions', '', false],
  ] as const) {
    for (const [index, expected] of [
      [gitlink(tracked), [separate(source)]],
      [omitted(tracked + '/Q-a.yaml') + gitlink(tracked + '/archive'), [unexpanded(source + '/Q-a.yaml'), separate(source + '/archive')]],
    ] as const) {
      const result = await review(index);
      expect.soft(result.diagnostics, tracked).toStrictEqual(known ? expected : []);
      expect.soft(result.reviewHash === undefined, tracked).toBe(known);
    }
  }
});

test.each(['H 100644 ' + oid + ' 2', 'M 100644 ' + oid + ' 0'])('reports conflict metadata %s in a source directory', async row => {
  const { review } = await workspace(false);
  const result = await review(row + '\tqa/questions/Q-a.yaml\0');
  expect(result.diagnostics).toStrictEqual([problem('qa/questions/Q-a.yaml', 'Git の競合が未解決です')]);
  expect(result).not.toHaveProperty('reviewHash');
});

test('does not follow a link to find a source under another name', async () => {
  const { root, review } = await workspace(false);
  await symlink('qa', join(root, 'alias'), 'dir');
  issued(await review(gitlink('alias/questions')));
  expect((await review(gitlink('qa/questions'))).diagnostics).toStrictEqual([separate('qa/questions')]);
});
