import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { createArtifactStore } from '../src/artifact-store.ts';
import { nodeFileOps } from '../src/file-ops.ts';
import {
  checkWorkspace,
  openArtifactReader,
  OperationError,
  type ArtifactDirectory,
  type ArtifactReader,
  type CheckResult,
  type Diagnostic,
  type ManagedPath,
} from '../src/index.ts';
import { emptyWorkspace, workspaceWith } from './workspace.ts';

type MemoryFiles = Readonly<Record<string, string | Uint8Array>>;
type DiagnosticSummary = Pick<Diagnostic, 'code' | 'path' | 'line' | 'pointer'>;

function memoryReader(
  files: MemoryFiles,
  unexpectedByDir: Readonly<Partial<Record<ArtifactDirectory, readonly string[]>>> = {},
): ArtifactReader {
  const bytesByPath = new Map<string, Uint8Array>();
  for (const [path, content] of Object.entries(files)) {
    bytesByPath.set(path, typeof content === 'string' ? Buffer.from(content, 'utf8') : content);
  }
  return {
    async read(path) {
      return { path, bytes: bytesByPath.get(path) };
    },
    async list(directory) {
      const prefix = `${directory}/`;
      const listed: ManagedPath[] = [];
      for (const path of bytesByPath.keys()) {
        if (path.startsWith(prefix) && !path.slice(prefix.length).includes('/')) {
          listed.push(path as ManagedPath);
        }
      }
      return {
        path: directory,
        files: listed,
        unexpected: [...(unexpectedByDir[directory] ?? [])],
      };
    },
    async caseVariants(targetPath) {
      const slash = targetPath.lastIndexOf('/');
      const parent = targetPath.slice(0, slash);
      const name = targetPath.slice(slash + 1);
      const prefix = `${parent}/`;
      const variants: string[] = [];
      for (const path of bytesByPath.keys()) {
        if (!path.startsWith(prefix)) continue;
        const entry = path.slice(prefix.length);
        if (!entry.includes('/') && entry !== name && entry.toLowerCase() === name.toLowerCase()) {
          variants.push(path);
        }
      }
      return variants.sort();
    },
  };
}

function summarize(result: CheckResult): readonly DiagnosticSummary[] {
  for (const diagnostic of result.diagnostics) {
    expect(
      diagnostic.message.trim().length,
      `${diagnostic.code} at ${diagnostic.path}${diagnostic.pointer}`,
    ).toBeGreaterThan(0);
  }
  return result.diagnostics.map(({ code, path, line, pointer }) => ({
    code,
    path,
    line,
    pointer,
  }));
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

function lightFeature(
  featureId: string,
  reqIds: readonly string[],
  extraLines: readonly string[] = [],
): string {
  return [
    'schemaVersion: 1',
    `featureId: ${featureId}`,
    `title: ${featureId} の機能`,
    'watchPaths:',
    `  - src/${featureId}/**`,
    'tailoring: light-brief',
    'requirements:',
    ...reqIds.flatMap((id) => [
      `  - id: ${id}`,
      `    summary: ${id} の仕様`,
      '    risk:',
      '      impact: 2',
      '      probability: 2',
    ]),
    ...extraLines,
    '',
  ].join('\n');
}

describe('checkWorkspace: project.yaml and valid light-brief workspace', () => {
  test('reports project_missing when qa/project.yaml does not exist', async () => {
    const result = await checkWorkspace(memoryReader({}));
    expect(result.checked).toEqual({
      project: 0,
      features: 0,
      exploratory: 0,
      questions: 0,
      defects: 0,
      incompleteness: 0,
      decisions: 0,
    });
    expect(summarize(result)).toEqual([
      { code: 'project_missing', path: 'qa/project.yaml', line: null, pointer: '' },
    ]);
  });

  test('reports missing required fields on minimal init project.yaml and YAML/version errors', async () => {
    const minimal = await checkWorkspace(
      memoryReader({ 'qa/project.yaml': 'schemaVersion: 1\n' }),
    );
    expect(minimal.checked.project).toBe(1);
    expect(summarize(minimal)).toEqual([
      { code: 'invalid_value', path: 'qa/project.yaml', line: 1, pointer: '/allowedEnvironments' },
      { code: 'invalid_value', path: 'qa/project.yaml', line: 1, pointer: '/commonAssumptions' },
      { code: 'invalid_value', path: 'qa/project.yaml', line: 1, pointer: '/exitCriteria' },
      { code: 'invalid_value', path: 'qa/project.yaml', line: 1, pointer: '/valueProfile' },
    ]);

    const badUtf8 = await checkWorkspace(
      memoryReader({ 'qa/project.yaml': new Uint8Array([0xff, 0xfe]) }),
    );
    expect(badUtf8.checked.project).toBe(1);
    expect(summarize(badUtf8)).toEqual([
      { code: 'yaml_syntax', path: 'qa/project.yaml', line: null, pointer: '' },
    ]);

    const unsupportedVersion = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT.replace('schemaVersion: 1', 'schemaVersion: 2'),
      }),
    );
    expect(summarize(unsupportedVersion)).toEqual([
      {
        code: 'unsupported_schema_version',
        path: 'qa/project.yaml',
        line: 1,
        pointer: '/schemaVersion',
      },
    ]);
  });

  test('passes a complete valid light-brief workspace with all operational record types', async () => {
    const result = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/coupon.yaml': lightFeature(
          'FEAT-coupon',
          ['SPEC-coupon-01'],
          [
            'defeaters:',
            '  - id: DEF-coupon-01',
            '    doubt: 端数丸め誤差が残らないか',
            '    requirements:',
            '      - SPEC-coupon-01',
          ],
        ),
        'qa/questions/Q-coupon-01.yaml': [
          'schemaVersion: 1',
          'id: Q-coupon-01',
          'feature: FEAT-coupon',
          'requirements: [SPEC-coupon-01]',
          'scope: design',
          'source: neutral_observation',
          'question: 端数は切り捨てか',
          'status: answered',
          'answer: 切り捨て',
          'rationale: 既存会計ルールに合わせる',
          'decidedBy: rym',
          'answeredAt: "2027-01-15T09:00:00+09:00"',
        ].join('\n'),
        'qa/incompleteness/INC-coupon-01.yaml': [
          'schemaVersion: 1',
          'id: INC-coupon-01',
          'feature: FEAT-coupon',
          'scope: design',
          'defeaters: [DEF-coupon-01]',
          'description: 複数併用時の端数 1 円差を暫定受容',
          'safetyNet: 問い合わせ時に 1 円単位で返金する',
          'revisitAt: "2027-03-31"',
          'status: approved',
        ].join('\n'),
        'qa/decisions/GATE1-coupon.yaml': [
          'schemaVersion: 1',
          'id: GATE1-coupon',
          'gate: gate1',
          'feature: FEAT-coupon',
          'outcome: approved',
          'decidedBy: rym',
          'decidedAt: "2027-01-15T10:00:00+09:00"',
          'inputHashes:',
          `  qa/features/coupon.yaml#plan: ${VALID_HASH}`,
        ].join('\n'),
        'qa/decisions/GATE2-coupon.yaml': [
          'schemaVersion: 1',
          'id: GATE2-coupon',
          'gate: gate2',
          'feature: FEAT-coupon',
          'outcome: approved',
          'decidedBy: rym',
          'decidedAt: "2027-01-16T10:00:00+09:00"',
          'inputHashes:',
          `  qa/features/coupon.yaml: ${VALID_HASH}`,
          'prerequisiteDecisionId: GATE1-coupon',
          'questions: [Q-coupon-01]',
          'defeaters: [DEF-coupon-01]',
          'incompleteness: [INC-coupon-01]',
        ].join('\n'),
        'qa/defects/BUG-coupon-01.yaml': [
          'schemaVersion: 1',
          'id: BUG-coupon-01',
          'feature: FEAT-coupon',
          'requirements: [SPEC-coupon-01]',
          'status: confirmed',
          'severity: minor',
          'priority: P2',
        ].join('\n'),
      }),
    );

    expect(result.checked).toEqual({
      project: 1,
      features: 1,
      exploratory: 0,
      questions: 1,
      defects: 1,
      incompleteness: 1,
      decisions: 2,
    });
    expect(result.diagnostics).toEqual([]);
  });
});

