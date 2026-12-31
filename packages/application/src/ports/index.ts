export type { RepositoryPort } from './repository-port.js';
export type {
  JobQueuePort,
  EnqueueJobInput,
  ClaimNextInput,
  ReconcileTerminalJobInput,
  ReconcileTerminalJobResult,
} from './job-queue-port.js';
export type { JobOwnership } from '@ai-sdlc/domain';
export type { WorkerRegistryPort } from './worker-registry-port.js';
export type {
  WorkerLeasePort,
  AcquireLeaseInput,
  HeartbeatLeaseInput,
  ReleaseLeaseInput,
} from './worker-lease-port.js';
export type {
  GitHubPort,
  GitHubIssue,
  GitHubIssueComment,
  PullRequest,
  PullRequestDetail,
  ListPullRequestsInput,
  PullRequestSummary,
  PullRequestReview,
  GitHubReviewComment,
  CreatePullRequestInput,
  UpdatePullRequestInput,
  PrMergeReadiness,
  MergeMethod,
  RequestAutoMergeResult,
} from './github-port.js';
export type {
  GitPort,
  CreateWorktreeInput,
  PushInput,
  ArtifactGuardPort,
  GitRenamePair,
} from './git-port.js';
export { TrackedSourceDriftError, ProtectedArtifactCollisionError } from './git-port.js';
export type {
  ValidationPort,
  RunValidationInput,
  ValidationScopeSummary,
  ValidationCommandResult,
  ValidationCommand,
} from './validation-port.js';
export type { ValidationRunRepositoryPort } from './validation-run-repository-port.js';
export type { PrReviewRepositoryPort } from './pr-review-repository-port.js';
export type {
  ArtifactStore,
  WriteArtifactInput,
  Artifact,
  CanonicalDeliverableKey,
} from './artifact-store.js';
export {
  ArtifactNotFoundError,
  CANONICAL_DELIVERABLE_KEYS,
  isCanonicalDeliverableKey,
  getHydratedWorktreePath,
} from './artifact-store.js';
export type { AgentPort } from './agent-port.js';
export type {
  AgentInvocationOutcome,
  AgentInvocationRequest,
  AgentInvocationResult,
  SemanticRetryClassification,
  SemanticRetryIntent,
} from './agent-invocation-types.js';
export { AgentProfileName } from './agent-invocation-types.js';
export { CONTRACT_VIOLATION_CODES } from './contract-violation-codes.js';
export type { AgentInvocationPort, AgentInvocationUpdatePatch } from './agent-invocation-port.js';
export type { EventBusPort } from './event-bus-port.js';

export type { AgentRuntimeKind } from '@ai-sdlc/domain';
export type { AgentUsagePort } from './agent-usage-port.js';
export type {
  ImplementArtifactGuardPort,
  ImplementArtifactGuardInput,
  SynthesizedArtifact,
} from './implement-artifact-guard-port.js';
export type {
  FixDiffInspectorPort,
  FixDiffInspectorInput,
  FixDiffInspectionResult,
} from './fix-diff-inspector-port.js';
export type {
  FindingEvidence,
  FindingEvidenceCheckInput,
  FindingEvidenceCheckResult,
  FindingEvidenceInspectorPort,
} from './finding-evidence-inspector-port.js';
export type { LoopRepositoryPort } from './loop-repository-port.js';
export type { StepRepositoryPort } from './step-repository-port.js';
export type { PhaseRepositoryPort } from './phase-repository-port.js';
export type { ReleaseBatchRepositoryPort } from './release-batch-repository-port.js';

// Run-repository port contract still lives in the legacy monolithic ports.ts.
// Re-exported here so infrastructure can depend on it via the `ports/` barrel
// — the only application path infra may import (depcruise rule
// `infrastructure-may-only-import-application-ports`).
export type {
  RunRepositoryPort,
  RunRepositoryUpdatePatch,
  RunRecord,
  FileTailerOptions,
  FileTailerPort,
  ListRunsFilter,
} from '../ports.js';

