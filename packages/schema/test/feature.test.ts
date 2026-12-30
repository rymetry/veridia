import { describe, expect, test } from 'vitest';
import {
  DEFEATER_RESOLUTIONS,
  FEATURE_DESIGN_KEYS,
  FEATURE_PLAN_KEYS,
  parseDesign,
  parsePlan,
  SCHEMA_VERSION,
} from '../src/index.ts';

function planSection52BillingCoupon(): Record<string, unknown> {
  return {
    schemaVersion: SCHEMA_VERSION,
    featureId: 'FEAT-billing-coupon',
    title: 'カート割引クーポン・送料計算',
    watchPaths: ['src/billing/**', 'src/api/checkout/**'],
    tailoring: 'formal-critical',
    requirements: [
      {
        id: 'SPEC-bill-01',
        summary: '小計5,000円以上で送料無料（500円免除）、割引後下限は0円とする',
        risk: {
          impact: 5,
          probability: 3,
          level: 'High',
        },
        allocation: {
          formalZ3Mr: true,
          shiftLeftTarget: 'tanstack-oracles',
          systemVerification: ['vitest-contract', 'playwright'],
        },
      },
    ],
    formalModel: {
      variables: {
        subtotal: { type: 'Int', min: 1, max: 10000000 },
        discountRate: { type: 'Int', min: 0, max: 100 },
      },
      anchors: [
        {
          id: 'ANC-01',
          desc: 'クーポンなし4,999円は送料500円加算で5,499円',
          input: { subtotal: 4999, discountRate: 0 },
          expected: 5499,
        },
      ],
    },
    defeaters: [
      {
        id: 'DEF-bill-01',
        doubt:
          'MR-no-coupon-penalty が小計5,000円・5%割引で反例を出すか？送料判定基準の確認が必要',
        resolution: 'resolved_by_spec_update',
      },
    ],
  };
}

function validFullFeature(): Record<string, unknown> {
  return {
    ...planSection52BillingCoupon(),
    designModes: [
      {
        mode: 'formal-z3-mr',
        id: 'MODEL-billing-coupon',
        requirements: ['SPEC-bill-01'],
        risks: ['RISK-SPEC-bill-01'],
      },
      {
        mode: 'exploratory-sbtm',
        externalCharter: 'SES-billing-01',
      },
    ],
    defeaters: [
      {
        id: 'DEF-bill-01',
        doubt: '送料の判定が割引前か割引後かで、支払額が逆転しないか',
        requirements: ['SPEC-bill-01'],
        resolution: 'resolved_by_spec_update',
        rationale: '送料の判定を割引前の金額に統一した',
      },
      {
        id: 'DEF-bill-02',
        doubt: '複数クーポン併用時の端数丸めで1円差が生じないか',
        requirements: ['SPEC-bill-01'],
      },
    ],
  };
}