describe('checkWorkspace: design modes, undeclared models, and tailoring', () => {
  test('checks all 4 design modes with body absent vs present', async () => {
    const cases: readonly {
      readonly name: string;
      readonly files: MemoryFiles;
      readonly expected: readonly DiagnosticSummary[];
    }[] = [
      {
        name: 'formal-z3-mr missing body',
        files: {
          'qa/project.yaml': VALID_PROJECT,
          'qa/features/f.yaml': [
            'schemaVersion: 1',
            'featureId: FEAT-f',
            'title: formal',
            'watchPaths: [src/**]',
            'tailoring: formal-critical',
            'requirements:',
            '  - id: SPEC-1',
            '    summary: s',
            '    risk: { impact: 5, probability: 3 }',
            'designModes:',
            '  - mode: formal-z3-mr',
            '    id: MODEL-1',
            '    requirements: [SPEC-1]',
            '    risks: [RISK-SPEC-1]',
          ].join('\n'),
        },
        expected: [
          {
            code: 'design_model_missing',
            path: 'qa/features/f.yaml',
            line: 11,
            pointer: '/designModes/0/mode',
          },
        ],
      },
      {
        name: 'formal-z3-mr null body emits invalid_value and design_model_missing',
        files: {
          'qa/project.yaml': VALID_PROJECT,
          'qa/features/f.yaml': [
            'schemaVersion: 1',
            'featureId: FEAT-f',
            'title: formal',
            'watchPaths: [src/**]',
            'tailoring: formal-critical',
            'requirements:',
            '  - id: SPEC-1',
            '    summary: s',
            '    risk: { impact: 5, probability: 3 }',
            'designModes:',
            '  - mode: formal-z3-mr',
            '    id: MODEL-1',
            '    requirements: [SPEC-1]',
            '    risks: [RISK-SPEC-1]',
            'formalModel:',
          ].join('\n'),
        },
        expected: [
          {
            code: 'design_model_missing',
            path: 'qa/features/f.yaml',
            line: 11,
            pointer: '/designModes/0/mode',
          },
          {
            code: 'invalid_value',
            path: 'qa/features/f.yaml',
            line: 15,
            pointer: '/formalModel',
          },
        ],
      },
      {
        name: 'formal-z3-mr with body emits design_mode_unimplemented',
        files: {
          'qa/project.yaml': VALID_PROJECT,
          'qa/features/f.yaml': [
            'schemaVersion: 1',
            'featureId: FEAT-f',
            'title: formal',
            'watchPaths: [src/**]',
            'tailoring: formal-critical',
            'requirements:',
            '  - id: SPEC-1',
            '    summary: s',
            '    risk: { impact: 5, probability: 3 }',
            'designModes:',
            '  - mode: formal-z3-mr',
            '    id: MODEL-1',
            '    requirements: [SPEC-1]',
            '    risks: [RISK-SPEC-1]',
            'formalModel:',
            '  rules: []',
          ].join('\n'),
        },
        expected: [
          {
            code: 'design_mode_unimplemented',
            path: 'qa/features/f.yaml',
            line: 11,
            pointer: '/designModes/0/mode',
          },
        ],
      },
      {
        name: 'formal-z3-mr non-record body emits only invalid_value',
        files: {
          'qa/project.yaml': VALID_PROJECT,
          'qa/features/f.yaml': [
            'schemaVersion: 1',
            'featureId: FEAT-f',
            'title: formal bad body',
            'watchPaths: [src/**]',
            'tailoring: formal-critical',
            'requirements:',
            '  - id: SPEC-1',
            '    summary: s',
            '    risk: { impact: 5, probability: 3 }',
            'designModes:',
            '  - mode: formal-z3-mr',
            '    id: MODEL-1',
            '    requirements: [SPEC-1]',
            '    risks: [RISK-SPEC-1]',
            'formalModel: "not-an-object"',
          ].join('\n'),
        },
        expected: [
          {
            code: 'design_mode_unimplemented',
            path: 'qa/features/f.yaml',
            line: 11,
            pointer: '/designModes/0/mode',
          },
          {
            code: 'invalid_value',
            path: 'qa/features/f.yaml',
            line: 15,
            pointer: '/formalModel',
          },
        ],
      },
      {
        name: 'structured-model missing body',
        files: {
          'qa/project.yaml': VALID_PROJECT,
          'qa/features/f.yaml': [
            'schemaVersion: 1',
            'featureId: FEAT-f',
            'title: structured',
            'watchPaths: [src/**]',
            'tailoring: standard-e2e',
            'requirements:',
            '  - id: SPEC-1',
            '    summary: s',
            '    risk: { impact: 3, probability: 3 }',
            'designModes:',
            '  - mode: structured-model',
            '    id: MODEL-2',
            '    requirements: [SPEC-1]',
            '    risks: [RISK-SPEC-1]',
          ].join('\n'),
        },
        expected: [
          {
            code: 'design_model_missing',
            path: 'qa/features/f.yaml',
            line: 11,
            pointer: '/designModes/0/mode',
          },
        ],
      },
      {
        name: 'structured-model with body emits design_mode_unimplemented',
        files: {
          'qa/project.yaml': VALID_PROJECT,
          'qa/features/f.yaml': [
            'schemaVersion: 1',
            'featureId: FEAT-f',
            'title: structured',
            'watchPaths: [src/**]',
            'tailoring: standard-e2e',
            'requirements:',
            '  - id: SPEC-1',
            '    summary: s',
            '    risk: { impact: 3, probability: 3 }',
            'designModes:',
            '  - mode: structured-model',
            '    id: MODEL-2',
            '    requirements: [SPEC-1]',
            '    risks: [RISK-SPEC-1]',
            'structuredModel:',
            '  states: [idle]',
          ].join('\n'),
        },
        expected: [
          {
            code: 'design_mode_unimplemented',
            path: 'qa/features/f.yaml',
            line: 11,
            pointer: '/designModes/0/mode',
          },
        ],
      },
      {
        name: 'exploratory-sbtm inline missing body',
        files: {
          'qa/project.yaml': VALID_PROJECT,
          'qa/features/f.yaml': [
            'schemaVersion: 1',
            'featureId: FEAT-f',
            'title: exploratory',
            'watchPaths: [src/**]',
            'tailoring: exploratory-first',
            'requirements:',
            '  - id: SPEC-1',
            '    summary: s',
            '    risk: { impact: 3, probability: 2 }',
            'designModes:',
            '  - mode: exploratory-sbtm',
            '    id: SES-inline-1',
            '    requirements: [SPEC-1]',
            '    risks: [RISK-SPEC-1]',
          ].join('\n'),
        },
        expected: [
          {
            code: 'design_model_missing',
            path: 'qa/features/f.yaml',
            line: 11,
            pointer: '/designModes/0/mode',
          },
        ],
      },
      {
        name: 'exploratory-sbtm inline with body emits design_mode_unimplemented',
        files: {
          'qa/project.yaml': VALID_PROJECT,
          'qa/features/f.yaml': [
            'schemaVersion: 1',
            'featureId: FEAT-f',
            'title: exploratory',
            'watchPaths: [src/**]',
            'tailoring: exploratory-first',
            'requirements:',
            '  - id: SPEC-1',
            '    summary: s',
            '    risk: { impact: 3, probability: 2 }',
            'designModes:',
            '  - mode: exploratory-sbtm',
            '    id: SES-inline-1',
            '    requirements: [SPEC-1]',
            '    risks: [RISK-SPEC-1]',
            'exploratoryCharters:',
            '  SES-inline-1:',
            '    mission: probe edge cases',
          ].join('\n'),
        },
        expected: [
          {
            code: 'design_mode_unimplemented',
            path: 'qa/features/f.yaml',
            line: 11,
            pointer: '/designModes/0/mode',
          },
        ],
      },
      {
        name: 'exploratory-sbtm external charter valid emits design_mode_unimplemented only',
        files: {
          'qa/project.yaml': VALID_PROJECT,
          'qa/features/f.yaml': [
            'schemaVersion: 1',
            'featureId: FEAT-f',
            'title: exploratory ext',
            'watchPaths: [src/**]',
            'tailoring: exploratory-first',
            'requirements:',
            '  - id: SPEC-1',
            '    summary: s',
            '    risk: { impact: 3, probability: 2 }',
            'designModes:',
            '  - mode: exploratory-sbtm',
            '    externalCharter: SES-ext-1',
          ].join('\n'),
          'qa/exploratory/ses-ext-1.md': [
            '---',
            'schemaVersion: 1',
            'id: SES-ext-1',
            'feature: FEAT-f',
            'requirements: [SPEC-1]',
            'risks: [RISK-SPEC-1]',
            '---',
            '# Charter body',
          ].join('\n'),
        },
        expected: [
          {
            code: 'design_mode_unimplemented',
            path: 'qa/features/f.yaml',
            line: 11,
            pointer: '/designModes/0/mode',
          },
        ],
      },
      {
        name: 'unknown mode without body does not satisfy standard-e2e required mode',
        files: {
          'qa/project.yaml': VALID_PROJECT,
          'qa/features/f.yaml': [
            'schemaVersion: 1',
            'featureId: FEAT-f',
            'title: unknown mode',
            'watchPaths: [src/**]',
            'tailoring: standard-e2e',
            'requirements:',
            '  - id: SPEC-1',
            '    summary: s',
            '    risk: { impact: 3, probability: 2 }',
            'designModes:',
            '  - mode: mutation-testing',
            '    id: MODEL-bad',
            '    requirements: []',
          ].join('\n'),
        },
        expected: [
          {
            code: 'required_design_mode_missing',
            path: 'qa/features/f.yaml',
            line: 5,
            pointer: '/tailoring',
          },
          {
            code: 'unknown_design_mode',
            path: 'qa/features/f.yaml',
            line: 11,
            pointer: '/designModes/0/mode',
          },
        ],
      },
      {
        name: 'unknown mode with formalModel present reports undeclared_design_model',
        files: {
          'qa/project.yaml': VALID_PROJECT,
          'qa/features/f.yaml': [
            'schemaVersion: 1',
            'featureId: FEAT-f',
            'title: unknown mode with body',
            'watchPaths: [src/**]',
            'tailoring: light-brief',
            'requirements:',
            '  - id: SPEC-1',
            '    summary: s',
            '    risk: { impact: 1, probability: 1 }',
            'designModes:',
            '  - mode: mutation-testing',
            'formalModel:',
            '  rules: []',
          ].join('\n'),
        },
        expected: [
          {
            code: 'unknown_design_mode',
            path: 'qa/features/f.yaml',
            line: 11,
            pointer: '/designModes/0/mode',
          },
          {
            code: 'undeclared_design_model',
            path: 'qa/features/f.yaml',
            line: 12,
            pointer: '/formalModel',
          },
        ],
      },
    ];

    expect(cases.length).toBeGreaterThan(0);
    for (const testCase of cases) {
      const result = await checkWorkspace(memoryReader(testCase.files));
      expect(summarize(result), testCase.name).toEqual(testCase.expected);
    }
  });

  test('detects undeclared bodies, empty exploratoryCharters, and undeclared external charters', async () => {
    const undeclaredBodies = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/f.yaml': lightFeature(
          'FEAT-f',
          ['SPEC-1'],
          [
            'formalModel:',
            '  rules: []',
            'structuredModel:',
            '  states: []',
            'exploratoryCharters:',
            '  SES-ghost:',
            '    mission: orphan',
          ],
        ),
        'qa/exploratory/orphan.md': [
          '---',
          'schemaVersion: 1',
          'id: SES-orphan-ext',
          'feature: FEAT-f',
          'requirements: [SPEC-1]',
          'risks: [RISK-SPEC-1]',
          '---',
        ].join('\n'),
      }),
    );
    expect(summarize(undeclaredBodies)).toEqual([
      {
        code: 'undeclared_design_model',
        path: 'qa/exploratory/orphan.md',
        line: 3,
        pointer: '/id',
      },
      {
        code: 'undeclared_design_model',
        path: 'qa/features/f.yaml',
        line: 13,
        pointer: '/formalModel',
      },
      {
        code: 'undeclared_design_model',
        path: 'qa/features/f.yaml',
        line: 15,
        pointer: '/structuredModel',
      },
      {
        code: 'undeclared_design_model',
        path: 'qa/features/f.yaml',
        line: 18,
        pointer: '/exploratoryCharters/SES-ghost',
      },
    ]);

    const emptyExploratoryCharters = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/f.yaml': lightFeature('FEAT-f', ['SPEC-1'], ['exploratoryCharters: {}']),
      }),
    );
    expect(summarize(emptyExploratoryCharters)).toEqual([]);

    const emptyMapWithDeclaredInline = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/f.yaml': lightFeature(
          'FEAT-f',
          ['SPEC-1'],
          [
            'designModes:',
            '  - mode: exploratory-sbtm',
            '    id: SES-inline-1',
            '    requirements: [SPEC-1]',
            '    risks: [RISK-SPEC-1]',
            'exploratoryCharters: {}',
          ],
        ),
      }),
    );
    expect(summarize(emptyMapWithDeclaredInline)).toEqual([
      {
        code: 'design_model_missing',
        path: 'qa/features/f.yaml',
        line: 14,
        pointer: '/designModes/0/mode',
      },
    ]);
  });

  test('detects all externalCharter errors, external ID in exploratoryCharters, and duplicate singleton modes', async () => {
    const result = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/a.yaml': lightFeature(
          'FEAT-a',
          ['SPEC-a1'],
          [
            'designModes:',
            '  - mode: exploratory-sbtm',
            '    externalCharter: SES-missing',
            '  - mode: exploratory-sbtm',
            '    externalCharter: SES-foreign',
            '  - mode: exploratory-sbtm',
            '    externalCharter: MODEL-wrong',
            '  - mode: exploratory-sbtm',
            '    id: SES-inline-a',
            '    requirements: [SPEC-a1]',
            '    risks: [RISK-SPEC-a1]',
            '  - mode: exploratory-sbtm',
            '    externalCharter: SES-inline-a',
            '  - mode: formal-z3-mr',
            '    externalCharter: SES-a-ext',
            '  - mode: exploratory-sbtm',
            '    externalCharter: SES-a-ext',
            'exploratoryCharters:',
            '  SES-inline-a:',
            '    mission: inline',
            '  SES-a-ext:',
            '    mission: external id wrongly placed inline',
          ],
        ),
        'qa/features/b.yaml': lightFeature('FEAT-b', ['SPEC-b1']),
        'qa/exploratory/a-ext.md': [
          '---',
          'schemaVersion: 1',
          'id: SES-a-ext',
          'feature: FEAT-a',
          'requirements: [SPEC-a1]',
          'risks: [RISK-SPEC-a1]',
          '---',
        ].join('\n'),
        'qa/exploratory/foreign.md': [
          '---',
          'schemaVersion: 1',
          'id: SES-foreign',
          'feature: FEAT-b',
          'requirements: [SPEC-b1]',
          'risks: [RISK-SPEC-b1]',
          '---',
        ].join('\n'),
      }),
    );

    expect(summarize(result)).toEqual([
      {
        code: 'undeclared_design_model',
        path: 'qa/exploratory/foreign.md',
        line: 3,
        pointer: '/id',
      },
      {
        code: 'undefined_reference',
        path: 'qa/features/a.yaml',
        line: 15,
        pointer: '/designModes/0/externalCharter',
      },
      {
        code: 'foreign_reference',
        path: 'qa/features/a.yaml',
        line: 17,
        pointer: '/designModes/1/externalCharter',
      },
      {
        code: 'traceability_bypass',
        path: 'qa/features/a.yaml',
        line: 19,
        pointer: '/designModes/2/externalCharter',
      },
      {
        code: 'design_mode_unimplemented',
        path: 'qa/features/a.yaml',
        line: 20,
        pointer: '/designModes/3/mode',
      },
      {
        code: 'traceability_bypass',
        path: 'qa/features/a.yaml',
        line: 25,
        pointer: '/designModes/4/externalCharter',
      },
      {
        code: 'design_model_missing',
        path: 'qa/features/a.yaml',
        line: 26,
        pointer: '/designModes/5/mode',
      },
      {
        code: 'invalid_value',
        path: 'qa/features/a.yaml',
        line: 27,
        pointer: '/designModes/5/externalCharter',
      },
      {
        code: 'design_mode_unimplemented',
        path: 'qa/features/a.yaml',
        line: 28,
        pointer: '/designModes/6/mode',
      },
      {
        code: 'undeclared_design_model',
        path: 'qa/features/a.yaml',
        line: 33,
        pointer: '/exploratoryCharters/SES-a-ext',
      },
    ]);

    const duplicateMode = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/dup-mode.yaml': lightFeature(
          'FEAT-dup',
          ['SPEC-1'],
          [
            'designModes:',
            '  - mode: formal-z3-mr',
            '    id: MODEL-1',
            '    requirements: [SPEC-1]',
            '    risks: [RISK-SPEC-1]',
            '  - mode: formal-z3-mr',
            '    id: MODEL-2',
            '    requirements: [SPEC-1]',
            '    risks: [RISK-SPEC-1]',
            '  - mode: structured-model',
            '    id: MODEL-3',
            '    requirements: [SPEC-1]',
            '    risks: [RISK-SPEC-1]',
            '  - mode: structured-model',
            '    id: MODEL-4',
            '    requirements: [SPEC-1]',
            '    risks: [RISK-SPEC-1]',
            '  - mode: exploratory-sbtm',
            '    externalCharter: SES-dup-ext',
            '  - mode: exploratory-sbtm',
            '    externalCharter: SES-dup-ext',
            'formalModel:',
            '  rules: []',
            'structuredModel:',
            '  states: []',
          ],
        ),
        'qa/exploratory/dup-ext.md': [
          '---',
          'schemaVersion: 1',
          'id: SES-dup-ext',
          'feature: FEAT-dup',
          'requirements: [SPEC-1]',
          'risks: [RISK-SPEC-1]',
          '---',
        ].join('\n'),
      }),
    );
    expect(summarize(duplicateMode)).toEqual([
      {
        code: 'design_mode_unimplemented',
        path: 'qa/features/dup-mode.yaml',
        line: 14,
        pointer: '/designModes/0/mode',
      },
      {
        code: 'design_mode_unimplemented',
        path: 'qa/features/dup-mode.yaml',
        line: 18,
        pointer: '/designModes/1/mode',
      },
      {
        code: 'invalid_value',
        path: 'qa/features/dup-mode.yaml',
        line: 18,
        pointer: '/designModes/1/mode',
      },
      {
        code: 'design_mode_unimplemented',
        path: 'qa/features/dup-mode.yaml',
        line: 22,
        pointer: '/designModes/2/mode',
      },
      {
        code: 'design_mode_unimplemented',
        path: 'qa/features/dup-mode.yaml',
        line: 26,
        pointer: '/designModes/3/mode',
      },
      {
        code: 'invalid_value',
        path: 'qa/features/dup-mode.yaml',
        line: 26,
        pointer: '/designModes/3/mode',
      },
      {
        code: 'design_mode_unimplemented',
        path: 'qa/features/dup-mode.yaml',
        line: 30,
        pointer: '/designModes/4/mode',
      },
      {
        code: 'design_mode_unimplemented',
        path: 'qa/features/dup-mode.yaml',
        line: 32,
        pointer: '/designModes/5/mode',
      },
      {
        code: 'invalid_value',
        path: 'qa/features/dup-mode.yaml',
        line: 33,
        pointer: '/designModes/5/externalCharter',
      },
    ]);

    const missingFeatureCharter = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/a.yaml': lightFeature('FEAT-a', ['SPEC-a1']),
        'qa/exploratory/orphan-feat.md': [
          '---',
          'schemaVersion: 1',
          'id: SES-orphan-feat',
          'feature: FEAT-missing',
          'requirements: [SPEC-a1]',
          'risks: [RISK-SPEC-a1]',
          '---',
        ].join('\n'),
      }),
    );
    expect(summarize(missingFeatureCharter)).toEqual([
      {
        code: 'undefined_reference',
        path: 'qa/exploratory/orphan-feat.md',
        line: 4,
        pointer: '/feature',
      },
      {
        code: 'foreign_reference',
        path: 'qa/exploratory/orphan-feat.md',
        line: 5,
        pointer: '/requirements/0',
      },
      {
        code: 'foreign_reference',
        path: 'qa/exploratory/orphan-feat.md',
        line: 6,
        pointer: '/risks/0',
      },
    ]);
  });

  test('checks tailoring required_design_mode_missing and deduplicates plan/design overlaps', async () => {
    const tailoringChecks = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/fc.yaml': [
          'schemaVersion: 1',
          'featureId: FEAT-fc',
          'title: formal critical missing formal',
          'watchPaths: [src/fc/**]',
          'tailoring: formal-critical',
          'requirements:',
          '  - id: SPEC-fc-1',
          '    summary: s',
          '    risk: { impact: 5, probability: 3 }',
          'designModes:',
          '  - mode: structured-model',
          '    id: MODEL-fc-1',
          '    requirements: [SPEC-fc-1]',
          '    risks: [RISK-SPEC-fc-1]',
          'structuredModel: {}',
        ].join('\n'),
        'qa/features/ef.yaml': [
          'schemaVersion: 1',
          'featureId: FEAT-ef',
          'title: exploratory first missing sbtm',
          'watchPaths: [src/ef/**]',
          'tailoring: exploratory-first',
          'requirements:',
          '  - id: SPEC-ef-1',
          '    summary: s',
          '    risk: { impact: 3, probability: 2 }',
        ].join('\n'),
        'qa/features/lb.yaml': [
          'schemaVersion: 1',
          'featureId: FEAT-lb',
          'title: light brief with high risk and unknown key',
          'watchPaths: [src/lb/**]',
          'tailoring: light-brief',
          'extraTopKey: 1',
          'requirements:',
          '  - id: SPEC-lb-1',
          '    summary: s',
          '    risk: { impact: 5, probability: 3 }',
        ].join('\n'),
      }),
    );

    expect(summarize(tailoringChecks)).toEqual([
      {
        code: 'required_design_mode_missing',
        path: 'qa/features/ef.yaml',
        line: 5,
        pointer: '/tailoring',
      },
      {
        code: 'required_design_mode_missing',
        path: 'qa/features/fc.yaml',
        line: 5,
        pointer: '/tailoring',
      },
      {
        code: 'design_mode_unimplemented',
        path: 'qa/features/fc.yaml',
        line: 11,
        pointer: '/designModes/0/mode',
      },
      {
        code: 'light_brief_with_high_risk',
        path: 'qa/features/lb.yaml',
        line: 5,
        pointer: '/tailoring',
      },
      {
        code: 'unknown_key',
        path: 'qa/features/lb.yaml',
        line: 6,
        pointer: '/extraTopKey',
      },
    ]);

    const invalidTailoring = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/bad-tailoring.yaml': lightFeature('FEAT-bt', ['SPEC-bt-1']).replace(
          'tailoring: light-brief',
          'tailoring: invalid',
        ),
      }),
    );
    expect(summarize(invalidTailoring)).toEqual([
      {
        code: 'invalid_value',
        path: 'qa/features/bad-tailoring.yaml',
        line: 6,
        pointer: '/tailoring',
      },
    ]);

    const sharedVersionError = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/v2.yaml': 'schemaVersion: 2\n',
        'qa/features/scalar.yaml': '"just-a-string"\n',
      }),
    );
    expect(summarize(sharedVersionError)).toEqual([
      { code: 'invalid_value', path: 'qa/features/scalar.yaml', line: 1, pointer: '' },
      {
        code: 'unsupported_schema_version',
        path: 'qa/features/v2.yaml',
        line: 1,
        pointer: '/schemaVersion',
      },
    ]);
  });
});

