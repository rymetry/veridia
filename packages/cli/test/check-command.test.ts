import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import { expect, test } from 'vitest';
import { checkCommand } from '../src/check-command.ts';
import { runCli } from '../src/run-cli.ts';
import { contextFor, emptyWorkspace, parseLine } from './streams.ts';

async function run(cwd: string, ...argv: string[]) {
  return runWithContext(contextFor(cwd), ...argv);
}

async function runWithContext(context: ReturnType<typeof contextFor>, ...argv: string[]) {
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
  const cache = join(root, '.veridia');
  const entries = (await readdir(root, { recursive: true, withFileTypes: true })).filter(
    (entry) =>
      join(entry.parentPath, entry.name) !== cache &&
      entry.parentPath !== cache &&
      !entry.parentPath.startsWith(cache + sep),
  );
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

test('check forwards only scope from command options and uses the context clock', async () => {
  const cwd = await emptyWorkspace();
  await writeFiles(cwd, PASSING_FILES);
  const context = contextFor(cwd);
  const scope = 'FEAT-banner';
  await expect(checkCommand(context)).resolves.toMatchObject({ exitCode: 0, data: { scope: null } });
  const expected = await checkCommand(context, { scope });
  expect(expected.data).toMatchObject({ scope, warnings: [] });
  await expect(checkCommand(context, { scope, now: 'later', reader: true })).resolves.toEqual(expected);
});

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
        scope: null,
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
        warnings: [],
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
        scope: null,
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
        warnings: [],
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
        scope: null,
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
        warnings: [],
      },
    },
  });
});

test('repeated checks produce identical output and preserve the tree outside the cache', async () => {
  const cwd = await emptyWorkspace();
  await writeFiles(cwd, { ...PASSING_FILES, 'qa/generated/proofs/proof.json': '{"proof":true}\n' });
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

test('check uses the requested scope when the option precedes the command', async () => {
  const cwd = await emptyWorkspace();
  await writeFiles(cwd, {
    ...PASSING_FILES,
    'qa/features/other.yaml': 'schemaVersion: 2\nfeatureId: FEAT-other\n',
  });
  const full = await runJson(cwd, 'check', '--json');
  expect(full.code).toBe(1);
  expect(full.output['data'].diagnostics).toMatchObject([
    { code: 'unsupported_schema_version', path: 'qa/features/other.yaml' },
  ]);
  expect(await runJson(cwd, '--scope', 'FEAT-banner', '--json', 'check')).toEqual({
    code: 0,
    stderr: '',
    output: {
      ok: true,
      command: 'check',
      data: {
        scope: 'FEAT-banner',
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
        warnings: [],
      },
    },
  });
});

test('a valid scope identifier for a missing feature fails with a reason', async () => {
  const cwd = await emptyWorkspace();
  await writeFiles(cwd, PASSING_FILES);
  const before = await snapshotTreeBytes(cwd);
  const message = '機能 FEAT-missing が見つかりません';
  expect(await runJson(cwd, 'check', '--scope=FEAT-missing', '--json')).toEqual({
    code: 3,
    stderr: '',
    output: {
      ok: false,
      command: 'check',
      error: { code: 'FEATURE_NOT_FOUND', message, details: {} },
    },
  });
  expect(await snapshotTreeBytes(cwd)).toEqual(before);
  expect(await run(cwd, 'check', '--scope', 'FEAT-missing')).toEqual({
    code: 3,
    stdout: '',
    stderr: `FEATURE_NOT_FOUND: ${message}\n`,
  });
  expect(await snapshotTreeBytes(cwd)).toEqual(before);
});

test.each([
  ['2027-03-31', 'approved'],
  ['2027-03-31T09:00:00+09:00', 'proposed'],
])('check and status warn at and after the revisit deadline %s', async (revisitAt, status) => {
  const cwd = await emptyWorkspace();
  const path = 'qa/incompleteness/INC-banner-01.yaml';
  await writeFiles(cwd, {
    ...PASSING_FILES,
    [path]: PASSING_FILES[path]!
      .replace('2027-03-31', revisitAt)
      .replace('status: approved', `status: ${status}`),
  });
  const deadline = Date.UTC(2027, 2, 31);
  const warning = {
    code: 'revisit_at_due',
    id: 'INC-banner-01',
    feature: 'FEAT-banner',
    status,
    revisitAt,
    path,
    line: 9,
    pointer: '/revisitAt',
    message: '再評価期限に達しました',
  };
  for (const [offset, warnings] of [[-1, []], [0, [warning]], [1, [warning]]] as const) {
    for (const argv of [['check'], ['check', '--scope', 'FEAT-banner'], ['status']]) {
      const result = await runWithContext(
        { ...contextFor(cwd), now: () => new Date(deadline + offset) },
        ...argv,
        '--json',
      );
      expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: '' });
      const output = parseLine(result.stdout);
      expect(output).toMatchObject({ ok: true, command: argv[0] });
      expect(output.data.warnings).toEqual(warnings);
      if (argv[0] === 'check') expect(output.data.scope).toBe(argv[2] ?? null);
    }
  }
  const textWarning = `警告\t${path}:9\trevisit_at_due\tINC-banner-01\tFEAT-banner\t${status}\t${revisitAt}\t再評価期限に達しました`;
  const check = await runWithContext(
    { ...contextFor(cwd), now: () => new Date(deadline) },
    'check',
    '--scope',
    'FEAT-banner',
  );
  expect(check).toEqual({
    code: 0,
    stderr: '',
    stdout: [
      '検査件数\tproject=1 features=1 exploratory=0 questions=1 defects=1 incompleteness=1 decisions=2',
      textWarning,
      '',
    ].join('\n'),
  });
  const report = await runWithContext(
    { ...contextFor(cwd), now: () => new Date(deadline) },
    'status',
  );
  expect(report).toEqual({
    code: 0,
    stderr: '',
    stdout: [
      '集計\tproject=valid features=1 diagnostics=0 unparsed=0 high=0 medium=0 low=1 openQuestions=1 warnings=1',
      '機能\tFEAT-banner\tqa/features/banner.yaml\ttitle=お知らせバナー表示\ttailoring=light-brief\thigh=0 medium=0 low=1\topenQuestions=1\tgate1=unverified(approved=1,rejected=0) gate2=unverified(approved=1,rejected=0) gate1+2=none(approved=0,rejected=0)',
      textWarning,
      '',
    ].join('\n'),
  });
});

