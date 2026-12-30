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

function hasDesignMode(
  designModes: ReadonlySet<DesignMode> | readonly DesignMode[],
  mode: DesignMode,
): boolean {
  return 'has' in designModes ? designModes.has(mode) : designModes.includes(mode);
}

function hasAnyDesignMode(
  designModes: ReadonlySet<DesignMode> | readonly DesignMode[],
): boolean {
  return 'size' in designModes ? designModes.size > 0 : designModes.length > 0;
}

export function allowsCombinedApproval(
  input: Pick<GovernanceInput, 'tailoring' | 'requirements'>,
): boolean {
  return (
    input.tailoring !== 'formal-critical' &&
    input.requirements.length > 0 &&
    input.requirements.every((requirement) => requirement.level === 'Low')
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
  if (input.gate === 'gate1') {
    return input.tailoring === 'formal-critical';
  }
  if (input.tailoring === 'formal-critical' || input.tailoring === 'standard-e2e') {
    return true;
  }
  if (input.tailoring === 'exploratory-first') {
    return input.requirements.some(
      (requirement) => requirement.level === 'High' || requirement.level === 'Medium',
    );
  }
  return false;
}

export function requirementsNeedingDefeaters(
  input: Pick<GovernanceInput, 'requirements' | 'gate'>,
): readonly string[] {
  if (input.gate === 'gate1') return [];
  return input.requirements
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
      return input.requirements.some((requirement) => requirement.level === 'High')
        ? ['light_brief_with_high_risk']
        : [];
  }
}
