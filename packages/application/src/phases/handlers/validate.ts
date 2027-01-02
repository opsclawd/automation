import { PhaseName, RunId } from '@ai-sdlc/domain';
import type { Failure } from '@ai-sdlc/domain';
import type { PhaseHandler, PhaseHandlerContext, PhaseResult, EventEmitter } from '../handler.js';
import { createEventEmitter } from '../handler.js';
import type { RunValidation } from '../../run-validation.js';
import {
  uncommittedSourcePaths,
  formatDirtyPaths,
} from '../../artifacts/orchestrator-artifacts.js';
import { normalizeTaskPath } from '../../task-file-boundaries.js';
import { recordValidationEvidence } from '../validation-evidence.js';
import { planRevalidation, type WorkspacePackageDescriptor } from '../../revalidation-plan.js';
import type { ValidationCommand, ValidationCommandResult } from '../../ports/validation-port.js';
import {
  findUnwiredVitestConfigs,
  formatUnwiredVitestConfigsMessage,
  findUnwiredModifiedVitestConfigs,
  formatUnwiredModifiedVitestConfigsMessage,
  isSpecialVitestConfig,
  type ModifiedVitestConfigInput,
} from '../../vitest-config-wiring.js';
import {
  findUnwiredCiWorkflowSteps,
  formatUnwiredCiWorkflowStepsMessage,
  isCiWorkflowPath,
  type CiWorkflowDiffInput,
} from '../../ci-workflow-wiring.js';

export type ValidateWorkspaceDiscoveryResult =
  | { success: true; descriptors: WorkspacePackageDescriptor[] }
  | { success: false; reason: string; error?: string };

export function formatValidationBlockedMessage(
  dirtyPaths: readonly string[],
  report?: { steps?: Array<{ stepIndex: number; totalSteps?: number; files: string[] }> },
): string {
  if (!report?.steps || report.steps.length === 0) {
    return `Validation blocked by uncommitted source changes: ${formatDirtyPaths(dirtyPaths)}`;
  }

  const pathToStepIndex = new Map<string, number>();
  for (const stepRecord of report.steps) {
    for (const file of stepRecord.files) {
      const norm = normalizeTaskPath(file);
      pathToStepIndex.set(norm, stepRecord.stepIndex);
    }
  }

  const stepAttributions = dirtyPaths.map((p) => pathToStepIndex.get(normalizeTaskPath(p)));
  const uniqueSteps = [...new Set(stepAttributions.filter((s): s is number => s !== undefined))];

  if (uniqueSteps.length === 1 && stepAttributions.every((s) => s === uniqueSteps[0])) {
    const stepNum = uniqueSteps[0];
    return `Validation blocked by uncommitted source changes (reported by step ${stepNum}): ${formatDirtyPaths(dirtyPaths)}`;
  }

  if (uniqueSteps.length > 0) {
    const formattedWithSteps = dirtyPaths.map((p) => {
      const stepNum = pathToStepIndex.get(normalizeTaskPath(p));
      return stepNum !== undefined ? `${p} (reported by step ${stepNum})` : p;
    });
    return `Validation blocked by uncommitted source changes: ${formatDirtyPaths(formattedWithSteps)}`;
  }

  return `Validation blocked by uncommitted source changes: ${formatDirtyPaths(dirtyPaths)}`;
}

export interface ValidateHandlerOpts {
  runValidation: RunValidation;
  commands: string[];
  tiers?: string[][];
  timeoutSeconds: number;
  logDir: string;
  /** When true, validation failures return 'deferred' so the pipeline continues
   * to fix-validate. When false, failures return 'failed' and stop the pipeline. */
  fixValidateEnabled: boolean;
  /**
   * Optional workspace-package discovery, used to narrow validation to the
   * package(s) actually touched since the run's start commit (plus their
   * reverse-dependency closure) instead of always running the full
   * configured command/tier set. Every `validate` invocation inside the
   * review-fix convergence loop (fix-review -> validate -> follow-up-review)
   * otherwise re-runs the complete build/lint/typecheck/test/boundaries
   * suite on every iteration regardless of how small the fix diff was, even
   * on iterations follow-up-review is about to reject anyway.
   *
   * Narrowing never changes *when* validate runs relative to follow-up-review
   * (soundness requires validate to always precede review, since review's
   * approval must cover the final, validated diff) — only how much of the
   * repo it re-checks. When omitted, or when narrowing isn't safely
   * applicable (see planRevalidation's fallback reasons — e.g. no start
   * commit recorded, changes span multiple packages, first iteration),
   * validation runs the full configured set exactly as before.
   */
  discoverWorkspacePackages?: (cwd: string) => Promise<ValidateWorkspaceDiscoveryResult>;
  commandScopes?: Record<string, string[]>;
  maxTierConcurrency?: number;
}