test('check prints diagnostics before due warnings and excludes warnings for other features by scope', async () => {
  const cwd = await emptyWorkspace();
  const banner = 'qa/incompleteness/INC-banner-01.yaml';
  const other = 'qa/incompleteness/INC-other-01.yaml';
  await writeFiles(cwd, {
    ...PASSING_FILES,
    'qa/features/other.yaml': PASSING_FILES['qa/features/banner.yaml']!.replaceAll('banner', 'other'),
    [other]: PASSING_FILES[banner]!.replaceAll('banner', 'other')
      .replace('approved', 'proposed').replace('2027-03-31', '2027-02-01'),
    'qa/questions/Q-empty.yaml': '# comment only\n',
  });
  const inspect = (...argv: string[]) => runWithContext(
    { ...contextFor(cwd), now: () => new Date('2027-03-31T00:00:00Z') },
    'check', ...argv,
  );
  const diagnostic = {
    path: 'qa/questions/Q-empty.yaml', line: 1, pointer: '', code: 'yaml_syntax',
    message: 'YAML ファイルが空です',
  };
  const warning = {
    code: 'revisit_at_due', path: banner, line: 9, pointer: '/revisitAt',
    id: 'INC-banner-01', feature: 'FEAT-banner', status: 'approved', revisitAt: '2027-03-31',
    message: '再評価期限に達しました',
  };
  const checked = {
    project: 1, features: 2, exploratory: 0, questions: 2, defects: 1, incompleteness: 2, decisions: 2,
  };
  const full = await inspect('--json');
  expect({ code: full.code, stderr: full.stderr, output: parseLine(full.stdout) }).toEqual({
    code: 1,
    stderr: '',
    output: {
      ok: false,
      command: 'check',
      data: {
        scope: null, checked, diagnostics: [diagnostic],
        warnings: [
          warning,
          { ...warning, path: other, id: 'INC-other-01', feature: 'FEAT-other', status: 'proposed', revisitAt: '2027-02-01' },
        ],
      },
    },
  });
  expect(await inspect()).toEqual({
    code: 1,
    stderr: '',
    stdout: [
      '検査件数\tproject=1 features=2 exploratory=0 questions=2 defects=1 incompleteness=2 decisions=2',
      'qa/questions/Q-empty.yaml:1\tyaml_syntax\t\tYAML ファイルが空です',
      `警告\t${banner}:9\trevisit_at_due\tINC-banner-01\tFEAT-banner\tapproved\t2027-03-31\t再評価期限に達しました`,
      `警告\t${other}:9\trevisit_at_due\tINC-other-01\tFEAT-other\tproposed\t2027-02-01\t再評価期限に達しました`,
      '',
    ].join('\n'),
  });
  const scoped = await inspect('--scope', 'FEAT-banner', '--json');
  expect({ code: scoped.code, stderr: scoped.stderr, output: parseLine(scoped.stdout) }).toEqual({
    code: 1,
    stderr: '',
    output: {
      ok: false,
      command: 'check',
      data: {
        scope: 'FEAT-banner',
        checked: { ...checked, features: 1, incompleteness: 1 },
        diagnostics: [diagnostic],
        warnings: [warning],
      },
    },
  });
});

