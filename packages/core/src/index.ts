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
  type GateDecisionValidity,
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
export {
  answerHash,
  projectInputHashes,
  selectGateInputs,
  type GateInputs,
  type SourceFile,
} from './gate-inputs.ts';
export {
  reviewWatchPaths,
  type WatchEnvironment,
  type WatchReview,
  type WatchSnapshot,
} from './watch-paths.ts';
export {
  evaluateGateCandidate,
  evaluateGateDecisions,
  reviewGate,
  type GateResult,
  type GateSnapshot,
} from './gate-decisions.ts';
export {
  evaluateGatePlan,
  type GateIssue,
  type GatePlanEvaluation,
  type GatePlanInput,
} from './gate-plan.ts';
export { extractFeatureIds } from './requirement-lifecycle.ts';
