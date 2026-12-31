import * as z from 'zod/mini';
import {
  DESIGN_MODES,
  TAILORING_PROFILES,
  type DesignMode,
  type TailoringProfile,
} from './governance.ts';
import { isNonBlankString, isValidId, normalizeId } from './identifiers.ts';
import { joinPointer, SCHEMA_VERSION, type Parsed, type SchemaProblem } from './problems.ts';
import {
  computeRiskLevel,
  evaluateRisk,
  isRiskLevel,
  isRiskScore,
  RISK_LEVELS,
  type RiskLevel,
  type RiskScore,
} from './risk.ts';
import { formalTargetsSchema, targetIdentitySchema, type FormalTarget } from './targets.ts';
import {
  addCustomProblem,
  checkSchemaVersion,
  expectedPrefixLabel,
  findUnknownKeyProblems,
  idSchema,
  isPlainArray,
  isPlainRecord,
  issuesToProblems,
  nonBlankStringSchema,
  omitUndefinedProperties,
  parseRequiredArrayRef,
  requiredArrayRefSchema,
  snapshotPlainTree,
  strictPlainArray,
  strictPlainObject,
  validatePresentScalarRef,
} from './zod-helpers.ts';

export const FEATURE_PLAN_KEYS = [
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
] as const;

export const FEATURE_DESIGN_KEYS = [
  'designModes',
  'formalModel',
  'structuredModel',
  'exploratoryCharters',
  'defeaters',
] as const;

export const DEFEATER_RESOLUTIONS = ['resolved_by_spec_update'] as const;

export type DefeaterResolution = (typeof DEFEATER_RESOLUTIONS)[number];

export interface RequirementAllocation {
  readonly formalZ3Mr: boolean;
  readonly shiftLeftTarget: string;
  readonly systemVerification: readonly string[];
}

export interface FeatureRequirementRisk {
  readonly impact: RiskScore;
  readonly probability: RiskScore;
  readonly probabilityRationale?: string;
  readonly level?: RiskLevel;
  readonly effectiveLevel: RiskLevel;
}

export interface FeatureRequirement {
  readonly id: string;
  readonly summary: string;
  readonly risk: FeatureRequirementRisk;
  readonly source?: Readonly<z.output<typeof sourceSchema>>;
  readonly allocation?: RequirementAllocation;
}

export interface FeaturePlan {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly featureId: string;
  readonly title: string;
  readonly watchPaths: readonly string[];
  readonly tailoring: TailoringProfile;
  readonly requirements: readonly FeatureRequirement[];
  readonly lightBrief?: Readonly<z.output<typeof lightBriefSchema>>;
  readonly formalTargets?: readonly FormalTarget[];
  readonly policyReview?: {
    readonly previousDecisionId: string;
    readonly reason: string;
    readonly lostGuarantee: string;
    readonly alternativeVerification: string;
    readonly mappings: readonly {
      readonly from: TargetIdentity;
      readonly to: readonly TargetIdentity[];
    }[];
  };
  readonly retired?: { readonly [Kind in keyof typeof retiredIds]?: readonly string[] };
}

type TargetIdentity = Readonly<z.output<typeof targetIdentitySchema>>;

export interface InlineModelDeclaration {
  readonly mode: 'formal-z3-mr' | 'structured-model';
  readonly id: string;
  readonly requirements: readonly string[];
  readonly risks: readonly string[];
}

export interface InlineExploratoryDeclaration {
  readonly mode: 'exploratory-sbtm';
  readonly id: string;
  readonly requirements: readonly string[];
  readonly risks: readonly string[];
}

export interface ExternalCharterDeclaration {
  readonly mode: 'exploratory-sbtm';
  readonly externalCharter: string;
}

export type DesignModeDeclaration =
  | InlineModelDeclaration
  | InlineExploratoryDeclaration
  | ExternalCharterDeclaration;

export interface Defeater {
  readonly id: string;
  readonly doubt: string;
  readonly requirements: readonly string[];
  readonly resolution?: DefeaterResolution;
  readonly rationale?: string;
}