describe('feature schemas: parsePlan and parseDesign', () => {
  test('exports key lists and defeater resolutions', () => {
    expect(FEATURE_PLAN_KEYS).toEqual([
      'schemaVersion',
      'featureId',
      'title',
      'watchPaths',
      'tailoring',
      'requirements',
    ]);
    expect(FEATURE_DESIGN_KEYS).toEqual([
      'designModes',
      'formalModel',
      'structuredModel',
      'exploratoryCharters',
      'defeaters',
    ]);
    expect(DEFEATER_RESOLUTIONS).toEqual(['resolved_by_spec_update']);
  });

  test('Plan 5.2 billing-coupon.yaml passes parsePlan as-is and passes parseDesign once designModes & defeater fields are added', () => {
    const plan52 = planSection52BillingCoupon();
    const parsedPlan = parsePlan(plan52);
    expect(parsedPlan).toEqual({
      ok: true,
      value: {
        schemaVersion: SCHEMA_VERSION,
        featureId: 'FEAT-billing-coupon',
        title: 'カート割引クーポン・送料計算',
        watchPaths: ['src/billing/**', 'src/api/checkout/**'],
        tailoring: 'formal-critical',
        requirements: [
          {
            id: 'SPEC-bill-01',
            summary: '小計5,000円以上で送料無料（500円免除）、割引後下限は0円とする',
            risk: {
              impact: 5,
              probability: 3,
              level: 'High',
              effectiveLevel: 'High',
            },
            allocation: {
              formalZ3Mr: true,
              shiftLeftTarget: 'tanstack-oracles',
              systemVerification: ['vitest-contract', 'playwright'],
            },
          },
        ],
      },
    });

    const parsedPlan52Design = parseDesign(plan52);
    expect(parsedPlan52Design.ok).toBe(false);
    if (!parsedPlan52Design.ok) {
      expect(parsedPlan52Design.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'traceability_bypass', pointer: '/defeaters/0/requirements' },
        { code: 'invalid_value', pointer: '/defeaters/0/rationale' },
      ]);
    }

    const fullFeature = validFullFeature();
    expect(parsePlan(fullFeature).ok).toBe(true);
    const parsedDesign = parseDesign(fullFeature);
    expect(parsedDesign).toEqual({
      ok: true,
      value: {
        schemaVersion: SCHEMA_VERSION,
        designModes: [
          {
            mode: 'formal-z3-mr',
            id: 'MODEL-billing-coupon',
            requirements: ['SPEC-bill-01'],
            risks: ['RISK-SPEC-bill-01'],
          },
          {
            mode: 'exploratory-sbtm',
            externalCharter: 'SES-billing-01',
          },
        ],
        formalModel: fullFeature.formalModel,
        defeaters: [
          {
            id: 'DEF-bill-01',
            doubt: '送料の判定が割引前か割引後かで、支払額が逆転しないか',
            requirements: ['SPEC-bill-01'],
            resolution: 'resolved_by_spec_update',
            rationale: '送料の判定を割引前の金額に統一した',
          },
          {
            id: 'DEF-bill-02',
            doubt: '複数クーポン併用時の端数丸めで1円差が生じないか',
            requirements: ['SPEC-bill-01'],
          },
        ],
      },
    });
  });

  test('isolates plan and design errors so broken design never hides plan violations and vice versa', () => {
    const brokenDesignAndViolatedPlan = {
      ...validFullFeature(),
      tailoring: 'light-brief',
      requirements: [
        {
          id: 'SPEC-bill-01',
          summary: '高リスク要求の不当な格下げ',
          risk: { impact: 5, probability: 2, level: 'Medium' },
        },
      ],
      designModes: 'not-an-array',
      formalModel: 123,
      defeaters: 'broken',
    };

    const planResult = parsePlan(brokenDesignAndViolatedPlan);
    expect(planResult.ok).toBe(false);
    if (!planResult.ok) {
      expect(planResult.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'risk_level_below_computed', pointer: '/requirements/0/risk/level' },
        { code: 'light_brief_with_high_risk', pointer: '/tailoring' },
      ]);
    }

    const brokenPlanAndViolatedDesign = {
      schemaVersion: SCHEMA_VERSION,
      featureId: 123,
      title: '',
      watchPaths: 'bad',
      tailoring: 'unknown',
      requirements: 'bad',
      designModes: [{ mode: 'mystery-mode' }],
      defeaters: [{ id: 'DEF-1', doubt: 'x', requirements: [] }],
    };

    const designResult = parseDesign(brokenPlanAndViolatedDesign);
    expect(designResult.ok).toBe(false);
    if (!designResult.ok) {
      expect(designResult.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'unknown_design_mode', pointer: '/designModes/0/mode' },
        { code: 'traceability_bypass', pointer: '/defeaters/0/requirements' },
      ]);
    }
  });

  test('computes effectiveLevel when risk.level is omitted and enforces safeguard & light-brief promotion rules', () => {
    const omittedLevel = parsePlan({
      schemaVersion: SCHEMA_VERSION,
      featureId: 'FEAT-light',
      title: '軽微な表示修正',
      watchPaths: ['src/ui/**'],
      tailoring: 'light-brief',
      requirements: [
        {
          id: 'REQ-1',
          summary: 'impact 5 x probability 1 は安全弁の境界外なので Low',
          risk: { impact: 5, probability: 1 },
        },
      ],
    });
    expect(omittedLevel.ok).toBe(true);
    if (omittedLevel.ok) {
      expect(omittedLevel.value.requirements[0]?.risk).toEqual({
        impact: 5,
        probability: 1,
        effectiveLevel: 'Low',
      });
      expect(Object.hasOwn(omittedLevel.value.requirements[0]!.risk, 'level')).toBe(false);
    }

    // Low を High に引き上げた場合も light-brief は拒否され、title の誤りがあっても隠されない
    const promotedInLightBrief = parsePlan({
      schemaVersion: SCHEMA_VERSION,
      featureId: 'FEAT-light',
      title: '',
      watchPaths: ['src/ui/**'],
      tailoring: 'light-brief',
      requirements: [
        {
          id: 'REQ-1',
          summary: '手動で High に引き上げ',
          risk: { impact: 1, probability: 1, level: 'High' },
        },
      ],
    });
    expect(promotedInLightBrief.ok).toBe(false);
    if (!promotedInLightBrief.ok) {
      expect(promotedInLightBrief.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/title' },
        { code: 'light_brief_with_high_risk', pointer: '/tailoring' },
      ]);
    }

    // impact 5 x probability 2 は安全弁により High なので Medium 指定は拒否
    const safeguardViolation = parsePlan({
      schemaVersion: SCHEMA_VERSION,
      featureId: 'FEAT-safe',
      title: '安全弁境界',
      watchPaths: ['src/pay/**'],
      tailoring: 'formal-critical',
      requirements: [
        {
          id: 'REQ-1',
          summary: '安全弁発動',
          risk: { impact: 5, probability: 2, level: 'Medium' },
        },
      ],
    });
    expect(safeguardViolation.ok).toBe(false);
    if (!safeguardViolation.ok) {
      expect(safeguardViolation.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'risk_level_below_computed', pointer: '/requirements/0/risk/level' },
      ]);
    }

    // level が不正値でも算出値が High なら light_brief_with_high_risk を併せて検出する
    const invalidLevelStillCatchesLightBrief = parsePlan({
      schemaVersion: SCHEMA_VERSION,
      featureId: 'FEAT-light-invalid-level',
      title: '不正な level と light-brief',
      watchPaths: ['src/pay/**'],
      tailoring: 'light-brief',
      requirements: [
        {
          id: 'REQ-1',
          summary: '高リスク',
          risk: { impact: 4, probability: 3, level: 'Critical' },
        },
      ],
    });
    expect(invalidLevelStillCatchesLightBrief.ok).toBe(false);
    if (!invalidLevelStillCatchesLightBrief.ok) {
      expect(
        invalidLevelStillCatchesLightBrief.problems.map(({ code, pointer }) => ({ code, pointer })),
      ).toEqual([
        { code: 'invalid_value', pointer: '/requirements/0/risk/level' },
        { code: 'light_brief_with_high_risk', pointer: '/tailoring' },
      ]);
    }
  });

  test('rejects empty requirements, empty watchPaths, invalid risk scores, and unknown keys in parsePlan', () => {
    const emptyLists = parsePlan({
      schemaVersion: SCHEMA_VERSION,
      featureId: 'FEAT-empty',
      title: '空一覧',
      watchPaths: [],
      tailoring: 'light-brief',
      requirements: [],
    });
    expect(emptyLists.ok).toBe(false);
    if (!emptyLists.ok) {
      expect(emptyLists.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/watchPaths' },
        { code: 'invalid_value', pointer: '/requirements' },
      ]);
    }

    const badRiskScores = parsePlan({
      schemaVersion: SCHEMA_VERSION,
      featureId: 'FEAT-risk',
      title: '境界外スコア',
      watchPaths: ['src/**'],
      tailoring: 'standard-e2e',
      requirements: [
        {
          id: 'SPEC-1',
          summary: '範囲外',
          risk: { impact: 0, probability: 6 },
        },
        {
          id: 'SPEC-2',
          summary: '小数',
          risk: { impact: 1.5, probability: Number.NaN },
        },
      ],
    });
    expect(badRiskScores.ok).toBe(false);
    if (!badRiskScores.ok) {
      expect(badRiskScores.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/requirements/0/risk/impact' },
        { code: 'invalid_value', pointer: '/requirements/0/risk/probability' },
        { code: 'invalid_value', pointer: '/requirements/1/risk/impact' },
        { code: 'invalid_value', pointer: '/requirements/1/risk/probability' },
      ]);
    }

    const unknownKeys = parsePlan({
      ...validFullFeature(),
      extraRoot: 1,
      requirements: [
        {
          id: 'SPEC-bill-01',
          summary: 'ok',
          risk: { impact: 2, probability: 2, extraRisk: 1 },
          allocation: { formalZ3Mr: false, extraAlloc: 1 },
          extraReq: 1,
        },
      ],
    });
    expect(unknownKeys.ok).toBe(false);
    if (!unknownKeys.ok) {
      expect(unknownKeys.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'unknown_key', pointer: '/extraRoot' },
        { code: 'unknown_key', pointer: '/requirements/0/risk/extraRisk' },
        { code: 'unknown_key', pointer: '/requirements/0/allocation/extraAlloc' },
        { code: 'unknown_key', pointer: '/requirements/0/extraReq' },
      ]);
    }
  });

  test('accepts minimal design ({ schemaVersion: 1 }) and all valid design mode variants', () => {
    expect(parseDesign({ schemaVersion: SCHEMA_VERSION })).toEqual({
      ok: true,
      value: { schemaVersion: SCHEMA_VERSION },
    });

    const allModes = {
      schemaVersion: SCHEMA_VERSION,
      designModes: [
        {
          mode: 'formal-z3-mr',
          id: 'MODEL-formal-1',
          requirements: ['SPEC-1'],
          risks: ['RISK-SPEC-1'],
        },
        {
          mode: 'structured-model',
          id: 'MODEL-struct-1',
          requirements: ['REQ-2'],
          risks: ['RISK-REQ-2'],
        },
        {
          mode: 'exploratory-sbtm',
          id: 'SES-inline-1',
          requirements: ['SPEC-1'],
          risks: ['RISK-SPEC-1'],
        },
        {
          mode: 'exploratory-sbtm',
          id: 'SES-inline-2',
          requirements: ['REQ-2'],
          risks: ['RISK-REQ-2'],
        },
        {
          mode: 'exploratory-sbtm',
          externalCharter: 'SES-ext-1',
        },
        {
          mode: 'exploratory-sbtm',
          externalCharter: 'SES-ext-2',
        },
      ],
      formalModel: { rules: [] },
      structuredModel: { states: ['idle'] },
      exploratoryCharters: {
        'SES-inline-1': { charter: 'boundary probe' },
        'SES-inline-2': { charter: 'error recovery' },
      },
    };
    expect(parseDesign(allModes)).toEqual({ ok: true, value: allModes });
  });

  test('emits ONLY unknown_design_mode for an unknown mode string regardless of other fields on that entry', () => {
    const parsed = parseDesign({
      schemaVersion: SCHEMA_VERSION,
      designModes: [
        {
          mode: 'mutation-testing',
          id: 'BAD-ID',
          requirements: [],
          unknownField: true,
        },
      ],
    });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'unknown_design_mode', pointer: '/designModes/0/mode' },
      ]);
    }
  });

  test('rejects duplicate formal-z3-mr, duplicate structured-model, and case-insensitive duplicate externalCharter', () => {
    const parsed = parseDesign({
      schemaVersion: SCHEMA_VERSION,
      designModes: [
        {
          mode: 'formal-z3-mr',
          id: 'MODEL-1',
          requirements: ['SPEC-1'],
          risks: ['RISK-SPEC-1'],
        },
        {
          mode: 'formal-z3-mr',
          id: 'MODEL-2',
          requirements: ['SPEC-1'],
          risks: ['RISK-SPEC-1'],
        },
        {
          mode: 'structured-model',
          id: 'MODEL-3',
          requirements: ['SPEC-1'],
          risks: ['RISK-SPEC-1'],
        },
        {
          mode: 'structured-model',
          id: 'MODEL-4',
          requirements: ['SPEC-1'],
          risks: ['RISK-SPEC-1'],
        },
        {
          mode: 'exploratory-sbtm',
          externalCharter: 'SES-Billing-01',
        },
        {
          mode: 'exploratory-sbtm',
          externalCharter: 'SES-billing-01',
        },
      ],
    });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/designModes/1/mode' },
        { code: 'invalid_value', pointer: '/designModes/3/mode' },
        { code: 'invalid_value', pointer: '/designModes/5/externalCharter' },
      ]);
    }
  });

  test('validates designModes externalCharter misuse, inline/external conflicts, and reference priority rules', () => {
    // externalCharter on formal-z3-mr / structured-model
    const onNonExploratory = parseDesign({
      schemaVersion: SCHEMA_VERSION,
      designModes: [
        { mode: 'formal-z3-mr', externalCharter: 'SES-1' },
        { mode: 'structured-model', externalCharter: 'SES-2' },
      ],
    });
    expect(onNonExploratory.ok).toBe(false);
    if (!onNonExploratory.ok) {
      expect(onNonExploratory.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/designModes/0/externalCharter' },
        { code: 'invalid_value', pointer: '/designModes/1/externalCharter' },
      ]);
    }

    // externalCharter combined with id/requirements/risks on exploratory-sbtm
    const combinedExternalInline = parseDesign({
      schemaVersion: SCHEMA_VERSION,
      designModes: [
        {
          mode: 'exploratory-sbtm',
          externalCharter: 'SES-1',
          id: 'SES-2',
          requirements: ['SPEC-1'],
          risks: ['RISK-SPEC-1'],
        },
      ],
    });
    expect(combinedExternalInline.ok).toBe(false);
    if (!combinedExternalInline.ok) {
      expect(
        combinedExternalInline.problems.map(({ code, pointer }) => ({ code, pointer })),
      ).toEqual([
        { code: 'invalid_value', pointer: '/designModes/0/id' },
        { code: 'invalid_value', pointer: '/designModes/0/requirements' },
        { code: 'invalid_value', pointer: '/designModes/0/risks' },
      ]);
    }

    // exploratory-sbtm with neither id nor externalCharter, and externalCharter ref priority
    const charterPriority = parseDesign({
      schemaVersion: SCHEMA_VERSION,
      designModes: [
        { mode: 'exploratory-sbtm' },
        { mode: 'exploratory-sbtm', externalCharter: '' },
        { mode: 'exploratory-sbtm', externalCharter: 123 },
        { mode: 'exploratory-sbtm', externalCharter: 'MODEL-1' },
      ],
    });
    expect(charterPriority.ok).toBe(false);
    if (!charterPriority.ok) {
      expect(charterPriority.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/designModes/0' },
        { code: 'invalid_value', pointer: '/designModes/1/externalCharter' },
        { code: 'invalid_value', pointer: '/designModes/2/externalCharter' },
        { code: 'traceability_bypass', pointer: '/designModes/3/externalCharter' },
      ]);
    }

    // inline required array ref priority + wrong id prefixes + malformed entries
    const inlinePriority = parseDesign({
      schemaVersion: SCHEMA_VERSION,
      designModes: [
        {
          mode: 'formal-z3-mr',
          id: 'SES-wrong',
          requirements: [],
          risks: 'RISK-SPEC-1',
        },
        {
          mode: 'exploratory-sbtm',
          id: 'MODEL-wrong',
          requirements: ['', 5, 'FEAT-1'],
          risks: ['SPEC-1'],
          extraModeKey: true,
        },
        null,
        { mode: 42 },
      ],
    });
    expect(inlinePriority.ok).toBe(false);
    if (!inlinePriority.ok) {
      expect(inlinePriority.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/designModes/0/id' },
        { code: 'traceability_bypass', pointer: '/designModes/0/requirements' },
        { code: 'invalid_value', pointer: '/designModes/0/risks' },
        { code: 'unknown_key', pointer: '/designModes/1/extraModeKey' },
        { code: 'invalid_value', pointer: '/designModes/1/id' },
        { code: 'invalid_value', pointer: '/designModes/1/requirements/0' },
        { code: 'invalid_value', pointer: '/designModes/1/requirements/1' },
        { code: 'traceability_bypass', pointer: '/designModes/1/requirements/2' },
        { code: 'traceability_bypass', pointer: '/designModes/1/risks/0' },
        { code: 'invalid_value', pointer: '/designModes/2' },
        { code: 'invalid_value', pointer: '/designModes/3/mode' },
      ]);
    }
  });

  test('validates formalModel, structuredModel, and exploratoryCharters plain object constraints', () => {
    const parsed = parseDesign({
      schemaVersion: SCHEMA_VERSION,
      formalModel: [],
      structuredModel: null,
      exploratoryCharters: {
        'SES-ok': { goal: 'probe' },
        'SES/bad': 'not-an-object',
      },
    });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/formalModel' },
        { code: 'invalid_value', pointer: '/structuredModel' },
        { code: 'invalid_value', pointer: '/exploratoryCharters/SES~1bad' },
      ]);
    }

    const badChartersRoot = parseDesign({
      schemaVersion: SCHEMA_VERSION,
      exploratoryCharters: ['SES-1'],
    });
    expect(badChartersRoot.ok).toBe(false);
    if (!badChartersRoot.ok) {
      expect(badChartersRoot.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/exploratoryCharters' },
      ]);
    }
  });

  test('validates defeaters requirements, resolution/rationale pairing, and unknown keys', () => {
    const parsed = parseDesign({
      schemaVersion: SCHEMA_VERSION,
      defeaters: [
        {
          id: 'DEF-1',
          doubt: '空の要件一覧',
          requirements: [],
        },
        {
          id: 'DEF-2',
          doubt: 'resolution あり・rationale なし',
          requirements: ['SPEC-1'],
          resolution: 'resolved_by_spec_update',
        },
        {
          id: 'DEF-3',
          doubt: 'resolution なし・rationale あり',
          requirements: ['SPEC-1'],
          rationale: '勝手な理由',
        },
        {
          id: 'DEF-4',
          doubt: '未定義キーと誤った参照種別',
          requirements: ['FEAT-1'],
          extraDef: true,
        },
        {
          id: 'DEF-5',
          doubt: '不正な resolution と空白 rationale',
          requirements: ['SPEC-1'],
          resolution: 'accepted',
          rationale: '   ',
        },
        null,
      ],
    });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'traceability_bypass', pointer: '/defeaters/0/requirements' },
        { code: 'invalid_value', pointer: '/defeaters/1/rationale' },
        { code: 'invalid_value', pointer: '/defeaters/2/rationale' },
        { code: 'traceability_bypass', pointer: '/defeaters/3/requirements/0' },
        { code: 'unknown_key', pointer: '/defeaters/3/extraDef' },
        { code: 'invalid_value', pointer: '/defeaters/4/resolution' },
        { code: 'invalid_value', pointer: '/defeaters/4/rationale' },
        { code: 'invalid_value', pointer: '/defeaters/5' },
      ]);
    }
  });

  test('rejects unknown top-level keys, non-records, and unsupported schemaVersion in both parsePlan and parseDesign', () => {
    for (const parser of [parsePlan, parseDesign]) {
      expect(parser(null)).toEqual({
        ok: false,
        problems: [
          { code: 'invalid_value', pointer: '', message: 'オブジェクトである必要があります' },
        ],
      });
      expect(parser({ ...validFullFeature(), schemaVersion: 2 })).toEqual({
        ok: false,
        problems: [
          {
            code: 'unsupported_schema_version',
            pointer: '/schemaVersion',
            message: 'schemaVersion は 1 である必要があります',
          },
        ],
      });

      const unknownTop = parser({ ...validFullFeature(), unknownTopLevel: 'bad' });
      expect(unknownTop.ok).toBe(false);
      if (!unknownTop.ok) {
        expect(unknownTop.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
          { code: 'unknown_key', pointer: '/unknownTopLevel' },
        ]);
      }
    }
  });
});
