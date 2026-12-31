import type {
  Run,
  RunStatus,
  Failure,
  ClassifyExitInput,
  RunId,
  RepositoryId,
  ExecutionPolicy,
  PinnedRuntime,
} from '@ai-sdlc/domain';
import type { OrchestratorEvent } from '@ai-sdlc/shared';

/**
 * RunRecord extends the domain Run with infrastructure-level fields
 * (exitCode, durationMs, pid) that the application layer needs for
 * querying and status updates. Defined here to avoid importing from
 * @ai-sdlc/infrastructure (layer boundary: application MUST NOT import
 * infrastructure per AGENTS.md).
 *
 * NOTE: This type is duplicated in @ai-sdlc/infrastructure
 * (run-repository.ts). Both definitions must stay in sync manually.
 * If a new field is added to one, add it to the other as well.
 */
export interface RunRecord extends Run {
  exitCode?: number;
  durationMs?: number;
  pid?: number;
  startCommitSha?: string;
  baseBranch?: string;
  configFingerprint?: string;
  configSourcesJson?: string;
  executionPolicy?: ExecutionPolicy;
  pinnedRuntime?: PinnedRuntime;
}

export interface RunRepositoryUpdatePatch {
  status?: RunStatus;
  currentPhase?: string | null;
  completedPhases?: string[];
  skippedPhases?: string[];
  completedAt?: Date | null;
  failureReason?: string | null;
  exitCode?: number;
  durationMs?: number;
  pid?: number;
  startCommitSha?: string;
  baseBranch?: string;
  configFingerprint?: string;
  configSourcesJson?: string;
  executionPolicy?: ExecutionPolicy;
  pinnedRuntime?: PinnedRuntime | null;
}

export type ListRunsFilter = {
  limit?: number;
  offset?: number;
  repositoryId?: RepositoryId;
  status?: RunStatus;
};

export interface RunRepositoryPort {
  insertIfNoActive(run: Run): void;
  update(uuid: string, patch: RunRepositoryUpdatePatch): void;
  atomicUpdateByUuid(
    uuid: string,
    patch: RunRepositoryUpdatePatch,
    expectedStatus: RunStatus,
  ): boolean;
  findByUuid(uuid: string): RunRecord | undefined;
  findByIssueNumber(repoId: RepositoryId | number, issueNumber?: number): RunRecord | undefined;
  findActiveRuns(): RunRecord[];
  updateStatusByIssueNumber(
    issueNumber: number,
    patch: { status: RunStatus; completedAt: Date; failureReason?: string },
  ): boolean;
  updateStatusByIssueNumber(
    repoId: RepositoryId,
    issueNumber: number,
    patch: { status: RunStatus; completedAt: Date; failureReason?: string },
  ): boolean;
  updateStatusByUuid(
    uuid: string,
    patch: {
      status: RunStatus;
      completedAt: Date;
      failureReason?: string;
      currentPhase?: string | null;
    },
  ): boolean;
  list(filter?: ListRunsFilter): { runs: RunRecord[]; total: number };
}

export interface RunDirectoryHandle {
  readonly runRoot: string;
  readonly paths: {
    readonly stdoutLogPath: string;
    readonly stderrLogPath: string;
    readonly combinedLogPath: string;
    readonly eventsJsonlPath: string;
  };
  writeRunJson(run: Run): void;
  writeFailureJson(failure: Failure): void;
  readCombinedLog(): string;
}

export type RunDirectoryFactory = (input: { rootDir: string; run: Run }) => RunDirectoryHandle;

export type { ReadWorktreeFilePort } from './ports/read-worktree-file-port.js';

export type { RepositoryPort } from './ports/repository-port.js';
export type {
  RepositoryRegistryPort,
  RepositoryUpdatePatch,
} from './ports/repository-registry-port.js';
export type {
  JobQueuePort,
  EnqueueJobInput,
  ClaimNextInput,
  ReconcileTerminalJobInput,
  ReconcileTerminalJobResult,
} from './ports/job-queue-port.js';
export type { ReleaseBatchRepositoryPort } from './ports/release-batch-repository-port.js';
export type { WorkerRegistryPort } from './ports/worker-registry-port.js';
export type {
  WorkerLeasePort,
  AcquireLeaseInput,
  HeartbeatLeaseInput,
  ReleaseLeaseInput,
} from './ports/worker-lease-port.js';
export type {
  EnvironmentHealthPort,
  EnvironmentHealthCheckResult,
} from './ports/environment-health-port.js';