export interface FeatureDesign {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly designModes?: readonly DesignModeDeclaration[];
  readonly formalModel?: Readonly<Record<string, unknown>>;
  readonly structuredModel?: Readonly<Record<string, unknown>>;
  readonly exploratoryCharters?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly defeaters?: readonly Defeater[];
}

const ALL_FEATURE_KEY_SET: ReadonlySet<string> = new Set<string>([
  ...FEATURE_PLAN_KEYS,
  ...FEATURE_DESIGN_KEYS,
]);

const DESIGN_MODE_ENTRY_KEY_SET: ReadonlySet<string> = new Set<string>([
  'mode',
  'id',
  'requirements',
  'risks',
  'externalCharter',
]);

const DESIGN_MODE_SET: ReadonlySet<unknown> = new Set<string>(DESIGN_MODES);

function isDesignMode(value: unknown): value is DesignMode {
  return DESIGN_MODE_SET.has(value);
}

const riskScoreSchema: z.ZodMiniType<RiskScore> = z.pipe(
  z.unknown().check(
    z.superRefine((value, ctx) => {
      if (!isRiskScore(value)) {
        addCustomProblem(ctx, 'invalid_value', '1 以上 5 以下の整数である必要があります');
      }
    }),
  ),
  z.transform((value) => value as RiskScore),
);

const allocationSchema = strictPlainObject({
  formalZ3Mr: z.boolean(),
  shiftLeftTarget: nonBlankStringSchema(),
  systemVerification: strictPlainArray(nonBlankStringSchema()),
});

const sourceSchema = strictPlainObject({
  ref: z.exactOptional(nonBlankStringSchema()),
  version: z.exactOptional(nonBlankStringSchema()),
  text: z.exactOptional(nonBlankStringSchema()),
});

const lightBriefSchema = strictPlainObject({
  requirements: requiredArrayRefSchema('requirement'),
  reason: nonBlankStringSchema(),
  deferredScope: nonBlankStringSchema(),
  alternativeVerification: nonBlankStringSchema(),
});

const policyReviewSchema = strictPlainObject({
  previousDecisionId: z.string().check(
    z.superRefine((id, ctx) => {
      if (!isValidId(id, 'decisionGate1') && !isValidId(id, 'decisionGate12')) {
        addCustomProblem(ctx, 'traceability_bypass', 'GATE1- または GATE12- の決裁が必要です');
      }
    }),
  ),
  reason: nonBlankStringSchema(),
  lostGuarantee: nonBlankStringSchema(),
  alternativeVerification: nonBlankStringSchema(),
  mappings: strictPlainArray(
    strictPlainObject({
      from: targetIdentitySchema,
      to: strictPlainArray(targetIdentitySchema),
    }),
  ),
});

const retiredIds = {
  requirements: z.exactOptional(strictPlainArray(idSchema('requirement'))),
  models: z.exactOptional(strictPlainArray(idSchema('model'))),
  defeaters: z.exactOptional(strictPlainArray(idSchema('defeater'))),
  sessions: z.exactOptional(strictPlainArray(idSchema('session'))),
};

const featurePlanSchema = z.strictObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  featureId: idSchema('feature'),
  title: nonBlankStringSchema(),
  watchPaths: strictPlainArray(nonBlankStringSchema(), {
    min: 1,
    message: '1 件以上のパスが必要です',
  }),
  tailoring: z.enum(TAILORING_PROFILES),
  requirements: strictPlainArray(
    strictPlainObject({
      id: idSchema('requirement'),
      summary: nonBlankStringSchema(),
      risk: strictPlainObject({
        impact: riskScoreSchema,
        probability: riskScoreSchema,
        probabilityRationale: z.exactOptional(nonBlankStringSchema()),
        level: z.optional(z.enum(RISK_LEVELS)),
      }),
      source: z.exactOptional(sourceSchema),
      allocation: z.optional(allocationSchema),
    }),
  ),
  lightBrief: z.optional(lightBriefSchema),
  formalTargets: z.optional(formalTargetsSchema),
  policyReview: z.optional(policyReviewSchema),
  retired: z.optional(strictPlainObject(retiredIds)),
});

