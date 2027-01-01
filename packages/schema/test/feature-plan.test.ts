import { describe, expect, test } from 'vitest';
import { parseDesign, parsePlan, SCHEMA_VERSION } from '../src/index.ts';

const requirement = {
  id: 'REQ-price',
  summary: '送料を計算する',
  risk: { impact: 5, probability: 1, probabilityRationale: '過去の発生は一度だけ' },
  source: { ref: '契約書', version: '2', text: '送料は一律とする' },
};
const plan = {
  schemaVersion: SCHEMA_VERSION,
  featureId: 'FEAT-price',
  title: '送料',
  watchPaths: ['src/**'],
  tailoring: 'light-brief',
  requirements: [requirement],
};
const lightBrief = {
  requirements: ['REQ-price'],
  reason: '影響範囲が限定される',
  deferredScope: '返品',
  alternativeVerification: '請求明細を照合する',
};
const identity = { modelId: 'MODEL-price', functionId: 'fee' };
const target = { ...identity, requirements: ['REQ-price'] };
const policyReview = {
  previousDecisionId: 'GATE12-1',
  reason: '料金体系が変わった',
  lostGuarantee: '旧料金の一意性',
  alternativeVerification: '旧規約の実例で検算する',
  mappings: [
    { from: { ...identity, functionId: 'old' }, to: [identity, { ...identity, functionId: 'tax' }] },
    { from: { ...identity, functionId: 'discount' }, to: [] },
  ],
};
const retired = {
  requirements: ['SPEC-old'],
  models: ['MODEL-old'],
  defeaters: ['DEF-old'],
  sessions: ['SES-old'],
};

function problems(raw: unknown) {
  const result = parsePlan(raw);
  if (result.ok) expect.fail('不正な計画を受理しました');
  expect(result.problems.length).toBeGreaterThan(0);
  for (const problem of result.problems) expect(problem.message.trim()).not.toBe('');
  return result.problems.map(({ code, pointer }) => [code, pointer]);
}

