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
      'lightBrief',
      'formalTargets',
      'policyReview',
      'retired',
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
    expect(parsedPlan52Design).toEqual({
      ok: false,
      problems: [
        {
          code: 'traceability_bypass',
          pointer: '/defeaters/0/requirements',
          message: '必須の参照一覧（REQ- または SPEC-）は 1 件以上必要です',
        },
        {
          code: 'invalid_value',
          pointer: '/defeaters/0/rationale',
          message: 'resolution を指定した場合、rationale は空白以外の文字列が必要です',
        },
      ],
    });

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
    expect(planResult).toEqual({
      ok: false,
      problems: [
        {
          code: 'risk_level_below_computed',
          pointer: '/requirements/0/risk/level',
          message: 'risk.level（Medium）は算出値（High）より低くできません',
        },
        {
          code: 'light_brief_with_high_risk',
          pointer: '/tailoring',
          message: 'High リスクの要求を含む機能では light-brief を選択できません',
        },
      ],
    });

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
          summary: 'impact 5 x probability 1 は安全弁により Medium',
          risk: { impact: 5, probability: 1 },
        },
      ],
    });
    expect(omittedLevel.ok).toBe(true);
    if (omittedLevel.ok) {
      expect(omittedLevel.value.requirements[0]?.risk).toEqual({
        impact: 5,
        probability: 1,
        effectiveLevel: 'Medium',
      });
      expect(Object.hasOwn(omittedLevel.value.requirements[0]!.risk, 'level')).toBe(false);
    }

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

    const mediumDowngradeInLightBrief = parsePlan({
      schemaVersion: SCHEMA_VERSION,
      featureId: 'FEAT-light-medium',
      title: 'Medium 格下げは light_brief_with_high_risk を出さない',
      watchPaths: ['src/ui/**'],
      tailoring: 'light-brief',
      requirements: [
        {
          id: 'REQ-1',
          summary: 'impact 3 x probability 2 は算出値 Medium',
          risk: { impact: 3, probability: 2, level: 'Low' },
        },
      ],
    });
    expect(mediumDowngradeInLightBrief).toEqual({
      ok: false,
      problems: [
        {
          code: 'risk_level_below_computed',
          pointer: '/requirements/0/risk/level',
          message: 'risk.level（Low）は算出値（Medium）より低くできません',
        },
      ],
    });

    expect(
      parsePlan({
        schemaVersion: SCHEMA_VERSION,
        featureId: 'FEAT-light-explicit-low',
        title: '明示 Low',
        watchPaths: ['src/ui/**'],
        tailoring: 'light-brief',
        requirements: [
          {
            id: 'REQ-1',
            summary: '明示 Low',
            risk: { impact: 1, probability: 1, level: 'Low' },
          },
        ],
      }).ok,
    ).toBe(true);

    expect(
      parsePlan({
        schemaVersion: SCHEMA_VERSION,
        featureId: 'FEAT-light-high-omitted',
        title: '省略 level で算出 High',
        watchPaths: ['src/pay/**'],
        tailoring: 'light-brief',
        requirements: [
          {
            id: 'REQ-1',
            summary: '算出値 High',
            risk: { impact: 4, probability: 3 },
          },
        ],
      }),
    ).toEqual({
      ok: false,
      problems: [
        {
          code: 'light_brief_with_high_risk',
          pointer: '/tailoring',
          message: 'High リスクの要求を含む機能では light-brief を選択できません',
        },
      ],
    });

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

    const invalidLevelLowNotHighInLightBrief = parsePlan({
      schemaVersion: SCHEMA_VERSION,
      featureId: 'FEAT-light-invalid-level-low',
      title: '不正な level で算出 Low',
      watchPaths: ['src/ui/**'],
      tailoring: 'light-brief',
      requirements: [
        {
          id: 'REQ-1',
          summary: '低リスク',
          risk: { impact: 1, probability: 1, level: 'Critical' },
        },
      ],
    });
    expect(invalidLevelLowNotHighInLightBrief.ok).toBe(false);
    if (!invalidLevelLowNotHighInLightBrief.ok) {
      expect(
        invalidLevelLowNotHighInLightBrief.problems.map(({ code, pointer }) => ({ code, pointer })),
      ).toEqual([{ code: 'invalid_value', pointer: '/requirements/0/risk/level' }]);
    }

    const malformedRequirements = parsePlan({
      schemaVersion: SCHEMA_VERSION,
      featureId: 'FEAT-malformed-reqs',
      title: '不正な requirement 要素',
      watchPaths: ['src/ui/**'],
      tailoring: 'light-brief',
      requirements: [null, { id: 'REQ-1', summary: 'risk が非オブジェクト', risk: null }],
    });
    expect(malformedRequirements.ok).toBe(false);
    if (!malformedRequirements.ok) {
      expect(
        malformedRequirements.problems.map(({ code, pointer }) => ({ code, pointer })),
      ).toEqual([
        { code: 'invalid_value', pointer: '/requirements/0' },
        { code: 'invalid_value', pointer: '/requirements/1/risk' },
      ]);
    }
  });

  test('guides migration only for explicit Low at 5 x 1 and preserves Medium and High', () => {
    const plan = planSection52BillingCoupon();
    const risk = { impact: 5, probability: 1 };
    const requirements = (level: string) => [
      { id: 'SPEC-bill-01', summary: '誤請求を防ぐ', risk: { ...risk, level } },
    ];
    expect(parsePlan({ ...plan, requirements: requirements('Low') })).toEqual({
      ok: false,
      problems: [{
        code: 'risk_level_below_computed',
        pointer: '/requirements/0/risk/level',
        message: 'risk.level（Low）は算出値（Medium）より低くできません。level を省略するか、Medium または High に変更してください。High では light-brief を選べません',
      }],
    });

    for (const level of ['Medium', 'High']) {
      const parsed = parsePlan({ ...plan, requirements: requirements(level) });
      expect(parsed.ok).toBe(true);
      if (parsed.ok) {
        expect(parsed.value.requirements[0]?.risk).toEqual({ ...risk, level, effectiveLevel: level });
      }
    }
    expect(parsePlan({ ...plan, tailoring: 'light-brief', requirements: requirements('High') }))
      .toEqual({
        ok: false,
        problems: [{
          code: 'light_brief_with_high_risk',
          pointer: '/tailoring',
          message: 'High リスクの要求を含む機能では light-brief を選択できません',
        }],
      });
  });

  test.each([
    [5, 'risk.level（Low）は算出値（High）より低くできません'],
    [4, 'risk.level（Low）は算出値（Medium）より低くできません'],
  ] as const)('rejects explicit Low at %i x 2 without migration advice', (impact, message) => {
    const plan = parsePlan({
      ...planSection52BillingCoupon(),
      requirements: [{
        id: 'SPEC-bill-01',
        summary: '誤請求を防ぐ',
        risk: { impact, probability: 2, level: 'Low' },
      }],
    });
    expect(plan).toEqual({
      ok: false,
      problems: [{ code: 'risk_level_below_computed', pointer: '/requirements/0/risk/level', message }],
    });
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
    expect(emptyLists).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/watchPaths',
          message: '1 件以上のパスが必要です',
        },
        {
          code: 'invalid_value',
          pointer: '/requirements',
          message: '1 件以上の要求が必要です',
        },
      ],
    });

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
    expect(badRiskScores).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/requirements/0/risk/impact',
          message: '1 以上 5 以下の整数である必要があります',
        },
        {
          code: 'invalid_value',
          pointer: '/requirements/0/risk/probability',
          message: '1 以上 5 以下の整数である必要があります',
        },
        {
          code: 'invalid_value',
          pointer: '/requirements/1/risk/impact',
          message: '1 以上 5 以下の整数である必要があります',
        },
        {
          code: 'invalid_value',
          pointer: '/requirements/1/risk/probability',
          message: '1 以上 5 以下の整数である必要があります',
        },
      ],
    });

    const unknownKeys = parsePlan({
      ...validFullFeature(),
      extraRoot: 1,
      requirements: [
        {
          id: 'SPEC-bill-01',
          summary: 'ok',
          risk: { impact: 2, probability: 2, extraRisk: 1 },
          allocation: {
            formalZ3Mr: false,
            shiftLeftTarget: 'tanstack-oracles',
            systemVerification: [],
            extraAlloc: 1,
          },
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

  test('rejects non-array designModes and defeaters in parseDesign', () => {
    expect(
      parseDesign({
        schemaVersion: SCHEMA_VERSION,
        designModes: 'not-an-array',
        defeaters: 'not-an-array',
      }),
    ).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/designModes',
          message: '配列である必要があります',
        },
        {
          code: 'invalid_value',
          pointer: '/defeaters',
          message: '配列である必要があります',
        },
      ],
    });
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
    expect(parsed).toEqual({
      ok: false,
      problems: [
        {
          code: 'unknown_design_mode',
          pointer: '/designModes/0/mode',
          message: '未定義の設計モードです',
        },
      ],
    });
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
    expect(parsed).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/designModes/1/mode',
          message: 'formal-z3-mr は 1 機能につき 1 件までです',
        },
        {
          code: 'invalid_value',
          pointer: '/designModes/3/mode',
          message: 'structured-model は 1 機能につき 1 件までです',
        },
        {
          code: 'invalid_value',
          pointer: '/designModes/5/externalCharter',
          message: 'externalCharter が重複しています',
        },
      ],
    });
  });

  test('validates designModes externalCharter misuse, inline/external conflicts, and reference priority rules', () => {
    const onNonExploratory = parseDesign({
      schemaVersion: SCHEMA_VERSION,
      designModes: [
        { mode: 'formal-z3-mr', externalCharter: 'SES-1' },
        { mode: 'structured-model', externalCharter: 'SES-2' },
      ],
    });
    expect(onNonExploratory).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/designModes/0/externalCharter',
          message: 'externalCharter は exploratory-sbtm のみ指定できます',
        },
        {
          code: 'invalid_value',
          pointer: '/designModes/1/externalCharter',
          message: 'externalCharter は exploratory-sbtm のみ指定できます',
        },
      ],
    });

    expect(
      parseDesign({
        schemaVersion: SCHEMA_VERSION,
        designModes: [{ mode: 'formal-z3-mr', externalCharter: 'SES-1', id: 'MODEL-1' }],
      }),
    ).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/designModes/0/externalCharter',
          message: 'externalCharter は exploratory-sbtm のみ指定できます',
        },
        {
          code: 'traceability_bypass',
          pointer: '/designModes/0/requirements',
          message: '必須の参照一覧（REQ- または SPEC-）は 1 件以上必要です',
        },
        {
          code: 'traceability_bypass',
          pointer: '/designModes/0/risks',
          message: '必須の参照一覧（RISK-）は 1 件以上必要です',
        },
      ],
    });

    expect(
      parseDesign({
        schemaVersion: SCHEMA_VERSION,
        designModes: [
          { mode: 'formal-z3-mr', externalCharter: 'SES-1', requirements: ['SPEC-1'] },
        ],
      }),
    ).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/designModes/0/externalCharter',
          message: 'externalCharter は exploratory-sbtm のみ指定できます',
        },
        {
          code: 'invalid_value',
          pointer: '/designModes/0/id',
          message: 'MODEL- で始まる識別子が必要です',
        },
        {
          code: 'traceability_bypass',
          pointer: '/designModes/0/risks',
          message: '必須の参照一覧（RISK-）は 1 件以上必要です',
        },
      ],
    });

    expect(
      parseDesign({
        schemaVersion: SCHEMA_VERSION,
        designModes: [
          { mode: 'formal-z3-mr', externalCharter: 'SES-1', risks: ['RISK-SPEC-1'] },
        ],
      }),
    ).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/designModes/0/externalCharter',
          message: 'externalCharter は exploratory-sbtm のみ指定できます',
        },
        {
          code: 'invalid_value',
          pointer: '/designModes/0/id',
          message: 'MODEL- で始まる識別子が必要です',
        },
        {
          code: 'traceability_bypass',
          pointer: '/designModes/0/requirements',
          message: '必須の参照一覧（REQ- または SPEC-）は 1 件以上必要です',
        },
      ],
    });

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
    expect(combinedExternalInline).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/designModes/0/id',
          message: 'externalCharter を指定した場合、id は指定できません',
        },
        {
          code: 'invalid_value',
          pointer: '/designModes/0/requirements',
          message: 'externalCharter を指定した場合、requirements は指定できません',
        },
        {
          code: 'invalid_value',
          pointer: '/designModes/0/risks',
          message: 'externalCharter を指定した場合、risks は指定できません',
        },
      ],
    });

    const charterPriority = parseDesign({
      schemaVersion: SCHEMA_VERSION,
      designModes: [
        { mode: 'exploratory-sbtm' },
        { mode: 'exploratory-sbtm', externalCharter: '' },
        { mode: 'exploratory-sbtm', externalCharter: 123 },
        { mode: 'exploratory-sbtm', externalCharter: 'MODEL-1' },
        { mode: 'exploratory-sbtm', requirements: [123] },
        { mode: 'exploratory-sbtm', risks: ['BAD-RISK'] },
      ],
    });
    expect(charterPriority).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/designModes/0',
          message: 'exploratory-sbtm には id または externalCharter が必要です',
        },
        {
          code: 'invalid_value',
          pointer: '/designModes/1/externalCharter',
          message: '空でない文字列である必要があります',
        },
        {
          code: 'invalid_value',
          pointer: '/designModes/2/externalCharter',
          message: '空でない文字列である必要があります',
        },
        {
          code: 'traceability_bypass',
          pointer: '/designModes/3/externalCharter',
          message: 'SES- で始まる識別子が必要です',
        },
        {
          code: 'invalid_value',
          pointer: '/designModes/4',
          message: 'exploratory-sbtm には id または externalCharter が必要です',
        },
        {
          code: 'invalid_value',
          pointer: '/designModes/4/requirements/0',
          message: '空でない文字列である必要があります',
        },
        {
          code: 'traceability_bypass',
          pointer: '/designModes/4/risks',
          message: '必須の参照一覧（RISK-）は 1 件以上必要です',
        },
        {
          code: 'invalid_value',
          pointer: '/designModes/5',
          message: 'exploratory-sbtm には id または externalCharter が必要です',
        },
        {
          code: 'traceability_bypass',
          pointer: '/designModes/5/requirements',
          message: '必須の参照一覧（REQ- または SPEC-）は 1 件以上必要です',
        },
        {
          code: 'traceability_bypass',
          pointer: '/designModes/5/risks/0',
          message: 'RISK- で始まる識別子が必要です',
        },
      ],
    });
  });

  test('validates inline designModes required array ref priority, id prefixes, and malformed entries', () => {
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
    expect(inlinePriority).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/designModes/0/id',
          message: 'MODEL- で始まる識別子が必要です',
        },
        {
          code: 'traceability_bypass',
          pointer: '/designModes/0/requirements',
          message: '必須の参照一覧（REQ- または SPEC-）は 1 件以上必要です',
        },
        {
          code: 'invalid_value',
          pointer: '/designModes/0/risks',
          message: '配列である必要があります',
        },
        {
          code: 'unknown_key',
          pointer: '/designModes/1/extraModeKey',
          message: '未定義のキーです: extraModeKey',
        },
        {
          code: 'invalid_value',
          pointer: '/designModes/1/id',
          message: 'SES- で始まる識別子が必要です',
        },
        {
          code: 'invalid_value',
          pointer: '/designModes/1/requirements/0',
          message: '空でない文字列である必要があります',
        },
        {
          code: 'invalid_value',
          pointer: '/designModes/1/requirements/1',
          message: '空でない文字列である必要があります',
        },
        {
          code: 'traceability_bypass',
          pointer: '/designModes/1/requirements/2',
          message: 'REQ- または SPEC- で始まる識別子が必要です',
        },
        {
          code: 'traceability_bypass',
          pointer: '/designModes/1/risks/0',
          message: 'RISK- で始まる識別子が必要です',
        },
        {
          code: 'invalid_value',
          pointer: '/designModes/2',
          message: 'オブジェクトである必要があります',
        },
        {
          code: 'invalid_value',
          pointer: '/designModes/3/mode',
          message: '文字列である必要があります',
        },
      ],
    });
  });

  test('reports non-integer and out-of-range model numbers at their escaped pointers', () => {
    const exact = [Number.MIN_SAFE_INTEGER, 0, Number.MAX_SAFE_INTEGER, '0.5', null];
    const problem = (pointer: string) => ({
      code: 'invalid_value', pointer, message: 'モデルの数値は安全整数にのみ対応しています',
    });
    expect(parseDesign({
      schemaVersion: SCHEMA_VERSION,
      formalModel: { 'a/b~': [{ weights: [1, 0.5, Number.MAX_SAFE_INTEGER + 1] }] },
      structuredModel: { values: [Number.NaN, -Infinity, Infinity, Number.MIN_SAFE_INTEGER - 1] },
      exploratoryCharters: { 'SES/a~': { 'limits/~': [0, 0.5] }, 'SES-b': { value: Infinity } },
    })).toStrictEqual({ ok: false, problems: [
      problem('/formalModel/a~1b~0/0/weights/1'), problem('/formalModel/a~1b~0/0/weights/2'),
      problem('/structuredModel/values/0'), problem('/structuredModel/values/1'),
      problem('/structuredModel/values/2'), problem('/structuredModel/values/3'),
      problem('/exploratoryCharters/SES~1a~0/limits~1~0/1'), problem('/exploratoryCharters/SES-b/value'),
    ] });
    const model = {
      schemaVersion: SCHEMA_VERSION, structuredModel: { exact }, formalModel: { exact },
      exploratoryCharters: { 'SES-a': { exact } },
    };
    expect(() => parseDesign(model)).not.toThrow();
    expect(parseDesign(model)).toStrictEqual({ ok: true, value: model });
    const shared = { threshold: 0.5 };
    expect(parseDesign({ schemaVersion: SCHEMA_VERSION, structuredModel: { values: [shared, shared] } }))
      .toStrictEqual({ ok: false, problems: [problem('/structuredModel/values/0/threshold')] });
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
    expect(parsed).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/formalModel',
          message: 'オブジェクトである必要があります',
        },
        {
          code: 'invalid_value',
          pointer: '/structuredModel',
          message: 'オブジェクトである必要があります',
        },
        {
          code: 'invalid_value',
          pointer: '/exploratoryCharters/SES~1bad',
          message: 'オブジェクトである必要があります',
        },
      ],
    });

    const badChartersRoot = parseDesign({
      schemaVersion: SCHEMA_VERSION,
      exploratoryCharters: ['SES-1'],
    });
    expect(badChartersRoot).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/exploratoryCharters',
          message: 'オブジェクトである必要があります',
        },
      ],
    });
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
        {
          id: 'DEF-6',
          doubt: '不正な resolution と妥当な rationale',
          requirements: ['SPEC-1'],
          resolution: 'accepted',
          rationale: '妥当な理由',
        },
        {
          id: 'DEF-7',
          doubt: '不正な resolution と省略 rationale',
          requirements: ['SPEC-1'],
          resolution: 'accepted',
        },
        {
          id: 'DEF-8',
          doubt: '不正な resolution と非文字列 rationale',
          requirements: ['SPEC-1'],
          resolution: 'accepted',
          rationale: 123,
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
        { code: 'invalid_value', pointer: '/defeaters/5/resolution' },
        { code: 'invalid_value', pointer: '/defeaters/6/resolution' },
        { code: 'invalid_value', pointer: '/defeaters/7/resolution' },
        { code: 'invalid_value', pointer: '/defeaters/7/rationale' },
        { code: 'invalid_value', pointer: '/defeaters/8' },
      ]);
      expect(parsed.problems[0]?.message).toBe(
        '必須の参照一覧（REQ- または SPEC-）は 1 件以上必要です',
      );
      expect(parsed.problems[1]?.message).toBe(
        'resolution を指定した場合、rationale は空白以外の文字列が必要です',
      );
      expect(parsed.problems[2]?.message).toBe('resolution がない場合、rationale は指定できません');
      expect(parsed.problems[6]?.message).toBe('空白以外の文字列が必要です');
      expect(parsed.problems[10]?.message).toBe('空白以外の文字列が必要です');
      expect(parsed.problems[11]?.message).toBe('オブジェクトである必要があります');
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

  test('rejects class instances and built-in objects inside nested requirement, risk, and allocation fields', () => {
    class RiskClass {
      impact = 5;
      probability = 2;
      level = 'Low';
    }
    class RequirementClass {
      id = 'SPEC-class';
      summary = 'class instance requirement';
      risk = { impact: 1, probability: 1 };
    }

    const withRiskClass = parsePlan({
      schemaVersion: SCHEMA_VERSION,
      featureId: 'FEAT-class-risk',
      title: 'クラス実体リスク',
      watchPaths: ['src/**'],
      tailoring: 'light-brief',
      requirements: [
        {
          id: 'SPEC-class-1',
          summary: 'High 引き下げのクラス実体',
          risk: new RiskClass(),
        },
      ],
    });
    expect(withRiskClass).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/requirements/0/risk',
          message: 'オブジェクトである必要があります',
        },
      ],
    });

    const withReqAndAllocClass = parsePlan({
      schemaVersion: SCHEMA_VERSION,
      featureId: 'FEAT-class-req',
      title: 'クラス実体要件と配分',
      watchPaths: ['src/**'],
      tailoring: 'light-brief',
      requirements: [
        new RequirementClass(),
        {
          id: 'SPEC-alloc-date',
          summary: 'Date 配分',
          risk: { impact: 1, probability: 1 },
          allocation: new Date(0),
        },
      ],
    });
    expect(withReqAndAllocClass).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/requirements/0',
          message: 'オブジェクトである必要があります',
        },
        {
          code: 'invalid_value',
          pointer: '/requirements/1/allocation',
          message: 'オブジェクトである必要があります',
        },
      ],
    });
  });

  test('requires all three child fields when allocation is present', () => {
    const validWithEmptySystemVerification = parsePlan({
      schemaVersion: SCHEMA_VERSION,
      featureId: 'FEAT-alloc-ok',
      title: '配分指定あり',
      watchPaths: ['src/**'],
      tailoring: 'light-brief',
      requirements: [
        {
          id: 'REQ-1',
          summary: '配分3項目すべて指定',
          risk: { impact: 1, probability: 1 },
          allocation: {
            formalZ3Mr: false,
            shiftLeftTarget: 'vitest',
            systemVerification: [],
          },
        },
      ],
    });
    expect(validWithEmptySystemVerification).toEqual({
      ok: true,
      value: {
        schemaVersion: SCHEMA_VERSION,
        featureId: 'FEAT-alloc-ok',
        title: '配分指定あり',
        watchPaths: ['src/**'],
        tailoring: 'light-brief',
        requirements: [
          {
            id: 'REQ-1',
            summary: '配分3項目すべて指定',
            risk: { impact: 1, probability: 1, effectiveLevel: 'Low' },
            allocation: {
              formalZ3Mr: false,
              shiftLeftTarget: 'vitest',
              systemVerification: [],
            },
          },
        ],
      },
    });

    const emptyAllocation = parsePlan({
      schemaVersion: SCHEMA_VERSION,
      featureId: 'FEAT-alloc-empty',
      title: '空配分',
      watchPaths: ['src/**'],
      tailoring: 'light-brief',
      requirements: [
        {
          id: 'REQ-1',
          summary: '空オブジェクト配分',
          risk: { impact: 1, probability: 1 },
          allocation: {},
        },
      ],
    });
    expect(emptyAllocation.ok).toBe(false);
    if (!emptyAllocation.ok) {
      expect(emptyAllocation.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/requirements/0/allocation/formalZ3Mr' },
        { code: 'invalid_value', pointer: '/requirements/0/allocation/shiftLeftTarget' },
        { code: 'invalid_value', pointer: '/requirements/0/allocation/systemVerification' },
      ]);
    }

    const partialCases: readonly (readonly [string, Record<string, unknown>, string])[] = [
      [
        'missing formalZ3Mr',
        { shiftLeftTarget: 'vitest', systemVerification: ['playwright'] },
        '/requirements/0/allocation/formalZ3Mr',
      ],
      [
        'missing shiftLeftTarget',
        { formalZ3Mr: true, systemVerification: ['playwright'] },
        '/requirements/0/allocation/shiftLeftTarget',
      ],
      [
        'missing systemVerification',
        { formalZ3Mr: true, shiftLeftTarget: 'tanstack-oracles' },
        '/requirements/0/allocation/systemVerification',
      ],
    ];
    for (const [, allocation, expectedPointer] of partialCases) {
      const parsed = parsePlan({
        schemaVersion: SCHEMA_VERSION,
        featureId: 'FEAT-alloc-partial',
        title: '部分配分',
        watchPaths: ['src/**'],
        tailoring: 'light-brief',
        requirements: [
          {
            id: 'REQ-1',
            summary: '部分配分は拒否',
            risk: { impact: 1, probability: 1 },
            allocation,
          },
        ],
      });
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
          { code: 'invalid_value', pointer: expectedPointer },
        ]);
      }
    }
  });

  test('rejects Array subclasses and prevents overridden entries/iterator/getter bypasses in parsePlan and parseDesign', () => {
    class Requirements extends Array<unknown> {
      override *entries(): ArrayIterator<[number, unknown]> {}
      override *[Symbol.iterator](): ArrayIterator<unknown> {
        yield 999;
      }
    }

    const subclassBypass = parsePlan({
      schemaVersion: SCHEMA_VERSION,
      featureId: 'FEAT-x',
      title: 'Example',
      watchPaths: ['src/**'],
      tailoring: 'light-brief',
      requirements: new Requirements({
        id: 'REQ-1',
        summary: 'Example',
        risk: { impact: 5, probability: 2, level: 'Low' },
      }),
    });
    expect(subclassBypass).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/requirements',
          message: '配列である必要があります',
        },
      ],
    });

    const plainWithOverriddenEntries = [
      {
        id: 'REQ-1',
        summary: 'Example',
        risk: { impact: 5, probability: 2, level: 'Low' },
      },
    ];
    Object.defineProperty(plainWithOverriddenEntries, 'entries', {
      value: function* () {},
    });
    const ownEntriesBypass = parsePlan({
      schemaVersion: SCHEMA_VERSION,
      featureId: 'FEAT-x',
      title: 'Example',
      watchPaths: ['src/**'],
      tailoring: 'light-brief',
      requirements: plainWithOverriddenEntries,
    });
    expect(ownEntriesBypass.ok).toBe(false);
    if (!ownEntriesBypass.ok) {
      expect(ownEntriesBypass.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'risk_level_below_computed', pointer: '/requirements/0/risk/level' },
        { code: 'light_brief_with_high_risk', pointer: '/tailoring' },
      ]);
    }

    let riskReads = 0;
    const getterReq = {
      id: 'REQ-1',
      summary: 'getter check',
      get risk() {
        riskReads += 1;
        return riskReads === 1
          ? { impact: 5, probability: 2, level: 'Low' }
          : { impact: 1, probability: 1, level: 'Low' };
      },
    };
    const getterResult = parsePlan({
      schemaVersion: SCHEMA_VERSION,
      featureId: 'FEAT-getter',
      title: 'getter',
      watchPaths: ['src/**'],
      tailoring: 'light-brief',
      requirements: [getterReq],
    });
    expect(getterResult.ok).toBe(false);
    if (!getterResult.ok) {
      expect(getterResult.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'risk_level_below_computed', pointer: '/requirements/0/risk/level' },
        { code: 'light_brief_with_high_risk', pointer: '/tailoring' },
      ]);
    }

    const subclassWatchAndSystem = parsePlan({
      schemaVersion: SCHEMA_VERSION,
      featureId: 'FEAT-sub',
      title: 'subclass arrays',
      watchPaths: new Requirements('src/**'),
      tailoring: 'light-brief',
      requirements: [
        {
          id: 'REQ-1',
          summary: 'ok',
          risk: { impact: 1, probability: 1 },
          allocation: {
            formalZ3Mr: false,
            shiftLeftTarget: 'vitest',
            systemVerification: new Requirements('playwright'),
          },
        },
      ],
    });
    expect(subclassWatchAndSystem).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/watchPaths',
          message: '配列である必要があります',
        },
        {
          code: 'invalid_value',
          pointer: '/requirements/0/allocation/systemVerification',
          message: '配列である必要があります',
        },
      ],
    });

    const subclassDesign = parseDesign({
      schemaVersion: SCHEMA_VERSION,
      designModes: new Requirements({
        mode: 'formal-z3-mr',
        id: 'MODEL-1',
        requirements: ['SPEC-1'],
        risks: ['RISK-SPEC-1'],
      }),
      defeaters: new Requirements({
        id: 'DEF-1',
        doubt: 'doubt',
        requirements: ['SPEC-1'],
      }),
    });
    expect(subclassDesign).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/designModes',
          message: '配列である必要があります',
        },
        {
          code: 'invalid_value',
          pointer: '/defeaters',
          message: '配列である必要があります',
        },
      ],
    });

    const designReqs = ['SPEC-1'];
    Object.defineProperty(designReqs, Symbol.iterator, {
      value: function* () {
        yield 999;
      },
    });
    let rationaleReads = 0;
    const designGetterDefeater = {
      id: 'DEF-1',
      doubt: 'getter rationale',
      requirements: ['SPEC-1'],
      resolution: 'resolved_by_spec_update',
      get rationale() {
        rationaleReads += 1;
        return rationaleReads === 1 ? '   ' : 'valid rationale';
      },
    };
    const designWithTricks = parseDesign({
      schemaVersion: SCHEMA_VERSION,
      designModes: [
        {
          mode: 'formal-z3-mr',
          id: 'MODEL-1',
          requirements: designReqs,
          risks: ['RISK-SPEC-1'],
        },
      ],
      defeaters: [designGetterDefeater],
    });
    expect(designWithTricks).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/defeaters/0/rationale',
          message: 'resolution を指定した場合、rationale は空白以外の文字列が必要です',
        },
      ],
    });

    const designValidIter = parseDesign({
      schemaVersion: SCHEMA_VERSION,
      designModes: [
        {
          mode: 'formal-z3-mr',
          id: 'MODEL-1',
          requirements: designReqs,
          risks: ['RISK-SPEC-1'],
        },
      ],
    });
    expect(designValidIter).toEqual({
      ok: true,
      value: {
        schemaVersion: SCHEMA_VERSION,
        designModes: [
          {
            mode: 'formal-z3-mr',
            id: 'MODEL-1',
            requirements: ['SPEC-1'],
            risks: ['RISK-SPEC-1'],
          },
        ],
      },
    });
  });

  test('snapshots fixed-length arrays once to reject shrinking getters, prevent second-read errors, and handle cycles and DAGs', () => {
    const lowReq = { id: 'REQ-low', summary: 'low', risk: { impact: 1, probability: 1 } };
    const highReq = { id: 'REQ-high', summary: 'high', risk: { impact: 5, probability: 3 } };
    const shrinkingReqs: unknown[] = [lowReq, highReq];
    Object.defineProperty(shrinkingReqs, 0, {
      enumerable: true,
      get() {
        shrinkingReqs.length = 1;
        return lowReq;
      },
    });
    const shrinkingPlan = parsePlan({
      schemaVersion: SCHEMA_VERSION,
      featureId: 'FEAT-shrink',
      title: 'shrinking requirements',
      watchPaths: ['src/**'],
      tailoring: 'light-brief',
      requirements: shrinkingReqs,
    });
    expect(shrinkingPlan).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/requirements/1',
          message: 'オブジェクトである必要があります',
        },
      ],
    });

    const shrinkingWatch: unknown[] = ['src/**', 'lib/**'];
    Object.defineProperty(shrinkingWatch, 0, {
      enumerable: true,
      get() {
        shrinkingWatch.length = 1;
        return 'src/**';
      },
    });
    const shrinkingWatchPlan = parsePlan({
      schemaVersion: SCHEMA_VERSION,
      featureId: 'FEAT-shrink-watch',
      title: 'shrinking watchPaths',
      watchPaths: shrinkingWatch,
      tailoring: 'light-brief',
      requirements: [lowReq],
    });
    expect(shrinkingWatchPlan.ok).toBe(false);
    if (!shrinkingWatchPlan.ok) {
      expect(shrinkingWatchPlan.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/watchPaths/1' },
      ]);
    }

    let readOnce = 0;
    const oneShotReqs: unknown[] = [highReq];
    Object.defineProperty(oneShotReqs, 0, {
      enumerable: true,
      get() {
        readOnce += 1;
        if (readOnce > 1) throw new TypeError('must not re-evaluate getter');
        return {
          id: 'REQ-high',
          summary: 'high',
          risk: { impact: 5, probability: 2, level: 'Low' },
        };
      },
    });
    const failedWithOneShot = parsePlan({
      schemaVersion: SCHEMA_VERSION,
      featureId: 'FEAT-oneshot',
      title: '',
      watchPaths: ['src/**'],
      tailoring: 'light-brief',
      requirements: oneShotReqs,
    });
    expect(readOnce).toBe(1);
    expect(failedWithOneShot.ok).toBe(false);
    if (!failedWithOneShot.ok) {
      expect(failedWithOneShot.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/title' },
        { code: 'risk_level_below_computed', pointer: '/requirements/0/risk/level' },
        { code: 'light_brief_with_high_risk', pointer: '/tailoring' },
      ]);
    }
  });

  test('memoizes shared plain objects and arrays once without re-evaluating getters and rejects null-prototype arrays', () => {
    let sharedRiskReads = 0;
    const sharedRisk = {
      impact: 5,
      probability: 2,
      get level() {
        sharedRiskReads += 1;
        return 'Low';
      },
    };
    const dagPlan = parsePlan({
      schemaVersion: SCHEMA_VERSION,
      featureId: 'FEAT-dag',
      title: '',
      watchPaths: ['src/**'],
      tailoring: 'light-brief',
      requirements: [
        { id: 'REQ-1', summary: 'first', risk: sharedRisk },
        { id: 'REQ-2', summary: 'second', risk: sharedRisk },
      ],
    });
    expect(sharedRiskReads).toBe(1);
    expect(dagPlan.ok).toBe(false);
    if (!dagPlan.ok) {
      expect(dagPlan.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/title' },
        { code: 'risk_level_below_computed', pointer: '/requirements/0/risk/level' },
        { code: 'risk_level_below_computed', pointer: '/requirements/1/risk/level' },
        { code: 'light_brief_with_high_risk', pointer: '/tailoring' },
      ]);
    }

    let sharedArrayReads = 0;
    const sharedBadReqs: unknown[] = ['BAD-REQ'];
    Object.defineProperty(sharedBadReqs, 0, {
      enumerable: true,
      get() {
        sharedArrayReads += 1;
        return 'BAD-REQ';
      },
    });
    Object.defineProperty(sharedBadReqs, 'entries', { value: function* () {} });
    const nullProtoArray = Object.setPrototypeOf([], null);
    const dagDesign = parseDesign({
      schemaVersion: SCHEMA_VERSION,
      designModes: [
        {
          mode: 'formal-z3-mr',
          id: 'MODEL-1',
          requirements: sharedBadReqs,
          risks: ['RISK-SPEC-1'],
        },
        {
          mode: 'structured-model',
          id: 'MODEL-2',
          requirements: sharedBadReqs,
          risks: ['RISK-SPEC-1'],
        },
      ],
      exploratoryCharters: nullProtoArray,
    });
    expect(sharedArrayReads).toBe(1);
    expect(dagDesign.ok).toBe(false);
    if (!dagDesign.ok) {
      expect(dagDesign.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'traceability_bypass', pointer: '/designModes/0/requirements/0' },
        { code: 'traceability_bypass', pointer: '/designModes/1/requirements/0' },
        { code: 'invalid_value', pointer: '/exploratoryCharters' },
      ]);
    }
  });

  test('terminates cleanly on cyclic plain objects and arrays', () => {
    const directCyclicObj: Record<string, unknown> = {};
    directCyclicObj.self = directCyclicObj;
    const cyclicArray: unknown[] = [];
    cyclicArray.push(cyclicArray);
    expect(
      parsePlan({
        schemaVersion: SCHEMA_VERSION,
        featureId: 'FEAT-cycle',
        title: 'cycle',
        watchPaths: ['src/**'],
        tailoring: 'light-brief',
        requirements: [
          { id: 'REQ-1', summary: 's', risk: directCyclicObj },
          cyclicArray,
        ],
      }).ok,
    ).toBe(false);
  });

  test('handles deeply nested JSON structures without stack overflow in parsePlan and parseDesign', () => {
    const deep: unknown = JSON.parse(`${'['.repeat(7200)}1${']'.repeat(7200)}`);

    expect(parsePlan({ schemaVersion: 2, requirements: deep })).toEqual({
      ok: false,
      problems: [
        {
          code: 'unsupported_schema_version',
          pointer: '/schemaVersion',
          message: 'schemaVersion は 1 である必要があります',
        },
      ],
    });
    expect(parseDesign({ schemaVersion: 2, formalModel: { deep } })).toEqual({
      ok: false,
      problems: [
        {
          code: 'unsupported_schema_version',
          pointer: '/schemaVersion',
          message: 'schemaVersion は 1 である必要があります',
        },
      ],
    });

    const deepFormalModel = parseDesign({
      schemaVersion: SCHEMA_VERSION,
      formalModel: { nested: deep },
    });
    expect(deepFormalModel.ok).toBe(true);
  });
});