const defeaterSchema = z.strictObject({
  id: idSchema('defeater'),
  doubt: nonBlankStringSchema(),
  requirements: requiredArrayRefSchema('requirement'),
  resolution: z.optional(z.enum(DEFEATER_RESOLUTIONS)),
  rationale: z.optional(z.unknown()),
});

function pickKnownKeys(
  record: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const key of keys) {
    picked[key] = record[key];
  }
  return picked;
}

function checkPlanRiskAndTailoring(
  record: Readonly<Record<string, unknown>>,
): readonly SchemaProblem[] {
  const problems: SchemaProblem[] = [];
  let hasHighRisk = false;

  if (isPlainArray(record.requirements)) {
    for (const [index, requirement] of record.requirements.entries()) {
      if (!isPlainRecord(requirement) || !isPlainRecord(requirement.risk)) {
        continue;
      }
      const { impact, probability, level } = requirement.risk;
      if (!isRiskScore(impact) || !isRiskScore(probability)) {
        continue;
      }
      if (isRiskLevel(level)) {
        const evaluated = evaluateRisk(impact, probability, level);
        if (!evaluated.ok) {
          const message = `risk.level（${evaluated.declaredLevel}）は算出値（${evaluated.computedLevel}）より低くできません`;
          problems.push({
            code: 'risk_level_below_computed',
            pointer: joinPointer(['requirements', index, 'risk', 'level']),
            message: impact === 5 && evaluated.computedLevel === 'Medium'
              ? `${message}。level を省略するか、Medium または High に変更してください。High では light-brief を選べません`
              : message,
          });
          if (evaluated.computedLevel === 'High') {
            hasHighRisk = true;
          }
        } else if (evaluated.value.effectiveLevel === 'High') {
          hasHighRisk = true;
        }
      } else if (computeRiskLevel(impact, probability) === 'High') {
        hasHighRisk = true;
      }
    }
  }

  if (record.tailoring === 'light-brief' && hasHighRisk) {
    problems.push({
      code: 'light_brief_with_high_risk',
      pointer: '/tailoring',
      message: 'High リスクの要求を含む機能では light-brief を選択できません',
    });
  }

  return problems;
}

function checkRetirement(record: Readonly<Record<string, unknown>>): readonly SchemaProblem[] {
  const problems: SchemaProblem[] = [];
  const retired = isPlainRecord(record.retired) ? record.retired : {};
  if (
    isPlainArray(record.requirements) && record.requirements.length === 0 &&
    !(isPlainArray(retired.requirements) && retired.requirements.length > 0)
  ) {
    problems.push({
      code: 'invalid_value',
      pointer: '/requirements',
      message: '1 件以上の要求が必要です',
    });
  }

  // 現役同士の重複はワークスペース全体で検査する。
  const seen = new Set<string>();
  const active = [[record.requirements, 'id'], [record.formalTargets, 'modelId']] as const;
  for (const [entries, key] of active) {
    if (!isPlainArray(entries)) continue;
    for (const entry of entries) {
      if (!isPlainRecord(entry)) continue;
      const id = entry[key];
      if (typeof id === 'string') seen.add(normalizeId(id));
    }
  }
  for (const key of Object.keys(retiredIds)) {
    const ids = retired[key];
    if (!isPlainArray(ids)) continue;
    for (const [index, id] of ids.entries()) {
      if (typeof id !== 'string') continue;
      const normalized = normalizeId(id);
      if (seen.has(normalized)) {
        problems.push({
          code: 'duplicate_id',
          pointer: joinPointer(['retired', key, index]),
          message: '廃止した識別子が現役または廃止済みの識別子と重複しています',
        });
      }
      seen.add(normalized);
    }
  }

  return problems;
}