export type {
  GitHubPort,
  GitHubIssue,
  GitHubIssueComment,
  PullRequest,
  PullRequestDetail,
  ListPullRequestsInput,
  PullRequestSummary,
  GitHubReviewComment,
  CreatePullRequestInput,
  UpdatePullRequestInput,
  PrMergeReadiness,
  MergeMethod,
  RequestAutoMergeResult,
} from './ports/github-port.js';
export type {
  GitPort,
  CreateWorktreeInput,
  PushInput,
  ArtifactGuardPort,
} from './ports/git-port.js';
export { TrackedSourceDriftError, ProtectedArtifactCollisionError } from './ports/git-port.js';
export type {
  ValidationPort,
  RunValidationInput,
  ValidationScopeSummary,
  ValidationCommandResult,
  ValidationCommand,
} from './ports/validation-port.js';
export type { ValidationRunRepositoryPort } from './ports/validation-run-repository-port.js';
export type { PhaseRepositoryPort } from './ports/phase-repository-port.js';
export type { StepRepositoryPort } from './ports/step-repository-port.js';
export type { ArtifactStore, WriteArtifactInput, Artifact } from './ports/artifact-store.js';
export { ArtifactNotFoundError } from './ports/artifact-store.js';

export type { AgentPort } from './ports/agent-port.js';
export type {
  AgentInvocationOutcome,
  AgentInvocationRequest,
  AgentInvocationResult,
  SemanticRetryClassification,
  SemanticRetryIntent,
} from './ports/agent-invocation-types.js';
export { AgentProfileName } from './ports/agent-invocation-types.js';
export { CONTRACT_VIOLATION_CODES } from './ports/contract-violation-codes.js';
export type {
  AgentInvocationPort,
  AgentInvocationUpdatePatch,
} from './ports/agent-invocation-port.js';
export type { AgentUsagePort } from './ports/agent-usage-port.js';
export type {
  ImplementArtifactGuardPort,
  ImplementArtifactGuardInput,
  SynthesizedArtifact,
} from './ports/implement-artifact-guard-port.js';
export type {
  SynthesizeFromTranscriptPort,
  SynthesizeFromTranscriptInput,
  SynthesizeFromTranscriptResult,
  SynthesizeFromTranscriptOutcome,
} from './ports/synthesize-from-transcript-port.js';
export type {
  StructuredResultRepairPort,
  StructuredResultRepairInput,
  StructuredResultRepairPrimaryInvocation,
  StructuredResultRepairOutcome,
  StructuredResultRepairResult,
} from './ports/structured-result-repair-port.js';
export type {
  FixDiffInspectorPort,
  FixDiffInspectorInput,
  FixDiffInspectionResult,
} from './ports/fix-diff-inspector-port.js';

export type { ClassifyExitInput, JobOwnership } from '@ai-sdlc/domain';

export type ClassifyExitFn = (input: ClassifyExitInput) => Failure;

export interface FailureRepositoryPort {
  insert(failure: Failure): void;
  findLatestByRun(runUuid: string): Failure | undefined;
}

export interface FileTailerOptions {
  path: string;
  onData: (data: string) => void;
  pollIntervalMs?: number;
  initialLines?: number;
  fromStart?: boolean;
}

export interface FileTailerPort {
  start(): Promise<void>;
  stop(): Promise<void>;
}

export type { EventRepositoryPort, EventRepositoryFactory } from './ports/event-repository-port.js';
export type {
  WorktreeLifecyclePort,
  WorktreeLifecycleMode,
  InspectWorktreeLifecycleInput,
  WorktreeLifecyclePlan,
  ExecuteWorktreeLifecyclePlanInput,
  WorktreeLifecycleExecutionResult,
} from './ports/worktree-lifecycle-port.js';

export type { EventBusPort } from './ports/event-bus-port.js';