export type {
  SynthesizeFromTranscriptPort,
  SynthesizeFromTranscriptInput,
  SynthesizeFromTranscriptResult,
  SynthesizeFromTranscriptOutcome,
} from './synthesize-from-transcript-port.js';
export type {
  StructuredResultRepairPort,
  StructuredResultRepairInput,
  StructuredResultRepairPrimaryInvocation,
  StructuredResultRepairOutcome,
  StructuredResultRepairResult,
} from './structured-result-repair-port.js';

export type { RepositoryRegistryPort, RepositoryUpdatePatch } from './repository-registry-port.js';
export type {
  WorktreeRecoveryPort,
  PrepareWorktreeRecoveryInput,
  WorktreeRecoveryOutcome,
} from './worktree-recovery-port.js';
export type {
  OperationalRecoveryPort,
  OperationalRecoveryInspection,
  CommitLeaseReclamationInput,
  ReclaimExpiredClaimInput,
  LeaseReclamationResult,
  OperationalRecoveryConflictReason,
} from './operational-recovery-port.js';

export type {
  SignatureReferenceAnalyzerPort,
  SignatureReferenceAnalyzerInput,
  SignatureReferenceAnalysis,
  SignatureReferenceLocation,
  SignatureReferenceKind,
  DeclaredSignatureChange,
} from './signature-reference-analyzer-port.js';

export type { ProcessInfo } from '../ports.js';
export * from './review-state-repository-port.js';

export type { LoggerPort } from './logger-port.js';
export type {
  RepositoryWorkSourcePort,
  RepositoryWorkInspection,
  RepositoryDispatchPort,
  SchedulerTelemetryPort,
  SchedulerTelemetryRecord,
} from './repository-scheduler-port.js';
export type { RepositoryAvailabilityPort } from './repository-availability-port.js';
export type {
  PrReviewContextSnapshot,
  PrReviewContextSourcePort,
} from './pr-review-context-source-port.js';
export type {
  RevertScopeFilesInput,
  RevertScopeFilesResult,
  RevertScopeFilesPort,
} from './revert-scope-files-port.js';
export type { ReadWorktreeFilePort } from './read-worktree-file-port.js';
export type { DeleteWorktreeFilePort } from './delete-worktree-file-port.js';
export type {
  CleanReviewFixtureStorePort,
  CleanReviewFixtureStoreInput,
  CleanReviewFixtureStoreResult,
  ReviewFixtureStoreCleanupPort,
  ReviewFixtureStoreCleanupInput,
  ReviewFixtureStoreCleanupResult,
} from './clean-review-fixture-store-port.js';
export {
  REVIEW_FIXTURE_STORE_DIRNAME,
  isReviewFixtureStorePath,
} from './clean-review-fixture-store-port.js';
export type { EventRepositoryPort, EventRepositoryFactory } from './event-repository-port.js';
export type {
  WorktreeLifecyclePort,
  WorktreeLifecycleMode,
  InspectWorktreeLifecycleInput,
  WorktreeLifecyclePlan,
  ExecuteWorktreeLifecyclePlanInput,
  WorktreeLifecycleExecutionResult,
} from './worktree-lifecycle-port.js';
export type {
  RunNotificationPort,
  RunTerminalNotification,
  RunTerminalStatus,
} from './run-notification-port.js';
export {
  safeDispatchRunNotification,
  DEFAULT_NOTIFICATION_TIMEOUT_MS,
  DEFAULT_DRAIN_TIMEOUT_MS,
} from './run-notification-port.js';
export type {
  EnvironmentHealthPort,
  EnvironmentHealthCheckResult,
} from './environment-health-port.js';
export type {
  ReleaseBatchNotificationPort,
  ReleaseBatchNotification,
  ReleaseBatchNotificationType,
} from './release-batch-notification-port.js';
export {
  safeDispatchReleaseBatchNotification,
  DEFAULT_RELEASE_BATCH_NOTIFICATION_TIMEOUT_MS,
  DEFAULT_RELEASE_BATCH_DRAIN_TIMEOUT_MS,
} from './release-batch-notification-port.js';
