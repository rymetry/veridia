import { expect, test } from 'vitest';
import { managedPath } from '../src/index.ts';

test.each([
  '.gitignore',
  '.gitattributes',
  'qa/.gitattributes',
  'qa/project.yaml',
  'qa/features/coupon.yaml',
  'qa/exploratory/2026-12-27.md',
  'qa/questions/Q-001.yaml',
  'qa/defects/D_1.yaml',
  'qa/incompleteness/a',
  'qa/decisions/gate-1.yaml',
  'qa/generated/proofs/coupon.proof.json',
  'qa/generated/briefs/coupon.brief.md',
  'qa/generated/specs/coupon.scenarios.md',
  // 使えない名前と似ているが、どの OS でも作れるもの。
  'qa/features/console.yaml',
  'qa/features/com.yaml',
  'qa/features/com10.yaml',
  'qa/features/my-nul.yaml',
  'qa/features/a.con',
])('a file this tool manages is accepted: %s', (path) => {
  expect(managedPath(path)).toBe(path);
});

test.each([
  ['a path that climbs out', ['../outside', 'qa/features/../../outside', 'qa/features/..']],
  ['an absolute path', ['/etc/passwd', '/qa/features/a.yaml']],
  ['a backslash', ['qa\\project.yaml', 'qa/features/sub\\a.yaml']],
  ['a directory', ['', 'qa', 'qa/', 'qa/features', 'qa/features/']],
  [
    'a file elsewhere',
    ['.git/config', 'README.md', 'qa/notes.txt', 'qa/other/a.yaml', 'qa/generated/a.json'],
  ],
  ['a name that continues a directory', ['qa/features.yaml', 'qa/featuresX/a.yaml']],
  ['a nested file', ['qa/features/sub/a.yaml']],
  [
    'a name with an unusual character',
    [
      'qa/features/.hidden',
      'qa/features/-a',
      'qa/features/請求.yaml',
      'qa/features/a b',
      'qa/features/a\nb',
    ],
  ],
  [
    'a name that Windows cannot create',
    [
      'qa/features/NUL.yaml',
      'qa/features/con',
      'qa/features/prn.a.b',
      'qa/features/Aux',
      'qa/features/com0',
      'qa/features/com1',
      'qa/features/lpt9.md',
      'qa/features/a.',
    ],
  ],
])('%s is refused', (_, paths) => {
  for (const path of paths) {
    expect(() => managedPath(path)).toThrow(
      expect.objectContaining({
        name: 'OperationError',
        code: 'WORKSPACE_CONFLICT',
        message: `管理対象のパスではありません: ${path}`,
        details: { path },
      }),
    );
  }
});
