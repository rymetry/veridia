export {
  openArtifactReader,
  openArtifactStore,
  type ArtifactReader,
  type ArtifactStore,
  type ChangeSet,
  type DirectorySnapshot,
  type FileChange,
  type FileSnapshot,
} from './artifact-store.ts';
export {
  checkWorkspace,
  type CheckOptions,
  type CheckResult,
  type Diagnostic,
  type FeatureDecisionsStatus,
  type FeatureStatus,
  type FileCounts,
  type GateStatus,
  type IndexedArtifactHash,
  type ProjectFileStatus,
  type RecordedDecisionCounts,
  type RevisitAtWarning,
  type RiskCounts,
  type WorkspaceStatus,
  type WorkspaceWarning,
} from './check-workspace.ts';
export {
  checkWorkspaceWithIndex,
  queryWorkspaceStatus,
  syncWorkspaceIndex,
  type IndexedCheckOptions,
  type IndexedStatusOptions,
  type IndexFaultHooks,
} from './sqlite-index.ts';
export type { Environment, GitSettings, GitSettingState } from './git-settings.ts';
export {
  initializeWorkspace,
  type InitializedFile,
  type Initialization,
} from './initialize-workspace.ts';
export { readInputFile } from './input-file.ts';
export type { ArtifactDirectory } from './layout.ts';
export { managedPath, type ManagedPath } from './managed-path.ts';
export { OperationError, type ErrorCode, type ErrorDetails } from './operation-error.ts';
export { prepareSolver } from './prepare-solver.ts';
export type { SetupSolverReport } from '@veridia/formal';
export {
  answerHash,
  checkAnswerHistory,
  projectInputHashes,
  selectGateInputs,
  type AnswerVersion,
  type GateInputs,
  type SelectedGateInputs,
  type SourceFile,
} from './gate-inputs.ts';
export {
  reviewWatchPaths,
  type Approval,
  type MonitoringResult,
  type WatchEnvironment,
  type WatchReview,
  type WatchSnapshot,
  type WatchScope,
} from './watch-paths.ts';
export {
  evaluateGateCandidate,
  evaluateGateDecisions,
  reviewGate,
  type GateDecisions,
  type GateReview,
  type GateResult,
  type GateSnapshot,
} from './gate-decisions.ts';
export {
  evaluateGatePlan,
  type GatePlanEvaluation,
  type GatePlanInput,
  type GatePlanSnapshot,
} from './gate-plan.ts';
export { GATE_ISSUE_CODES, type GateDecisionValidity, type GateIssueCode, type GateIssue } from './gate-issue.ts';
export { extractFeatureIds, type FeatureDefinition, type FeatureIds, type FeatureInputs } from './requirement-lifecycle.ts';
export { readReviewInput, type ReviewRequest } from './review-input.ts';
export { calculateReview, type ReviewInput, type ReviewResult, type ReviewEvidence } from './review.ts';
export { isExactSafeIntegerSource } from './yaml-parser.ts';