export function parsePlan(raw: unknown): Parsed<FeaturePlan> {
  if (!isPlainRecord(raw)) {
    return {
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '',
          message: 'オブジェクトである必要があります',
        },
      ],
    };
  }
  const versionProblem = checkSchemaVersion(raw);
  if (versionProblem !== undefined) {
    return { ok: false, problems: [versionProblem] };
  }
  const planRecord = snapshotPlainTree(
    pickKnownKeys(raw, FEATURE_PLAN_KEYS),
  ) as Readonly<Record<string, unknown>>;

  const unknownKeyProblems = findUnknownKeyProblems(raw, ALL_FEATURE_KEY_SET);
  const parsed = featurePlanSchema.safeParse(planRecord);
  const crossProblems = [...checkRetirement(planRecord), ...checkPlanRiskAndTailoring(planRecord)];
  if (!parsed.success) {
    return {
      ok: false,
      problems: [
        ...unknownKeyProblems,
        ...issuesToProblems(parsed.error.issues),
        ...crossProblems,
      ],
    };
  }
  if (unknownKeyProblems.length > 0 || crossProblems.length > 0) {
    return {
      ok: false,
      problems: [...unknownKeyProblems, ...crossProblems],
    };
  }

  const requirements: FeatureRequirement[] = parsed.data.requirements.map((requirement) => {
    const effectiveLevel =
      requirement.risk.level ??
      computeRiskLevel(requirement.risk.impact, requirement.risk.probability);
    const risk: FeatureRequirementRisk = omitUndefinedProperties({
      ...requirement.risk,
      effectiveLevel,
    });
    return omitUndefinedProperties({ ...requirement, risk });
  });

  return {
    ok: true,
    value: omitUndefinedProperties({ ...parsed.data, requirements }),
  };
}