export type EventTailerFactory = (input: {
  path: string;
  onEvent: (event: OrchestratorEvent) => void;
  onParseError: (err: Error, line: string) => void;
}) => {
  start(): Promise<void>;
  drainAndStop(): Promise<void>;
  stop(): Promise<void>;
};

export type { PhaseHandlerRegistryPort } from './ports/phase-handler-registry-port.js';

export type { PhaseHandlerContext, PhaseHandlerContextFactory } from './phases/handler.js';

export type { RunAbortPort, AbortResult } from './ports/run-abort-port.js';

export type { LoggerPort } from './ports/logger-port.js';
/** Resolve the worktree CWD for a run. Must throw if the run is not found. */
export type ResolveWorktreeCwdFn = (runId: RunId) => string;
export type ResolveStartCommitShaFn = (runId: RunId) => string;
export type ResolveRefShaFn = (cwd: string, ref: string) => string | undefined;

export interface ProcessInfo {
  pid: number;
  ppid: number;
  cmd: string;
}

export type ListProcessesPort = () => ProcessInfo[];
export type KillProcessPort = (pid: number) => void;

export type {
  SignatureReferenceAnalyzerPort,
  SignatureReferenceAnalyzerInput,
  SignatureReferenceAnalysis,
  SignatureReferenceLocation,
  SignatureReferenceKind,
  DeclaredSignatureChange,
} from './ports/signature-reference-analyzer-port.js';

export type {
  RepositoryWorkSourcePort,
  RepositoryWorkInspection,
  RepositoryDispatchPort,
  SchedulerTelemetryPort,
  SchedulerTelemetryRecord,
  SchedulerDispatchStartedRecord,
  SchedulerDispatchCompletedRecord,
  SchedulerDispatchFailedRecord,
  SchedulerRepositorySkippedRecord,
  SchedulerTickFailedRecord,
  SchedulerPoolActiveRecord,
  SchedulerRepositoryActiveRecord,
  SchedulerRepositoryQueueDepthRecord,
  SchedulerDispatchTotalRecord,
  SchedulerRepositorySkipTotalRecord,
} from './ports/repository-scheduler-port.js';

export type {
  WorktreeRecoveryPort,
  PrepareWorktreeRecoveryInput,
  WorktreeRecoveryOutcome,
} from './ports/worktree-recovery-port.js';
export type {
  OperationalRecoveryPort,
  OperationalRecoveryInspection,
  CommitLeaseReclamationInput,
  ReclaimExpiredClaimInput,
  LeaseReclamationResult,
  OperationalRecoveryConflictReason,
} from './ports/operational-recovery-port.js';
export type { RepositoryAvailabilityPort } from './ports/repository-availability-port.js';
export type {
  RevertScopeFilesInput,
  RevertScopeFilesResult,
  RevertScopeFilesPort,
} from './ports/revert-scope-files-port.js';
export type { DeleteWorktreeFilePort } from './ports/delete-worktree-file-port.js';
export type {
  CleanReviewFixtureStorePort,
  CleanReviewFixtureStoreInput,
  CleanReviewFixtureStoreResult,
  ReviewFixtureStoreCleanupPort,
  ReviewFixtureStoreCleanupInput,
  ReviewFixtureStoreCleanupResult,
} from './ports/clean-review-fixture-store-port.js';
export {
  REVIEW_FIXTURE_STORE_DIRNAME,
  isReviewFixtureStorePath,
} from './ports/clean-review-fixture-store-port.js';
export type {
  RunNotificationPort,
  RunTerminalNotification,
  RunTerminalStatus,
} from './ports/run-notification-port.js';
export {
  safeDispatchRunNotification,
  DEFAULT_NOTIFICATION_TIMEOUT_MS,
  DEFAULT_DRAIN_TIMEOUT_MS,
} from './ports/run-notification-port.js';
export type {
  ReleaseBatchNotificationPort,
  ReleaseBatchNotification,
  ReleaseBatchNotificationType,
} from './ports/release-batch-notification-port.js';
export {
  safeDispatchReleaseBatchNotification,
  DEFAULT_RELEASE_BATCH_NOTIFICATION_TIMEOUT_MS,
  DEFAULT_RELEASE_BATCH_DRAIN_TIMEOUT_MS,
} from './ports/release-batch-notification-port.js';