describe('checkWorkspace: envelope risks', () => {
  test.each([
    [
      'exact match',
      ['SPEC-1', 'SPEC-2'],
      ['RISK-SPEC-1', 'RISK-SPEC-2'],
      [
        {
          code: 'design_mode_unimplemented',
          path: 'qa/features/env.yaml',
          line: 19,
          pointer: '/designModes/0/mode',
        },
      ],
    ],
    [
      'missing risk',
      ['SPEC-1', 'SPEC-2'],
      ['RISK-SPEC-1'],
      [
        {
          code: 'design_mode_unimplemented',
          path: 'qa/features/env.yaml',
          line: 19,
          pointer: '/designModes/0/mode',
        },
        {
          code: 'traceability_bypass',
          path: 'qa/features/env.yaml',
          line: 22,
          pointer: '/designModes/0/risks',
        },
      ],
    ],
    [
      'extra valid risk',
      ['SPEC-1'],
      ['RISK-SPEC-1', 'RISK-SPEC-2'],
      [
        {
          code: 'design_mode_unimplemented',
          path: 'qa/features/env.yaml',
          line: 19,
          pointer: '/designModes/0/mode',
        },
        {
          code: 'traceability_bypass',
          path: 'qa/features/env.yaml',
          line: 22,
          pointer: '/designModes/0/risks',
        },
      ],
    ],
    [
      'nonexistent risk does not also emit set mismatch',
      ['SPEC-1'],
      ['RISK-SPEC-missing'],
      [
        {
          code: 'design_mode_unimplemented',
          path: 'qa/features/env.yaml',
          line: 19,
          pointer: '/designModes/0/mode',
        },
        {
          code: 'undefined_reference',
          path: 'qa/features/env.yaml',
          line: 22,
          pointer: '/designModes/0/risks/0',
        },
      ],
    ],
  ] as const)(
    'validates inline design mode envelope risks: %s',
    async (_label, requirements, risks, expected) => {
      const result = await checkWorkspace(
        memoryReader({
          'qa/project.yaml': VALID_PROJECT,
          'qa/features/env.yaml': lightFeature(
            'FEAT-env',
            ['SPEC-1', 'SPEC-2'],
            [
              'designModes:',
              '  - mode: formal-z3-mr',
              '    id: MODEL-env',
              `    requirements: [${requirements.join(', ')}]`,
              `    risks: [${risks.join(', ')}]`,
              'formalModel:',
              '  rules: []',
            ],
          ),
        }),
      );
      expect(summarize(result)).toEqual(expected);
    },
  );

  test('skips risk set-mismatch when requirements or risks contain invalid, undefined, or empty entries', async () => {
    const cases: readonly {
      readonly name: string;
      readonly reqLine: string;
      readonly riskLine: string;
      readonly expected: readonly DiagnosticSummary[];
    }[] = [
      {
        name: 'undefined requirement does not also emit risk set mismatch',
        reqLine: '    requirements: [SPEC-missing]',
        riskLine: '    risks: [RISK-SPEC-1]',
        expected: [
          {
            code: 'design_mode_unimplemented',
            path: 'qa/features/env.yaml',
            line: 19,
            pointer: '/designModes/0/mode',
          },
          {
            code: 'undefined_reference',
            path: 'qa/features/env.yaml',
            line: 21,
            pointer: '/designModes/0/requirements/0',
          },
        ],
      },
      {
        name: 'non-string requirement does not emit risk set mismatch',
        reqLine: '    requirements: [123]',
        riskLine: '    risks: [RISK-SPEC-1]',
        expected: [
          {
            code: 'design_mode_unimplemented',
            path: 'qa/features/env.yaml',
            line: 19,
            pointer: '/designModes/0/mode',
          },
          {
            code: 'invalid_value',
            path: 'qa/features/env.yaml',
            line: 21,
            pointer: '/designModes/0/requirements/0',
          },
        ],
      },
      {
        name: 'wrong-prefix requirement does not call checkRef or emit risk set mismatch',
        reqLine: '    requirements: [BAD-1]',
        riskLine: '    risks: [RISK-SPEC-1]',
        expected: [
          {
            code: 'design_mode_unimplemented',
            path: 'qa/features/env.yaml',
            line: 19,
            pointer: '/designModes/0/mode',
          },
          {
            code: 'traceability_bypass',
            path: 'qa/features/env.yaml',
            line: 21,
            pointer: '/designModes/0/requirements/0',
          },
        ],
      },
      {
        name: 'empty requirements array emits schema traceability_bypass only',
        reqLine: '    requirements: []',
        riskLine: '    risks: [RISK-SPEC-1]',
        expected: [
          {
            code: 'design_mode_unimplemented',
            path: 'qa/features/env.yaml',
            line: 19,
            pointer: '/designModes/0/mode',
          },
          {
            code: 'traceability_bypass',
            path: 'qa/features/env.yaml',
            line: 21,
            pointer: '/designModes/0/requirements',
          },
        ],
      },
      {
        name: 'non-array requirements emits schema invalid_value only',
        reqLine: '    requirements: "not-an-array"',
        riskLine: '    risks: [RISK-SPEC-1]',
        expected: [
          {
            code: 'design_mode_unimplemented',
            path: 'qa/features/env.yaml',
            line: 19,
            pointer: '/designModes/0/mode',
          },
          {
            code: 'invalid_value',
            path: 'qa/features/env.yaml',
            line: 21,
            pointer: '/designModes/0/requirements',
          },
        ],
      },
      {
        name: 'non-string risk does not emit risk set mismatch',
        reqLine: '    requirements: [SPEC-1]',
        riskLine: '    risks: [123]',
        expected: [
          {
            code: 'design_mode_unimplemented',
            path: 'qa/features/env.yaml',
            line: 19,
            pointer: '/designModes/0/mode',
          },
          {
            code: 'invalid_value',
            path: 'qa/features/env.yaml',
            line: 22,
            pointer: '/designModes/0/risks/0',
          },
        ],
      },
      {
        name: 'wrong-prefix risk does not call checkRef or emit risk set mismatch',
        reqLine: '    requirements: [SPEC-1]',
        riskLine: '    risks: [BAD-RISK]',
        expected: [
          {
            code: 'design_mode_unimplemented',
            path: 'qa/features/env.yaml',
            line: 19,
            pointer: '/designModes/0/mode',
          },
          {
            code: 'traceability_bypass',
            path: 'qa/features/env.yaml',
            line: 22,
            pointer: '/designModes/0/risks/0',
          },
        ],
      },
      {
        name: 'empty risks array emits schema traceability_bypass only (once)',
        reqLine: '    requirements: [SPEC-1]',
        riskLine: '    risks: []',
        expected: [
          {
            code: 'design_mode_unimplemented',
            path: 'qa/features/env.yaml',
            line: 19,
            pointer: '/designModes/0/mode',
          },
          {
            code: 'traceability_bypass',
            path: 'qa/features/env.yaml',
            line: 22,
            pointer: '/designModes/0/risks',
          },
        ],
      },
      {
        name: 'non-array risks emits schema invalid_value only',
        reqLine: '    requirements: [SPEC-1]',
        riskLine: '    risks: "not-an-array"',
        expected: [
          {
            code: 'design_mode_unimplemented',
            path: 'qa/features/env.yaml',
            line: 19,
            pointer: '/designModes/0/mode',
          },
          {
            code: 'invalid_value',
            path: 'qa/features/env.yaml',
            line: 22,
            pointer: '/designModes/0/risks',
          },
        ],
      },
    ];

    expect(cases.length).toBeGreaterThan(0);
    for (const testCase of cases) {
      const result = await checkWorkspace(
        memoryReader({
          'qa/project.yaml': VALID_PROJECT,
          'qa/features/env.yaml': lightFeature(
            'FEAT-env',
            ['SPEC-1', 'SPEC-2'],
            [
              'designModes:',
              '  - mode: formal-z3-mr',
              '    id: MODEL-env',
              testCase.reqLine,
              testCase.riskLine,
              'formalModel:',
              '  rules: []',
            ],
          ),
        }),
      );
      expect(summarize(result), testCase.name).toEqual(testCase.expected);
    }
  });

  test('validates structured-model and inline exploratory-sbtm envelopes, bodies, and invalid combinations', async () => {
    const structuredAndInline = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/other.yaml': lightFeature('FEAT-other', ['SPEC-other']),
        'qa/features/sm.yaml': lightFeature(
          'FEAT-sm',
          ['SPEC-1', 'SPEC-2'],
          [
            'designModes:',
            '  - mode: structured-model',
            '    id: MODEL-sm',
            '    requirements: [SPEC-missing, SPEC-other]',
            '    risks: [RISK-SPEC-missing]',
            '  - mode: exploratory-sbtm',
            '    id: SES-inline-bad-ref',
            '    requirements: [SPEC-missing]',
            '    risks: [RISK-SPEC-missing]',
            '  - mode: exploratory-sbtm',
            '    id: SES-inline-mismatch',
            '    requirements: [SPEC-1, SPEC-2]',
            '    risks: [RISK-SPEC-1]',
            '  - mode: exploratory-sbtm',
            '    id: SES-inline-null',
            '    requirements: [SPEC-1]',
            '    risks: [RISK-SPEC-1]',
            '  - mode: exploratory-sbtm',
            '    id: SES-inline-scalar',
            '    requirements: [SPEC-1]',
            '    risks: [RISK-SPEC-1]',
            '  - mode: exploratory-sbtm',
            '    requirements: [SPEC-missing]',
            '    risks: [RISK-SPEC-1]',
            'structuredModel: {}',
            'exploratoryCharters:',
            '  SES-inline-bad-ref: {}',
            '  SES-inline-mismatch: {}',
            '  SES-inline-null:',
            '  SES-inline-scalar: 123',
          ],
        ),
      }),
    );

    expect(summarize(structuredAndInline)).toEqual([
      {
        code: 'design_mode_unimplemented',
        path: 'qa/features/sm.yaml',
        line: 19,
        pointer: '/designModes/0/mode',
      },
      {
        code: 'undefined_reference',
        path: 'qa/features/sm.yaml',
        line: 21,
        pointer: '/designModes/0/requirements/0',
      },
      {
        code: 'foreign_reference',
        path: 'qa/features/sm.yaml',
        line: 21,
        pointer: '/designModes/0/requirements/1',
      },
      {
        code: 'undefined_reference',
        path: 'qa/features/sm.yaml',
        line: 22,
        pointer: '/designModes/0/risks/0',
      },
      {
        code: 'design_mode_unimplemented',
        path: 'qa/features/sm.yaml',
        line: 23,
        pointer: '/designModes/1/mode',
      },
      {
        code: 'undefined_reference',
        path: 'qa/features/sm.yaml',
        line: 25,
        pointer: '/designModes/1/requirements/0',
      },
      {
        code: 'undefined_reference',
        path: 'qa/features/sm.yaml',
        line: 26,
        pointer: '/designModes/1/risks/0',
      },
      {
        code: 'design_mode_unimplemented',
        path: 'qa/features/sm.yaml',
        line: 27,
        pointer: '/designModes/2/mode',
      },
      {
        code: 'traceability_bypass',
        path: 'qa/features/sm.yaml',
        line: 30,
        pointer: '/designModes/2/risks',
      },
      {
        code: 'design_model_missing',
        path: 'qa/features/sm.yaml',
        line: 31,
        pointer: '/designModes/3/mode',
      },
      {
        code: 'design_mode_unimplemented',
        path: 'qa/features/sm.yaml',
        line: 35,
        pointer: '/designModes/4/mode',
      },
      {
        code: 'invalid_value',
        path: 'qa/features/sm.yaml',
        line: 39,
        pointer: '/designModes/5',
      },
      {
        code: 'undefined_reference',
        path: 'qa/features/sm.yaml',
        line: 40,
        pointer: '/designModes/5/requirements/0',
      },
      {
        code: 'invalid_value',
        path: 'qa/features/sm.yaml',
        line: 46,
        pointer: '/exploratoryCharters/SES-inline-null',
      },
      {
        code: 'invalid_value',
        path: 'qa/features/sm.yaml',
        line: 47,
        pointer: '/exploratoryCharters/SES-inline-scalar',
      },
    ]);

    const singletonWithExternalAndRefs = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/ext-singleton.yaml': lightFeature(
          'FEAT-es',
          ['SPEC-es-1'],
          [
            'designModes:',
            '  - mode: formal-z3-mr',
            '    id: MODEL-es-1',
            '    externalCharter: SES-es-ext',
            '    requirements: [SPEC-missing]',
            '    risks: [RISK-SPEC-missing]',
            '  - mode: structured-model',
            '    id: MODEL-es-2',
            '    externalCharter: SES-es-ext',
            '    requirements: [SPEC-missing]',
            '    risks: [RISK-SPEC-missing]',
            'formalModel: {}',
            'structuredModel: {}',
          ],
        ),
      }),
    );

    expect(summarize(singletonWithExternalAndRefs)).toEqual([
      {
        code: 'design_mode_unimplemented',
        path: 'qa/features/ext-singleton.yaml',
        line: 14,
        pointer: '/designModes/0/mode',
      },
      {
        code: 'invalid_value',
        path: 'qa/features/ext-singleton.yaml',
        line: 16,
        pointer: '/designModes/0/externalCharter',
      },
      {
        code: 'undefined_reference',
        path: 'qa/features/ext-singleton.yaml',
        line: 17,
        pointer: '/designModes/0/requirements/0',
      },
      {
        code: 'undefined_reference',
        path: 'qa/features/ext-singleton.yaml',
        line: 18,
        pointer: '/designModes/0/risks/0',
      },
      {
        code: 'design_mode_unimplemented',
        path: 'qa/features/ext-singleton.yaml',
        line: 19,
        pointer: '/designModes/1/mode',
      },
      {
        code: 'invalid_value',
        path: 'qa/features/ext-singleton.yaml',
        line: 21,
        pointer: '/designModes/1/externalCharter',
      },
      {
        code: 'undefined_reference',
        path: 'qa/features/ext-singleton.yaml',
        line: 22,
        pointer: '/designModes/1/requirements/0',
      },
      {
        code: 'undefined_reference',
        path: 'qa/features/ext-singleton.yaml',
        line: 23,
        pointer: '/designModes/1/risks/0',
      },
    ]);
  });

  test('validates external charter envelope risks for exact, missing, extra, and nonexistent', async () => {
    const featureYaml = lightFeature(
      'FEAT-env',
      ['SPEC-1', 'SPEC-2'],
      [
        'designModes:',
        '  - mode: exploratory-sbtm',
        '    externalCharter: SES-exact',
        '  - mode: exploratory-sbtm',
        '    externalCharter: SES-missing-risk',
        '  - mode: exploratory-sbtm',
        '    externalCharter: SES-extra-risk',
        '  - mode: exploratory-sbtm',
        '    externalCharter: SES-undef-risk',
      ],
    );
    const charter = (id: string, reqs: readonly string[], risks: readonly string[]) =>
      [
        '---',
        'schemaVersion: 1',
        `id: ${id}`,
        'feature: FEAT-env',
        `requirements: [${reqs.join(', ')}]`,
        `risks: [${risks.join(', ')}]`,
        '---',
      ].join('\n');

    const result = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/env.yaml': featureYaml,
        'qa/exploratory/exact.md': charter('SES-exact', ['SPEC-1'], ['RISK-SPEC-1']),
        'qa/exploratory/missing.md': charter(
          'SES-missing-risk',
          ['SPEC-1', 'SPEC-2'],
          ['RISK-SPEC-1'],
        ),
        'qa/exploratory/extra.md': charter(
          'SES-extra-risk',
          ['SPEC-1'],
          ['RISK-SPEC-1', 'RISK-SPEC-2'],
        ),
        'qa/exploratory/undef.md': charter('SES-undef-risk', ['SPEC-1'], ['RISK-SPEC-999']),
      }),
    );

    const exploratoryDiags = summarize(result).filter((d) => d.path.startsWith('qa/exploratory/'));
    expect(exploratoryDiags).toEqual([
      {
        code: 'traceability_bypass',
        path: 'qa/exploratory/extra.md',
        line: 6,
        pointer: '/risks',
      },
      {
        code: 'traceability_bypass',
        path: 'qa/exploratory/missing.md',
        line: 6,
        pointer: '/risks',
      },
      {
        code: 'undefined_reference',
        path: 'qa/exploratory/undef.md',
        line: 6,
        pointer: '/risks/0',
      },
    ]);
  });
});

