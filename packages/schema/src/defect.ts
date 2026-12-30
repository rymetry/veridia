export const DEFECT_STATES = [
  'new',
  'triaged',
  'confirmed',
  'in_progress',
  'fixed',
  'ready_for_retest',
  'verified',
  'closed',
  'rejected',
] as const;

export type DefectState = (typeof DEFECT_STATES)[number];

export const DEFECT_SEVERITIES = ['critical', 'major', 'minor', 'trivial'] as const;

export type DefectSeverity = (typeof DEFECT_SEVERITIES)[number];

export const DEFECT_PRIORITIES = ['P0', 'P1', 'P2', 'P3'] as const;

export type DefectPriority = (typeof DEFECT_PRIORITIES)[number];

export const DEFECT_TRANSITIONS = {
  new: ['triaged', 'confirmed', 'rejected'],
  triaged: ['confirmed', 'in_progress', 'rejected'],
  confirmed: ['in_progress', 'rejected'],
  in_progress: ['fixed', 'rejected'],
  fixed: ['ready_for_retest', 'in_progress'],
  ready_for_retest: ['verified', 'in_progress'],
  verified: ['closed', 'in_progress'],
  closed: ['triaged'],
  rejected: ['triaged'],
} as const satisfies Readonly<Record<DefectState, readonly DefectState[]>>;

export function canTransitionDefect(from: DefectState, to: DefectState): boolean {
  const allowed: readonly DefectState[] = DEFECT_TRANSITIONS[from];
  return allowed.includes(to);
}

export const ODC_SOURCES = [
  'requirements_spec',
  'design_architecture',
  'logic_algorithm',
  'data_state',
  'interface_integration',
  'concurrency_timing',
  'config_environment',
  'regression_fix',
] as const;

export type OdcSource = (typeof ODC_SOURCES)[number];

export const ODC_TRIGGERS = [
  'boundary_condition',
  'combinatorial_interaction',
  'sequencing_state_transition',
  'error_recovery_exception',
  'concurrency_load',
  'configuration_variation',
  'exploratory_user_scenario',
  'production_escape',
] as const;

export type OdcTrigger = (typeof ODC_TRIGGERS)[number];

export interface OdcClassification {
  readonly source: OdcSource;
  readonly trigger: OdcTrigger;
}

const ODC_SOURCE_SET: ReadonlySet<unknown> = new Set<string>(ODC_SOURCES);
const ODC_TRIGGER_SET: ReadonlySet<unknown> = new Set<string>(ODC_TRIGGERS);

export function isOdcSource(value: unknown): value is OdcSource {
  return ODC_SOURCE_SET.has(value);
}

export function isOdcTrigger(value: unknown): value is OdcTrigger {
  return ODC_TRIGGER_SET.has(value);
}