export class ValidateHandler implements PhaseHandler {
  readonly phase = PhaseName('validate');

  constructor(private readonly opts: ValidateHandlerOpts) {}

  private resolveValidationConfig(ctx: PhaseHandlerContext) {
    const override = ctx.validation;
    return {
      commands: override?.commands ?? this.opts.commands,
      tiers: override ? override.tiers : this.opts.tiers,
      commandScopes: override ? override.commandScopes : this.opts.commandScopes,
      maxTierConcurrency: override ? override.maxTierConcurrency : this.opts.maxTierConcurrency,
      timeoutSeconds: override?.timeoutSeconds ?? this.opts.timeoutSeconds,
      narrowByChangedFiles: override?.narrowByChangedFiles,
    };
  }

  async run(ctx: PhaseHandlerContext): Promise<PhaseResult> {
    const emit = createEventEmitter(ctx, this.phase);
    emit('validate.started', 'info', 'validate started');

    let statusOutput: string;
    try {
      statusOutput = await ctx.git.status(ctx.cwd);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const failure: Failure = {
        runUuid: ctx.runUuid,
        phase: 'validate',
        kind: 'git_failed',
        message: `failed to inspect git status: ${message}`,
        canRetry: false,
        suggestedAction: 'Check git repository state and permissions.',
        artifacts: [],
        detectedAt: ctx.now(),
      };
      emit('validate.failed', 'error', failure.message);
      return { outcome: 'failed', failure };
    }

    const isLeanPolicy =
      ctx.executionPolicy === 'standard' ||
      ctx.executionPolicy === 'strict' ||
      ctx.executionPolicy === 'legacy';
    const dirtyPaths = uncommittedSourcePaths(statusOutput);
    if (!isLeanPolicy && dirtyPaths.length > 0) {
      let scratchReport:
        | { steps?: Array<{ stepIndex: number; totalSteps?: number; files: string[] }> }
        | undefined;
      try {
        let scratchJson: string;
        try {
          scratchJson = await ctx.artifacts.read(ctx.runUuid, '.ai-tmp/scratch-files.json');
        } catch {
          scratchJson = await ctx.artifacts.read(ctx.runUuid, 'scratch-files.json');
        }
        scratchReport = JSON.parse(scratchJson);
      } catch {
        // Artifact may not exist
      }

      const message = formatValidationBlockedMessage(dirtyPaths, scratchReport);
      const failure: Failure = {
        runUuid: ctx.runUuid,
        phase: 'validate',
        kind: 'git_failed',
        message,
        canRetry: false,
        suggestedAction:
          'Return to implementation and commit or discard the listed source changes.',
        artifacts: [],
        detectedAt: ctx.now(),
      };
      emit('validate.failed', 'error', message, { paths: dirtyPaths });
      return { outcome: 'failed', failure };
    }

    const effectiveValidation = this.resolveValidationConfig(ctx);

    if (effectiveValidation.commands.length === 0) {
      const message = 'no validation commands configured (validation.commands is empty)';
      const failure: Failure = {
        runUuid: ctx.runUuid,
        phase: 'validate',
        kind: 'unknown',
        message,
        canRetry: false,
        suggestedAction: 'Add at least one command to validation.commands in the configuration.',
        artifacts: [],
        detectedAt: ctx.now(),
      };
      emit('validate.failed', 'error', message);
      return { outcome: 'failed', failure };
    }

    const unwiredWiringResult = await this.checkUnwiredValidationWiring(
      ctx,
      statusOutput,
      emit,
      effectiveValidation.commands,
    );
    if (unwiredWiringResult) {
      return unwiredWiringResult;
    }

    const { commands: plannedCommands, tiers: plannedTiers } = await this.planCommands(
      ctx,
      statusOutput,
      emit,
      effectiveValidation,
    );

    let passed: boolean;
    let failure: Failure | undefined;
    let validationRunLength: number | undefined;
    let commandResults: ValidationCommandResult[] = [];
    try {
      const result = await this.opts.runValidation.execute({
        runId: RunId(ctx.runUuid),
        phaseId: this.phase,
        cwd: ctx.cwd,
        logDir: this.opts.logDir,
        commands: plannedCommands,
        ...(plannedTiers ? { tiers: plannedTiers } : {}),
        ...(effectiveValidation.maxTierConcurrency !== undefined
          ? { maxTierConcurrency: effectiveValidation.maxTierConcurrency }
          : {}),
        timeoutSeconds: effectiveValidation.timeoutSeconds,
        env: {
          GITHUB_REPOSITORY: ctx.repoFullName,
        },
      });
      passed = result.passed;
      failure = result.failure;
      validationRunLength = result.validationRun.commands.length;
      commandResults = result.results ?? [];
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      failure = {
        runUuid: ctx.runUuid,
        phase: 'validate',
        kind: 'unknown',
        message,
        canRetry: true,
        suggestedAction:
          'Check the validation phase configuration and ensure commands are defined.',
        artifacts: [],
        detectedAt: ctx.now(),
      };
      emit('validate.failed', 'error', message);
      return { outcome: 'failed', failure };
    }

    // Detect non-orchestrator worktree mutations introduced by validation commands
    // themselves (e.g., exit-gate scripts writing into untracked repo paths).
    try {
      const postStatusOutput = await ctx.git.status(ctx.cwd);
      const preDirtySet = new Set(dirtyPaths);
      const sideEffectPaths = uncommittedSourcePaths(postStatusOutput).filter(
        (p) => !preDirtySet.has(p),
      );
      if (sideEffectPaths.length > 0) {
        emit(
          'validate.side_effect_files',
          'warn',
          `validation commands created or modified worktree files: ${formatDirtyPaths(sideEffectPaths)}`,
          { paths: sideEffectPaths },
        );
      }
    } catch {
      // Best-effort diagnostic only; never fail validation on post-status check.
    }

    if (passed) {
      try {
        await ctx.artifacts.write({
          runId: ctx.runUuid,
          phaseId: 'validate',
          relativePath: 'validate/critical-files.json',
          contents: JSON.stringify([], null, 2),
        });
      } catch {
        emit(
          'validate.artifact_write_failed',
          'warn',
          'failed to write validate/critical-files.json artifact; stale snapshot may remain',
        );
      }
      await recordValidationEvidence(ctx, 'validate');
      emit('validate.completed', 'info', 'validation passed', {
        commands: validationRunLength,
      });
      return { outcome: 'passed' };
    }

    if (!failure) {
      failure = {
        runUuid: ctx.runUuid,
        phase: 'validate',
        kind: 'unknown',
        message: 'validation failed but could not determine the reason',
        canRetry: true,
        suggestedAction: 'Check the validation phase logs for details.',
        artifacts: [],
        detectedAt: ctx.now(),
      };
    }

    try {
      await ctx.artifacts.write({
        runId: ctx.runUuid,
        phaseId: 'validate',
        relativePath: 'validate/failure.json',
        contents: JSON.stringify(failure, null, 2),
      });
    } catch {
      emit('validate.artifact_write_failed', 'warn', 'failed to write failure.json artifact');
    }

    const failedCommands = commandResults.filter(
      (r) => r.outcome === 'failed' || r.outcome === 'timed_out' || r.outcome === 'parse_error',
    );
    for (const r of failedCommands) {
      for (const [relativePath, contents] of [
        [r.stdoutPath, r.stdout],
        [r.stderrPath, r.stderr],
      ] as const) {
        if (!relativePath) continue;
        try {
          await ctx.artifacts.write({
            runId: ctx.runUuid,
            phaseId: 'validate',
            relativePath,
            contents: contents ?? '',
          });
        } catch {
          emit(
            'validate.artifact_write_failed',
            'warn',
            `failed to write ${relativePath} artifact`,
          );
        }
      }
    }

    if (this.opts.fixValidateEnabled) {
      emit('validate.deferred', 'warn', failure.message);
      return { outcome: 'deferred' };
    }
    emit('validate.failed', 'error', failure.message);
    return { outcome: 'failed', failure };
  }

