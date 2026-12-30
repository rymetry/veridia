import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, test } from 'vitest';
import { runCli } from '../src/run-cli.ts';
import { contextFor, emptyWorkspace, parseLine } from './streams.ts';

async function run(cwd: string, ...argv: string[]) {
  const context = contextFor(cwd);
  const code = await runCli(argv, context);
  return { code, stdout: context.stdout.text, stderr: context.stderr.text };
}

async function runJson(cwd: string, ...argv: string[]) {
  const { stdout, ...rest } = await run(cwd, ...argv);
  return { ...rest, output: parseLine(stdout) };
}

async function writeFiles(root: string, files: Readonly<Record<string, string>>): Promise<void> {
  for (const [relativePath, content] of Object.entries(files)) {
    const absolute = join(root, relativePath);
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, content, 'utf8');
  }
}

async function snapshotTreeBytes(root: string): Promise<Record<string, Buffer | null>> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const pairs = await Promise.all(
    entries.map(async (entry) => {
      const absolute = join(entry.parentPath, entry.name);
      const rel = absolute.slice(root.length + 1).replaceAll('\\', '/');
      return [rel, entry.isDirectory() ? null : await readFile(absolute)] as const;
    }),
  );
  return Object.fromEntries(pairs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

const VALID_HASH = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';

const VALID_PROJECT = [
  'schemaVersion: 1',
  'valueProfile:',
  '  impact:',
  '    1: 表示の乱れ',
  '    2: 操作のやり直し',
  '    3: 一部の機能が使えない',
  '    4: 多くの利用者が使えない',
  '    5: 金額の誤請求',
  'allowedEnvironments:',
  '  - key: staging',
  '    urls:',
  '      - https://staging.example.com',
  'commonAssumptions:',
  '  - 決済代行会社の応答は正しい',
  'exitCriteria:',
  '  - id: EXIT-01',
  '    statement: High の不具合が残っていない',
  '    metric: open-high-defects',
  '    operator: "<="',
  '    target: 0',
  '    due: "2027-03-31"',
  '',
].join('\n');

const PASSING_FILES: Readonly<Record<string, string>> = {
  'qa/project.yaml': VALID_PROJECT,
  'qa/features/banner.yaml': [
    'schemaVersion: 1',
    'featureId: FEAT-banner',
    'title: お知らせバナー表示',
    'watchPaths:',
    '  - src/banner/**',
    'tailoring: light-brief',
    'requirements:',
    '  - id: REQ-banner-01',
    '    summary: バナー文言を表示する',
    '    risk:',
    '      impact: 1',
    '      probability: 2',
    'defeaters:',
    '  - id: DEF-banner-01',
    '    doubt: 長文でレイアウトが崩れないか',
    '    requirements:',
    '      - REQ-banner-01',
    '',
  ].join('\n'),
  'qa/questions/Q-banner-01.yaml': [
    'schemaVersion: 1',
    'id: Q-banner-01',
    'feature: FEAT-banner',
    'requirements:',
    '  - REQ-banner-01',
    'scope: plan',
    'source: undefined_spec',
    'question: 最大文字数は何文字か',
    'status: open',
    '',
  ].join('\n'),
  'qa/incompleteness/INC-banner-01.yaml': [
    'schemaVersion: 1',
    'id: INC-banner-01',
    'feature: FEAT-banner',
    'scope: design',
    'defeaters:',
    '  - DEF-banner-01',
    'description: 200文字超の折り返しは次版で対応する',
    'safetyNet: 運用手順で120文字以内に制限する',
    'revisitAt: "2027-03-31"',
    'status: approved',
    '',
  ].join('\n'),
  'qa/decisions/GATE1-banner.yaml': [
    'schemaVersion: 1',
    'id: GATE1-banner',
    'gate: gate1',
    'feature: FEAT-banner',
    'outcome: approved',
    'decidedBy: rym',
    'decidedAt: "2027-01-15T09:00:00+09:00"',
    'inputHashes:',
    `  qa/features/banner.yaml#plan: ${VALID_HASH}`,
    '',
  ].join('\n'),
  'qa/decisions/GATE2-banner.yaml': [
    'schemaVersion: 1',
    'id: GATE2-banner',
    'gate: gate2',
    'feature: FEAT-banner',
    'outcome: approved',
    'decidedBy: rym',
    'decidedAt: "2027-01-16T10:00:00+09:00"',
    'inputHashes:',
    `  qa/features/banner.yaml: ${VALID_HASH}`,
    'prerequisiteDecisionId: GATE1-banner',
    'questions:',
    '  - Q-banner-01',
    'defeaters:',
    '  - DEF-banner-01',
    'incompleteness:',
    '  - INC-banner-01',
    '',
  ].join('\n'),
  'qa/defects/BUG-banner-01.yaml': [
    'schemaVersion: 1',
    'id: BUG-banner-01',
    'feature: FEAT-banner',
    'requirements:',
    '  - REQ-banner-01',
    'status: new',
    'severity: minor',
    'priority: P2',
    '',
  ].join('\n'),
};

test('check reports exact JSON and text for a passing light-brief workspace', async () => {
  const cwd = await emptyWorkspace();
  await writeFiles(cwd, PASSING_FILES);

  const json = await runJson(cwd, 'check', '--json');
  expect(json).toEqual({
    code: 0,
    stderr: '',
    output: {
      ok: true,
      command: 'check',
      data: {
        checked: {
          project: 1,
          features: 1,
          exploratory: 0,
          questions: 1,
          defects: 1,
          incompleteness: 1,
          decisions: 2,
        },
        diagnostics: [],
      },
    },
  });

  const text = await run(cwd, 'check');
  expect(text).toEqual({
    code: 0,
    stderr: '',
    stdout:
      '検査件数\tproject=1 features=1 exploratory=0 questions=1 defects=1 incompleteness=1 decisions=2\n',
  });
});

test('check reports exact JSON and text for a failing workspace with deterministic ordering', async () => {
  const cwd = await emptyWorkspace();
  await writeFiles(cwd, {
    'qa/project.yaml': VALID_PROJECT,
    'qa/features/alpha.yaml': [
      'schemaVersion: 1',
      'featureId: FEAT-alpha',
      'title: ""',
      'watchPaths:',
      '  - src/alpha/**',
      'tailoring: light-brief',
      'requirements:',
      '  - id: SPEC-alpha-1',
      '    summary: 要件1',
      '    risk:',
      '      impact: 1',
      '      probability: 1',
      'extraLine13: true',
      '',
    ].join('\n'),
    'qa/features/notes.txt': 'not a yaml feature\n',
    'qa/questions/Q-broken.yaml': [
      'schemaVersion: 1',
      'id: Q-broken',
      'feature: FEAT-alpha',
      'requirements:',
      '  - SPEC-missing',
      'scope: plan',
      'source: undefined_spec',
      'question: 存在しない要求を参照',
      'status: open',
      '',
    ].join('\n'),
  });

  const json = await runJson(cwd, 'check', '--json');
  expect(json).toEqual({
    code: 1,
    stderr: '',
    output: {
      ok: false,
      command: 'check',
      data: {
        checked: {
          project: 1,
          features: 1,
          exploratory: 0,
          questions: 1,
          defects: 0,
          incompleteness: 0,
          decisions: 0,
        },
        diagnostics: [
          {
            code: 'invalid_value',
            path: 'qa/features/alpha.yaml',
            line: 3,
            pointer: '/title',
            message: expect.any(String),
          },
          {
            code: 'unknown_key',
            path: 'qa/features/alpha.yaml',
            line: 13,
            pointer: '/extraLine13',
            message: expect.any(String),
          },
          {
            code: 'unexpected_file',
            path: 'qa/features/notes.txt',
            line: null,
            pointer: '',
            message: expect.any(String),
          },
          {
            code: 'undefined_reference',
            path: 'qa/questions/Q-broken.yaml',
            line: 5,
            pointer: '/requirements/0',
            message: expect.any(String),
          },
        ],
      },
    },
  });

  const text = await run(cwd, 'check');
  expect(text.code).toBe(1);
  expect(text.stderr).toBe('');
  const lines = text.stdout.split('\n');
  expect(lines[0]).toBe(
    '検査件数\tproject=1 features=1 exploratory=0 questions=1 defects=0 incompleteness=0 decisions=0',
  );
  expect(lines[1]).toMatch(/^qa\/features\/alpha\.yaml:3\tinvalid_value\t\/title\t.+$/);
  expect(lines[2]).toMatch(/^qa\/features\/alpha\.yaml:13\tunknown_key\t\/extraLine13\t.+$/);
  expect(lines[3]).toMatch(/^qa\/features\/notes\.txt\tunexpected_file\t\t.+$/);
  expect(lines[4]).toMatch(
    /^qa\/questions\/Q-broken\.yaml:5\tundefined_reference\t\/requirements\/0\t.+$/,
  );
  expect(lines[5]).toBe('');
  expect(lines).toHaveLength(6);
});

test('check keeps syntax errors and an independent High risk in the same report', async () => {
  const cwd = await emptyWorkspace();
  await writeFiles(cwd, {
    'qa/project.yaml': VALID_PROJECT,
    'qa/features/duplicate.yaml': 'a: 1\na: 2\n',
    'qa/features/empty.yaml': '# comment only\n',
    'qa/features/risk.yaml': [
      'schemaVersion: 1',
      'featureId: FEAT-risk',
      'title: 決済',
      'watchPaths: [src/payment]',
      'tailoring: light-brief',
      'requirements: [{id: REQ-pay, summary: 決済する, risk: {impact: 5, probability: 2}}]',
      '\n'.repeat(130_000),
    ].join('\n'),
  });

  expect(await run(cwd, 'check')).toEqual({
    code: 1,
    stderr: '',
    stdout: [
      '検査件数\tproject=1 features=3 exploratory=0 questions=0 defects=0 incompleteness=0 decisions=0',
      'qa/features/duplicate.yaml:2\tyaml_syntax\t\tマッピングのキーが重複しています',
      'qa/features/empty.yaml:1\tyaml_syntax\t\tYAML ファイルが空です',
      'qa/features/risk.yaml:5\tlight_brief_with_high_risk\t/tailoring\tHigh リスクの要求を含む機能では light-brief を選択できません',
      '',
    ].join('\n'),
  });
});

test('init followed immediately by check reports the 4 missing fields of qa/project.yaml', async () => {
  const cwd = await emptyWorkspace();
  expect((await run(cwd, 'init')).code).toBe(0);

  const result = await runJson(cwd, 'check', '--json');
  expect(result).toEqual({
    code: 1,
    stderr: '',
    output: {
      ok: false,
      command: 'check',
      data: {
        checked: {
          project: 1,
          features: 0,
          exploratory: 0,
          questions: 0,
          defects: 0,
          incompleteness: 0,
          decisions: 0,
        },
        diagnostics: [
          {
            code: 'invalid_value',
            path: 'qa/project.yaml',
            line: 1,
            pointer: '/allowedEnvironments',
            message: expect.any(String),
          },
          {
            code: 'invalid_value',
            path: 'qa/project.yaml',
            line: 1,
            pointer: '/commonAssumptions',
            message: expect.any(String),
          },
          {
            code: 'invalid_value',
            path: 'qa/project.yaml',
            line: 1,
            pointer: '/exitCriteria',
            message: expect.any(String),
          },
          {
            code: 'invalid_value',
            path: 'qa/project.yaml',
            line: 1,
            pointer: '/valueProfile',
            message: expect.any(String),
          },
        ],
      },
    },
  });
});

test('5 consecutive check runs produce identical output and leave every file byte-identical with zero side effects', async () => {
  const cwd = await emptyWorkspace();
  await writeFiles(cwd, PASSING_FILES);
  const beforeTree = await snapshotTreeBytes(cwd);

  const jsonRuns = [];
  const textRuns = [];
  for (let i = 0; i < 5; i += 1) {
    jsonRuns.push(await run(cwd, 'check', '--json'));
    textRuns.push(await run(cwd, 'check'));
  }

  for (const runResult of jsonRuns) {
    expect(runResult).toEqual(jsonRuns[0]);
    expect(runResult.code).toBe(0);
  }
  for (const runResult of textRuns) {
    expect(runResult).toEqual(textRuns[0]);
    expect(runResult.code).toBe(0);
  }

  const afterTree = await snapshotTreeBytes(cwd);
  expect(Object.keys(afterTree)).toEqual(Object.keys(beforeTree));
  for (const [path, beforeBytes] of Object.entries(beforeTree)) {
    const afterBytes = afterTree[path];
    if (beforeBytes === null) {
      expect(afterBytes).toBeNull();
    } else {
      expect(Buffer.isBuffer(afterBytes)).toBe(true);
      expect(afterBytes!.equals(beforeBytes)).toBe(true);
    }
  }
});

test('alternating and concurrent checks across two different workspaces do not interfere', async () => {
  const workspaceA = await emptyWorkspace();
  const workspaceB = await emptyWorkspace();
  await writeFiles(workspaceA, PASSING_FILES);
  await writeFiles(workspaceB, {
    'qa/features/only-b.yaml': [
      'schemaVersion: 1',
      'featureId: FEAT-b',
      'title: B の機能',
      'watchPaths: [src/b/**]',
      'tailoring: formal-critical',
      'requirements:',
      '  - id: SPEC-b-1',
      '    summary: B 要件',
      '    risk: { impact: 5, probability: 3 }',
      '',
    ].join('\n'),
  });

  const beforeCwd = process.cwd();
  const expectedA = await runJson(workspaceA, 'check', '--json');
  const expectedB = await runJson(workspaceB, 'check', '--json');

  expect(expectedA.code).toBe(0);
  expect(expectedB.code).toBe(1);
  expect(expectedB.output['data'].diagnostics).toEqual([
    {
      code: 'required_design_mode_missing',
      path: 'qa/features/only-b.yaml',
      line: 5,
      pointer: '/tailoring',
      message: expect.any(String),
    },
    {
      code: 'project_missing',
      path: 'qa/project.yaml',
      line: null,
      pointer: '',
      message: expect.any(String),
    },
  ]);

  expect(await runJson(workspaceA, 'check', '--json')).toEqual(expectedA);
  expect(await runJson(workspaceB, 'check', '--json')).toEqual(expectedB);

  const concurrent = await Promise.all([
    runJson(workspaceA, 'check', '--json'),
    runJson(workspaceB, 'check', '--json'),
    runJson(workspaceA, 'check', '--json'),
    runJson(workspaceB, 'check', '--json'),
  ]);
  expect(concurrent).toEqual([expectedA, expectedB, expectedA, expectedB]);
  expect(process.cwd()).toBe(beforeCwd);
});

test('workspace I/O conflict exits with code 3 just like init', async () => {
  const cwd = await emptyWorkspace();
  await writeFile(join(cwd, 'qa'), '');
  const message = 'qa が通常のディレクトリではありません。';

  expect(await run(cwd, 'check')).toEqual({
    code: 3,
    stdout: '',
    stderr: `WORKSPACE_CONFLICT: ${message}\n`,
  });
  expect(await runJson(cwd, 'check', '--json')).toEqual({
    code: 3,
    stderr: '',
    output: {
      ok: false,
      command: 'check',
      error: { code: 'WORKSPACE_CONFLICT', message, details: { path: 'qa' } },
    },
  });

  const gone = await emptyWorkspace();
  await rm(gone, { recursive: true });
  expect(await runJson(gone, 'check', '--json')).toEqual({
    code: 3,
    stderr: '',
    output: {
      ok: false,
      command: 'check',
      error: { code: 'INTERNAL', message: expect.stringContaining('ENOENT'), details: {} },
    },
  });
});

test('escapes newlines, tabs, and control characters in text output while preserving raw values in --json', async () => {
  const cwd = await emptyWorkspace();
  await writeFiles(cwd, {
    ...PASSING_FILES,
    'qa/features/escape.yaml': [
      'schemaVersion: 1',
      'featureId: FEAT-escape',
      'title: 制御文字テスト',
      'watchPaths: [src/escape/**]',
      'tailoring: light-brief',
      'requirements:',
      '  - id: REQ-esc-1',
      '    summary: 正常な要件',
      '    risk: { impact: 1, probability: 1 }',
      '"a\\nb\\tc\\rd\\x1b[31m\\x7f\\u009b\\u2028\\u2029": invalid',
      '',
    ].join('\n'),
  });

  const rawKey = 'a\nb\tc\rd\u001b[31m\u007f\u009b\u2028\u2029';
  const jsonRaw = await run(cwd, 'check', '--json');
  expect(jsonRaw.code).toBe(1);
  expect(jsonRaw.stderr).toBe('');
  expect(jsonRaw.stdout.endsWith('\n')).toBe(true);
  expect(jsonRaw.stdout.slice(0, -1)).not.toContain('\n');
  const jsonOutput = JSON.parse(jsonRaw.stdout) as { data: { diagnostics: unknown[] } };
  expect(jsonOutput.data.diagnostics).toEqual([
    {
      code: 'unknown_key',
      path: 'qa/features/escape.yaml',
      line: 10,
      pointer: `/${rawKey}`,
      message: `未定義のキーです: ${rawKey}`,
    },
  ]);

  const text = await run(cwd, 'check');
  expect(text.code).toBe(1);
  expect(text.stderr).toBe('');
  const lines = text.stdout.split('\n');
  expect(lines).toHaveLength(3);
  expect(lines[2]).toBe('');
  const escapedKey = 'a\\nb\\tc\\rd\\u001b[31m\\u007f\\u009b\\u2028\\u2029';
  expect(lines[1]).toBe(
    `qa/features/escape.yaml:10\tunknown_key\t/${escapedKey}\t未定義のキーです: ${escapedKey}`,
  );
  expect(lines[1]!.split('\t')).toHaveLength(4);
});

test.skipIf(process.platform === 'win32')(
  'escapes control characters in unexpected file paths in text output while keeping raw path in --json',
  async () => {
    const cwd = await emptyWorkspace();
    const rawFilePath = 'qa/features/bad\tline\nname.yaml';
    await writeFiles(cwd, {
      ...PASSING_FILES,
      [rawFilePath]: 'ignored\n',
    });

    const json = await runJson(cwd, 'check', '--json');
    expect(json.code).toBe(1);
    expect(json.output['data'].diagnostics).toEqual([
      {
        code: 'unexpected_file',
        path: rawFilePath,
        line: null,
        pointer: '',
        message: expect.any(String),
      },
    ]);

    const text = await run(cwd, 'check');
    expect(text.code).toBe(1);
    const lines = text.stdout.split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[1]).toMatch(/^qa\/features\/bad\\tline\\nname\.yaml\tunexpected_file\t\t.+$/);
    expect(lines[1]!.split('\t')).toHaveLength(4);
  },
);