describe('checkWorkspace: reference table relationships', () => {
  const baseWorkspace: MemoryFiles = {
    'qa/project.yaml': VALID_PROJECT,
    'qa/features/a.yaml': lightFeature(
      'FEAT-a',
      ['SPEC-a1'],
      [
        'defeaters:',
        '  - id: DEF-a1',
        '    doubt: A の疑問',
        '    requirements: [SPEC-a1]',
      ],
    ),
    'qa/features/b.yaml': lightFeature(
      'FEAT-b',
      ['SPEC-b1'],
      [
        'defeaters:',
        '  - id: DEF-b1',
        '    doubt: B の疑問',
        '    requirements: [SPEC-b1]',
      ],
    ),
    'qa/questions/Q-b1.yaml': [
      'schemaVersion: 1',
      'id: Q-b1',
      'feature: FEAT-b',
      'scope: plan',
      'source: undefined_spec',
      'question: B の質問',
      'status: open',
    ].join('\n'),
    'qa/incompleteness/INC-b1.yaml': [
      'schemaVersion: 1',
      'id: INC-b1',
      'feature: FEAT-b',
      'scope: design',
      'defeaters: [DEF-b1]',
      'description: B の受容',
      'safetyNet: 監視する',
      'revisitAt: "2027-03-31"',
      'status: approved',
    ].join('\n'),
    'qa/decisions/GATE1-a1.yaml': [
      'schemaVersion: 1',
      'id: GATE1-a1',
      'gate: gate1',
      'feature: FEAT-a',
      'outcome: approved',
      'decidedBy: rym',
      'decidedAt: "2027-01-10T09:00:00+09:00"',
      'inputHashes: {}',
    ].join('\n'),
    'qa/decisions/GATE1-b1.yaml': [
      'schemaVersion: 1',
      'id: GATE1-b1',
      'gate: gate1',
      'feature: FEAT-b',
      'outcome: approved',
      'decidedBy: rym',
      'decidedAt: "2027-01-10T09:00:00+09:00"',
      'inputHashes: {}',
    ].join('\n'),
  };

  test('checks defeater requirements for undefined, foreign, wrong kind, empty, and non-string', async () => {
    const result = await checkWorkspace(
      memoryReader({
        ...baseWorkspace,
        'qa/features/a.yaml': lightFeature(
          'FEAT-a',
          ['SPEC-a1'],
          [
            'defeaters:',
            '  - id: DEF-a1',
            '    doubt: ok',
            '    requirements: [SPEC-a1]',
            '  - id: DEF-a2',
            '    doubt: bad refs',
            '    requirements: [SPEC-missing, SPEC-b1, FEAT-a, 123]',
            '  - id: DEF-a3',
            '    doubt: empty',
            '    requirements: []',
          ],
        ),
      }),
    );

    expect(summarize(result)).toEqual([
      {
        code: 'undefined_reference',
        path: 'qa/features/a.yaml',
        line: 19,
        pointer: '/defeaters/1/requirements/0',
      },
      {
        code: 'foreign_reference',
        path: 'qa/features/a.yaml',
        line: 19,
        pointer: '/defeaters/1/requirements/1',
      },
      {
        code: 'traceability_bypass',
        path: 'qa/features/a.yaml',
        line: 19,
        pointer: '/defeaters/1/requirements/2',
      },
      {
        code: 'invalid_value',
        path: 'qa/features/a.yaml',
        line: 19,
        pointer: '/defeaters/1/requirements/3',
      },
      {
        code: 'traceability_bypass',
        path: 'qa/features/a.yaml',
        line: 22,
        pointer: '/defeaters/2/requirements',
      },
    ]);
  });

  test('checks question, incompleteness, defect, and decision references across all failure classes', async () => {
    const result = await checkWorkspace(
      memoryReader({
        ...baseWorkspace,
        'qa/questions/Q-bad-feat.yaml': [
          'schemaVersion: 1',
          'id: Q-bad-feat',
          'feature: FEAT-missing',
          'scope: plan',
          'source: undefined_spec',
          'question: missing feature',
          'status: open',
        ].join('\n'),
        'qa/questions/Q-bad-req.yaml': [
          'schemaVersion: 1',
          'id: Q-bad-req',
          'feature: FEAT-a',
          'requirements: [SPEC-missing, SPEC-b1, DEF-a1, ""]',
          'scope: plan',
          'source: undefined_spec',
          'question: bad reqs',
          'status: open',
        ].join('\n'),
        'qa/incompleteness/INC-bad.yaml': [
          'schemaVersion: 1',
          'id: INC-bad',
          'feature: FEAT-a',
          'scope: design',
          'defeaters: [DEF-missing, DEF-b1, SPEC-a1, 42]',
          'description: bad defeaters',
          'safetyNet: fallback',
          'revisitAt: "2027-03-31"',
          'status: proposed',
        ].join('\n'),
        'qa/incompleteness/INC-plan-def.yaml': [
          'schemaVersion: 1',
          'id: INC-plan-def',
          'feature: FEAT-a',
          'scope: plan',
          'defeaters: [DEF-missing]',
          'description: plan scope forbids defeaters',
          'safetyNet: fallback',
          'revisitAt: "2027-03-31"',
          'status: proposed',
        ].join('\n'),
        'qa/defects/BUG-bad.yaml': [
          'schemaVersion: 1',
          'id: BUG-bad',
          'feature: FEAT-a',
          'requirements: [SPEC-missing, SPEC-b1, FEAT-a, 99]',
          'status: new',
          'severity: major',
          'priority: P1',
        ].join('\n'),
        'qa/incompleteness/INC-bad-reqs.yaml': [
          'schemaVersion: 1',
          'id: INC-bad-reqs',
          'feature: FEAT-a',
          'scope: plan',
          'requirements: [SPEC-missing, SPEC-b1, DEF-a1, ""]',
          'description: bad reqs',
          'safetyNet: fallback',
          'revisitAt: "2027-03-31"',
          'status: proposed',
        ].join('\n'),
        'qa/decisions/GATE2-missing-prereq.yaml': [
          'schemaVersion: 1',
          'id: GATE2-missing-prereq',
          'gate: gate2',
          'feature: FEAT-a',
          'outcome: approved',
          'decidedBy: rym',
          'decidedAt: "2027-01-16T10:00:00+09:00"',
          'inputHashes: {}',
        ].join('\n'),
        'qa/decisions/GATE2-nonstring-prereq.yaml': [
          'schemaVersion: 1',
          'id: GATE2-nonstring-prereq',
          'gate: gate2',
          'feature: FEAT-a',
          'outcome: approved',
          'decidedBy: rym',
          'decidedAt: "2027-01-16T10:00:00+09:00"',
          'inputHashes: {}',
          'prerequisiteDecisionId: 123',
        ].join('\n'),
        'qa/decisions/GATE2-bad.yaml': [
          'schemaVersion: 1',
          'id: GATE2-bad',
          'gate: gate2',
          'feature: FEAT-a',
          'outcome: approved',
          'decidedBy: rym',
          'decidedAt: "2027-01-16T10:00:00+09:00"',
          'inputHashes: {}',
          'prerequisiteDecisionId: GATE1-b1',
          'questions: [Q-missing, Q-b1]',
          'defeaters: [DEF-missing, DEF-b1]',
          'incompleteness: [INC-missing, INC-b1]',
        ].join('\n'),
        'qa/decisions/GATE1-extra-prereq.yaml': [
          'schemaVersion: 1',
          'id: GATE1-extra-prereq',
          'gate: gate1',
          'feature: FEAT-a',
          'outcome: approved',
          'decidedBy: rym',
          'decidedAt: "2027-01-16T10:00:00+09:00"',
          'inputHashes: {}',
          'prerequisiteDecisionId: GATE1-missing',
        ].join('\n'),
      }),
    );

    expect(summarize(result)).toEqual([
      {
        code: 'invalid_value',
        path: 'qa/decisions/GATE1-extra-prereq.yaml',
        line: 9,
        pointer: '/prerequisiteDecisionId',
      },
      {
        code: 'foreign_reference',
        path: 'qa/decisions/GATE2-bad.yaml',
        line: 9,
        pointer: '/prerequisiteDecisionId',
      },
      {
        code: 'undefined_reference',
        path: 'qa/decisions/GATE2-bad.yaml',
        line: 10,
        pointer: '/questions/0',
      },
      {
        code: 'foreign_reference',
        path: 'qa/decisions/GATE2-bad.yaml',
        line: 10,
        pointer: '/questions/1',
      },
      {
        code: 'undefined_reference',
        path: 'qa/decisions/GATE2-bad.yaml',
        line: 11,
        pointer: '/defeaters/0',
      },
      {
        code: 'foreign_reference',
        path: 'qa/decisions/GATE2-bad.yaml',
        line: 11,
        pointer: '/defeaters/1',
      },
      {
        code: 'undefined_reference',
        path: 'qa/decisions/GATE2-bad.yaml',
        line: 12,
        pointer: '/incompleteness/0',
      },
      {
        code: 'foreign_reference',
        path: 'qa/decisions/GATE2-bad.yaml',
        line: 12,
        pointer: '/incompleteness/1',
      },
      {
        code: 'traceability_bypass',
        path: 'qa/decisions/GATE2-missing-prereq.yaml',
        line: 1,
        pointer: '/prerequisiteDecisionId',
      },
      {
        code: 'invalid_value',
        path: 'qa/decisions/GATE2-nonstring-prereq.yaml',
        line: 9,
        pointer: '/prerequisiteDecisionId',
      },
      {
        code: 'undefined_reference',
        path: 'qa/defects/BUG-bad.yaml',
        line: 4,
        pointer: '/requirements/0',
      },
      {
        code: 'foreign_reference',
        path: 'qa/defects/BUG-bad.yaml',
        line: 4,
        pointer: '/requirements/1',
      },
      {
        code: 'traceability_bypass',
        path: 'qa/defects/BUG-bad.yaml',
        line: 4,
        pointer: '/requirements/2',
      },
      {
        code: 'invalid_value',
        path: 'qa/defects/BUG-bad.yaml',
        line: 4,
        pointer: '/requirements/3',
      },
      {
        code: 'undefined_reference',
        path: 'qa/incompleteness/INC-bad-reqs.yaml',
        line: 5,
        pointer: '/requirements/0',
      },
      {
        code: 'foreign_reference',
        path: 'qa/incompleteness/INC-bad-reqs.yaml',
        line: 5,
        pointer: '/requirements/1',
      },
      {
        code: 'traceability_bypass',
        path: 'qa/incompleteness/INC-bad-reqs.yaml',
        line: 5,
        pointer: '/requirements/2',
      },
      {
        code: 'invalid_value',
        path: 'qa/incompleteness/INC-bad-reqs.yaml',
        line: 5,
        pointer: '/requirements/3',
      },
      {
        code: 'undefined_reference',
        path: 'qa/incompleteness/INC-bad.yaml',
        line: 5,
        pointer: '/defeaters/0',
      },
      {
        code: 'foreign_reference',
        path: 'qa/incompleteness/INC-bad.yaml',
        line: 5,
        pointer: '/defeaters/1',
      },
      {
        code: 'traceability_bypass',
        path: 'qa/incompleteness/INC-bad.yaml',
        line: 5,
        pointer: '/defeaters/2',
      },
      {
        code: 'invalid_value',
        path: 'qa/incompleteness/INC-bad.yaml',
        line: 5,
        pointer: '/defeaters/3',
      },
      {
        code: 'invalid_value',
        path: 'qa/incompleteness/INC-plan-def.yaml',
        line: 5,
        pointer: '/defeaters',
      },
      {
        code: 'undefined_reference',
        path: 'qa/questions/Q-bad-feat.yaml',
        line: 3,
        pointer: '/feature',
      },
      {
        code: 'undefined_reference',
        path: 'qa/questions/Q-bad-req.yaml',
        line: 4,
        pointer: '/requirements/0',
      },
      {
        code: 'foreign_reference',
        path: 'qa/questions/Q-bad-req.yaml',
        line: 4,
        pointer: '/requirements/1',
      },
      {
        code: 'traceability_bypass',
        path: 'qa/questions/Q-bad-req.yaml',
        line: 4,
        pointer: '/requirements/2',
      },
      {
        code: 'invalid_value',
        path: 'qa/questions/Q-bad-req.yaml',
        line: 4,
        pointer: '/requirements/3',
      },
    ]);
  });

  test('checks undefined feature references on incompleteness, decisions, and defects, and foreign_reference edge cases', async () => {
    const missingFeatureRefs = await checkWorkspace(
      memoryReader({
        ...baseWorkspace,
        'qa/incompleteness/INC-bad-feat.yaml': [
          'schemaVersion: 1',
          'id: INC-bad-feat',
          'feature: FEAT-missing',
          'scope: plan',
          'description: missing feature',
          'safetyNet: fallback',
          'revisitAt: "2027-03-31"',
          'status: proposed',
        ].join('\n'),
        'qa/decisions/GATE1-bad-feat.yaml': [
          'schemaVersion: 1',
          'id: GATE1-bad-feat',
          'gate: gate1',
          'feature: FEAT-missing',
          'outcome: approved',
          'decidedBy: rym',
          'decidedAt: "2027-01-16T10:00:00+09:00"',
          'inputHashes: {}',
        ].join('\n'),
        'qa/defects/BUG-bad-feat.yaml': [
          'schemaVersion: 1',
          'id: BUG-bad-feat',
          'feature: FEAT-missing',
          'status: new',
          'severity: major',
          'priority: P1',
        ].join('\n'),
      }),
    );

    expect(summarize(missingFeatureRefs)).toEqual([
      {
        code: 'undefined_reference',
        path: 'qa/decisions/GATE1-bad-feat.yaml',
        line: 4,
        pointer: '/feature',
      },
      {
        code: 'undefined_reference',
        path: 'qa/defects/BUG-bad-feat.yaml',
        line: 3,
        pointer: '/feature',
      },
      {
        code: 'undefined_reference',
        path: 'qa/incompleteness/INC-bad-feat.yaml',
        line: 3,
        pointer: '/feature',
      },
    ]);

    const foreignEdgeCases = await checkWorkspace(
      memoryReader({
        ...baseWorkspace,
        'qa/features/orphan.yaml': [
          'schemaVersion: 1',
          'title: missing featureId',
          'watchPaths: [src/orphan/**]',
          'tailoring: light-brief',
          'requirements:',
          '  - id: SPEC-orphan',
          '    summary: orphan requirement',
          '    risk: { impact: 1, probability: 1 }',
        ].join('\n'),
        'qa/questions/Q-no-owner.yaml': [
          'schemaVersion: 1',
          'id: Q-no-owner',
          'requirements: [SPEC-a1]',
          'scope: plan',
          'source: undefined_spec',
          'question: missing feature should not report foreign_reference',
          'status: open',
        ].join('\n'),
        'qa/questions/Q-foreign-known.yaml': [
          'schemaVersion: 1',
          'id: Q-foreign-known',
          'feature: FEAT-a',
          'requirements: [SPEC-b1]',
          'scope: plan',
          'source: undefined_spec',
          'question: references another named feature',
          'status: open',
        ].join('\n'),
        'qa/questions/Q-foreign-orphan.yaml': [
          'schemaVersion: 1',
          'id: Q-foreign-orphan',
          'feature: FEAT-a',
          'requirements: [SPEC-orphan]',
          'scope: plan',
          'source: undefined_spec',
          'question: references requirement from feature without featureId',
          'status: open',
        ].join('\n'),
      }),
    );

    expect(summarize(foreignEdgeCases)).toEqual([
      {
        code: 'invalid_value',
        path: 'qa/features/orphan.yaml',
        line: 1,
        pointer: '/featureId',
      },
      {
        code: 'foreign_reference',
        path: 'qa/questions/Q-foreign-known.yaml',
        line: 4,
        pointer: '/requirements/0',
      },
      {
        code: 'traceability_bypass',
        path: 'qa/questions/Q-no-owner.yaml',
        line: 1,
        pointer: '/feature',
      },
    ]);

    const knownMsg = foreignEdgeCases.diagnostics.find(
      (d) => d.path === 'qa/questions/Q-foreign-known.yaml',
    )?.message;
    expect(knownMsg).toContain('FEAT-b');
    expect(knownMsg).not.toContain('不明');
  });

  test('checks rejected gate2 optional prerequisiteDecisionId across all cases', async () => {
    const rejectedGate2 = (id: string, prereqLine?: string) =>
      [
        'schemaVersion: 1',
        `id: ${id}`,
        'gate: gate2',
        'feature: FEAT-a',
        'outcome: rejected',
        'decidedBy: rym',
        'decidedAt: "2027-01-16T10:00:00+09:00"',
        'inputHashes: {}',
        ...(prereqLine === undefined ? [] : [prereqLine]),
      ].join('\n');

    const result = await checkWorkspace(
      memoryReader({
        ...baseWorkspace,
        'qa/decisions/GATE2-rej-omit.yaml': rejectedGate2('GATE2-rej-omit'),
        'qa/decisions/GATE2-rej-ok.yaml': rejectedGate2(
          'GATE2-rej-ok',
          'prerequisiteDecisionId: GATE1-a1',
        ),
        'qa/decisions/GATE2-rej-undef.yaml': rejectedGate2(
          'GATE2-rej-undef',
          'prerequisiteDecisionId: GATE1-missing',
        ),
        'qa/decisions/GATE2-rej-foreign.yaml': rejectedGate2(
          'GATE2-rej-foreign',
          'prerequisiteDecisionId: GATE1-b1',
        ),
        'qa/decisions/GATE2-rej-kind.yaml': rejectedGate2(
          'GATE2-rej-kind',
          'prerequisiteDecisionId: GATE2-rej-ok',
        ),
        'qa/decisions/GATE2-rej-empty.yaml': rejectedGate2(
          'GATE2-rej-empty',
          'prerequisiteDecisionId: ""',
        ),
      }),
    );

    expect(summarize(result)).toEqual([
      {
        code: 'invalid_value',
        path: 'qa/decisions/GATE2-rej-empty.yaml',
        line: 9,
        pointer: '/prerequisiteDecisionId',
      },
      {
        code: 'foreign_reference',
        path: 'qa/decisions/GATE2-rej-foreign.yaml',
        line: 9,
        pointer: '/prerequisiteDecisionId',
      },
      {
        code: 'traceability_bypass',
        path: 'qa/decisions/GATE2-rej-kind.yaml',
        line: 9,
        pointer: '/prerequisiteDecisionId',
      },
      {
        code: 'undefined_reference',
        path: 'qa/decisions/GATE2-rej-undef.yaml',
        line: 9,
        pointer: '/prerequisiteDecisionId',
      },
    ]);
  });
});

