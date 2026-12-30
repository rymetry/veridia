import { describe, expect, test } from 'vitest';
import {
  EXIT_OPERATORS,
  parseProject,
  SCHEMA_VERSION,
  type ExitOperator,
  type ProjectConfig,
} from '../src/index.ts';

function validProject(): ProjectConfig {
  return {
    schemaVersion: SCHEMA_VERSION,
    valueProfile: {
      impact: {
        '1': '表示の乱れ',
        '2': '操作のやり直し',
        '3': '一部の機能が使えない',
        '4': '多くの利用者が使えない',
        '5': '金額の誤請求',
      },
    },
    allowedEnvironments: [
      { key: 'staging', urls: ['https://staging.example.com'] },
      { key: 'preview', urls: ['https://preview-1.example.com', 'https://preview-2.example.com'] },
    ],
    commonAssumptions: ['決済代行会社の応答は正しい'],
    exitCriteria: [
      {
        id: 'EXIT-01',
        statement: 'High の不具合が残っていない',
        metric: 'open-high-defects',
        operator: '<=',
        target: 0,
        due: '2027-03-31',
      },
    ],
  };
}

describe('parseProject', () => {
  test('exports all 5 EXIT operators', () => {
    expect(EXIT_OPERATORS).toEqual(['<', '<=', '==', '>=', '>']);
  });

  test('accepts a valid project config and preserves all fields', () => {
    const input = validProject();
    expect(parseProject(input)).toEqual({ ok: true, value: input });
  });

  test('accepts empty allowedEnvironments, commonAssumptions, and exitCriteria arrays', () => {
    const input: ProjectConfig = {
      ...validProject(),
      allowedEnvironments: [],
      commonAssumptions: [],
      exitCriteria: [],
    };
    expect(parseProject(input)).toEqual({ ok: true, value: input });
  });

  test('accepts all 5 EXIT operators and finite targets including negative and fractional values', () => {
    const targets: readonly [ExitOperator, number][] = [
      ['<', 1],
      ['<=', 0],
      ['==', 100],
      ['>=', -2.5],
      ['>', 99.95],
    ];
    expect(targets.length).toBe(EXIT_OPERATORS.length);
    for (const [operator, target] of targets) {
      const input: ProjectConfig = {
        ...validProject(),
        exitCriteria: [
          {
            id: 'EXIT-op',
            statement: `metric ${operator} ${target}`,
            metric: 'coverage-ratio',
            operator,
            target,
            due: '2028-02-29',
          },
        ],
      };
      expect(parseProject(input)).toEqual({ ok: true, value: input });
    }
  });

  test.each([
    ['null', null],
    ['undefined', undefined],
    ['array', []],
    ['string', 'project'],
    ['number', 123],
    ['boolean', true],
  ])('rejects non-record top-level input: %s', (_, raw) => {
      expect(parseProject(raw)).toEqual({
        ok: false,
        problems: [
          {
            code: 'invalid_value',
            pointer: '',
            message: 'オブジェクトである必要があります',
          },
        ],
      });
    },
  );

  test.each([
    ['missing', (() => { const { schemaVersion: _, ...rest } = validProject(); return rest; })()],
    ['version 0', { ...validProject(), schemaVersion: 0 }],
    ['version 2', { ...validProject(), schemaVersion: 2 }],
    ['string version', { ...validProject(), schemaVersion: '1' }],
  ])('rejects unsupported schemaVersion: %s', (_, raw) => {
    expect(parseProject(raw)).toEqual({
      ok: false,
      problems: [
        {
          code: 'unsupported_schema_version',
          pointer: '/schemaVersion',
          message: 'schemaVersion は 1 である必要があります',
        },
      ],
    });
  });

  test('rejects init-only project.yaml missing all 4 required sections', () => {
    const parsed = parseProject({ schemaVersion: SCHEMA_VERSION });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/valueProfile' },
        { code: 'invalid_value', pointer: '/allowedEnvironments' },
        { code: 'invalid_value', pointer: '/commonAssumptions' },
        { code: 'invalid_value', pointer: '/exitCriteria' },
      ]);
    }
  });

  test.each([
    'valueProfile',
    'allowedEnvironments',
    'commonAssumptions',
    'exitCriteria',
  ] as const)('rejects project missing %s', (field) => {
    const copy: Record<string, unknown> = { ...validProject() };
    delete copy[field];
    const parsed = parseProject(copy);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: `/${field}` },
      ]);
    }
  });

  test('rejects missing impact level key and extra impact level key', () => {
    const missingKey = {
      ...validProject(),
      valueProfile: {
        impact: {
          '1': 'a',
          '2': 'b',
          '3': 'c',
          '4': 'd',
        },
      },
    };
    const missingParsed = parseProject(missingKey);
    expect(missingParsed.ok).toBe(false);
    if (!missingParsed.ok) {
      expect(missingParsed.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/valueProfile/impact/5' },
      ]);
    }

    const extraKey = {
      ...validProject(),
      valueProfile: {
        impact: {
          ...validProject().valueProfile.impact,
          '6': '想定外',
        },
      },
    };
    const extraParsed = parseProject(extraKey);
    expect(extraParsed.ok).toBe(false);
    if (!extraParsed.ok) {
      expect(extraParsed.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'unknown_key', pointer: '/valueProfile/impact/6' },
      ]);
    }
  });

  test('rejects blank impact description', () => {
    const parsed = parseProject({
      ...validProject(),
      valueProfile: {
        impact: {
          ...validProject().valueProfile.impact,
          '3': '   ',
        },
      },
    });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/valueProfile/impact/3' },
      ]);
    }
  });

  test('rejects duplicate allowedEnvironments key even when another field also fails', () => {
    const parsed = parseProject({
      ...validProject(),
      allowedEnvironments: [
        { key: 'staging', urls: [] },
        { key: 'staging', urls: ['https://staging-2.example.com'] },
        { key: 'staging', urls: ['https://staging-3.example.com'] },
      ],
    });
    expect(parsed).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/allowedEnvironments/0/urls',
          message: '1 件以上の URL が必要です',
        },
        {
          code: 'invalid_value',
          pointer: '/allowedEnvironments/1/key',
          message: '環境キーが重複しています',
        },
        {
          code: 'invalid_value',
          pointer: '/allowedEnvironments/2/key',
          message: '環境キーが重複しています',
        },
      ],
    });
  });

  test('does not report duplicate key errors for repeated blank or malformed environment entries', () => {
    const parsed = parseProject({
      ...validProject(),
      allowedEnvironments: [
        { key: '', urls: ['https://a.example'] },
        { key: '', urls: ['https://b.example'] },
      ],
    });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/allowedEnvironments/0/key' },
        { code: 'invalid_value', pointer: '/allowedEnvironments/1/key' },
      ]);
    }
  });

  test.each([
    ['empty urls', { allowedEnvironments: [{ key: 'staging', urls: [] }] }, '/allowedEnvironments/0/urls'],
    ['blank url', { allowedEnvironments: [{ key: 'staging', urls: ['  '] }] }, '/allowedEnvironments/0/urls/0'],
    ['blank environment key', { allowedEnvironments: [{ key: '', urls: ['https://a.example'] }] }, '/allowedEnvironments/0/key'],
    ['blank assumption', { commonAssumptions: ['valid', ' '] }, '/commonAssumptions/1'],
    ['invalid EXIT id prefix', { exitCriteria: [{ ...validProject().exitCriteria[0]!, id: 'REQ-01' }] }, '/exitCriteria/0/id'],
    ['empty EXIT id body', { exitCriteria: [{ ...validProject().exitCriteria[0]!, id: 'EXIT-' }] }, '/exitCriteria/0/id'],
    ['blank EXIT statement', { exitCriteria: [{ ...validProject().exitCriteria[0]!, statement: '' }] }, '/exitCriteria/0/statement'],
    ['blank EXIT metric', { exitCriteria: [{ ...validProject().exitCriteria[0]!, metric: '\t' }] }, '/exitCriteria/0/metric'],
    ['unknown EXIT operator', { exitCriteria: [{ ...validProject().exitCriteria[0]!, operator: '!=' }] }, '/exitCriteria/0/operator'],
    ['NaN EXIT target', { exitCriteria: [{ ...validProject().exitCriteria[0]!, target: Number.NaN }] }, '/exitCriteria/0/target'],
    ['Infinity EXIT target', { exitCriteria: [{ ...validProject().exitCriteria[0]!, target: Number.POSITIVE_INFINITY }] }, '/exitCriteria/0/target'],
    ['-Infinity EXIT target', { exitCriteria: [{ ...validProject().exitCriteria[0]!, target: Number.NEGATIVE_INFINITY }] }, '/exitCriteria/0/target'],
    ['string EXIT target', { exitCriteria: [{ ...validProject().exitCriteria[0]!, target: '0' }] }, '/exitCriteria/0/target'],
    ['timestamp rejected for EXIT due', { exitCriteria: [{ ...validProject().exitCriteria[0]!, due: '2027-03-31T00:00:00Z' }] }, '/exitCriteria/0/due', 'YYYY-MM-DD 形式の有効な日付が必要です'],
    ['nonexistent calendar date for EXIT due', { exitCriteria: [{ ...validProject().exitCriteria[0]!, due: '2027-02-29' }] }, '/exitCriteria/0/due', 'YYYY-MM-DD 形式の有効な日付が必要です'],
  ] as const)('rejects invalid field: %s', (_, override, expectedPointer, expectedMessage?: string) => {
    const parsed = parseProject({ ...validProject(), ...override });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: expectedPointer },
      ]);
      if (expectedMessage !== undefined) {
        expect(parsed.problems[0]?.message).toBe(expectedMessage);
      }
    }
  });

  test('rejects unknown keys at top level and nested objects with RFC 6901 escaping', () => {
    const parsed = parseProject({
      ...validProject(),
      extraTop: true,
      valueProfile: {
        ...validProject().valueProfile,
        'a/b~c': 'bad',
      },
      allowedEnvironments: [
        { key: 'staging', urls: ['https://staging.example.com'], envExtra: 1 },
      ],
      exitCriteria: [
        { ...validProject().exitCriteria[0]!, criterionExtra: 'x' },
      ],
    });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'unknown_key', pointer: '/valueProfile/a~1b~0c' },
        { code: 'unknown_key', pointer: '/allowedEnvironments/0/envExtra' },
        { code: 'unknown_key', pointer: '/exitCriteria/0/criterionExtra' },
        { code: 'unknown_key', pointer: '/extraTop' },
      ]);
    }
  });

  test('rejects class instances and built-in objects for nested project records', () => {
    class EnvEntry {
      key = 'staging';
      urls = ['https://staging.example.com'];
    }
    const parsed = parseProject({
      ...validProject(),
      valueProfile: new Map(),
      allowedEnvironments: [new EnvEntry(), new EnvEntry()],
      exitCriteria: [new Date(0)],
    });
    expect(parsed).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/valueProfile',
          message: 'オブジェクトである必要があります',
        },
        {
          code: 'invalid_value',
          pointer: '/allowedEnvironments/0',
          message: 'オブジェクトである必要があります',
        },
        {
          code: 'invalid_value',
          pointer: '/allowedEnvironments/1',
          message: 'オブジェクトである必要があります',
        },
        {
          code: 'invalid_value',
          pointer: '/exitCriteria/0',
          message: 'オブジェクトである必要があります',
        },
      ],
    });
  });

  test('rejects Array subclasses and prevents overridden entries/getter duplicate-key bypasses', () => {
    class EnvList extends Array<unknown> {
      override *entries(): ArrayIterator<[number, unknown]> {}
    }

    const subclassParsed = parseProject({
      ...validProject(),
      allowedEnvironments: new EnvList(
        { key: 'staging', urls: ['https://a.example'] },
        { key: 'staging', urls: ['https://b.example'] },
      ),
      commonAssumptions: new EnvList('assumption'),
      exitCriteria: new EnvList(validProject().exitCriteria[0]),
    });
    expect(subclassParsed).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/allowedEnvironments',
          message: '配列である必要があります',
        },
        {
          code: 'invalid_value',
          pointer: '/commonAssumptions',
          message: '配列である必要があります',
        },
        {
          code: 'invalid_value',
          pointer: '/exitCriteria',
          message: '配列である必要があります',
        },
      ],
    });

    const plainEnvs = [
      { key: 'staging', urls: ['https://a.example'] },
      { key: 'staging', urls: ['https://b.example'] },
    ];
    Object.defineProperty(plainEnvs, 'entries', { value: function* () {} });
    expect(parseProject({ ...validProject(), allowedEnvironments: plainEnvs })).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/allowedEnvironments/1/key',
          message: '環境キーが重複しています',
        },
      ],
    });

    let keyReads = 0;
    const flippingEnv = {
      get key() {
        keyReads += 1;
        return keyReads === 1 ? 'staging' : 'prod';
      },
      urls: ['https://b.example'],
    };
    expect(
      parseProject({
        ...validProject(),
        allowedEnvironments: [
          { key: 'staging', urls: ['https://a.example'] },
          flippingEnv,
        ],
      }),
    ).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/allowedEnvironments/1/key',
          message: '環境キーが重複しています',
        },
      ],
    });

    const env0 = { key: 'staging', urls: ['https://a.example'] };
    const env1 = { key: 'prod', urls: ['https://b.example'] };
    const shrinkingEnvs: unknown[] = [env0, env1];
    Object.defineProperty(shrinkingEnvs, 0, {
      enumerable: true,
      get() {
        shrinkingEnvs.length = 1;
        return env0;
      },
    });
    expect(parseProject({ ...validProject(), allowedEnvironments: shrinkingEnvs })).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/allowedEnvironments/1',
          message: 'オブジェクトである必要があります',
        },
      ],
    });
  });

  test('memoizes shared plain objects and arrays once without re-evaluating getters', () => {
    let sharedEnvReads = 0;
    const sharedEnv = {
      get key() {
        sharedEnvReads += 1;
        return 'staging';
      },
      urls: ['https://staging.example.com'],
    };
    const duplicateSharedEnv = parseProject({
      ...validProject(),
      allowedEnvironments: [sharedEnv, sharedEnv],
    });
    expect(sharedEnvReads).toBe(1);
    expect(duplicateSharedEnv).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/allowedEnvironments/1/key',
          message: '環境キーが重複しています',
        },
      ],
    });

    let sharedUrlReads = 0;
    const sharedUrls: unknown[] = ['https://shared.example.com'];
    Object.defineProperty(sharedUrls, 0, {
      enumerable: true,
      get() {
        sharedUrlReads += 1;
        return 'https://shared.example.com';
      },
    });
    const sharedUrlsResult = parseProject({
      ...validProject(),
      allowedEnvironments: [
        { key: 'staging', urls: sharedUrls },
        { key: 'preview', urls: sharedUrls },
      ],
    });
    expect(sharedUrlReads).toBe(1);
    expect(sharedUrlsResult.ok).toBe(true);
  });

  test('checks schemaVersion before snapshotting and handles deeply nested JSON without stack overflow', () => {
    const deep: unknown = JSON.parse(`${'['.repeat(7200)}1${']'.repeat(7200)}`);

    expect(parseProject({ schemaVersion: 2, detail: deep })).toEqual({
      ok: false,
      problems: [
        {
          code: 'unsupported_schema_version',
          pointer: '/schemaVersion',
          message: 'schemaVersion は 1 である必要があります',
        },
      ],
    });

    const deepUnknownKey = parseProject({ ...validProject(), detail: deep });
    expect(deepUnknownKey.ok).toBe(false);
    if (!deepUnknownKey.ok) {
      expect(deepUnknownKey.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'unknown_key', pointer: '/detail' },
      ]);
    }
  });
});