function parseDesignModes(
  rawDesignModes: unknown,
  problems: SchemaProblem[],
): readonly DesignModeDeclaration[] | undefined {
  if (rawDesignModes === undefined) {
    return undefined;
  }
  if (!isPlainArray(rawDesignModes)) {
    problems.push({
      code: 'invalid_value',
      pointer: '/designModes',
      message: '配列である必要があります',
    });
    return undefined;
  }

  const declarations: DesignModeDeclaration[] = [];
  const seenSingletonModes = new Set<'formal-z3-mr' | 'structured-model'>();
  const seenExternalCharters = new Set<string>();

  // 入力件数によっては push の引数に展開すると上限を超える。
  function appendProblems(items: readonly SchemaProblem[]): void {
    for (const item of items) {
      problems.push(item);
    }
  }

  for (const [index, entry] of rawDesignModes.entries()) {
    const basePath: readonly (string | number)[] = ['designModes', index];
    if (!isPlainRecord(entry)) {
      problems.push({
        code: 'invalid_value',
        pointer: joinPointer(basePath),
        message: 'オブジェクトである必要があります',
      });
      continue;
    }

    const mode = entry.mode;
    if (typeof mode !== 'string') {
      problems.push({
        code: 'invalid_value',
        pointer: joinPointer([...basePath, 'mode']),
        message: '文字列である必要があります',
      });
      continue;
    }
    if (!isDesignMode(mode)) {
      problems.push({
        code: 'unknown_design_mode',
        pointer: joinPointer([...basePath, 'mode']),
        message: '未定義の設計モードです',
      });
      continue;
    }

    appendProblems(findUnknownKeyProblems(entry, DESIGN_MODE_ENTRY_KEY_SET, basePath));
    const entryId = entry.id;
    const entryExternalCharter = entry.externalCharter;
    const entryRequirements = entry.requirements;
    const entryRisks = entry.risks;

    if (mode === 'formal-z3-mr' || mode === 'structured-model') {
      if (seenSingletonModes.has(mode)) {
        problems.push({
          code: 'invalid_value',
          pointer: joinPointer([...basePath, 'mode']),
          message: `${mode} は 1 機能につき 1 件までです`,
        });
      } else {
        seenSingletonModes.add(mode);
      }

      const hasExternalCharter = entryExternalCharter !== undefined;
      const hasInlineField =
        entryId !== undefined || entryRequirements !== undefined || entryRisks !== undefined;
      if (hasExternalCharter) {
        problems.push({
          code: 'invalid_value',
          pointer: joinPointer([...basePath, 'externalCharter']),
          message: 'externalCharter は exploratory-sbtm のみ指定できます',
        });
      }
      if (!hasExternalCharter || hasInlineField) {
        if (typeof entryId !== 'string' || !isValidId(entryId, 'model')) {
          problems.push({
            code: 'invalid_value',
            pointer: joinPointer([...basePath, 'id']),
            message: `${expectedPrefixLabel('model')} で始まる識別子が必要です`,
          });
        }
        const requirements = parseRequiredArrayRef(entryRequirements, 'requirement', [
          ...basePath,
          'requirements',
        ]);
        if (!requirements.ok) {
          appendProblems(requirements.problems);
        }
        const risks = parseRequiredArrayRef(entryRisks, 'risk', [...basePath, 'risks']);
        if (!risks.ok) {
          appendProblems(risks.problems);
        }
        if (requirements.ok && risks.ok) {
          declarations.push({
            mode,
            id: entryId as string,
            requirements: requirements.value,
            risks: risks.value,
          });
        }
      }
      continue;
    }

    const hasExternalCharter = entryExternalCharter !== undefined;
    const hasId = entryId !== undefined;

    if (hasExternalCharter) {
      if (hasId) {
        problems.push({
          code: 'invalid_value',
          pointer: joinPointer([...basePath, 'id']),
          message: 'externalCharter を指定した場合、id は指定できません',
        });
      }
      if (entryRequirements !== undefined) {
        problems.push({
          code: 'invalid_value',
          pointer: joinPointer([...basePath, 'requirements']),
          message: 'externalCharter を指定した場合、requirements は指定できません',
        });
      }
      if (entryRisks !== undefined) {
        problems.push({
          code: 'invalid_value',
          pointer: joinPointer([...basePath, 'risks']),
          message: 'externalCharter を指定した場合、risks は指定できません',
        });
      }
      const charterProblem = validatePresentScalarRef(
        entryExternalCharter,
        'session',
        joinPointer([...basePath, 'externalCharter']),
      );
      if (charterProblem !== undefined) {
        problems.push(charterProblem);
      } else {
        const normalized = normalizeId(entryExternalCharter as string);
        if (seenExternalCharters.has(normalized)) {
          problems.push({
            code: 'invalid_value',
            pointer: joinPointer([...basePath, 'externalCharter']),
            message: 'externalCharter が重複しています',
          });
        } else {
          seenExternalCharters.add(normalized);
        }
      }

      declarations.push({
        mode: 'exploratory-sbtm',
        externalCharter: entryExternalCharter as string,
      });
      continue;
    }

    if (!hasId) {
      problems.push({
        code: 'invalid_value',
        pointer: joinPointer(basePath),
        message: 'exploratory-sbtm には id または externalCharter が必要です',
      });
      if (entryRequirements === undefined && entryRisks === undefined) {
        continue;
      }
    } else if (typeof entryId !== 'string' || !isValidId(entryId, 'session')) {
      problems.push({
        code: 'invalid_value',
        pointer: joinPointer([...basePath, 'id']),
        message: `${expectedPrefixLabel('session')} で始まる識別子が必要です`,
      });
    }

    const requirements = parseRequiredArrayRef(entryRequirements, 'requirement', [
      ...basePath,
      'requirements',
    ]);
    if (!requirements.ok) {
      appendProblems(requirements.problems);
    }
    const risks = parseRequiredArrayRef(entryRisks, 'risk', [...basePath, 'risks']);
    if (!risks.ok) {
      appendProblems(risks.problems);
    }

    if (hasId && requirements.ok && risks.ok) {
      declarations.push({
        mode: 'exploratory-sbtm',
        id: entryId as string,
        requirements: requirements.value,
        risks: risks.value,
      });
    }
  }

  return declarations;
}

function parseOptionalPlainRecord(
  value: unknown,
  pointer: string,
  problems: SchemaProblem[],
): Readonly<Record<string, unknown>> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isPlainRecord(value)) {
    problems.push({
      code: 'invalid_value',
      pointer,
      message: 'オブジェクトである必要があります',
    });
    return undefined;
  }
  return Object.fromEntries(Object.entries(value));
}

function parseExploratoryCharters(
  value: unknown,
  problems: SchemaProblem[],
): Readonly<Record<string, Readonly<Record<string, unknown>>>> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isPlainRecord(value)) {
    problems.push({
      code: 'invalid_value',
      pointer: '/exploratoryCharters',
      message: 'オブジェクトである必要があります',
    });
    return undefined;
  }

  const entries: [string, Readonly<Record<string, unknown>>][] = [];
  for (const [key, charter] of Object.entries(value)) {
    if (!isPlainRecord(charter)) {
      problems.push({
        code: 'invalid_value',
        pointer: joinPointer(['exploratoryCharters', key]),
        message: 'オブジェクトである必要があります',
      });
      continue;
    }
    entries.push([key, Object.fromEntries(Object.entries(charter))]);
  }
  return Object.fromEntries(entries);
}