describe('checkWorkspace: duplicate IDs and case sensitivity', () => {
  test('detects duplicates in same file, across files, across kinds, and case-only differences, and rejects case-mismatched references', async () => {
    const result = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/a.yaml': lightFeature(
          'FEAT-Alpha',
          ['SPEC-Same', 'SPEC-Same', 'SPEC-Case'],
          [
            'designModes:',
            '  - mode: exploratory-sbtm',
            '    id: SES-clash',
            '    requirements: [SPEC-Same]',
            '    risks: [RISK-SPEC-Same]',
            'exploratoryCharters:',
            '  SES-clash:',
            '    mission: inline',
          ],
        ),
        'qa/features/b.yaml': lightFeature('FEAT-beta', ['SPEC-case', 'SPEC-Same']),
        'qa/exploratory/clash.md': [
          '---',
          'schemaVersion: 1',
          'id: SES-clash',
          'feature: FEAT-Alpha',
          'requirements: [SPEC-Same]',
          'risks: [RISK-SPEC-Same]',
          '---',
        ].join('\n'),
        'qa/questions/Q-case-ref.yaml': [
          'schemaVersion: 1',
          'id: Q-case-ref',
          'feature: FEAT-alpha',
          'requirements: [SPEC-same]',
          'scope: plan',
          'source: undefined_spec',
          'question: case mismatch ref',
          'status: open',
        ].join('\n'),
      }),
    );

    expect(summarize(result)).toEqual([
      {
        code: 'duplicate_id',
        path: 'qa/exploratory/clash.md',
        line: 3,
        pointer: '/id',
      },
      {
        code: 'undeclared_design_model',
        path: 'qa/exploratory/clash.md',
        line: 3,
        pointer: '/id',
      },
      {
        code: 'duplicate_id',
        path: 'qa/features/a.yaml',
        line: 13,
        pointer: '/requirements/1/id',
      },
      {
        code: 'design_mode_unimplemented',
        path: 'qa/features/a.yaml',
        line: 24,
        pointer: '/designModes/0/mode',
      },
      {
        code: 'duplicate_id',
        path: 'qa/features/b.yaml',
        line: 8,
        pointer: '/requirements/0/id',
      },
      {
        code: 'duplicate_id',
        path: 'qa/features/b.yaml',
        line: 13,
        pointer: '/requirements/1/id',
      },
      {
        code: 'undefined_reference',
        path: 'qa/questions/Q-case-ref.yaml',
        line: 3,
        pointer: '/feature',
      },
      {
        code: 'undefined_reference',
        path: 'qa/questions/Q-case-ref.yaml',
        line: 4,
        pointer: '/requirements/0',
      },
    ]);

    const otherDuplicates = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': [
          'schemaVersion: 1',
          'valueProfile:',
          '  impact:',
          '    1: a',
          '    2: b',
          '    3: c',
          '    4: d',
          '    5: e',
          'allowedEnvironments: []',
          'commonAssumptions: []',
          'exitCriteria:',
          '  - id: EXIT-dup',
          '    statement: s1',
          '    metric: m1',
          '    operator: "<="',
          '    target: 0',
          '    due: "2027-03-31"',
          '  - id: EXIT-DUP',
          '    statement: s2',
          '    metric: m2',
          '    operator: "<="',
          '    target: 0',
          '    due: "2027-03-31"',
        ].join('\n'),
        'qa/features/a.yaml': lightFeature(
          'FEAT-a',
          ['SPEC-a1'],
          [
            'designModes:',
            '  - mode: formal-z3-mr',
            '    id: MODEL-dup',
            '    requirements: [SPEC-a1]',
            '    risks: [RISK-SPEC-a1]',
            '  - mode: structured-model',
            '    id: MODEL-DUP',
            '    requirements: [SPEC-a1]',
            '    risks: [RISK-SPEC-a1]',
            'formalModel: {}',
            'structuredModel: {}',
            'defeaters:',
            '  - id: DEF-dup',
            '    doubt: d1',
            '    requirements: [SPEC-a1]',
            '  - id: DEF-DUP',
            '    doubt: d2',
            '    requirements: [SPEC-a1]',
          ],
        ),
        'qa/questions/Q-1.yaml': [
          'schemaVersion: 1',
          'id: Q-dup',
          'feature: FEAT-a',
          'scope: plan',
          'source: undefined_spec',
          'question: q1',
          'status: open',
        ].join('\n'),
        'qa/questions/Q-2.yaml': [
          'schemaVersion: 1',
          'id: Q-DUP',
          'feature: FEAT-a',
          'scope: plan',
          'source: undefined_spec',
          'question: q2',
          'status: open',
        ].join('\n'),
        'qa/incompleteness/INC-1.yaml': [
          'schemaVersion: 1',
          'id: INC-dup',
          'feature: FEAT-a',
          'scope: plan',
          'description: d1',
          'safetyNet: s1',
          'revisitAt: "2027-03-31"',
          'status: proposed',
        ].join('\n'),
        'qa/incompleteness/INC-2.yaml': [
          'schemaVersion: 1',
          'id: INC-DUP',
          'feature: FEAT-a',
          'scope: plan',
          'description: d2',
          'safetyNet: s2',
          'revisitAt: "2027-03-31"',
          'status: proposed',
        ].join('\n'),
        'qa/decisions/GATE1-1.yaml': [
          'schemaVersion: 1',
          'id: GATE1-dup',
          'gate: gate1',
          'feature: FEAT-a',
          'outcome: approved',
          'decidedBy: rym',
          'decidedAt: "2027-01-10T09:00:00+09:00"',
          'inputHashes: {}',
        ].join('\n'),
        'qa/decisions/GATE1-2.yaml': [
          'schemaVersion: 1',
          'id: GATE1-DUP',
          'gate: gate1',
          'feature: FEAT-a',
          'outcome: approved',
          'decidedBy: rym',
          'decidedAt: "2027-01-10T09:00:00+09:00"',
          'inputHashes: {}',
        ].join('\n'),
        'qa/defects/BUG-1.yaml': [
          'schemaVersion: 1',
          'id: BUG-dup',
          'feature: FEAT-a',
          'status: new',
          'severity: minor',
          'priority: P2',
        ].join('\n'),
        'qa/defects/BUG-2.yaml': [
          'schemaVersion: 1',
          'id: BUG-DUP',
          'feature: FEAT-a',
          'status: new',
          'severity: minor',
          'priority: P2',
        ].join('\n'),
      }),
    );
    expect(summarize(otherDuplicates)).toEqual([
      { code: 'duplicate_id', path: 'qa/decisions/GATE1-2.yaml', line: 2, pointer: '/id' },
      { code: 'duplicate_id', path: 'qa/defects/BUG-2.yaml', line: 2, pointer: '/id' },
      {
        code: 'design_mode_unimplemented',
        path: 'qa/features/a.yaml',
        line: 14,
        pointer: '/designModes/0/mode',
      },
      {
        code: 'design_mode_unimplemented',
        path: 'qa/features/a.yaml',
        line: 18,
        pointer: '/designModes/1/mode',
      },
      {
        code: 'duplicate_id',
        path: 'qa/features/a.yaml',
        line: 19,
        pointer: '/designModes/1/id',
      },
      {
        code: 'duplicate_id',
        path: 'qa/features/a.yaml',
        line: 28,
        pointer: '/defeaters/1/id',
      },
      { code: 'duplicate_id', path: 'qa/incompleteness/INC-2.yaml', line: 2, pointer: '/id' },
      { code: 'duplicate_id', path: 'qa/project.yaml', line: 18, pointer: '/exitCriteria/1/id' },
      { code: 'duplicate_id', path: 'qa/questions/Q-2.yaml', line: 2, pointer: '/id' },
    ]);
  });

  test('detects duplicate featureId, inline session id, GATE2, and GATE12 IDs with exact pointers', async () => {
    const result = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/a.yaml': lightFeature(
          'FEAT-dup',
          ['SPEC-a1'],
          [
            'designModes:',
            '  - mode: exploratory-sbtm',
            '    id: SES-inline-dup',
            '    requirements: [SPEC-a1]',
            '    risks: [RISK-SPEC-a1]',
            '  - mode: exploratory-sbtm',
            '    id: SES-INLINE-DUP',
            '    requirements: [SPEC-a1]',
            '    risks: [RISK-SPEC-a1]',
            'exploratoryCharters:',
            '  SES-inline-dup: {}',
            '  SES-INLINE-DUP: {}',
          ],
        ),
        'qa/features/b.yaml': lightFeature('FEAT-DUP', ['SPEC-b1']),
        'qa/decisions/GATE1-a.yaml': [
          'schemaVersion: 1',
          'id: GATE1-a',
          'gate: gate1',
          'feature: FEAT-dup',
          'outcome: approved',
          'decidedBy: rym',
          'decidedAt: "2027-01-10T09:00:00+09:00"',
          'inputHashes: {}',
        ].join('\n'),
        'qa/decisions/GATE2-1.yaml': [
          'schemaVersion: 1',
          'id: GATE2-dup',
          'gate: gate2',
          'feature: FEAT-dup',
          'outcome: approved',
          'decidedBy: rym',
          'decidedAt: "2027-01-11T09:00:00+09:00"',
          'inputHashes: {}',
          'prerequisiteDecisionId: GATE1-a',
        ].join('\n'),
        'qa/decisions/GATE2-2.yaml': [
          'schemaVersion: 1',
          'id: GATE2-DUP',
          'gate: gate2',
          'feature: FEAT-dup',
          'outcome: approved',
          'decidedBy: rym',
          'decidedAt: "2027-01-12T09:00:00+09:00"',
          'inputHashes: {}',
          'prerequisiteDecisionId: GATE1-a',
        ].join('\n'),
        'qa/decisions/GATE12-1.yaml': [
          'schemaVersion: 1',
          'id: GATE12-dup',
          'gate: "gate1+2"',
          'feature: FEAT-dup',
          'outcome: approved',
          'decidedBy: rym',
          'decidedAt: "2027-01-13T09:00:00+09:00"',
          'inputHashes: {}',
        ].join('\n'),
        'qa/decisions/GATE12-2.yaml': [
          'schemaVersion: 1',
          'id: GATE12-DUP',
          'gate: "gate1+2"',
          'feature: FEAT-dup',
          'outcome: approved',
          'decidedBy: rym',
          'decidedAt: "2027-01-14T09:00:00+09:00"',
          'inputHashes: {}',
        ].join('\n'),
      }),
    );

    expect(summarize(result)).toEqual([
      { code: 'duplicate_id', path: 'qa/decisions/GATE12-2.yaml', line: 2, pointer: '/id' },
      { code: 'duplicate_id', path: 'qa/decisions/GATE2-2.yaml', line: 2, pointer: '/id' },
      {
        code: 'design_mode_unimplemented',
        path: 'qa/features/a.yaml',
        line: 14,
        pointer: '/designModes/0/mode',
      },
      {
        code: 'design_mode_unimplemented',
        path: 'qa/features/a.yaml',
        line: 18,
        pointer: '/designModes/1/mode',
      },
      {
        code: 'duplicate_id',
        path: 'qa/features/a.yaml',
        line: 19,
        pointer: '/designModes/1/id',
      },
      {
        code: 'duplicate_id',
        path: 'qa/features/b.yaml',
        line: 2,
        pointer: '/featureId',
      },
    ]);
  });
});

describe('checkWorkspace: filenames, YAML syntax, malformed files, and sorting', () => {
  test('detects unexpected filenames, case-only duplicate filenames, and non-file entries', async () => {
    const inMemory = await checkWorkspace(
      memoryReader(
        {
          'qa/project.yaml': VALID_PROJECT,
          'qa/features/Auth.yaml': lightFeature('FEAT-auth', ['SPEC-auth-1']),
          'qa/features/auth.yaml': 'not: valid: yaml: [',
          'qa/features/Auth.YAML': 'not parsed',
          'qa/exploratory/wrong.yaml': 'not parsed',
          'qa/questions/q-lower.yaml': 'not parsed',
          'qa/defects/bug-lower.yaml': 'not parsed',
          'qa/incompleteness/inc-lower.yaml': 'not parsed',
          'qa/decisions/gate1-lower.yaml': 'not parsed',
        },
        {
          'qa/features': ['qa/features/subdir', 'qa/features/bad name.yaml'],
        },
      ),
    );

    expect(inMemory.checked).toEqual({
      project: 1,
      features: 1,
      exploratory: 0,
      questions: 0,
      defects: 0,
      incompleteness: 0,
      decisions: 0,
    });
    expect(summarize(inMemory)).toEqual([
      { code: 'unexpected_file', path: 'qa/decisions/gate1-lower.yaml', line: null, pointer: '' },
      { code: 'unexpected_file', path: 'qa/defects/bug-lower.yaml', line: null, pointer: '' },
      { code: 'unexpected_file', path: 'qa/exploratory/wrong.yaml', line: null, pointer: '' },
      { code: 'unexpected_file', path: 'qa/features/Auth.YAML', line: null, pointer: '' },
      { code: 'unexpected_file', path: 'qa/features/auth.yaml', line: null, pointer: '' },
      { code: 'unexpected_file', path: 'qa/features/bad name.yaml', line: null, pointer: '' },
      { code: 'unexpected_file', path: 'qa/features/subdir', line: null, pointer: '' },
      {
        code: 'unexpected_file',
        path: 'qa/incompleteness/inc-lower.yaml',
        line: null,
        pointer: '',
      },
      { code: 'unexpected_file', path: 'qa/questions/q-lower.yaml', line: null, pointer: '' },
    ]);

    const upperInvalidLowerValid = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/Coupon.YAML': 'ignored',
        'qa/features/coupon.yaml': lightFeature('FEAT-coupon', ['SPEC-1']),
      }),
    );
    expect(upperInvalidLowerValid.checked.features).toBe(1);
    expect(summarize(upperInvalidLowerValid)).toEqual([
      { code: 'unexpected_file', path: 'qa/features/Coupon.YAML', line: null, pointer: '' },
    ]);
  });

  test('ignores dotfiles and reports managed-path constraint violations on real disk', async () => {
    const root = await workspaceWith({
      'qa/project.yaml': VALID_PROJECT,
      'qa/features/.DS_Store': 'mac metadata',
      'qa/features/.hidden.yaml': 'hidden',
      'qa/features/valid.yaml': lightFeature('FEAT-valid', ['SPEC-valid-1']),
      'qa/features/has space.yaml': 'bad name',
      'qa/features/-leading.yaml': 'bad name',
      ...(process.platform === 'win32' ? {} : { 'qa/features/con.yaml': 'windows reserved' }),
    });
    await mkdir(join(root, 'qa/features/nested'), { recursive: true });
    if (process.platform !== 'win32') {
      await symlink(join(root, 'qa/features/valid.yaml'), join(root, 'qa/features/link.yaml'));
    }

    const reader = await openArtifactReader(root);
    const result = await checkWorkspace(reader);
    expect(result.checked).toEqual({
      project: 1,
      features: 1,
      exploratory: 0,
      questions: 0,
      defects: 0,
      incompleteness: 0,
      decisions: 0,
    });
    const expectedPaths = [
      'qa/features/-leading.yaml',
      ...(process.platform === 'win32' ? [] : ['qa/features/con.yaml']),
      'qa/features/has space.yaml',
      ...(process.platform === 'win32' ? [] : ['qa/features/link.yaml']),
      'qa/features/nested',
    ];
    expect(summarize(result)).toEqual(
      expectedPaths.map((path) => ({ code: 'unexpected_file', path, line: null, pointer: '' })),
    );
  });

  test('reports Windows reserved filenames as unexpected_file through ArtifactStore on every platform', async () => {
    const root = await workspaceWith({
      'qa/project.yaml': VALID_PROJECT,
      'qa/features/valid.yaml': lightFeature('FEAT-valid', ['SPEC-valid-1']),
    });
    const featuresDir = join(root, 'qa/features');
    const reader = await createArtifactStore(
      root,
      {
        ...nodeFileOps,
        names: async (dir) => {
          const actual = await nodeFileOps.names(dir);
          return dir === featuresDir ? [...actual, 'con.yaml', 'PRN.yaml'] : actual;
        },
      },
      () => false,
    );

    const result = await checkWorkspace(reader);
    expect(result.checked.features).toBe(1);
    expect(summarize(result)).toEqual([
      { code: 'unexpected_file', path: 'qa/features/PRN.yaml', line: null, pointer: '' },
      { code: 'unexpected_file', path: 'qa/features/con.yaml', line: null, pointer: '' },
    ]);
  });

  test('malformed schemaVersion 1 file still exposes its IDs while reporting independent errors', async () => {
    const result = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/broken.yaml': [
          'schemaVersion: 1',
          'featureId: FEAT-broken',
          'title: ""',
          'watchPaths: [src/broken/**]',
          'tailoring: light-brief',
          'requirements:',
          '  - id: SPEC-broken-1',
          '    summary: broken feature valid req',
          '    risk: { impact: 1, probability: 1 }',
        ].join('\n'),
        'qa/questions/Q-ref.yaml': [
          'schemaVersion: 1',
          'id: Q-ref',
          'feature: FEAT-broken',
          'requirements: [SPEC-broken-1]',
          'scope: plan',
          'source: undefined_spec',
          'question: missing answer fields',
          'status: answered',
        ].join('\n'),
      }),
    );

    expect(summarize(result)).toEqual([
      { code: 'invalid_value', path: 'qa/features/broken.yaml', line: 3, pointer: '/title' },
      { code: 'invalid_value', path: 'qa/questions/Q-ref.yaml', line: 1, pointer: '/answer' },
      { code: 'invalid_value', path: 'qa/questions/Q-ref.yaml', line: 1, pointer: '/answeredAt' },
      { code: 'invalid_value', path: 'qa/questions/Q-ref.yaml', line: 1, pointer: '/decidedBy' },
      { code: 'invalid_value', path: 'qa/questions/Q-ref.yaml', line: 1, pointer: '/rationale' },
    ]);

    const wrongVersion = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/v2.yaml': lightFeature('FEAT-v2', ['SPEC-v2-1']).replace(
          'schemaVersion: 1',
          'schemaVersion: 2',
        ),
        'qa/questions/Q-v2.yaml': [
          'schemaVersion: 1',
          'id: Q-v2',
          'feature: FEAT-v2',
          'requirements: [SPEC-v2-1]',
          'scope: plan',
          'source: undefined_spec',
          'question: references unsupported schemaVersion feature',
          'status: open',
        ].join('\n'),
      }),
    );
    expect(summarize(wrongVersion)).toEqual([
      {
        code: 'unsupported_schema_version',
        path: 'qa/features/v2.yaml',
        line: 1,
        pointer: '/schemaVersion',
      },
      { code: 'undefined_reference', path: 'qa/questions/Q-v2.yaml', line: 3, pointer: '/feature' },
      {
        code: 'undefined_reference',
        path: 'qa/questions/Q-v2.yaml',
        line: 4,
        pointer: '/requirements/0',
      },
    ]);
  });

  test('sorts diagnostics by path (code unit), line (null first, numeric ascending), pointer, then code', async () => {
    const result = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/z.yaml': [
          'schemaVersion: 1',
          'featureId: ""',
          'title: numeric line order',
          'watchPaths: [src/z/**]',
          'tailoring: light-brief',
          'requirements:',
          '  - id: SPEC-z1',
          '    summary: ok',
          '    risk: { impact: 1, probability: 1 }',
          'unknownLine10: true',
        ].join('\n'),
        'qa/features/A.yaml': 'not valid: [',
        'qa/features/a.yaml': new Uint8Array([0xff]),
      }),
    );

    expect(summarize(result)).toEqual([
      { code: 'yaml_syntax', path: 'qa/features/A.yaml', line: 1, pointer: '' },
      { code: 'unexpected_file', path: 'qa/features/a.yaml', line: null, pointer: '' },
      { code: 'invalid_value', path: 'qa/features/z.yaml', line: 2, pointer: '/featureId' },
      { code: 'unknown_key', path: 'qa/features/z.yaml', line: 10, pointer: '/unknownLine10' },
    ]);

    const samePathNullAndLine = await checkWorkspace(
      memoryReader(
        {
          'qa/project.yaml': VALID_PROJECT,
          'qa/features/same.yaml': [
            'schemaVersion: 1',
            'featureId: FEAT-same',
            'title: ""',
            'watchPaths: [src/**]',
            'tailoring: light-brief',
            'requirements:',
            '  - id: SPEC-s1',
            '    summary: s1',
            '    risk: { impact: 1, probability: 1 }',
            'extraAtLine10: 1',
          ].join('\n'),
        },
        {
          'qa/features': ['qa/features/same.yaml'],
        },
      ),
    );
    expect(summarize(samePathNullAndLine)).toEqual([
      { code: 'unexpected_file', path: 'qa/features/same.yaml', line: null, pointer: '' },
      { code: 'invalid_value', path: 'qa/features/same.yaml', line: 3, pointer: '/title' },
      { code: 'unknown_key', path: 'qa/features/same.yaml', line: 10, pointer: '/extraAtLine10' },
    ]);
  });

  test('rejects filenames with extra prefixes or suffixes across all Tier 1 directories', async () => {
    const result = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/a.yaml.bak': 'ignored',
        'qa/exploratory/a.md.bak': 'ignored',
        'qa/questions/xQ-1.yaml': 'ignored',
        'qa/questions/Q-1.yaml.bak': 'ignored',
        'qa/defects/xBUG-1.yaml': 'ignored',
        'qa/defects/BUG-1.yaml.bak': 'ignored',
        'qa/incompleteness/xINC-1.yaml': 'ignored',
        'qa/incompleteness/INC-1.yaml.bak': 'ignored',
        'qa/decisions/xGATE1-1.yaml': 'ignored',
        'qa/decisions/GATE1-1.yaml.bak': 'ignored',
      }),
    );

    expect(result.checked).toEqual({
      project: 1,
      features: 0,
      exploratory: 0,
      questions: 0,
      defects: 0,
      incompleteness: 0,
      decisions: 0,
    });
    expect(summarize(result)).toEqual([
      { code: 'unexpected_file', path: 'qa/decisions/GATE1-1.yaml.bak', line: null, pointer: '' },
      { code: 'unexpected_file', path: 'qa/decisions/xGATE1-1.yaml', line: null, pointer: '' },
      { code: 'unexpected_file', path: 'qa/defects/BUG-1.yaml.bak', line: null, pointer: '' },
      { code: 'unexpected_file', path: 'qa/defects/xBUG-1.yaml', line: null, pointer: '' },
      { code: 'unexpected_file', path: 'qa/exploratory/a.md.bak', line: null, pointer: '' },
      { code: 'unexpected_file', path: 'qa/features/a.yaml.bak', line: null, pointer: '' },
      {
        code: 'unexpected_file',
        path: 'qa/incompleteness/INC-1.yaml.bak',
        line: null,
        pointer: '',
      },
      {
        code: 'unexpected_file',
        path: 'qa/incompleteness/xINC-1.yaml',
        line: null,
        pointer: '',
      },
      { code: 'unexpected_file', path: 'qa/questions/Q-1.yaml.bak', line: null, pointer: '' },
      { code: 'unexpected_file', path: 'qa/questions/xQ-1.yaml', line: null, pointer: '' },
    ]);
  });

  test('sorts listed files by code unit regardless of reader order and sorts line: null before line: 1 in both directions', async () => {
    const unsortedCases = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/a.yaml': 'not: valid: [',
        'qa/features/A.yaml': lightFeature('FEAT-A', ['SPEC-dup']),
        'qa/features/c.yaml': lightFeature('FEAT-C', ['SPEC-dup']),
        'qa/features/b.yaml': lightFeature('FEAT-B', ['SPEC-dup']),
      }),
    );

    expect(unsortedCases.checked.features).toBe(3);
    expect(summarize(unsortedCases)).toEqual([
      { code: 'unexpected_file', path: 'qa/features/a.yaml', line: null, pointer: '' },
      { code: 'duplicate_id', path: 'qa/features/b.yaml', line: 8, pointer: '/requirements/0/id' },
      { code: 'duplicate_id', path: 'qa/features/c.yaml', line: 8, pointer: '/requirements/0/id' },
    ]);

    const nullBeforeLine1 = await checkWorkspace(
      memoryReader(
        {
          'qa/project.yaml': VALID_PROJECT,
          'qa/features/scalar.yaml': '"just-a-string"\n',
        },
        {
          'qa/features': ['qa/features/scalar.yaml'],
        },
      ),
    );
    expect(summarize(nullBeforeLine1)).toEqual([
      { code: 'unexpected_file', path: 'qa/features/scalar.yaml', line: null, pointer: '' },
      { code: 'invalid_value', path: 'qa/features/scalar.yaml', line: 1, pointer: '' },
    ]);

    const duplicateListedReader: ArtifactReader = {
      async read(path) {
        if (path === 'qa/project.yaml') return { path, bytes: Buffer.from(VALID_PROJECT, 'utf8') };
        if (path === 'qa/features/scalar.yaml') {
          return { path, bytes: Buffer.from('"just-a-string"\n', 'utf8') };
        }
        return { path, bytes: undefined };
      },
      async list(directory) {
        if (directory === 'qa/features') {
          return {
            path: directory,
            files: ['qa/features/scalar.yaml', 'qa/features/scalar.yaml'] as ManagedPath[],
            unexpected: [],
          };
        }
        return { path: directory, files: [], unexpected: [] };
      },
      async caseVariants() {
        return [];
      },
    };
    const line1BeforeNull = await checkWorkspace(duplicateListedReader);
    expect(summarize(line1BeforeNull)).toEqual([
      { code: 'unexpected_file', path: 'qa/features/scalar.yaml', line: null, pointer: '' },
      { code: 'invalid_value', path: 'qa/features/scalar.yaml', line: 1, pointer: '' },
    ]);
  });

  test('resolves missing nested keys to the nearest ancestor line and missing top-level keys to the root line', async () => {
    const result = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': [
          '# header comment on line 1',
          'schemaVersion: 1',
          'valueProfile:',
          '  impact:',
          '    1: 表示の乱れ',
          '    2: 操作のやり直し',
          '    3: 一部の機能が使えない',
          '    4: 多くの利用者が使えない',
        ].join('\n'),
        'qa/features/nested.yaml': [
          '# comment on line 1',
          'schemaVersion: 1',
          'featureId: FEAT-nested',
          'title: nested parent line',
          'watchPaths: [src/nested/**]',
          'tailoring: light-brief',
          'requirements:',
          '  - id: SPEC-n1',
          '    summary: missing risk object',
        ].join('\n'),
      }),
    );

    expect(summarize(result)).toEqual([
      {
        code: 'invalid_value',
        path: 'qa/features/nested.yaml',
        line: 8,
        pointer: '/requirements/0/risk',
      },
      { code: 'invalid_value', path: 'qa/project.yaml', line: 2, pointer: '/allowedEnvironments' },
      { code: 'invalid_value', path: 'qa/project.yaml', line: 2, pointer: '/commonAssumptions' },
      { code: 'invalid_value', path: 'qa/project.yaml', line: 2, pointer: '/exitCriteria' },
      {
        code: 'invalid_value',
        path: 'qa/project.yaml',
        line: 4,
        pointer: '/valueProfile/impact/5',
      },
    ]);
  });

  test('ignores malformed schemaVersion 1 entries without crashing or registering bogus IDs', async () => {
    const result = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': [
          'schemaVersion: 1',
          'valueProfile:',
          '  impact:',
          '    1: a',
          '    2: b',
          '    3: c',
          '    4: d',
          '    5: e',
          'allowedEnvironments: []',
          'commonAssumptions: []',
          'exitCriteria:',
          '  - null',
          '  - "bad"',
          '  - id: 123',
          '    statement: s1',
          '    metric: m1',
          '    operator: "<="',
          '    target: 0',
          '    due: "2027-03-31"',
          '  - id: SPEC-real',
          '    statement: s2',
          '    metric: m2',
          '    operator: "<="',
          '    target: 0',
          '    due: "2027-03-31"',
        ].join('\n'),
        'qa/features/malformed.yaml': [
          'schemaVersion: 1',
          'featureId: FEAT-mal',
          'title: malformed records',
          'watchPaths: [src/mal/**]',
          'tailoring: light-brief',
          'requirements:',
          '  - null',
          '  - "bad"',
          '  - id: 123',
          '    summary: numeric id',
          '    risk: { impact: 1, probability: 1 }',
          '  - id: FEAT-mal',
          '    summary: wrong prefix id',
          '    risk: { impact: 1, probability: 1 }',
          '  - id: SPEC-real',
          '    summary: valid req',
          '    risk: { impact: 1, probability: 1 }',
          'designModes:',
          '  - null',
          '  - "bad"',
          '  - mode: unknown-mode',
          '    id: MODEL-real',
          '  - mode: unknown-mode',
          '    id: SES-real',
          '  - mode: exploratory-sbtm',
          '    externalCharter: SES-ext-real',
          '    id: SES-real',
          '  - mode: formal-z3-mr',
          '    id: MODEL-real',
          '    requirements: [SPEC-real]',
          '    risks: [RISK-SPEC-real]',
          '  - mode: exploratory-sbtm',
          '    id: SES-real',
          '    requirements: [SPEC-real]',
          '    risks: [RISK-SPEC-real]',
          'formalModel: {}',
          'exploratoryCharters:',
          '  SES-real: {}',
          'defeaters:',
          '  - null',
          '  - "bad"',
          '  - id: 123',
          '    doubt: numeric id',
          '    requirements: [SPEC-real]',
          '  - id: SPEC-real',
          '    doubt: wrong prefix id',
          '    requirements: [SPEC-real]',
        ].join('\n'),
        'qa/exploratory/ext.md': [
          '---',
          'schemaVersion: 1',
          'id: SES-ext-real',
          'feature: FEAT-mal',
          'requirements: [SPEC-real]',
          'risks: [RISK-SPEC-real]',
          '---',
        ].join('\n'),
      }),
    );

    const duplicateCodes = result.diagnostics.filter((d) => d.code === 'duplicate_id');
    expect(duplicateCodes).toEqual([]);
    expect(summarize(result)).toContainEqual({
      code: 'design_mode_unimplemented',
      path: 'qa/features/malformed.yaml',
      line: 28,
      pointer: '/designModes/5/mode',
    });
    expect(summarize(result)).toContainEqual({
      code: 'design_mode_unimplemented',
      path: 'qa/features/malformed.yaml',
      line: 32,
      pointer: '/designModes/6/mode',
    });
  });
});