describe('plan extensions', () => {
  test('keeps plan evidence and target identities separate from design', () => {
    const raw = {
      ...plan, lightBrief, policyReview, retired,
      formalTargets: [
        { ...target, policy: 'required' },
        { ...target, functionId: 'tax', policy: 'diagnostic' },
        { ...target, modelId: 'MODEL-next' },
      ],
    };
    expect(parsePlan(raw)).toStrictEqual({
      ok: true,
      value: {
        ...raw,
        requirements: [{ ...requirement, risk: { ...requirement.risk, effectiveLevel: 'Medium' } }],
      },
    });
    expect(parseDesign(raw)).toStrictEqual({ ok: true, value: { schemaVersion: SCHEMA_VERSION } });
  });

  test('retains partial sources and an explicit review of an unknown previous policy', () => {
    const sources = [{}, { version: '3' }, { text: '原文' }, { ref: '規約' }];
    const raw = {
      ...plan,
      requirements: sources.map((source, i) => ({ ...requirement, id: `REQ-${i}`, source })),
      formalTargets: [],
      policyReview: { ...policyReview, previousDecisionId: 'GATE1-last', mappings: [] },
    };
    expect(parsePlan(raw)).toStrictEqual({
      ok: true,
      value: {
        ...raw,
        requirements: raw.requirements.map((row) => ({
          ...row, risk: { ...row.risk, effectiveLevel: 'Medium' },
        })),
      },
    });
  });

  test('distinguishes an absent policy reference from an invalid scalar type', () => {
    const { previousDecisionId: _, ...rest } = policyReview;
    for (const reference of [{}, { previousDecisionId: '' }]) {
      expect(parsePlan({ ...plan, policyReview: { ...rest, ...reference } })).toStrictEqual({
        ok: false,
        problems: [{
          code: 'traceability_bypass', pointer: '/policyReview/previousDecisionId',
          message: '必須の参照（GATE1- または GATE12-）が未指定または空です',
        }],
      });
    }
    expect(problems({ ...plan, policyReview: { ...rest, previousDecisionId: 1 } })).toEqual([
      ['invalid_value', '/policyReview/previousDecisionId'],
    ]);
  });

  test('preserves each tied plan decision and normalizes an empty optional reference list', () => {
    const full = { ...policyReview, additionalDecisionIds: ['GATE1-2', 'GATE12-3'] };
    const raw = { ...plan, policyReview: full };
    const requirements = [{ ...requirement, risk: { ...requirement.risk, effectiveLevel: 'Medium' } }];
    expect(parsePlan(raw)).toStrictEqual({ ok: true, value: { ...raw, requirements } });
    expect(parsePlan({ ...plan, policyReview: { ...policyReview, additionalDecisionIds: [] } }))
      .toStrictEqual({ ok: true, value: { ...plan, policyReview, requirements } });
    expect(parsePlan({
      ...plan, policyReview: { ...policyReview, additionalDecisionIds: ['GATE2-3', '', false] },
    })).toMatchObject({
      ok: false, problems: [
        {
          code: 'traceability_bypass', pointer: '/policyReview/additionalDecisionIds/0',
          message: 'GATE1- または GATE12- で始まる識別子が必要です',
        },
        { code: 'invalid_value', pointer: '/policyReview/additionalDecisionIds/1' },
        { code: 'invalid_value', pointer: '/policyReview/additionalDecisionIds/2' },
      ],
    });
  });

  test('collects malformed evidence alongside risk, tailoring and unknown-key diagnostics', () => {
    expect(problems({
      ...plan,
      requirements: [{
        ...requirement,
        risk: { impact: 5, probability: 2, probabilityRationale: ' ', level: 'Low' },
        source: { ref: '', version: 42, text: ' ', extra: true },
      }],
      lightBrief: { requirements: ['MODEL-1'], reason: '', extra: 1 },
      formalTargets: [{ modelId: 'SES-a', functionId: '', requirements: [], policy: 'off', x: 0 }],
    })).toEqual([
      ['invalid_value', '/requirements/0/risk/probabilityRationale'],
      ['invalid_value', '/requirements/0/source/ref'],
      ['invalid_value', '/requirements/0/source/version'],
      ['invalid_value', '/requirements/0/source/text'],
      ['unknown_key', '/requirements/0/source/extra'],
      ['traceability_bypass', '/lightBrief/requirements/0'],
      ['invalid_value', '/lightBrief/reason'],
      ['invalid_value', '/lightBrief/deferredScope'],
      ['invalid_value', '/lightBrief/alternativeVerification'],
      ['unknown_key', '/lightBrief/extra'],
      ['invalid_value', '/formalTargets/0/modelId'],
      ['invalid_value', '/formalTargets/0/functionId'],
      ['traceability_bypass', '/formalTargets/0/requirements'],
      ['invalid_value', '/formalTargets/0/policy'],
      ['unknown_key', '/formalTargets/0/x'],
      ['risk_level_below_computed', '/requirements/0/risk/level'],
      ['light_brief_with_high_risk', '/tailoring'],
    ]);
  });

  test('requires a plan decision, review rationale and strict old and new identities', () => {
    expect(parsePlan({ ...plan, policyReview: { ...policyReview, previousDecisionId: 'GATE2-x' } }))
      .toMatchObject({
        ok: false,
        problems: [{
          code: 'traceability_bypass', pointer: '/policyReview/previousDecisionId',
          message: expect.stringMatching(/GATE1-.*GATE12-/),
        }],
      });
    expect(problems({
      ...plan,
      policyReview: {
        previousDecisionId: 'GATE2-x', reason: '\t', lostGuarantee: null, extra: 0,
        mappings: [
          { from: { ...identity, policy: 'required' }, to: [{ modelId: 'bad' }], unknown: 0 },
          { from: null },
        ],
      },
    })).toEqual([
      ['traceability_bypass', '/policyReview/previousDecisionId'],
      ['invalid_value', '/policyReview/reason'],
      ['invalid_value', '/policyReview/lostGuarantee'],
      ['invalid_value', '/policyReview/alternativeVerification'],
      ['unknown_key', '/policyReview/mappings/0/from/policy'],
      ['invalid_value', '/policyReview/mappings/0/to/0/modelId'],
      ['invalid_value', '/policyReview/mappings/0/to/0/functionId'],
      ['unknown_key', '/policyReview/mappings/0/unknown'],
      ['invalid_value', '/policyReview/mappings/1/from'],
      ['invalid_value', '/policyReview/mappings/1/to'],
      ['unknown_key', '/policyReview/extra'],
    ]);
  });

  test('rejects repeated target identities regardless of policy or requirement changes', () => {
    expect(problems({
      ...plan,
      formalTargets: [
        target,
        { ...target, modelId: 'MODEL-PRICE', policy: 'required', requirements: ['SPEC-x'] },
        { ...target, policy: 'diagnostic' },
      ],
    })).toEqual([['duplicate_id', '/formalTargets/1'], ['duplicate_id', '/formalTargets/2']]);
  });

  test('reports target conflicts even when another entry has a malformed identity', () => {
    expect(problems({ ...plan, formalTargets: ['bad', target, target] })).toEqual([
      ['invalid_value', '/formalTargets/0'],
      ['duplicate_id', '/formalTargets/2'],
    ]);
    expect(problems({
      ...plan,
      formalTargets: [
        { ...target, modelId: null }, { ...target, functionId: false }, target, target,
      ],
    })).toEqual([
      ['invalid_value', '/formalTargets/0/modelId'],
      ['invalid_value', '/formalTargets/1/functionId'],
      ['duplicate_id', '/formalTargets/3'],
    ]);
    expect(problems({ ...plan, formalTargets: 3 })).toEqual([['invalid_value', '/formalTargets']]);
  });

  test('reports malformed entries alongside conflicts even if the active risk is invalid', () => {
    expect(problems({
      ...plan,
      requirements: [{ ...requirement, id: null }, { ...requirement, risk: false }],
      retired: { requirements: [null, 'REQ-price'], models: true },
    })).toEqual([
      ['invalid_value', '/requirements/0/id'],
      ['invalid_value', '/requirements/1/risk'],
      ['invalid_value', '/retired/requirements/0'],
      ['invalid_value', '/retired/models'],
      ['duplicate_id', '/retired/requirements/1'],
    ]);
  });

  test('keeps invalid entries out of the duplicate check', () => {
    class Target {
      modelId = identity.modelId;
      functionId = identity.functionId;
    }
    expect(problems({
      ...plan,
      formalTargets: [
        new Target(), target,
        { ...target, functionId: null }, { ...target, functionId: null },
      ],
    })).toEqual([
      ['invalid_value', '/formalTargets/0'],
      ['invalid_value', '/formalTargets/2/functionId'],
      ['invalid_value', '/formalTargets/3/functionId'],
    ]);
  });

  test('does not allow an active plan target to reuse a retired model ID', () => {
    expect(problems({
      ...plan,
      formalTargets: [target, { ...target, functionId: 'tax' }],
      retired: { models: ['MODEL-PRICE'] },
    })).toEqual([['duplicate_id', '/retired/models/0']]);
  });

  test('allows retiring the last requirement only with a retained requirement ID', () => {
    const raw = { ...plan, requirements: [], retired: { requirements: ['REQ-price'] } };
    expect(parsePlan(raw)).toStrictEqual({ ok: true, value: raw });
    expect(problems({ ...raw, retired: { models: ['MODEL-old'] } })).toEqual([
      ['invalid_value', '/requirements'],
    ]);
    expect(problems({ ...raw, retired: { requirements: [] } })).toEqual([
      ['invalid_value', '/requirements'],
    ]);
    expect(problems({ ...raw, retired: { requirements: 'REQ-price' } })).toEqual([
      ['invalid_value', '/retired/requirements'],
      ['invalid_value', '/requirements'],
    ]);
  });

  test('requires retired IDs of the declared kind and rejects unknown categories', () => {
    expect(problems({
      ...plan,
      retired: {
        requirements: ['MODEL-x'], models: ['REQ-x'], defeaters: ['SES-x'], sessions: ['DEF-x'],
        risks: ['RISK-x'],
      },
    })).toEqual([
      ['invalid_value', '/retired/requirements/0'],
      ['invalid_value', '/retired/models/0'],
      ['invalid_value', '/retired/defeaters/0'],
      ['invalid_value', '/retired/sessions/0'],
      ['unknown_key', '/retired/risks'],
    ]);
  });

  test('detects retirement conflicts without moving active duplicate checks into the parser', () => {
    const raw = { ...plan, requirements: [requirement, { ...requirement, id: 'REQ-PRICE' }] };
    expect(parsePlan({ ...raw, retired }).ok).toBe(true);
    expect(problems({
      ...raw, title: '',
      retired: {
        requirements: ['REQ-Price', 'SPEC-a', 'SPEC-A'],
        models: ['MODEL-b', 'MODEL-B'],
        defeaters: ['DEF-c', 'DEF-c'],
        sessions: ['SES-d', 'SES-D'],
      },
    })).toEqual([
      ['invalid_value', '/title'],
      ['duplicate_id', '/retired/requirements/0'],
      ['duplicate_id', '/retired/requirements/2'],
      ['duplicate_id', '/retired/models/1'],
      ['duplicate_id', '/retired/defeaters/1'],
      ['duplicate_id', '/retired/sessions/1'],
    ]);
  });
});