test('status uses placeholders for a feature missing its title and tailoring', async () => {
  const cwd = await emptyWorkspace();
  await writeFiles(cwd, { 'qa/features/minimal.yaml': 'schemaVersion: 1\nfeatureId: FEAT-minimal\n' });
  expect(await run(cwd, 'status')).toEqual({
    code: 0,
    stderr: '',
    stdout: [
      '集計\tproject=missing features=1 diagnostics=5 unparsed=0 high=0 medium=0 low=0 openQuestions=0 warnings=0',
      '機能\tFEAT-minimal\tqa/features/minimal.yaml\ttitle=-\ttailoring=-\thigh=0 medium=0 low=0\topenQuestions=0\tgate1=none(approved=0,rejected=0) gate2=none(approved=0,rejected=0) gate1+2=none(approved=0,rejected=0)',
      '',
    ].join('\n'),
  });
});

test('status reports exact JSON and escaped text in feature order even with diagnostics', async () => {
  const cwd = await emptyWorkspace();
  const combined = PASSING_FILES['qa/decisions/GATE1-banner.yaml']!
    .replace('GATE1-banner', 'GATE12-Z')
    .replace('gate: gate1', 'gate: gate1+2')
    .replace('FEAT-banner', 'FEAT-Z')
    .replace('banner.yaml#plan', 'z.yaml');
  await writeFiles(cwd, {
    ...PASSING_FILES,
    'qa/features/z.yaml': [
      'schemaVersion: 1',
      'featureId: FEAT-Z',
      'title: 支払い',
      'watchPaths: [src/payment/**]',
      'tailoring: light-brief',
      'requirements:',
      '  - { id: REQ-pay, summary: 決済する, risk: { impact: 5, probability: 2 } }',
      '  - { id: REQ-refund, summary: 返金する, risk: { impact: 5, probability: 4 } }',
      '',
    ].join('\n'),
    'qa/decisions/GATE12-Z.yaml': combined,
    'qa/decisions/GATE12-rejected.yaml': combined
      .replace('GATE12-Z', 'GATE12-rejected')
      .replace('approved', 'rejected'),
    'qa/decisions/GATE12-retry.yaml': combined.replace('GATE12-Z', 'GATE12-retry'),
    'qa/features/last.yaml': [
      'schemaVersion: 1',
      'featureId: FEAT-alpha',
      'title: "前半\\n後半\\t末尾"',
      'watchPaths: [src/alpha/**]',
      'tailoring: light-brief',
      'requirements:',
      '  - id: REQ-alpha-1',
      '    summary: 要件',
      '    risk: { impact: 2, probability: 3 }',
      '',
    ].join('\n'),
    'qa/questions/Q-malformed.yaml': 'schemaVersion: [\n',
    'qa/decisions/GATE1-rejected.yaml': PASSING_FILES['qa/decisions/GATE1-banner.yaml']!
      .replace('id: GATE1-banner', 'id: GATE1-rejected')
      .replace('outcome: approved', 'outcome: rejected'),
  });
  const noDecision = { recorded: { approved: 0, rejected: 0 }, validity: 'none' };
  expect(await runJson(cwd, '--json', 'status')).toEqual({
    code: 0,
    stderr: '',
    output: {
      ok: true,
      command: 'status',
      data: {
        project: 'valid',
        diagnosticsCount: 2,
        unparsedFiles: 1,
        risks: { High: 2, Medium: 1, Low: 1 },
        openQuestions: 1,
        features: [
          {
            featureId: 'FEAT-Z',
            path: 'qa/features/z.yaml',
            title: '支払い',
            tailoring: 'light-brief',
            risks: { High: 2, Medium: 0, Low: 0 },
            openQuestions: 0,
            decisions: {
              gate1: noDecision,
              gate2: noDecision,
              'gate1+2': { recorded: { approved: 2, rejected: 1 }, validity: 'unverified' },
            },
          },
          {
            featureId: 'FEAT-alpha',
            path: 'qa/features/last.yaml',
            title: '前半\n後半\t末尾',
            tailoring: 'light-brief',
            risks: { High: 0, Medium: 1, Low: 0 },
            openQuestions: 0,
            decisions: { gate1: noDecision, gate2: noDecision, 'gate1+2': noDecision },
          },
          {
            featureId: 'FEAT-banner',
            path: 'qa/features/banner.yaml',
            title: 'お知らせバナー表示',
            tailoring: 'light-brief',
            risks: { High: 0, Medium: 0, Low: 1 },
            openQuestions: 1,
            decisions: {
              gate1: { recorded: { approved: 1, rejected: 1 }, validity: 'unverified' },
              gate2: { recorded: { approved: 1, rejected: 0 }, validity: 'unverified' },
              'gate1+2': noDecision,
            },
          },
        ],
        warnings: [],
      },
    },
  });
  expect(await run(cwd, 'status')).toEqual({
    code: 0,
    stderr: '',
    stdout: [
      '集計\tproject=valid features=3 diagnostics=2 unparsed=1 high=2 medium=1 low=1 openQuestions=1 warnings=0',
      '機能\tFEAT-Z\tqa/features/z.yaml\ttitle=支払い\ttailoring=light-brief\thigh=2 medium=0 low=0\topenQuestions=0\tgate1=none(approved=0,rejected=0) gate2=none(approved=0,rejected=0) gate1+2=unverified(approved=2,rejected=1)',
      '機能\tFEAT-alpha\tqa/features/last.yaml\ttitle=前半\\n後半\\t末尾\ttailoring=light-brief\thigh=0 medium=1 low=0\topenQuestions=0\tgate1=none(approved=0,rejected=0) gate2=none(approved=0,rejected=0) gate1+2=none(approved=0,rejected=0)',
      '機能\tFEAT-banner\tqa/features/banner.yaml\ttitle=お知らせバナー表示\ttailoring=light-brief\thigh=0 medium=0 low=1\topenQuestions=1\tgate1=unverified(approved=1,rejected=1) gate2=unverified(approved=1,rejected=0) gate1+2=none(approved=0,rejected=0)',
      '',
    ].join('\n'),
  });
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

test.each(['check', 'status'])('%s preserves the tree on workspace I/O conflict', async (command) => {
  const cwd = await emptyWorkspace();
  await writeFile(join(cwd, 'qa'), 'keep this file\n');
  const before = await snapshotTreeBytes(cwd);
  const message = 'qa が通常のディレクトリではありません。';

  expect(await run(cwd, command)).toEqual({
    code: 3,
    stdout: '',
    stderr: `WORKSPACE_CONFLICT: ${message}\n`,
  });
  expect(await snapshotTreeBytes(cwd)).toEqual(before);
  expect(await readdir(cwd)).toEqual(['qa']);
  expect(await runJson(cwd, command, '--json')).toEqual({
    code: 3,
    stderr: '',
    output: {
      ok: false,
      command,
      error: { code: 'WORKSPACE_CONFLICT', message, details: { path: 'qa' } },
    },
  });
  expect(await snapshotTreeBytes(cwd)).toEqual(before);
  expect(await readdir(cwd)).toEqual(['qa']);

  const gone = await emptyWorkspace();
  await rm(gone, { recursive: true });
  expect(await runJson(gone, command, '--json')).toEqual({
    code: 3,
    stderr: '',
    output: {
      ok: false,
      command,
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