  /**
   * Determines the actual command/tier set to run: the full configured set
   * unless narrowing is safely applicable (see class doc on
   * discoverWorkspacePackages). Never throws — any failure computing the
   * narrow plan (missing start commit, git error, discovery failure, or an
   * unexpected exception) falls back to the full configured set, since a
   * narrowing bug must never silently under-validate.
   */
  private async planCommands(
    ctx: PhaseHandlerContext,
    statusOutput: string,
    emit: EventEmitter,
    effectiveValidation: ReturnType<ValidateHandler['resolveValidationConfig']>,
  ): Promise<{ commands: string[]; tiers?: string[][] }> {
    const fullCommands = {
      commands: effectiveValidation.commands,
      ...(effectiveValidation.tiers ? { tiers: effectiveValidation.tiers } : {}),
    };

    if (
      effectiveValidation.narrowByChangedFiles === false ||
      !this.opts.discoverWorkspacePackages ||
      !ctx.startCommitSha
    ) {
      return fullCommands;
    }

    try {
      const headSha = await ctx.git.headCommitSha(ctx.cwd);
      const committed = await ctx.git.changedFiles(ctx.cwd, ctx.startCommitSha, headSha);
      const uncommitted = uncommittedSourcePaths(statusOutput);
      const changedPaths = Array.from(new Set([...committed, ...uncommitted]));

      let iterationIndex = 1;
      try {
        const raw = await ctx.artifacts.read(ctx.runUuid, 'review-convergence.json');
        const parsed = JSON.parse(raw) as { iteration?: unknown };
        if (typeof parsed.iteration === 'number' && Number.isFinite(parsed.iteration)) {
          iterationIndex = parsed.iteration;
        }
      } catch {
        // No convergence state yet (e.g. the first validate right after
        // implement, before the review-fix loop starts) — iteration 1 is
        // correct here and forces a full run via planRevalidation's own
        // eligibility gate.
      }

      const discovery = await this.opts.discoverWorkspacePackages(ctx.cwd);
      if (!discovery.success) {
        emit('validate.narrowing_skipped', 'info', 'workspace package discovery failed', {
          reason: discovery.reason,
        });
        return fullCommands;
      }

      const plan = planRevalidation({
        changedPaths,
        iterationIndex,
        hasStepBaseline: true,
        descriptors: discovery.descriptors,
        commands: effectiveValidation.commands as ValidationCommand[],
        ...(effectiveValidation.tiers ? { tiers: effectiveValidation.tiers } : {}),
        ...(effectiveValidation.commandScopes
          ? { commandScopes: effectiveValidation.commandScopes }
          : {}),
      });

      emit('validate.scope_planned', 'info', `validation scope: ${plan.mode}`, {
        mode: plan.mode,
        ...(plan.mode === 'full' ? { reason: plan.reason } : {}),
        ...(plan.mode === 'narrow' ? { narrowedPackages: plan.narrowedPackages } : {}),
      });

      return {
        commands: plan.commands as string[],
        ...(plan.tiers ? { tiers: plan.tiers } : {}),
      };
    } catch (err) {
      emit('validate.narrowing_skipped', 'info', 'falling back to full validation', {
        error: err instanceof Error ? err.message : String(err),
      });
      return fullCommands;
    }
  }

