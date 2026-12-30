import type { RiskLevel } from './risk.ts';

export const TAILORING_PROFILES = [
  'formal-critical',
  'standard-e2e',
  'exploratory-first',
  'light-brief',
] as const;

export type TailoringProfile = (typeof TAILORING_PROFILES)[number];

export const DESIGN_MODES = [
  'formal-z3-mr',
  'structured-model',
  'exploratory-sbtm',
] as const;

export type DesignMode = (typeof DESIGN_MODES)[number];

export const GATE_KINDS = ['gate1', 'gate2', 'gate1+2'] as const;

export type GateKind = (typeof GATE_KINDS)[number];

export interface RequirementRisk {
  readonly id: string;
  readonly level: RiskLevel;
}

export interface GovernanceInput {
  readonly tailoring: TailoringProfile;
  readonly designModes: ReadonlySet<DesignMode> | readonly DesignMode[];
  readonly requirements: readonly RequirementRisk[];
  readonly gate: GateKind;
}

export type TailoringViolation =
  | 'light_brief_with_high_risk'
  | 'required_design_mode_missing';

function isReadonlyArray<T>(value: ReadonlySet<T> | readonly T[]): value is readonly T[] {
  return Array.isArray(value);
}

function hasDesignMode(
  designModes: ReadonlySet<DesignMode> | readonly DesignMode[],
  mode: DesignMode,
): boolean {
  if (isReadonlyArray(designModes)) {
    return Array.prototype.includes.call(designModes, mode);
  }
  return designModes instanceof Set
    ? Set.prototype.has.call(designModes, mode)
    : designModes.has(mode);
}

function hasAnyDesignMode(
  designModes: ReadonlySet<DesignMode> | readonly DesignMode[],
): boolean {
  if (isReadonlyArray(designModes)) {
    return designModes.length > 0;
  }
  return designModes instanceof Set
    ? Set.prototype.values.call(designModes).next().done === false
    : designModes.size > 0;
}

function snapshotRequirements(
  requirements: readonly RequirementRisk[],
): readonly RequirementRisk[] {
  const copied: RequirementRisk[] = [];
  for (const index of Array(requirements.length).keys()) {
    copied.push(requirements[index] as RequirementRisk);
  }
  return copied;
}

export function allowsCombinedApproval(
  input: Pick<GovernanceInput, 'tailoring' | 'requirements'>,
): boolean {
  const requirements = snapshotRequirements(input.requirements);
  return (
    input.tailoring !== 'formal-critical' &&
    requirements.length > 0 &&
    requirements.every((requirement) => requirement.level === 'Low')
  );
}

export function requiresProof(
  input: Pick<GovernanceInput, 'tailoring' | 'designModes' | 'gate'>,
): boolean {
  return (
    input.gate !== 'gate1' &&
    (input.tailoring === 'formal-critical' || hasDesignMode(input.designModes, 'formal-z3-mr'))
  );
}

export function requiresAudit(
  input: Pick<GovernanceInput, 'tailoring' | 'requirements' | 'gate'>,
): boolean {
  const { tailoring, gate } = input;
  if (gate === 'gate1') {
    return tailoring === 'formal-critical';
  }
  if (tailoring === 'formal-critical' || tailoring === 'standard-e2e') {
    return true;
  }
  if (tailoring === 'exploratory-first') {
    return snapshotRequirements(input.requirements).some((requirement) => {
      const { level } = requirement;
      return level === 'High' || level === 'Medium';
    });
  }
  return false;
}

export function requirementsNeedingDefeaters(
  input: Pick<GovernanceInput, 'requirements' | 'gate'>,
): readonly string[] {
  if (input.gate === 'gate1') return [];
  return snapshotRequirements(input.requirements)
    .filter((requirement) => requirement.level === 'High')
    .map((requirement) => requirement.id);
}

export function checkTailoringConstraints(
  input: Pick<GovernanceInput, 'tailoring' | 'designModes' | 'requirements'>,
): readonly TailoringViolation[] {
  switch (input.tailoring) {
    case 'formal-critical':
      return hasDesignMode(input.designModes, 'formal-z3-mr')
        ? []
        : ['required_design_mode_missing'];
    case 'standard-e2e':
      return hasAnyDesignMode(input.designModes) ? [] : ['required_design_mode_missing'];
    case 'exploratory-first':
      return hasDesignMode(input.designModes, 'exploratory-sbtm')
        ? []
        : ['required_design_mode_missing'];
    case 'light-brief':
      return snapshotRequirements(input.requirements).some(
        (requirement) => requirement.level === 'High',
      )
        ? ['light_brief_with_high_risk']
        : [];
  }
}