describe('checkWorkspace: operation before/after scenarios (Section 5)', () => {
  test('1. undefined reference stays undefined_reference after adding comments and changing decision to rejected', async () => {
    const baseFeature = lightFeature('FEAT-order', ['SPEC-order-1']);
    const decision = (outcome: 'approved' | 'rejected') =>
      [
        'schemaVersion: 1',
        'id: GATE1-order',
        'gate: gate1',
        'feature: FEAT-order',
        `outcome: ${outcome}`,
        'decidedBy: rym',
        'decidedAt: "2027-01-16T10:00:00+09:00"',
        'inputHashes:',
        `  qa/features/order.yaml#plan: ${VALID_HASH}`,
        'defeaters: [DEF-missing]',
      ].join('\n');

    const before = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/order.yaml': baseFeature,
        'qa/decisions/GATE1-order.yaml': decision('approved'),
      }),
    );
    const after = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/order.yaml': `# コメント追加\n${baseFeature}`,
        'qa/decisions/GATE1-order.yaml': decision('rejected'),
      }),
    );

    const expected: readonly DiagnosticSummary[] = [
      {
        code: 'undefined_reference',
        path: 'qa/decisions/GATE1-order.yaml',
        line: 10,
        pointer: '/defeaters/0',
      },
    ];
    expect(summarize(before)).toEqual(expected);
    expect(summarize(after)).toEqual(expected);
  });

  test('2. closed incompleteness ledger still reports foreign_reference', async () => {
    const result = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/a.yaml': lightFeature('FEAT-a', ['SPEC-a1']),
        'qa/features/b.yaml': lightFeature('FEAT-b', ['SPEC-b1']),
        'qa/incompleteness/INC-closed-foreign.yaml': [
          'schemaVersion: 1',
          'id: INC-closed-foreign',
          'feature: FEAT-a',
          'scope: plan',
          'requirements: [SPEC-b1]',
          'description: 終了済み台帳の別機能参照',
          'safetyNet: 手動確認',
          'revisitAt: "2027-03-31"',
          'status: closed',
        ].join('\n'),
      }),
    );

    expect(summarize(result)).toEqual([
      {
        code: 'foreign_reference',
        path: 'qa/incompleteness/INC-closed-foreign.yaml',
        line: 5,
        pointer: '/requirements/0',
      },
    ]);
  });

  test('3. resolving a waiver-accepted Defeater and closing its ledger keeps past GATE2 valid', async () => {
    const gate1 = [
      'schemaVersion: 1',
      'id: GATE1-pay',
      'gate: gate1',
      'feature: FEAT-pay',
      'outcome: approved',
      'decidedBy: rym',
      'decidedAt: "2027-01-15T09:00:00+09:00"',
      'inputHashes:',
      `  qa/features/pay.yaml#plan: ${VALID_HASH}`,
    ].join('\n');
    const gate2 = [
      'schemaVersion: 1',
      'id: GATE2-pay',
      'gate: gate2',
      'feature: FEAT-pay',
      'outcome: approved',
      'decidedBy: rym',
      'decidedAt: "2027-01-16T09:00:00+09:00"',
      'inputHashes:',
      `  qa/features/pay.yaml: ${VALID_HASH}`,
      'prerequisiteDecisionId: GATE1-pay',
      'defeaters: [DEF-pay-1]',
      'incompleteness: [INC-pay-1]',
    ].join('\n');

    const before = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/pay.yaml': lightFeature(
          'FEAT-pay',
          ['SPEC-pay-1'],
          [
            'defeaters:',
            '  - id: DEF-pay-1',
            '    doubt: 端数処理',
            '    requirements: [SPEC-pay-1]',
          ],
        ),
        'qa/incompleteness/INC-pay-1.yaml': [
          'schemaVersion: 1',
          'id: INC-pay-1',
          'feature: FEAT-pay',
          'scope: design',
          'defeaters: [DEF-pay-1]',
          'description: 暫定受容',
          'safetyNet: 返金対応',
          'revisitAt: "2027-03-31"',
          'status: approved',
        ].join('\n'),
        'qa/decisions/GATE1-pay.yaml': gate1,
        'qa/decisions/GATE2-pay.yaml': gate2,
      }),
    );
    expect(before.diagnostics).toEqual([]);

    const after = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/pay.yaml': lightFeature(
          'FEAT-pay',
          ['SPEC-pay-1'],
          [
            'defeaters:',
            '  - id: DEF-pay-1',
            '    doubt: 端数処理',
            '    requirements: [SPEC-pay-1]',
            '    resolution: resolved_by_spec_update',
            '    rationale: 仕様を切り捨てに統一した',
          ],
        ),
        'qa/incompleteness/INC-pay-1.yaml': [
          'schemaVersion: 1',
          'id: INC-pay-1',
          'feature: FEAT-pay',
          'scope: design',
          'defeaters: [DEF-pay-1]',
          'description: 暫定受容',
          'safetyNet: 返金対応',
          'revisitAt: "2027-03-31"',
          'status: closed',
        ].join('\n'),
        'qa/decisions/GATE1-pay.yaml': gate1,
        'qa/decisions/GATE2-pay.yaml': gate2,
      }),
    );
    expect(after.diagnostics).toEqual([]);
  });

  test('4. renaming a feature file and reusing the old path keeps past decisions valid', async () => {
    const pastDecision = [
      'schemaVersion: 1',
      'id: GATE1-billing',
      'gate: gate1',
      'feature: FEAT-billing',
      'outcome: approved',
      'decidedBy: rym',
      'decidedAt: "2027-01-15T09:00:00+09:00"',
      'inputHashes:',
      `  qa/features/billing.yaml#plan: ${VALID_HASH}`,
    ].join('\n');

    const before = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/billing.yaml': lightFeature('FEAT-billing', ['SPEC-bill-1']),
        'qa/decisions/GATE1-billing.yaml': pastDecision,
      }),
    );
    expect(before.diagnostics).toEqual([]);

    const after = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/billing-v2.yaml': lightFeature('FEAT-billing', ['SPEC-bill-1']),
        'qa/features/billing.yaml': lightFeature('FEAT-other', ['SPEC-other-1']),
        'qa/decisions/GATE1-billing.yaml': pastDecision,
      }),
    );
    expect(after.diagnostics).toEqual([]);
  });
});

test('reads YAML syntax errors and frontmatter errors from real files via openArtifactReader', async () => {
  const root = await emptyWorkspace();
  await mkdir(join(root, 'qa/features'), { recursive: true });
  await mkdir(join(root, 'qa/exploratory'), { recursive: true });
  await writeFile(join(root, 'qa/project.yaml'), VALID_PROJECT);
  await writeFile(
    join(root, 'qa/features/dup-keys.yaml'),
    'schemaVersion: 1\n1: a\n"1": b\n',
  );
  await writeFile(
    join(root, 'qa/exploratory/unclosed.md'),
    '---\nschemaVersion: 1\nid: SES-1\n',
  );

  const reader = await openArtifactReader(root);
  const result = await checkWorkspace(reader);
  expect(result.checked).toEqual({
    project: 1,
    features: 1,
    exploratory: 1,
    questions: 0,
    defects: 0,
    incompleteness: 0,
    decisions: 0,
  });
  expect(summarize(result)).toEqual([
    { code: 'yaml_syntax', path: 'qa/exploratory/unclosed.md', line: 1, pointer: '' },
    { code: 'yaml_syntax', path: 'qa/features/dup-keys.yaml', line: 3, pointer: '' },
  ]);
});

