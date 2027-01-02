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

/** ディスクが各名前をどの項目として扱うかを entryOf で決める。undefined なら、その名前の項目はない。 */
function simulateDisk(root: string, entryOf: (name: string) => string | undefined) {
  const { entryIdentity, nodeFileOps: { kind } } = fileOps;
  function find<T>(path: string, read: (path: string) => Promise<T>, absent: T) {
    const entry = entryOf(relative(root, path));
    return entry === undefined ? Promise.resolve(absent) : read(join(root, entry));
  }
  const spies = [
    vi.spyOn(fileOps, 'entryIdentity').mockImplementation(path => find(path, entryIdentity, undefined)),
    vi.spyOn(fileOps.nodeFileOps, 'kind').mockImplementation(path => find(path, kind, 'absent')),
  ];
  onTestFinished(() => { for (const spy of spies) spy.mockRestore(); });
}

test.each([
  [true, 'same'], [true, 'separate'], [true, 'absent'], [false, 'same'], [false, 'separate'], [false, 'absent'],
] as const)('takes another spelling for a source only if Git or the disk does (ignorecase=%s, other entry: %s)', async (ignorecase, other) => {
  const { root, review } = await workspace(ignorecase);
  const onDisk = other === 'same';
  // 大小文字の違いと ſ・s を同一視するディスクか、区別するディスク（別表記の項目がある・ない）にそろえる。
  simulateDisk(root, name => {
    const usual = name.replaceAll('\u017f', 's').toLowerCase();
    if (name === usual || onDisk) return usual;
    return other === 'separate' ? 'src' : undefined;
  });
  const byCase = ignorecase || onDisk;
  for (const [tracked, source, known] of [
    ['qa/questions', 'qa/questions', true], ['QA/questions', 'qa/questions', byCase], ['qa/Questions', 'qa/questions', byCase],
    ['qa/que\u017ftions', 'qa/questions', onDisk], ['QA/que\u017ftions', 'qa/questions', onDisk],
    // 置き場所がまだなければ、実体は比べられない。
    ['qa/incompleteness', 'qa/incompleteness', true], ['qa/Incompleteness', 'qa/incompleteness', byCase],
    ['qa/incompletenes\u017f', 'qa/incompleteness', onDisk], ['qa/INCOMPLETENE\u017fS', 'qa/incompleteness', onDisk],
    ['qa/old-incompletenes\u017f', '', false], ['qa/incompletenes\u017f-old', '', false], ['qa/defect\u017f', '', false],
    ['qa/\u0131ncompleteness', '', false], ['qa/incompletene\u00df', '', false], ['qa/資料', '', false],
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

test.each([
  ['neither', undefined, true],
  ['only the tracked name', join('qa', 'deci\u017fions'), false],
  ['only the source', join('qa', 'decisions'), false],
] as const)('infers a source from its name only if the disk has neither entry (existing: %s)', async (_, existing, known) => {
  const { root, review } = await workspace(false);
  // ASCII の大小文字だけを同一視するディスクでは、片方だけが存在し得る。
  simulateDisk(root, name => name === existing ? 'src' : name.toLowerCase());
  const result = await review(gitlink('qa/deci\u017fions'));
  expect(result.diagnostics).toStrictEqual(known ? [separate('qa/decisions')] : []);
  expect(result.reviewHash === undefined).toBe(known);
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