function parseDefeaters(
  value: unknown,
  problems: SchemaProblem[],
): readonly Defeater[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isPlainArray(value)) {
    problems.push({
      code: 'invalid_value',
      pointer: '/defeaters',
      message: '配列である必要があります',
    });
    return undefined;
  }

  const defeaters: Defeater[] = [];
  for (const [index, entry] of value.entries()) {
    const basePointer = joinPointer(['defeaters', index]);
    if (!isPlainRecord(entry)) {
      problems.push({
        code: 'invalid_value',
        pointer: basePointer,
        message: 'オブジェクトである必要があります',
      });
      continue;
    }

    const parsed = defeaterSchema.safeParse(entry);
    if (!parsed.success) {
      for (const problem of issuesToProblems(parsed.error.issues)) {
        problems.push({
          ...problem,
          pointer: `${basePointer}${problem.pointer}`,
        });
      }
    }

    const checked: Readonly<Record<string, unknown>> = parsed.success ? parsed.data : entry;
    if (checked.resolution === 'resolved_by_spec_update') {
      if (typeof checked.rationale !== 'string' || !isNonBlankString(checked.rationale)) {
        problems.push({
          code: 'invalid_value',
          pointer: joinPointer(['defeaters', index, 'rationale']),
          message: 'resolution を指定した場合、rationale は空白以外の文字列が必要です',
        });
      }
    } else if (checked.resolution === undefined) {
      if (checked.rationale !== undefined) {
        problems.push({
          code: 'invalid_value',
          pointer: joinPointer(['defeaters', index, 'rationale']),
          message: 'resolution がない場合、rationale は指定できません',
        });
      }
    } else if (
      checked.rationale !== undefined &&
      (typeof checked.rationale !== 'string' || !isNonBlankString(checked.rationale))
    ) {
      problems.push({
        code: 'invalid_value',
        pointer: joinPointer(['defeaters', index, 'rationale']),
        message: '空白以外の文字列が必要です',
      });
    }

    if (parsed.success) {
      defeaters.push(
        omitUndefinedProperties({
          id: parsed.data.id,
          doubt: parsed.data.doubt,
          requirements: parsed.data.requirements,
          resolution: parsed.data.resolution,
          rationale: parsed.data.rationale as string | undefined,
        }),
      );
    }
  }

  return defeaters;
}

export function parseDesign(raw: unknown): Parsed<FeatureDesign> {
  if (!isPlainRecord(raw)) {
    return {
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '',
          message: 'オブジェクトである必要があります',
        },
      ],
    };
  }
  const versionProblem = checkSchemaVersion(raw);
  if (versionProblem !== undefined) {
    return { ok: false, problems: [versionProblem] };
  }
  const designRecord = snapshotPlainTree(
    pickKnownKeys(raw, FEATURE_DESIGN_KEYS),
  ) as Readonly<Record<string, unknown>>;

  const problems: SchemaProblem[] = [...findUnknownKeyProblems(raw, ALL_FEATURE_KEY_SET)];
  const designModes = parseDesignModes(designRecord.designModes, problems);
  const formalModel = parseOptionalPlainRecord(designRecord.formalModel, '/formalModel', problems);
  const structuredModel = parseOptionalPlainRecord(
    designRecord.structuredModel,
    '/structuredModel',
    problems,
  );
  const exploratoryCharters = parseExploratoryCharters(
    designRecord.exploratoryCharters,
    problems,
  );
  const defeaters = parseDefeaters(designRecord.defeaters, problems);

  if (problems.length > 0) {
    return { ok: false, problems };
  }

  return {
    ok: true,
    value: omitUndefinedProperties({
      schemaVersion: SCHEMA_VERSION,
      designModes,
      formalModel,
      structuredModel,
      exploratoryCharters,
      defeaters,
    }),
  };
}