describe('Codex final review regression cases (H1/H2/M1/M3/M4/M5/L1)', () => {
  test('H1: detects High risk requirement after standalone CR following a comment in light-brief', async () => {
    const crFeature =
      'schemaVersion: 1\rfeatureId: FEAT-cr\rtitle: CR改行テスト\rwatchPaths: [src/cr/**]\rtailoring: light-brief\rrequirements:\r  - {id: REQ-A, summary: a, risk: {impact: 1, probability: 1}} # note\r  - {id: REQ-B, summary: b, risk: {impact: 5, probability: 2}}\r';
    const result = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/cr.yaml': crFeature,
      }),
    );
    expect(summarize(result)).toEqual([
      {
        code: 'light_brief_with_high_risk',
        path: 'qa/features/cr.yaml',
        line: 5,
        pointer: '/tailoring',
      },
    ]);
  });

  test('H2: rejects inexact numeric scalars rounded to integers on integer-constrained fields while keeping exact integers and free real target', async () => {
    const badVersionResult = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT.replace('schemaVersion: 1', 'schemaVersion: 1.00000000000000001'),
        'qa/features/f.yaml': lightFeature('FEAT-f', ['REQ-1']),
      }),
    );
    expect(summarize(badVersionResult)).toEqual([
      {
        code: 'unsupported_schema_version',
        path: 'qa/project.yaml',
        line: 1,
        pointer: '/schemaVersion',
      },
    ]);

    const badIntegers = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/bad-num.yaml': [
          'schemaVersion: 1',
          'featureId: FEAT-num',
          'title: 数値丸め検査',
          'watchPaths: [src/num/**]',
          'tailoring: light-brief',
          'requirements:',
          '  - id: REQ-1',
          '    summary: impact 上限丸め',
          '    risk: { impact: 5.0000000000000001, probability: 1 }',
          '  - id: REQ-2',
          '    summary: impact 下限丸めと probability 丸め',
          '    risk: { impact: 0.9999999999999999999, probability: 2.0000000000000001 }',
          '',
        ].join('\n'),
        'qa/decisions/GATE1-num.yaml': [
          'schemaVersion: 1',
          'id: GATE1-num',
          'gate: gate1',
          'feature: FEAT-num',
          'outcome: approved',
          'decidedBy: rym',
          'decidedAt: "2027-01-16T10:00:00+09:00"',
          'inputHashes: {}',
          'audit:',
          '  role: redteam-auditor',
          '  iterationCount: 1.00000000000000001',
          '  inputHashes: {}',
          '  unresolvedFindings:',
          '    P0: -1e-9999',
          '    P1: 1e-400',
          '    minor: 0.9999999999999999999',
          '',
        ].join('\n'),
        'qa/questions/Q-badver.yaml': [
          'schemaVersion: 1.00000000000000001',
          'id: Q-badver',
          'feature: FEAT-num',
          'scope: plan',
          'source: undefined_spec',
          'question: 質問',
          'status: open',
          '',
        ].join('\n'),
        'qa/exploratory/badver.md': [
          '---',
          'schemaVersion: 1.00000000000000001',
          'id: SES-badver',
          'feature: FEAT-num',
          'requirements: [REQ-1]',
          'risks: [RISK-REQ-1]',
          '---',
          '',
        ].join('\n'),
      }),
    );

    expect(summarize(badIntegers)).toEqual([
      {
        code: 'invalid_value',
        path: 'qa/decisions/GATE1-num.yaml',
        line: 11,
        pointer: '/audit/iterationCount',
      },
      {
        code: 'invalid_value',
        path: 'qa/decisions/GATE1-num.yaml',
        line: 14,
        pointer: '/audit/unresolvedFindings/P0',
      },
      {
        code: 'invalid_value',
        path: 'qa/decisions/GATE1-num.yaml',
        line: 15,
        pointer: '/audit/unresolvedFindings/P1',
      },
      {
        code: 'invalid_value',
        path: 'qa/decisions/GATE1-num.yaml',
        line: 16,
        pointer: '/audit/unresolvedFindings/minor',
      },
      {
        code: 'unsupported_schema_version',
        path: 'qa/exploratory/badver.md',
        line: 2,
        pointer: '/schemaVersion',
      },
      {
        code: 'invalid_value',
        path: 'qa/features/bad-num.yaml',
        line: 9,
        pointer: '/requirements/0/risk/impact',
      },
      {
        code: 'invalid_value',
        path: 'qa/features/bad-num.yaml',
        line: 12,
        pointer: '/requirements/1/risk/impact',
      },
      {
        code: 'invalid_value',
        path: 'qa/features/bad-num.yaml',
        line: 12,
        pointer: '/requirements/1/risk/probability',
      },
      {
        code: 'unsupported_schema_version',
        path: 'qa/questions/Q-badver.yaml',
        line: 1,
        pointer: '/schemaVersion',
      },
    ]);

    const exactAndFreeReal = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': [
          'schemaVersion: 1.0',
          'valueProfile:',
          '  impact:',
          '    1: 低',
          '    2: 小',
          '    3: 中',
          '    4: 大',
          '    5: 致命的',
          'allowedEnvironments: []',
          'commonAssumptions: []',
          'exitCriteria:',
          '  - id: EXIT-01',
          '    statement: 自由実数 target は精度限界を許容する',
          '    metric: latency',
          '    operator: "<="',
          '    target: 1.00000000000000001',
          '    due: "2027-03-31"',
          '  - id: EXIT-02',
          '    statement: 極小指数 target も許容する',
          '    metric: delta',
          '    operator: ">="',
          '    target: -1e-9999',
          '    due: "2027-03-31"',
          '',
        ].join('\n'),
        'qa/features/exact.yaml': [
          'schemaVersion: 1e0',
          'featureId: FEAT-exact',
          'title: 正確な整数表現',
          'watchPaths: [src/exact/**]',
          'tailoring: light-brief',
          'requirements:',
          '  - id: REQ-exact-1',
          '    summary: 正確な小数・指数整数',
          '    risk: { impact: 10e-1, probability: 0.2e1 }',
          '',
        ].join('\n'),
        'qa/decisions/GATE1-exact.yaml': [
          'schemaVersion: 1',
          'id: GATE1-exact',
          'gate: gate1',
          'feature: FEAT-exact',
          'outcome: approved',
          'decidedBy: rym',
          'decidedAt: "2027-01-16T10:00:00+09:00"',
          'inputHashes: {}',
          'audit:',
          '  role: redteam-auditor',
          '  iterationCount: 2.0',
          '  inputHashes: {}',
          '  unresolvedFindings:',
          '    P0: 0.0',
          '    P1: 0',
          '    minor: 10e-1',
          '',
        ].join('\n'),
      }),
    );
    expect(exactAndFreeReal.diagnostics).toEqual([]);
  });

  test('M1: rejects trailing directives after ... and raw control characters in YAML files', async () => {
    const result = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': `${VALID_PROJECT}\n...\n%YAML 1.2\n`,
        'qa/features/ctrl.yaml': lightFeature('FEAT-ctrl', ['REQ-1']).replace(
          'title: FEAT-ctrl の機能',
          'title: "FEAT-ctrl\u0000bad"',
        ),
      }),
    );
    expect(summarize(result)).toEqual([
      { code: 'yaml_syntax', path: 'qa/features/ctrl.yaml', line: 3, pointer: '' },
      { code: 'yaml_syntax', path: 'qa/project.yaml', line: 24, pointer: '' },
    ]);
  });

  test('M3: checks prerequisiteDecisionId kind using recognized gate field before ownership', async () => {
    const makeGate2 = (id: string, feature: string, outcome: 'approved' | 'rejected', prereq: string) =>
      [
        'schemaVersion: 1',
        `id: ${id}`,
        'gate: gate2',
        `feature: ${feature}`,
        `outcome: ${outcome}`,
        'decidedBy: rym',
        'decidedAt: "2027-01-16T10:00:00+09:00"',
        'inputHashes: {}',
        `prerequisiteDecisionId: ${prereq}`,
        '',
      ].join('\n');

    const result = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/a.yaml': lightFeature('FEAT-a', ['REQ-a-1']),
        'qa/features/b.yaml': lightFeature('FEAT-b', ['REQ-b-1']),
        'qa/decisions/GATE1-fake-g2.yaml': [
          'schemaVersion: 1',
          'id: GATE1-fake-g2',
          'gate: gate2',
          'feature: FEAT-a',
          'outcome: rejected',
          'decidedBy: rym',
          'decidedAt: "2027-01-15T09:00:00+09:00"',
          'inputHashes: {}',
          '',
        ].join('\n'),
        'qa/decisions/GATE1-fake-g12.yaml': [
          'schemaVersion: 1',
          'id: GATE1-fake-g12',
          'gate: gate1+2',
          'feature: FEAT-a',
          'outcome: approved',
          'decidedBy: rym',
          'decidedAt: "2027-01-15T09:00:00+09:00"',
          'inputHashes: {}',
          '',
        ].join('\n'),
        'qa/decisions/GATE1-proto.yaml': [
          'schemaVersion: 1',
          'id: GATE1-proto',
          'gate: toString',
          'feature: FEAT-a',
          'outcome: approved',
          'decidedBy: rym',
          'decidedAt: "2027-01-15T09:00:00+09:00"',
          'inputHashes: {}',
          '',
        ].join('\n'),
        'qa/decisions/GATE2-same-approved.yaml': makeGate2(
          'GATE2-same-approved',
          'FEAT-a',
          'approved',
          'GATE1-fake-g2',
        ),
        'qa/decisions/GATE2-same-rejected.yaml': makeGate2(
          'GATE2-same-rejected',
          'FEAT-a',
          'rejected',
          'GATE1-fake-g12',
        ),
        'qa/decisions/GATE2-foreign-approved.yaml': makeGate2(
          'GATE2-foreign-approved',
          'FEAT-b',
          'approved',
          'GATE1-fake-g2',
        ),
        'qa/decisions/GATE2-foreign-rejected.yaml': makeGate2(
          'GATE2-foreign-rejected',
          'FEAT-b',
          'rejected',
          'GATE1-fake-g2',
        ),
        'qa/decisions/GATE2-proto-ref.yaml': makeGate2(
          'GATE2-proto-ref',
          'FEAT-a',
          'approved',
          'GATE1-proto',
        ),
      }),
    );

    expect(summarize(result)).toEqual([
      { code: 'invalid_value', path: 'qa/decisions/GATE1-fake-g12.yaml', line: 2, pointer: '/id' },
      { code: 'invalid_value', path: 'qa/decisions/GATE1-fake-g2.yaml', line: 2, pointer: '/id' },
      { code: 'invalid_value', path: 'qa/decisions/GATE1-proto.yaml', line: 3, pointer: '/gate' },
      {
        code: 'traceability_bypass',
        path: 'qa/decisions/GATE2-foreign-approved.yaml',
        line: 9,
        pointer: '/prerequisiteDecisionId',
      },
      {
        code: 'traceability_bypass',
        path: 'qa/decisions/GATE2-foreign-rejected.yaml',
        line: 9,
        pointer: '/prerequisiteDecisionId',
      },
      {
        code: 'traceability_bypass',
        path: 'qa/decisions/GATE2-proto-ref.yaml',
        line: 9,
        pointer: '/prerequisiteDecisionId',
      },
      {
        code: 'traceability_bypass',
        path: 'qa/decisions/GATE2-same-approved.yaml',
        line: 9,
        pointer: '/prerequisiteDecisionId',
      },
      {
        code: 'traceability_bypass',
        path: 'qa/decisions/GATE2-same-rejected.yaml',
        line: 9,
        pointer: '/prerequisiteDecisionId',
      },
    ]);
  });

  test('M4: checks envelope references on exploratory-sbtm even when id and externalCharter are both missing', async () => {
    const result = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/other.yaml': lightFeature('FEAT-other', ['REQ-other']),
        'qa/features/missing-id.yaml': lightFeature(
          'FEAT-mid',
          ['REQ-1', 'REQ-2'],
          [
            'designModes:',
            '  - mode: exploratory-sbtm',
            '    requirements: [REQ-missing]',
            '    risks: [RISK-REQ-missing]',
            '  - mode: exploratory-sbtm',
            '    requirements: [REQ-1, REQ-2]',
            '    risks: [RISK-REQ-1]',
            '  - mode: exploratory-sbtm',
            '    requirements: [REQ-other]',
            '    risks: [RISK-REQ-other]',
            '  - mode: exploratory-sbtm',
          ],
        ),
      }),
    );

    expect(summarize(result)).toEqual([
      { code: 'invalid_value', path: 'qa/features/missing-id.yaml', line: 19, pointer: '/designModes/0' },
      {
        code: 'undefined_reference',
        path: 'qa/features/missing-id.yaml',
        line: 20,
        pointer: '/designModes/0/requirements/0',
      },
      {
        code: 'undefined_reference',
        path: 'qa/features/missing-id.yaml',
        line: 21,
        pointer: '/designModes/0/risks/0',
      },
      { code: 'invalid_value', path: 'qa/features/missing-id.yaml', line: 22, pointer: '/designModes/1' },
      {
        code: 'traceability_bypass',
        path: 'qa/features/missing-id.yaml',
        line: 24,
        pointer: '/designModes/1/risks',
      },
      { code: 'invalid_value', path: 'qa/features/missing-id.yaml', line: 25, pointer: '/designModes/2' },
      {
        code: 'foreign_reference',
        path: 'qa/features/missing-id.yaml',
        line: 26,
        pointer: '/designModes/2/requirements/0',
      },
      {
        code: 'foreign_reference',
        path: 'qa/features/missing-id.yaml',
        line: 27,
        pointer: '/designModes/2/risks/0',
      },
      { code: 'invalid_value', path: 'qa/features/missing-id.yaml', line: 28, pointer: '/designModes/3' },
    ]);
  });

  test('M5: case-only duplicate IDs still resolve exact references and derived risks without false undefined_reference', async () => {
    const result = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/a.yaml': lightFeature('FEAT-a', ['REQ-x']),
        'qa/features/b.yaml': lightFeature(
          'FEAT-b',
          ['REQ-X'],
          [
            'designModes:',
            '  - mode: formal-z3-mr',
            '    id: MODEL-b',
            '    requirements: [REQ-X]',
            '    risks: [RISK-REQ-X]',
            'formalModel: {}',
          ],
        ),
        'qa/questions/Q-b.yaml': [
          'schemaVersion: 1',
          'id: Q-b',
          'feature: FEAT-b',
          'requirements: [REQ-X]',
          'scope: plan',
          'source: undefined_spec',
          'question: 正確な大文字小文字で参照',
          'status: open',
          '',
        ].join('\n'),
        'qa/questions/Q-a-foreign.yaml': [
          'schemaVersion: 1',
          'id: Q-a-foreign',
          'feature: FEAT-a',
          'requirements: [REQ-X]',
          'scope: plan',
          'source: undefined_spec',
          'question: 別機能の大文字 ID を参照',
          'status: open',
          '',
        ].join('\n'),
      }),
    );

    expect(summarize(result)).toEqual([
      { code: 'duplicate_id', path: 'qa/features/b.yaml', line: 8, pointer: '/requirements/0/id' },
      {
        code: 'design_mode_unimplemented',
        path: 'qa/features/b.yaml',
        line: 14,
        pointer: '/designModes/0/mode',
      },
      {
        code: 'foreign_reference',
        path: 'qa/questions/Q-a-foreign.yaml',
        line: 4,
        pointer: '/requirements/0',
      },
    ]);
  });

  test('L1: reports non-regular qa/project.yaml as unexpected_file while preserving exit-3 conflicts and I/O errors', async () => {
    const dirRoot = await emptyWorkspace();
    await mkdir(join(dirRoot, 'qa/project.yaml'), { recursive: true });
    await mkdir(join(dirRoot, 'qa/features'), { recursive: true });
    await writeFile(
      join(dirRoot, 'qa/features/light.yaml'),
      lightFeature('FEAT-light', ['REQ-1']),
    );

    const dirResult = await checkWorkspace(await openArtifactReader(dirRoot));
    expect(dirResult.checked).toEqual({
      project: 0,
      features: 1,
      exploratory: 0,
      questions: 0,
      defects: 0,
      incompleteness: 0,
      decisions: 0,
    });
    expect(summarize(dirResult)).toEqual([
      { code: 'unexpected_file', path: 'qa/project.yaml', line: null, pointer: '' },
    ]);

    const parentConflictReader: ArtifactReader = {
      async read() {
        throw new OperationError('WORKSPACE_CONFLICT', 'qa が通常のディレクトリではありません。', {
          path: 'qa',
        });
      },
      async list(directory) {
        return { path: directory, files: [], unexpected: [] };
      },
      async caseVariants() {
        return [];
      },
    };
    await expect(checkWorkspace(parentConflictReader)).rejects.toThrow(OperationError);

    const otherCodeReader: ArtifactReader = {
      async read() {
        throw new OperationError('WRITE_FAILED', 'failed', { path: 'qa/project.yaml' });
      },
      async list(directory) {
        return { path: directory, files: [], unexpected: [] };
      },
      async caseVariants() {
        return [];
      },
    };
    await expect(checkWorkspace(otherCodeReader)).rejects.toThrow(OperationError);

    const ioErrorReader: ArtifactReader = {
      async read() {
        throw new Error('EACCES');
      },
      async list(directory) {
        return { path: directory, files: [], unexpected: [] };
      },
      async caseVariants() {
        return [];
      },
    };
    await expect(checkWorkspace(ioErrorReader)).rejects.toThrow('EACCES');
  });

  test('M7: detects case-only sibling of qa/project.yaml on case-sensitive filesystems without inspecting unknown directories', async () => {
    const root = await workspaceWith({
      'qa/project.yaml': VALID_PROJECT,
      'qa/features/light.yaml': lightFeature('FEAT-light', ['REQ-1']),
    });
    const store = await createArtifactStore(
      root,
      {
        ...nodeFileOps,
        names: async (directory) =>
          directory === join(root, 'qa')
            ? ['project.yaml', 'Project.yaml', 'unknown-dir', 'features']
            : nodeFileOps.names(directory),
      },
      () => false,
    );

    const result = await checkWorkspace(store);
    expect(result.checked.project).toBe(1);
    expect(summarize(result)).toEqual([
      { code: 'unexpected_file', path: 'qa/Project.yaml', line: null, pointer: '' },
    ]);
  });

  test('M-R3-1: reports identical project_missing and unexpected_file when only qa/Project.yaml exists across case-insensitive and case-sensitive filesystems', async () => {
    const root = await workspaceWith({
      'qa/Project.yaml': VALID_PROJECT,
      'qa/features/light.yaml': lightFeature('FEAT-light', ['REQ-1']),
    });
    const projectUpper = join(root, 'qa/Project.yaml');
    const projectLower = join(root, 'qa/project.yaml');

    const insensitiveStore = await createArtifactStore(
      root,
      {
        ...nodeFileOps,
        kind: (p) => nodeFileOps.kind(p === projectLower ? projectUpper : p),
        actualName: (p) => (p === projectLower ? Promise.resolve('Project.yaml') : nodeFileOps.actualName(p)),
        read: (p) => nodeFileOps.read(p === projectLower ? projectUpper : p),
        names: async (directory) =>
          directory === join(root, 'qa') ? ['Project.yaml', 'features'] : nodeFileOps.names(directory),
      },
      () => false,
    );
    const sensitiveStore = await createArtifactStore(
      root,
      {
        ...nodeFileOps,
        kind: (p) => (p === projectLower ? Promise.resolve('absent') : nodeFileOps.kind(p)),
        read: (p) => (p === projectLower ? Promise.resolve(undefined) : nodeFileOps.read(p)),
        names: async (directory) =>
          directory === join(root, 'qa') ? ['Project.yaml', 'features'] : nodeFileOps.names(directory),
      },
      () => false,
    );

    const expected = [
      { code: 'unexpected_file', path: 'qa/Project.yaml', line: null, pointer: '' },
      { code: 'project_missing', path: 'qa/project.yaml', line: null, pointer: '' },
    ];
    expect(summarize(await checkWorkspace(insensitiveStore))).toEqual(expected);
    expect(summarize(await checkWorkspace(sensitiveStore))).toEqual(expected);

    const parentCaseConflictReader: ArtifactReader = {
      async read() {
        throw new OperationError('WORKSPACE_CONFLICT', 'QA conflict', { path: 'QA' });
      },
      async list(directory) {
        return { path: directory, files: [], unexpected: [] };
      },
      async caseVariants() {
        return [];
      },
    };
    await expect(checkWorkspace(parentCaseConflictReader)).rejects.toThrow(OperationError);

    const noPathConflictReader: ArtifactReader = {
      async read() {
        throw new OperationError('WORKSPACE_CONFLICT', 'missing path detail');
      },
      async list(directory) {
        return { path: directory, files: [], unexpected: [] };
      },
      async caseVariants() {
        return [];
      },
    };
    await expect(checkWorkspace(noPathConflictReader)).rejects.toThrow(OperationError);
  });

  test('reports identical diagnostics when only non-regular qa/Project.yaml (directory or symlink) exists across filesystems', async () => {
    const dirRoot = await emptyWorkspace();
    await mkdir(join(dirRoot, 'qa/Project.yaml'), { recursive: true });
    await mkdir(join(dirRoot, 'qa/features'), { recursive: true });
    await writeFile(join(dirRoot, 'qa/features/light.yaml'), lightFeature('FEAT-light', ['REQ-1']));
    const projectLower = join(dirRoot, 'qa/project.yaml');
    const projectUpper = join(dirRoot, 'qa/Project.yaml');
    const expected = [
      { code: 'unexpected_file', path: 'qa/Project.yaml', line: null, pointer: '' },
      { code: 'project_missing', path: 'qa/project.yaml', line: null, pointer: '' },
    ];

    const insensitiveDirStore = await createArtifactStore(
      dirRoot,
      {
        ...nodeFileOps,
        kind: (p) => (p === projectLower ? Promise.resolve('directory') : nodeFileOps.kind(p)),
        actualName: (p) =>
          p === projectLower
            ? Promise.reject(new Error('actualName must not be called for non-regular entries'))
            : nodeFileOps.actualName(p),
        names: async (directory) =>
          directory === join(dirRoot, 'qa') ? ['Project.yaml', 'features'] : nodeFileOps.names(directory),
      },
      () => false,
    );
    const sensitiveDirStore = await createArtifactStore(
      dirRoot,
      {
        ...nodeFileOps,
        kind: (p) => (p === projectLower ? Promise.resolve('absent') : nodeFileOps.kind(p)),
        read: (p) => (p === projectLower ? Promise.resolve(undefined) : nodeFileOps.read(p)),
        names: async (directory) =>
          directory === join(dirRoot, 'qa') ? ['Project.yaml', 'features'] : nodeFileOps.names(directory),
      },
      () => false,
    );
    expect(summarize(await checkWorkspace(insensitiveDirStore))).toEqual(expected);
    expect(summarize(await checkWorkspace(sensitiveDirStore))).toEqual(expected);

    const insensitiveSymlinkStore = await createArtifactStore(
      dirRoot,
      {
        ...nodeFileOps,
        kind: (p) =>
          p === projectLower || p === projectUpper ? Promise.resolve('other') : nodeFileOps.kind(p),
        actualName: (p) =>
          p === projectLower
            ? Promise.reject(new Error('actualName must not follow symlinks'))
            : nodeFileOps.actualName(p),
        names: async (directory) =>
          directory === join(dirRoot, 'qa') ? ['Project.yaml', 'features'] : nodeFileOps.names(directory),
      },
      () => false,
    );
    const sensitiveSymlinkStore = await createArtifactStore(
      dirRoot,
      {
        ...nodeFileOps,
        kind: (p) =>
          p === projectLower
            ? Promise.resolve('absent')
            : p === projectUpper
              ? Promise.resolve('other')
              : nodeFileOps.kind(p),
        read: (p) => (p === projectLower ? Promise.resolve(undefined) : nodeFileOps.read(p)),
        names: async (directory) =>
          directory === join(dirRoot, 'qa') ? ['Project.yaml', 'features'] : nodeFileOps.names(directory),
      },
      () => false,
    );
    expect(summarize(await checkWorkspace(insensitiveSymlinkStore))).toEqual(expected);
    expect(summarize(await checkWorkspace(sensitiveSymlinkStore))).toEqual(expected);

    // 親ディレクトリ自体が大文字違いの非ディレクトリ（QA ファイル）なら exit 3 相当の WORKSPACE_CONFLICT のままにする。
    const parentVariantStore = await createArtifactStore(
      dirRoot,
      {
        ...nodeFileOps,
        kind: (p) => (p === join(dirRoot, 'qa') ? Promise.resolve('file') : nodeFileOps.kind(p)),
        names: async (directory) => (directory === dirRoot ? ['QA'] : []),
      },
      () => false,
    );
    await expect(checkWorkspace(parentVariantStore)).rejects.toMatchObject({
      code: 'WORKSPACE_CONFLICT',
      message: 'QA と qa は、大文字と小文字だけが違います。qa に名前を変えてください。',
      details: { path: 'QA' },
    });

    // 正しい綴りの非通常 qa/project.yaml と大小文字違い qa/Project.yaml が共存する場合は両方 unexpected_file になる。
    const bothPresentStore = await createArtifactStore(
      dirRoot,
      {
        ...nodeFileOps,
        kind: (p) => (p === projectLower ? Promise.resolve('directory') : nodeFileOps.kind(p)),
        names: async (directory) =>
          directory === join(dirRoot, 'qa')
            ? ['project.yaml', 'Project.yaml', 'features']
            : nodeFileOps.names(directory),
      },
      () => false,
    );
    expect(summarize(await checkWorkspace(bothPresentStore))).toEqual([
      { code: 'unexpected_file', path: 'qa/Project.yaml', line: null, pointer: '' },
      { code: 'unexpected_file', path: 'qa/project.yaml', line: null, pointer: '' },
    ]);

    // 確認中にエントリが消えて親一覧に大小文字違いも見つからない場合は qa/project.yaml の unexpected_file へフォールバックする。
    const vanishedStore = await createArtifactStore(
      dirRoot,
      {
        ...nodeFileOps,
        kind: (p) => (p === projectLower ? Promise.resolve('directory') : nodeFileOps.kind(p)),
        names: async (directory) =>
          directory === join(dirRoot, 'qa') ? ['other.yaml', 'features'] : nodeFileOps.names(directory),
      },
      () => false,
    );
    expect(summarize(await checkWorkspace(vanishedStore))).toEqual([
      { code: 'unexpected_file', path: 'qa/project.yaml', line: null, pointer: '' },
    ]);
  });

  test('does not emit spurious undeclared_design_model on duplicate external charter IDs declared by both features', async () => {
    const charterFor = (featureId: string, reqId: string) =>
      [
        '---',
        'schemaVersion: 1',
        'id: SES-shared',
        `feature: ${featureId}`,
        `requirements: [${reqId}]`,
        `risks: [RISK-${reqId}]`,
        '---',
        '',
      ].join('\n');
    const featureWithShared = (featureId: string, reqId: string) =>
      lightFeature(featureId, [reqId], [
        'designModes:',
        '  - mode: exploratory-sbtm',
        '    externalCharter: SES-shared',
      ]);

    const firstOrder = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/a.yaml': featureWithShared('FEAT-a', 'SPEC-a1'),
        'qa/features/b.yaml': featureWithShared('FEAT-b', 'SPEC-b1'),
        'qa/exploratory/a.md': charterFor('FEAT-a', 'SPEC-a1'),
        'qa/exploratory/b.md': charterFor('FEAT-b', 'SPEC-b1'),
      }),
    );
    expect(summarize(firstOrder)).toEqual([
      { code: 'duplicate_id', path: 'qa/exploratory/b.md', line: 3, pointer: '/id' },
      {
        code: 'design_mode_unimplemented',
        path: 'qa/features/a.yaml',
        line: 14,
        pointer: '/designModes/0/mode',
      },
      {
        code: 'foreign_reference',
        path: 'qa/features/b.yaml',
        line: 15,
        pointer: '/designModes/0/externalCharter',
      },
    ]);

    const swappedOrder = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/a.yaml': featureWithShared('FEAT-a', 'SPEC-a1'),
        'qa/features/b.yaml': featureWithShared('FEAT-b', 'SPEC-b1'),
        'qa/exploratory/a.md': charterFor('FEAT-b', 'SPEC-b1'),
        'qa/exploratory/b.md': charterFor('FEAT-a', 'SPEC-a1'),
      }),
    );
    expect(summarize(swappedOrder)).toEqual([
      { code: 'duplicate_id', path: 'qa/exploratory/b.md', line: 3, pointer: '/id' },
      {
        code: 'foreign_reference',
        path: 'qa/features/a.yaml',
        line: 15,
        pointer: '/designModes/0/externalCharter',
      },
      {
        code: 'design_mode_unimplemented',
        path: 'qa/features/b.yaml',
        line: 14,
        pointer: '/designModes/0/mode',
      },
    ]);
  });

  test('continues checking other files when one YAML file exceeds nesting depth (depth = 7200)', async () => {
    const deepFeature = `schemaVersion: 1\nextra: ${'['.repeat(7200)}1${']'.repeat(7200)}\n`;
    const result = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/a.yaml': deepFeature,
        'qa/features/b.yaml': [
          'schemaVersion: 1',
          'featureId: FEAT-b',
          'title: high risk in light-brief',
          'watchPaths: [src/b/**]',
          'tailoring: light-brief',
          'requirements:',
          '  - id: REQ-b1',
          '    summary: high risk',
          '    risk: { impact: 5, probability: 2 }',
          '',
        ].join('\n'),
      }),
    );

    expect(summarize(result)).toEqual([
      { code: 'yaml_syntax', path: 'qa/features/a.yaml', line: 2, pointer: '' },
      {
        code: 'light_brief_with_high_risk',
        path: 'qa/features/b.yaml',
        line: 5,
        pointer: '/tailoring',
      },
    ]);
  });

  test('checks prerequisiteDecisionId references even when gate value has a typo (not gate1 / gate1+2)', async () => {
    const result = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/a.yaml': lightFeature('FEAT-a', ['REQ-a1']),
        'qa/decisions/GATE2-typo.yaml': [
          'schemaVersion: 1',
          'id: GATE2-typo',
          'gate: gate22',
          'feature: FEAT-a',
          'outcome: rejected',
          'decidedBy: rym',
          'decidedAt: "2027-01-16T10:00:00+09:00"',
          'inputHashes: {}',
          'prerequisiteDecisionId: GATE1-missing',
          '',
        ].join('\n'),
        'qa/decisions/GATE2-typo-no-prereq.yaml': [
          'schemaVersion: 1',
          'id: GATE2-typo-no-prereq',
          'gate: gate22',
          'feature: FEAT-a',
          'outcome: rejected',
          'decidedBy: rym',
          'decidedAt: "2027-01-16T10:00:00+09:00"',
          'inputHashes: {}',
          '',
        ].join('\n'),
        'qa/decisions/GATE12-extra-prereq.yaml': [
          'schemaVersion: 1',
          'id: GATE12-extra-prereq',
          'gate: gate1+2',
          'feature: FEAT-a',
          'outcome: approved',
          'decidedBy: rym',
          'decidedAt: "2027-01-16T10:00:00+09:00"',
          'inputHashes: {}',
          'prerequisiteDecisionId: GATE1-missing',
          '',
        ].join('\n'),
      }),
    );

    expect(summarize(result)).toEqual([
      {
        code: 'invalid_value',
        path: 'qa/decisions/GATE12-extra-prereq.yaml',
        line: 9,
        pointer: '/prerequisiteDecisionId',
      },
      { code: 'invalid_value', path: 'qa/decisions/GATE2-typo-no-prereq.yaml', line: 3, pointer: '/gate' },
      { code: 'invalid_value', path: 'qa/decisions/GATE2-typo.yaml', line: 3, pointer: '/gate' },
      {
        code: 'undefined_reference',
        path: 'qa/decisions/GATE2-typo.yaml',
        line: 9,
        pointer: '/prerequisiteDecisionId',
      },
    ]);
  });

  test('L-R3-3 and L-R3-4: omits foreign_reference when target feature is missing and requires gate === gate1 for prerequisiteDecisionId', async () => {
    const result = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT,
        'qa/features/a.yaml': lightFeature('FEAT-a', ['REQ-1']),
        'qa/questions/Q-missing-feature.yaml': [
          'schemaVersion: 1',
          'id: Q-missing-feature',
          'scope: plan',
          'source: undefined_spec',
          'question: 所属欠落の質問',
          'status: open',
          '',
        ].join('\n'),
        'qa/decisions/GATE1-bad-gate.yaml': [
          'schemaVersion: 1',
          'id: GATE1-bad-gate',
          'gate: gate3',
          'feature: FEAT-a',
          'outcome: approved',
          'decidedBy: rym',
          'decidedAt: "2027-01-15T09:00:00+09:00"',
          'inputHashes: {}',
          '',
        ].join('\n'),
        'qa/decisions/GATE1-bad-id.yaml': [
          'schemaVersion: 1',
          'id: FEAT-a',
          'gate: gate1',
          'feature: FEAT-a',
          'outcome: approved',
          'decidedBy: rym',
          'decidedAt: "2027-01-15T09:00:00+09:00"',
          'inputHashes: {}',
          '',
        ].join('\n'),
        'qa/decisions/GATE2-refs.yaml': [
          'schemaVersion: 1',
          'id: GATE2-refs',
          'gate: gate2',
          'feature: FEAT-a',
          'outcome: approved',
          'decidedBy: rym',
          'decidedAt: "2027-01-16T10:00:00+09:00"',
          'inputHashes: {}',
          'prerequisiteDecisionId: GATE1-bad-gate',
          'questions: [Q-missing-feature]',
          '',
        ].join('\n'),
      }),
    );

    expect(summarize(result)).toEqual([
      { code: 'invalid_value', path: 'qa/decisions/GATE1-bad-gate.yaml', line: 3, pointer: '/gate' },
      { code: 'invalid_value', path: 'qa/decisions/GATE1-bad-id.yaml', line: 2, pointer: '/id' },
      {
        code: 'traceability_bypass',
        path: 'qa/decisions/GATE2-refs.yaml',
        line: 9,
        pointer: '/prerequisiteDecisionId',
      },
      {
        code: 'traceability_bypass',
        path: 'qa/questions/Q-missing-feature.yaml',
        line: 1,
        pointer: '/feature',
      },
    ]);
  });

  test('M8/M9/M10/L3/L4: rejects empty verbatim tag, Unicode NEL safetyNet, invalid inputHashes keys, non-object design bodies, and accepts minute-precision revisitAt', async () => {
    const result = await checkWorkspace(
      memoryReader({
        'qa/project.yaml': VALID_PROJECT.replace('schemaVersion: 1', 'schemaVersion: !<> 1'),
        'qa/features/nonobj.yaml': lightFeature(
          'FEAT-nonobj',
          ['REQ-1'],
          [
            'designModes:',
            '  - mode: formal-z3-mr',
            '    id: MODEL-f',
            '    requirements: [REQ-1]',
            '    risks: [RISK-REQ-1]',
            '  - mode: structured-model',
            '    id: MODEL-s',
            '    requirements: [REQ-1]',
            '    risks: [RISK-REQ-1]',
            '  - mode: exploratory-sbtm',
            '    id: SES-e',
            '    requirements: [REQ-1]',
            '    risks: [RISK-REQ-1]',
            'formalModel: []',
            'structuredModel: 123',
            'exploratoryCharters:',
            '  SES-e: []',
          ],
        ),
        'qa/incompleteness/INC-nel.yaml': [
          'schemaVersion: 1',
          'id: INC-nel',
          'feature: FEAT-nonobj',
          'scope: plan',
          'description: 空白安全網の検証',
          'safetyNet: "\\N"',
          'revisitAt: "2027-12-01T13:00+09:00"',
          'status: proposed',
          '',
        ].join('\n'),
        'qa/decisions/GATE1-keys.yaml': [
          'schemaVersion: 1',
          'id: GATE1-keys',
          'gate: gate1',
          'feature: FEAT-nonobj',
          'outcome: approved',
          'decidedBy: rym',
          'decidedAt: "2027-12-01T13:00+09:00"',
          'inputHashes:',
          `  "\\0": ${VALID_HASH}`,
          `  "#plan": ${VALID_HASH}`,
          '',
        ].join('\n'),
      }),
    );

    expect(summarize(result)).toEqual([
      {
        code: 'invalid_value',
        path: 'qa/decisions/GATE1-keys.yaml',
        line: 9,
        pointer: '/inputHashes/\0',
      },
      {
        code: 'invalid_value',
        path: 'qa/decisions/GATE1-keys.yaml',
        line: 10,
        pointer: '/inputHashes/#plan',
      },
      {
        code: 'design_mode_unimplemented',
        path: 'qa/features/nonobj.yaml',
        line: 14,
        pointer: '/designModes/0/mode',
      },
      {
        code: 'design_mode_unimplemented',
        path: 'qa/features/nonobj.yaml',
        line: 18,
        pointer: '/designModes/1/mode',
      },
      {
        code: 'design_mode_unimplemented',
        path: 'qa/features/nonobj.yaml',
        line: 22,
        pointer: '/designModes/2/mode',
      },
      {
        code: 'invalid_value',
        path: 'qa/features/nonobj.yaml',
        line: 26,
        pointer: '/formalModel',
      },
      {
        code: 'invalid_value',
        path: 'qa/features/nonobj.yaml',
        line: 27,
        pointer: '/structuredModel',
      },
      {
        code: 'invalid_value',
        path: 'qa/features/nonobj.yaml',
        line: 29,
        pointer: '/exploratoryCharters/SES-e',
      },
      {
        code: 'invalid_value',
        path: 'qa/incompleteness/INC-nel.yaml',
        line: 6,
        pointer: '/safetyNet',
      },
      {
        code: 'yaml_syntax',
        path: 'qa/project.yaml',
        line: 1,
        pointer: '',
      },
    ]);
  });
});
