import * as z from 'zod/mini';
import { normalizeId } from './identifiers.ts';
import {
  addCustomProblem,
  idSchema,
  isPlainArray,
  isPlainRecord,
  nonBlankStringSchema,
  omitUndefinedProperties,
  optionalArrayRefSchema,
  requiredArrayRefSchema,
  requiredScalarRefSchema,
  strictPlainArray,
  strictPlainObject,
} from './zod-helpers.ts';

const identity = {
  modelId: idSchema('model'),
  functionId: nonBlankStringSchema(),
};
const target = { ...identity, requirements: requiredArrayRefSchema('requirement') };
const policy = z.enum(['required', 'diagnostic']);

const targetIdentitySchema = strictPlainObject(identity);
const formalTargetSchema = strictPlainObject({ ...target, policy: z.exactOptional(policy) });
export const approvedTargetSchema = strictPlainObject({ ...target, policy });

export type FormalTarget = Readonly<z.output<typeof formalTargetSchema>>;
export type ApprovedTarget = Readonly<z.output<typeof approvedTargetSchema>>;

export type TargetIdentity = Readonly<z.output<typeof targetIdentitySchema>>;

export interface PolicyReview {
  readonly previousDecisionId: string;
  readonly additionalDecisionIds?: readonly string[];
  readonly reason: string;
  readonly lostGuarantee: string;
  readonly alternativeVerification: string;
  readonly mappings: readonly {
    readonly from: TargetIdentity;
    readonly to: readonly TargetIdentity[];
  }[];
}

const planDecisions = ['decisionGate1', 'decisionGate12'] as const;
export const policyReviewSchema = z.pipe(
  strictPlainObject({
    previousDecisionId: requiredScalarRefSchema(planDecisions),
    additionalDecisionIds: optionalArrayRefSchema(planDecisions),
    reason: nonBlankStringSchema(),
    lostGuarantee: nonBlankStringSchema(),
    alternativeVerification: nonBlankStringSchema(),
    mappings: strictPlainArray(
      strictPlainObject({
        from: targetIdentitySchema,
        to: strictPlainArray(targetIdentitySchema),
      }),
    ),
  }),
  z.transform(omitUndefinedProperties),
);

// 別の要素の型エラーがあっても、識別できる対象の重複を併せて報告する。
const uniqueTargets = z.superRefine<readonly unknown[]>(
  (targets, ctx) => {
    const seen = new Set<string>();
    for (const [index, entry] of targets.entries()) {
      if (!isPlainRecord(entry)) continue;
      const { modelId, functionId } = entry;
      if (typeof modelId !== 'string' || typeof functionId !== 'string') continue;
      const key = JSON.stringify([normalizeId(modelId), functionId]);
      if (seen.has(key)) {
        addCustomProblem(ctx, 'duplicate_id', 'モデルと対象関数の組が重複しています', [index]);
      }
      seen.add(key);
    }
  },
  { when: ({ value }) => isPlainArray(value) },
);

export const formalTargetsSchema = strictPlainArray(formalTargetSchema).check(uniqueTargets);
export const approvedTargetsSchema = strictPlainArray(approvedTargetSchema).check(uniqueTargets);