  /**
   * Fails closed when this run introduces or widens a dedicated vitest config
   * (e.g. `vitest.whisperx.config.ts`) or adds a CI workflow step invoking a
   * repository-local script that is not wired into validation.additionalCommands.
   * See vitest-config-wiring.ts (#1148) and ci-workflow-wiring.ts (#1133).
   *
   * Never blocks on its own inability to determine diffs or read
   * package.json — those degrade to skipping the affected check, matching
   * planCommands' "never under-validate by accident, but never hard-fail on
   * infrastructure it can't inspect" posture.
   */
  private async checkUnwiredValidationWiring(
    ctx: PhaseHandlerContext,
    statusOutput: string,
    emit: EventEmitter,
    resolvedCommands: string[],
  ): Promise<PhaseResult | undefined> {
    if (!ctx.startCommitSha) return undefined;

    let headSha: string;
    let createdFiles: string[];
    try {
      headSha = await ctx.git.headCommitSha(ctx.cwd);
      createdFiles = await ctx.git.createdFiles(ctx.cwd, ctx.startCommitSha, headSha);
    } catch {
      return undefined;
    }

    let changedFiles: string[] = [];
    try {
      changedFiles = await ctx.git.changedFiles(ctx.cwd, ctx.startCommitSha, headSha);
    } catch {
      changedFiles = [];
    }

    const uncommitted = uncommittedSourcePaths(statusOutput);
    const uncommittedSet = new Set(uncommitted);
    const createdSet = new Set(createdFiles);
    const allChangedPaths = Array.from(new Set([...changedFiles, ...uncommitted]));

    let packageJsonScripts: Record<string, string> | undefined;
    try {
      const raw = await ctx.git.worktreeFileContent(ctx.cwd, 'package.json');
      if (raw !== undefined) {
        const parsed = JSON.parse(raw) as { scripts?: Record<string, string> };
        packageJsonScripts = parsed.scripts ?? {};
      }
    } catch {
      packageJsonScripts = undefined;
    }

    const uncommittedCreatedVitestFiles: string[] = [];
    const modifiedVitestInputs: ModifiedVitestConfigInput[] = [];
    if (packageJsonScripts !== undefined) {
      for (const path of allChangedPaths) {
        if (createdSet.has(path) || !isSpecialVitestConfig(path)) continue;
        let afterContent: string | undefined;
        try {
          afterContent = await ctx.git.worktreeFileContent(ctx.cwd, path);
        } catch {
          continue;
        }
        if (afterContent === undefined) continue;
        try {
          const beforeContent = await ctx.git.fileContent(ctx.cwd, ctx.startCommitSha, path);
          modifiedVitestInputs.push({ file: path, beforeContent, afterContent });
        } catch {
          if (uncommittedSet.has(path)) {
            uncommittedCreatedVitestFiles.push(path);
          }
          // Otherwise baseline file unreadable — skip gracefully.
        }
      }
    }

    const createdVitestFindings =
      packageJsonScripts !== undefined
        ? findUnwiredVitestConfigs({
            createdFiles: [...createdFiles, ...uncommittedCreatedVitestFiles],
            packageJsonScripts,
            resolvedCommands,
          })
        : [];

    const modifiedVitestFindings =
      packageJsonScripts !== undefined && modifiedVitestInputs.length > 0
        ? findUnwiredModifiedVitestConfigs({
            modifiedFiles: modifiedVitestInputs,
            packageJsonScripts,
            resolvedCommands,
          })
        : [];

    const workflowPaths = Array.from(new Set([...createdFiles, ...allChangedPaths])).filter(
      isCiWorkflowPath,
    );
    const workflowDiffs: CiWorkflowDiffInput[] = [];
    for (const path of workflowPaths) {
      try {
        const afterContent = await ctx.git.worktreeFileContent(ctx.cwd, path);
        if (afterContent === undefined) continue;
        let beforeContent = '';
        if (!createdSet.has(path)) {
          try {
            beforeContent = await ctx.git.fileContent(ctx.cwd, ctx.startCommitSha, path);
          } catch {
            // Untracked/new uncommitted workflow file has empty baseline.
            beforeContent = '';
          }
        }
        workflowDiffs.push({ file: path, beforeContent, afterContent });
      } catch {
        // Worktree file unreadable — skip gracefully.
      }
    }

    const ciWorkflowFindings =
      workflowDiffs.length > 0
        ? findUnwiredCiWorkflowSteps({
            workflowDiffs,
            resolvedCommands,
            ...(packageJsonScripts !== undefined ? { packageJsonScripts } : {}),
          })
        : [];

    const messageParts: string[] = [];

    if (createdVitestFindings.length > 0 || modifiedVitestFindings.length > 0) {
      const vitestParts: string[] = [];
      if (createdVitestFindings.length > 0) {
        vitestParts.push(formatUnwiredVitestConfigsMessage(createdVitestFindings));
      }
      if (modifiedVitestFindings.length > 0) {
        vitestParts.push(formatUnwiredModifiedVitestConfigsMessage(modifiedVitestFindings));
      }
      const vitestMessage = vitestParts.join('\n\n');
      messageParts.push(vitestMessage);
      emit('validate.unwired_vitest_config', 'warn', vitestMessage, {
        findings: [
          ...createdVitestFindings.map((f) => f.file),
          ...modifiedVitestFindings.map((f) => f.file),
        ],
      });
    }

    if (ciWorkflowFindings.length > 0) {
      const ciMessage = formatUnwiredCiWorkflowStepsMessage(ciWorkflowFindings);
      messageParts.push(ciMessage);
      emit('validate.unwired_ci_workflow_step', 'warn', ciMessage, {
        findings: ciWorkflowFindings.map((f) => ({
          file: f.file,
          script: f.script,
          ...(f.stepName ? { stepName: f.stepName } : {}),
        })),
      });
    }

    if (messageParts.length === 0) return undefined;

    const message = messageParts.join('\n\n');
    const failure: Failure = {
      runUuid: ctx.runUuid,
      phase: 'validate',
      kind: 'validation_failed',
      message,
      canRetry: true,
      suggestedAction:
        'Add the missing validation command(s) to .ai-orchestrator.json validation.additionalCommands. If a test suite depends on hardware or an environment that is not always available, make the test skip itself cleanly instead of excluding it.',
      artifacts: [],
      detectedAt: ctx.now(),
    };

    try {
      await ctx.artifacts.write({
        runId: ctx.runUuid,
        phaseId: 'validate',
        relativePath: 'validate/failure.json',
        contents: JSON.stringify(failure, null, 2),
      });
    } catch {
      emit('validate.artifact_write_failed', 'warn', 'failed to write failure.json artifact');
    }

    if (this.opts.fixValidateEnabled) {
      emit('validate.deferred', 'warn', message);
      return { outcome: 'deferred' };
    }

    emit('validate.failed', 'error', message);
    return { outcome: 'failed', failure };
  }
}
