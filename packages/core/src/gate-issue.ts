export type GateDecisionValidity = 'none' | 'unverified' | 'valid' | 'stale' | 'invalid';

export const GATE_ISSUE_CODES = [
  'answer_hash_mismatch', 'operation_id_reused', 'open_question', 'revisit_at_due',
  'audit_findings', 'audit_inputs_changed', 'audit_missing', 'audit_invalid',
  'baseline_changed', 'code_unavailable', 'environment_unknown', 'paths_unknown',
  'combined_not_allowed', 'decision_conflict', 'decision_superseded', 'rejected',
  'defeater_missing', 'defeater_unresolved', 'design_model_missing', 'undeclared_design_model',
  'duplicate_id', 'feature_retired', 'foreign_reference', 'retired_reference',
  'traceability_bypass', 'undefined_reference', 'formal_allocation_mismatch',
  'formal_policy_missing', 'formal_scope_mismatch', 'formal_target_missing', 'multiple_formal_models',
  'gate1_required', 'inputs_changed', 'prerequisite_changed', 'proof_changed', 'proof_required',
  'light_brief_missing', 'light_brief_target_missing', 'light_brief_waiver_missing', 'light_brief_with_high_risk',
  'policy_mapping_invalid', 'policy_review_required', 'policy_snapshot_mismatch',
  'probability_rationale_missing', 'required_design_mode_missing', 'risk_level_below_computed',
  'source_incomplete',
] as const;

export type GateIssueCode = typeof GATE_ISSUE_CODES[number];

export interface GateIssue {
  readonly code: GateIssueCode;
  readonly id?: string;
}
