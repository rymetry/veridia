import { describe, expect, test } from 'vitest';
import {
  DEFECT_PRIORITIES,
  DEFECT_SEVERITIES,
  DEFECT_STATES,
  ODC_SOURCES,
  ODC_TRIGGERS,
  parseDefect,
  SCHEMA_VERSION,
  type DefectRecord,
} from '../src/index.ts';

function validMinimalDefect(): DefectRecord {
  return {
    schemaVersion: SCHEMA_VERSION,
    id: 'BUG-d41e9b',
    feature: 'FEAT-billing-coupon',
    status: 'confirmed',
    severity: 'critical',
    priority: 'P0',
  };
}

function validFullDefect(): DefectRecord {
  return {
    ...validMinimalDefect(),
    requirements: ['SPEC-bill-01', 'REQ-bill-02'],
    title: 'クーポン適用で支払額が増える',
    odc: {
      source: 'requirements_spec',
      trigger: 'boundary_condition',
    },
  };
}

describe('parseDefect', () => {
  test('accepts minimal defect without optional fields and full defect with all optional fields', () => {
    expect(parseDefect(validMinimalDefect())).toEqual({
      ok: true,
      value: validMinimalDefect(),
    });
    expect(parseDefect(validFullDefect())).toEqual({
      ok: true,
      value: validFullDefect(),
    });
  });

  test('normalizes empty requirements array to omitted', () => {
    const parsed = parseDefect({
      ...validMinimalDefect(),
      requirements: [],
    });
    expect(parsed).toEqual({
      ok: true,
      value: validMinimalDefect(),
    });
    if (parsed.ok) {
      expect(Object.hasOwn(parsed.value, 'requirements')).toBe(false);
    }
  });

  test('accepts every valid status, severity, priority, and ODC axis value', () => {
    expect(DEFECT_STATES.length).toBeGreaterThan(0);
    expect(DEFECT_SEVERITIES.length).toBeGreaterThan(0);
    expect(DEFECT_PRIORITIES.length).toBeGreaterThan(0);
    expect(ODC_SOURCES.length).toBeGreaterThan(0);
    expect(ODC_TRIGGERS.length).toBeGreaterThan(0);

    for (const status of DEFECT_STATES) {
      expect(parseDefect({ ...validMinimalDefect(), status }).ok).toBe(true);
    }
    for (const severity of DEFECT_SEVERITIES) {
      expect(parseDefect({ ...validMinimalDefect(), severity }).ok).toBe(true);
    }
    for (const priority of DEFECT_PRIORITIES) {
      expect(parseDefect({ ...validMinimalDefect(), priority }).ok).toBe(true);
    }
    for (const source of ODC_SOURCES) {
      expect(
        parseDefect({
          ...validMinimalDefect(),
          odc: { source, trigger: ODC_TRIGGERS[0] },
        }).ok,
      ).toBe(true);
    }
    for (const trigger of ODC_TRIGGERS) {
      expect(
        parseDefect({
          ...validMinimalDefect(),
          odc: { source: ODC_SOURCES[0], trigger },
        }).ok,
      ).toBe(true);
    }
  });

  test('rejects non-record and unsupported schemaVersion', () => {
    expect(parseDefect(null)).toEqual({
      ok: false,
      problems: [
        { code: 'invalid_value', pointer: '', message: 'オブジェクトである必要があります' },
      ],
    });
    expect(parseDefect({ ...validMinimalDefect(), schemaVersion: 0 })).toEqual({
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

  test('rejects partial odc and swapped ODC axes', () => {
    const missingTrigger = parseDefect({
      ...validMinimalDefect(),
      odc: { source: 'requirements_spec' },
    });
    expect(missingTrigger.ok).toBe(false);
    if (!missingTrigger.ok) {
      expect(missingTrigger.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/odc/trigger' },
      ]);
    }

    const missingSource = parseDefect({
      ...validMinimalDefect(),
      odc: { trigger: 'boundary_condition' },
    });
    expect(missingSource.ok).toBe(false);
    if (!missingSource.ok) {
      expect(missingSource.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/odc/source' },
      ]);
    }

    const swapped = parseDefect({
      ...validMinimalDefect(),
      odc: { source: 'boundary_condition', trigger: 'requirements_spec' },
    });
    expect(swapped.ok).toBe(false);
    if (!swapped.ok) {
      expect(swapped.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/odc/source' },
        { code: 'invalid_value', pointer: '/odc/trigger' },
      ]);
    }
  });

  test.each([
    ['wrong id prefix', { id: 'DEF-1' }, 'invalid_value', '/id'],
    ['missing feature', { feature: undefined }, 'traceability_bypass', '/feature'],
    ['empty feature', { feature: '' }, 'traceability_bypass', '/feature'],
    ['non-string feature', { feature: 99 }, 'invalid_value', '/feature'],
    ['wrong-kind feature', { feature: 'SPEC-1' }, 'traceability_bypass', '/feature'],
    ['non-array requirements', { requirements: 'SPEC-1' }, 'invalid_value', '/requirements'],
    ['non-string requirement element', { requirements: [1] }, 'invalid_value', '/requirements/0'],
    ['empty requirement element', { requirements: [''] }, 'invalid_value', '/requirements/0'],
    ['wrong-kind requirement element', { requirements: ['DEF-1'] }, 'traceability_bypass', '/requirements/0'],
    ['blank title', { title: '   ' }, 'invalid_value', '/title'],
    ['invalid status', { status: 'open' }, 'invalid_value', '/status'],
    ['invalid severity', { severity: 'high' }, 'invalid_value', '/severity'],
    ['invalid priority', { priority: 'P4' }, 'invalid_value', '/priority'],
    ['non-object odc', { odc: 'requirements_spec' }, 'invalid_value', '/odc'],
    ['Date instance odc', { odc: new Date(0) }, 'invalid_value', '/odc'],
  ])('rejects invalid value or reference: %s', (_, override, expectedCode, expectedPointer) => {
    const input: Record<string, unknown> = { ...validMinimalDefect(), ...override };
    for (const [key, value] of Object.entries(override)) {
      if (value === undefined) delete input[key];
    }
    const parsed = parseDefect(input);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: expectedCode, pointer: expectedPointer },
      ]);
    }
  });

  test('rejects unknown keys at top level and inside odc', () => {
    const parsed = parseDefect({
      ...validFullDefect(),
      assignee: 'rym',
      odc: {
        source: 'logic_algorithm',
        trigger: 'production_escape',
        extra: true,
      },
    });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'unknown_key', pointer: '/odc/extra' },
        { code: 'unknown_key', pointer: '/assignee' },
      ]);
    }
  });
});
