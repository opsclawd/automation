import { randomUUID } from 'node:crypto';
import { existsSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  PhaseName,
  type AgentContract,
  type AgentProfileName,
  type Failure,
} from '@ai-sdlc/domain';
import type {
  AgentInvocationRequest,
  AgentInvocationResult,
} from '../../ports/agent-invocation-types.js';
import type { PhaseHandlerContext, EventEmitter } from '../handler.js';
import { createEventEmitter } from '../handler.js';
import { loadPromptTemplate } from '../../prompts/load-prompt-template.js';
import { renderPrompt } from '../../prompts/render-prompt.js';
import { TemplateError, TemplateNotFoundError } from '../../prompts/errors.js';
import { validateAgentContract } from '../../agent/validate-agent-contract.js';
import { extractResult } from '../../results/extract-result.js';
import { AgentInvocationId, type AgentInvocation } from '@ai-sdlc/domain';
import { ArtifactNotFoundError } from '../../ports/artifact-store.js';
import { CONTRACT_VIOLATION_CODES } from '../../ports/contract-violation-codes.js';
import {
  getPhaseResultMeta,
  type PhaseResultMeta,
  type PhaseResultRegistryMap,
  type RegisteredPhase,
} from '../../results/phase-registry.js';
import { type ArtifactGuardPort, ProtectedArtifactCollisionError } from '../../ports/git-port.js';
import {
  takeCandidateSnapshot,
  evaluateCandidateDelta,
} from '../../candidate-validation/candidate-validation-guard.js';

export interface SingleShotConfigBase {
  profile: AgentProfileName;
  step: string;
  /** Injected prompt template (tests). When provided, skips loadPromptTemplate. */
  template?: string;
  vars: Record<string, string>;
  agentContract: AgentContract;
  cleanArtifacts?: boolean;
  /** Skip emitting <phase>.completed when caller handles completion emission after deterministic post-processing. */
  skipCompletedEmit?: boolean;
  resultJsonPath?: string;
  /**
   * Bounded single correction retry for eligible result contract failures
   * (missing required result, malformed JSON, schema violation).
   * Enabled exclusively by follow-up-review handler.
   */
  correctionRetry?: boolean;
}

export interface SingleShotConfigSkipExtraction extends SingleShotConfigBase {
  phase: PhaseName | string;
  /** Skip result extraction for phases where the agent drafts artifacts without
   *  producing a result.json (e.g. create-pr, where the result values like
   *  prNumber/prUrl are only known after the handler's deterministic steps). */
  skipResultExtraction: true;
  resultMeta?: never;
}

export interface SingleShotConfigWithExplicitMeta<T> extends SingleShotConfigBase {
  phase: PhaseName | string;
  skipResultExtraction?: false | undefined;
  /** Explicit schema / meta override for result extraction. Result type is bound to meta schema. */
  resultMeta: PhaseResultMeta<T>;
}

export interface SingleShotConfigFromRegistry<
  P extends string = RegisteredPhase,
> extends SingleShotConfigBase {
  phase: P;
  skipResultExtraction?: false | undefined;
  resultMeta?: undefined;
}

export type SingleShotConfig =
  | SingleShotConfigSkipExtraction
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  | SingleShotConfigWithExplicitMeta<any>
  | SingleShotConfigFromRegistry<string>;

export type SingleShotAgentPhaseFailure = {
  outcome: 'failed' | 'blocked' | 'needs_human_review';
  failure: Failure;
};

export type SingleShotAgentPhaseResult<T = unknown> =
  | { outcome: 'passed'; result: T }
  | { outcome: 'passed'; result?: undefined }
  | SingleShotAgentPhaseFailure;

function assertField<T>(value: T | undefined, name: string): T {
  if (value === undefined) {
    throw new Error(
      `Missing required context field '${name}'. ` +
        `Agent phases require promptsRoot, startCommitSha, expectedBranch, and resolveProfile. ` +
        `These are populated by buildPhaseHandlerContext() in the compose root.`,
    );
  }
  if (typeof value === 'string' && value.trim() === '') {
    throw new Error(`Required context field '${name}' must not be empty.`);
  }
  return value;
}

function buildAgentInvocation(
  ctx: PhaseHandlerContext,
  config: SingleShotConfig,
  request: AgentInvocationRequest,
  result: AgentInvocationResult,
  promptChars: number,
  startedAt: Date,
  id: AgentInvocationId,
  resolvedResultJsonPath: string,
): AgentInvocation {
  const endedAt = ctx.now();

  return {
    id: result.invocationId ?? id,
    runId: ctx.runUuid as AgentInvocation['runId'],
    phaseId: PhaseName(config.phase as string),
    profile: config.profile,
    runtime: result.runtime,
    provider: result.provider,
    model: result.model,
    promptPath: request.promptPath,
    promptChars,
    stdoutPath: result.stdoutPath,
    stderrPath: result.stderrPath,
    startedAt,
    endedAt,
    startCommitSha: request.startCommitSha,
    ...(result.endCommitSha ? { endCommitSha: result.endCommitSha } : {}),
    exitCode: result.exitCode,
    durationMs: result.durationMs,
    timeoutMs: request.timeoutMs ?? 0,
    outcome: result.outcome,
    contractViolations: result.contractViolations,
    resultJsonPath: result.resultJsonPath ?? resolvedResultJsonPath,
  };
}

function buildFailure(
  ctx: PhaseHandlerContext,
  phase: string,
  kind: Failure['kind'],
  message: string,
  canRetry: boolean,
  suggestedAction: string,
): Failure {
  return {
    runUuid: ctx.runUuid,
    phase,
    kind,
    message,
    canRetry,
    suggestedAction,
    artifacts: [],
    detectedAt: ctx.now(),
  };
}

export interface CorrectionFeedbackInput {
  category: 'missing_artifact' | 'invalid_json' | 'schema_violation';
  resultJsonPath: string;
  diagnosticDetail?: string | undefined;
  observedApproved?: boolean | undefined;
}

export function buildCorrectionFeedback(input: CorrectionFeedbackInput): string {
  const lines: string[] = [
    '## CORRECTION REQUIRED (Attempt 2 of 2)',
    '',
    'Your previous review attempt failed contract validation:',
    `- **Failure category:** ${input.category}`,
    `- **Required artifact path:** ./${input.resultJsonPath}`,
  ];

  if (input.diagnosticDetail && input.diagnosticDetail.trim().length > 0) {
    lines.push('- **Diagnostic detail:**', '```', input.diagnosticDetail.trim(), '```');
  }

  if (input.observedApproved) {
    lines.push(
      '- **Invalid verdict literal:** The value `"APPROVED"` was rejected. `"APPROVED"` is NOT a valid verdict literal.',
    );
  }

  lines.push(
    '',
    '### Allowed Verdict Values',
    'The `verdict` field must be exactly one of the following accepted enum literals:',
    '- `APPROVE`',
    '- `REQUEST_CHANGES`',
    '- `approve`',
    '- `request_changes`',
    '- `PASS`',
    '- `FAIL`',
    '- `pass`',
    '- `fail`',
    '',
    `### Schema Requirements for ./${input.resultJsonPath}`,
    `You must write a complete, valid JSON artifact directly to ./${input.resultJsonPath}. Markdown prose, stdout output, or summary comments cannot substitute for this required JSON file. Inspect the supplied review evidence and produce a complete JSON result.`,
    '',
    'Field requirements:',
    '- `verdict` (string, required): Exactly one of the accepted enum literals listed above.',
    '- `evaluations` (array of objects, default: `[]`):',
    '  Each evaluation entry must contain:',
    '  - `finding_id` (string, required, non-empty): ID of the evaluated finding from the ledger.',
    '  - `resolved` (boolean, required): `true` if verified resolved, `false` otherwise.',
    '  - `evidence` (string, required, non-empty): Concrete evidence verifying resolution or explaining non-resolution.',
    '  - `rationale` (string, optional): Additional context or reasoning.',
    '- `new_findings` (array of objects, optional, default: `[]`): New findings or regressions detected.',
    '- `summary` (string, optional): High-level review summary.',
    '- `review_md` (string, optional): Optional markdown review notes.',
    '',
    `Inspect the supplied review evidence and write the complete JSON result to ./${input.resultJsonPath} before completing.`,
  );

  return lines.join('\n');
}

export async function runSingleShotAgentPhase(
  ctx: PhaseHandlerContext,
  config: SingleShotConfigSkipExtraction,
): Promise<{ outcome: 'passed' } | SingleShotAgentPhaseFailure>;
export async function runSingleShotAgentPhase<T>(
  ctx: PhaseHandlerContext,
  config: SingleShotConfigWithExplicitMeta<T>,
): Promise<{ outcome: 'passed'; result: T } | SingleShotAgentPhaseFailure>;
export async function runSingleShotAgentPhase<P extends RegisteredPhase>(
  ctx: PhaseHandlerContext,
  config: SingleShotConfigFromRegistry<P>,
): Promise<{ outcome: 'passed'; result: PhaseResultRegistryMap[P] } | SingleShotAgentPhaseFailure>;
export async function runSingleShotAgentPhase(
  ctx: PhaseHandlerContext,
  config: SingleShotConfigFromRegistry<PhaseName | string>,
): Promise<{ outcome: 'passed'; result: unknown } | SingleShotAgentPhaseFailure>;
export async function runSingleShotAgentPhase(
  ctx: PhaseHandlerContext,
  config: SingleShotConfig,
): Promise<SingleShotAgentPhaseResult<unknown>> {
  const emit: EventEmitter = createEventEmitter(ctx, PhaseName(config.phase as string));

  // 1. Assert required optional context fields
  let promptsRoot: string | undefined;
  let startCommitSha: string;
  let expectedBranch: string;
  try {
    promptsRoot =
      config.template === undefined ? assertField(ctx.promptsRoot, 'promptsRoot') : undefined;
    startCommitSha = assertField(ctx.startCommitSha, 'startCommitSha');
    expectedBranch = assertField(ctx.expectedBranch, 'expectedBranch');
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const failure = buildFailure(
      ctx,
      config.phase as string,
      'command_failed',
      message,
      false,
      'Ensure the compose root provides all required context fields.',
    );
    emit(`${String(config.phase)}.failed`, 'error', failure.message);
    return { outcome: 'failed', failure };
  }
  // 2. Load prompt template
  let template: string;
  if (config.template !== undefined) {
    template = config.template;
  } else {
    try {
      template = loadPromptTemplate(config.phase as string, config.step, {
        promptsRoot: promptsRoot!,
      });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const isMissing = e instanceof TemplateNotFoundError;
      const failure = buildFailure(
        ctx,
        config.phase as string,
        isMissing ? 'missing_artifact' : 'command_failed',
        `Failed to load prompt template: ${message}`,
        !isMissing,
        'Ensure the prompt template file exists at <promptsRoot>/<phase>/<step>.md.',
      );
      emit(`${String(config.phase)}.failed`, 'error', failure.message);
      return { outcome: 'failed', failure };
    }
  }

  // 3. Render prompt
  let renderedPrompt: string;
  try {
    renderedPrompt = await renderPrompt(template, {
      runId: ctx.runUuid,
      vars: config.vars,
      artifacts: ctx.artifacts,
    });
  } catch (e) {
    const kind: Failure['kind'] =
      e instanceof TemplateError && e.message.includes('missing artifact')
        ? 'missing_artifact'
        : 'command_failed';
    const message = e instanceof Error ? e.message : String(e);
    const failure = buildFailure(
      ctx,
      config.phase as string,
      kind,
      `Failed to render prompt: ${message}`,
      kind !== 'missing_artifact',
      'Ensure all required input artifacts exist in the artifact store.',
    );
    emit(`${String(config.phase)}.failed`, 'error', failure.message);
    return { outcome: 'failed', failure };
  }

  // 4. Write rendered prompt to artifact store
  const promptRelativePath = 'prompt.md';
  let promptAbsolutePath: string;
  try {
    const promptArtifact = await ctx.artifacts.write({
      runId: ctx.runUuid,
      phaseId: config.phase as string,
      relativePath: promptRelativePath,
      contents: renderedPrompt,
    });
    promptAbsolutePath = promptArtifact.absolutePath;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const failure = buildFailure(
      ctx,
      config.phase as string,
      'command_failed',
      `Failed to write prompt artifact: ${message}`,
      true,
      'Check disk space and permissions, then retry.',
    );
    emit(`${String(config.phase)}.failed`, 'error', failure.message);
    return { outcome: 'failed', failure };
  }
  emit('artifact.created', 'info', `wrote ${promptRelativePath}`, {
    path: promptRelativePath,
  });

  // 5. Build AgentInvocationRequest
  const resolvedResultJsonPath =
    config.resultJsonPath ??
    getPhaseResultMeta(config.phase as string)?.defaultResultPath ??
    'result.json';

  const expectedArtifacts = Array.from(
    new Set([
      ...(config.agentContract.requiredArtifacts ?? []),
      ...(!config.skipResultExtraction && resolvedResultJsonPath ? [resolvedResultJsonPath] : []),
    ]),
  );

  const invocationId = AgentInvocationId(ctx.idFactory?.() || randomUUID());

  // Capture live pre-invocation HEAD when mustNotCreateCommit is active so the
  // contract check detects commits created by THIS invocation rather than
  // false-positiving on legitimate prior commits (e.g. post-create-pr resumes).
  let invocationStartCommitSha = startCommitSha;
  if (config.agentContract.mustNotCreateCommit) {
    try {
      const liveHead = (await ctx.git.headCommitSha(ctx.cwd)).trim();
      if (liveHead) {
        invocationStartCommitSha = liveHead;
      }
    } catch {
      // Fall back to ctx.startCommitSha when live HEAD cannot be queried.
    }
  }

  const request: AgentInvocationRequest = {
    profile: config.profile,
    promptPath: promptAbsolutePath,
    expectedArtifacts,
    cwd: ctx.cwd,
    runId: ctx.runUuid,
    repoId: ctx.repoFullName,
    phaseId: config.phase as string,
    startCommitSha: invocationStartCommitSha,
    resultJsonPath: resolvedResultJsonPath,
    id: invocationId,
    metadata: {
      invocation_type: 'initial',
    },
  };

  const candidateDestinations = resolvedResultJsonPath
    ? [
        'result.json',
        'fix-review-result.json',
        'fix-validate-result.json',
        'follow-up-review-result.json',
      ].filter((p) => p !== resolvedResultJsonPath)
    : [];

  // Pre-cleanup stale result files from previous phases or iterations to avoid
  // model schema anchoring or stale result extraction (#1158, #1162). This
  // must cover every fixed candidate destination the post-invocation
  // hasCandidateOnDisk() check below will look at, not just the current
  // phase's own resolved path — otherwise a legitimately-completed earlier
  // phase's leftover result file (e.g. fix-review-result.json still present
  // when follow-up-review runs) falsely satisfies hasCandidateOnDisk() and
  // wrongly disqualifies the isEmptyResponseViolation single retry (#1278).
  if (!config.skipResultExtraction && resolvedResultJsonPath !== 'result.json') {
    try {
      const targetsToClean = new Set<string>([resolvedResultJsonPath, ...candidateDestinations]);
      for (const target of targetsToClean) {
        const fullPath = join(ctx.cwd, target);
        if (existsSync(fullPath)) {
          unlinkSync(fullPath);
        }
      }
    } catch {
      // Best-effort cleanup
    }
  }

  // 6. Invoke agent
  const baselineCandidateSnapshot = await takeCandidateSnapshot(ctx.cwd, ctx.git);
  const startedAt = ctx.now();
  emit('agent.invoking', 'info', `invoking agent for ${config.phase}`, {
    profile: config.profile,
  });
  let agentResult: AgentInvocationResult;
  try {
    agentResult = await ctx.agent.invoke(request);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const failure = buildFailure(
      ctx,
      config.phase as string,
      'command_failed',
      `Agent invocation [${invocationId}] failed: ${message}`,
      true,
      'Check agent infrastructure configuration, then retry.',
    );
    emit(`${String(config.phase)}.failed`, 'error', failure.message);
    return { outcome: 'failed', failure };
  }
  const hasCandidateOnDisk = () =>
    candidateDestinations.some((p) => {
      try {
        const full = join(ctx.cwd, p);
        return existsSync(full) && statSync(full).size > 0;
      } catch {
        return false;
      }
    });

  const canAttemptCorrectionRetry = Boolean(
    config.correctionRetry && config.phase === 'follow-up-review',
  );

  const isEmptyResponseViolation = (r: AgentInvocationResult) =>
    !canAttemptCorrectionRetry &&
    !config.skipResultExtraction &&
    r.outcome === 'contract_violation' &&
    r.contractViolations.length > 0 &&
    r.contractViolations.every((v) => v === CONTRACT_VIOLATION_CODES.MISSING_REQUIRED_ARTIFACT) &&
    r.endCommitSha === startCommitSha &&
    !hasCandidateOnDisk();

  // Bounded single retry for a genuinely empty agent response: the runtime exited
  // successfully but produced no required artifacts, no rescueable candidate file, and
  // made no git changes at all — the model spent its whole output budget without ever
  // emitting a final response (#1241). Retry once with the identical request before
  // falling through to the existing extraction-rescue / failure handling below.
  if (isEmptyResponseViolation(agentResult)) {
    emit(
      'agent.retry_after_empty_response',
      'warn',
      `agent invocation [${invocationId}] for ${config.phase} produced no artifacts and no git changes; retrying once`,
      { profile: config.profile },
    );
    const retryInvocationId = AgentInvocationId(ctx.idFactory?.() || randomUUID());
    try {
      agentResult = await ctx.agent.invoke({
        ...request,
        id: retryInvocationId,
        fallbackOfInvocationId: invocationId,
        fallbackReason: 'empty_response_retry',
        metadata: { ...request.metadata, invocation_type: 'empty_response_retry' },
      });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const failure = buildFailure(
        ctx,
        config.phase as string,
        'command_failed',
        `Agent invocation [${retryInvocationId}] (empty-response retry) failed: ${message}`,
        true,
        'Check agent infrastructure configuration, then retry.',
      );
      emit(`${String(config.phase)}.failed`, 'error', failure.message);
      return { outcome: 'failed', failure };
    }
  }

  // Candidate-validation governance guard (Boundary 1)
  const finalCandidateSnapshot = await takeCandidateSnapshot(ctx.cwd, ctx.git);
  const candidateDeltaResult = evaluateCandidateDelta(
    baselineCandidateSnapshot,
    finalCandidateSnapshot,
  );
  if (!candidateDeltaResult.ok) {
    const findingMessages = candidateDeltaResult.findings
      .map((f) => `${f.code}: ${f.message}`)
      .join('; ');
    emit(
      `${String(config.phase)}.governance_violation`,
      'error',
      `Candidate-validation governance violation detected: ${findingMessages}`,
      { findings: candidateDeltaResult.findings },
    );
    const failure = buildFailure(
      ctx,
      config.phase as string,
      'needs_human_review',
      `Candidate-validation governance violation: Automated agents are not permitted to author or delete candidate validation reports, sign-offs, or release promotion decisions. Violations: ${findingMessages}`,
      false,
      'Review candidate-validation artifacts. Candidate reports, sign-offs, and release promotion decisions must be authored exclusively by human operators.',
    );
    emit(`${String(config.phase)}.needs_human_review`, 'error', failure.message, {
      findings: candidateDeltaResult.findings,
    });
    return { outcome: 'needs_human_review', failure };
  }

  // Emit remediation warnings if the runner auto-corrected misplaced artifacts
  if (agentResult.remediatedArtifacts?.length) {
    for (const r of agentResult.remediatedArtifacts) {
      emit(
        'artifact.remediated',
        'warn',
        `remediated misplaced artifact: ${r.src} → ${r.artifact}`,
        {
          src: r.src,
          artifact: r.artifact,
        },
      );
    }
  }

  const effectiveInvocationId = agentResult.invocationId ?? invocationId;

  const executeCorrectionRetry = async (eligibleFailure: {
    category: 'missing_artifact' | 'invalid_json' | 'schema_violation';
    detail?: string;
    observedApproved?: boolean;
  }): Promise<SingleShotAgentPhaseResult<unknown>> => {
    // 1. Invalidate result path in all consultable read locations
    try {
      await ctx.artifacts.invalidate(ctx.runUuid, resolvedResultJsonPath);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const failure = buildFailure(
        ctx,
        config.phase as string,
        'command_failed',
        `Artifact invalidation failed for '${resolvedResultJsonPath}': ${message}`,
        false,
        'Check artifact storage permissions and disk health.',
      );
      emit(`${String(config.phase)}.failed`, 'error', failure.message);
      return { outcome: 'failed', failure };
    }

    // 2. Clean candidate destinations from worktree
    try {
      const targetsToClean = new Set<string>([resolvedResultJsonPath, ...candidateDestinations]);
      for (const target of targetsToClean) {
        const fullPath = join(ctx.cwd, target);
        if (existsSync(fullPath)) {
          unlinkSync(fullPath);
        }
      }
    } catch {
      // Best-effort cleanup
    }

    // 3. Build feedback and persist retry prompt
    const feedbackBlock = buildCorrectionFeedback({
      category: eligibleFailure.category,
      resultJsonPath: resolvedResultJsonPath,
      diagnosticDetail: eligibleFailure.detail,
      observedApproved: eligibleFailure.observedApproved,
    });
    const retryPrompt = `${renderedPrompt}\n\n${feedbackBlock}\n`;
    const retryPromptRelativePath = 'follow-up-review-retry-1-prompt.md';
    let retryPromptAbsolutePath: string;
    try {
      const retryPromptArtifact = await ctx.artifacts.write({
        runId: ctx.runUuid,
        phaseId: config.phase as string,
        relativePath: retryPromptRelativePath,
        contents: retryPrompt,
      });
      retryPromptAbsolutePath = retryPromptArtifact.absolutePath;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const failure = buildFailure(
        ctx,
        config.phase as string,
        'command_failed',
        `Failed to write retry prompt artifact: ${message}`,
        false,
        'Check disk space and permissions, then retry.',
      );
      emit(`${String(config.phase)}.failed`, 'error', failure.message);
      return { outcome: 'failed', failure };
    }
    emit('artifact.created', 'info', `wrote ${retryPromptRelativePath}`, {
      path: retryPromptRelativePath,
    });

    // 4. Build retry invocation request
    const retryInvocationId = AgentInvocationId(ctx.idFactory?.() || randomUUID());
    const retryRequest: AgentInvocationRequest = {
      ...request,
      id: retryInvocationId,
      promptPath: retryPromptAbsolutePath,
      fallbackOfInvocationId: effectiveInvocationId,
      fallbackReason: `correction_retry_${eligibleFailure.category}`,
      metadata: {
        ...request.metadata,
        invocation_type: 'correction_retry',
        attempt: 2,
        cause: eligibleFailure.category,
      },
    };

    emit('agent.invoking', 'info', `invoking agent for ${config.phase} (correction retry 1 of 1)`, {
      profile: config.profile,
      attempt: 2,
      cause: eligibleFailure.category,
    });

    const retryStartedAt = ctx.now();
    let retryAgentResult: AgentInvocationResult;
    try {
      retryAgentResult = await ctx.agent.invoke(retryRequest);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const failure = buildFailure(
        ctx,
        config.phase as string,
        'command_failed',
        `Agent invocation [${retryInvocationId}] (correction retry) failed: ${message}`,
        false,
        'Check agent infrastructure configuration, then retry.',
      );
      emit(`${String(config.phase)}.failed`, 'error', failure.message);
      return { outcome: 'failed', failure };
    }

    // 5. Governance check on retry
    const retryFinalCandidateSnapshot = await takeCandidateSnapshot(ctx.cwd, ctx.git);
    const retryCandidateDeltaResult = evaluateCandidateDelta(
      baselineCandidateSnapshot,
      retryFinalCandidateSnapshot,
    );
    if (!retryCandidateDeltaResult.ok) {
      const findingMessages = retryCandidateDeltaResult.findings
        .map((f) => `${f.code}: ${f.message}`)
        .join('; ');
      emit(
        `${String(config.phase)}.governance_violation`,
        'error',
        `Candidate-validation governance violation detected: ${findingMessages}`,
        { findings: retryCandidateDeltaResult.findings },
      );
      const failure = buildFailure(
        ctx,
        config.phase as string,
        'needs_human_review',
        `Candidate-validation governance violation: Automated agents are not permitted to author or delete candidate validation reports, sign-offs, or release promotion decisions. Violations: ${findingMessages}`,
        false,
        'Review candidate-validation artifacts. Candidate reports, sign-offs, and release promotion decisions must be authored exclusively by human operators.',
      );
      emit(`${String(config.phase)}.needs_human_review`, 'error', failure.message, {
        findings: retryCandidateDeltaResult.findings,
      });
      return { outcome: 'needs_human_review', failure };
    }

    // 6. Outcome check on retry
    if (retryAgentResult.outcome !== 'success') {
      const kind: Failure['kind'] =
        retryAgentResult.outcome === 'timeout'
          ? 'timeout'
          : retryAgentResult.outcome === 'contract_violation'
            ? 'agent_contract_violation'
            : 'command_failed';
      const violationDetail =
        retryAgentResult.contractViolations?.length > 0
          ? `: ${retryAgentResult.contractViolations.join(', ')}`
          : '';
      const failure = buildFailure(
        ctx,
        config.phase as string,
        kind,
        `Agent invocation [${retryInvocationId}] (correction retry) failed with outcome '${retryAgentResult.outcome}' (exit code ${retryAgentResult.exitCode})${violationDetail}`,
        false,
        'Review the agent output and result schema. The agent produced an invalid result on correction retry.',
      );
      emit(`${String(config.phase)}.failed`, 'error', failure.message);
      return { outcome: 'failed', failure };
    }

    // 7. Build retry invocation domain object
    const effectiveRetryInvocationId = retryAgentResult.invocationId ?? retryInvocationId;
    const retryInvocation = buildAgentInvocation(
      ctx,
      config,
      retryRequest,
      retryAgentResult,
      retryPrompt.length,
      retryStartedAt,
      effectiveRetryInvocationId,
      resolvedResultJsonPath,
    );

    // 8. Contract validation on retry
    const retryViolations = await validateAgentContract({
      contract: config.agentContract,
      invocation: retryInvocation,
      ports: {
        artifacts: ctx.artifacts,
        git: ctx.git,
        github: ctx.github,
      },
      cwd: ctx.cwd,
      expectedBranch,
      repoFullName: ctx.repoFullName,
    });

    if (retryViolations.length > 0) {
      const failure = buildFailure(
        ctx,
        config.phase as string,
        'agent_contract_violation',
        `Agent contract violations on correction retry: ${retryViolations.join(', ')}`,
        false,
        'Review agent output and contract requirements. The agent violated its instructions on correction retry.',
      );
      emit(`${String(config.phase)}.blocked`, 'error', failure.message, {
        violations: retryViolations,
      });
      return { outcome: 'blocked', failure };
    }

    // 9. Extract result on retry
    const retryExtracted = config.resultMeta
      ? await extractResult({
          invocation: retryInvocation,
          ports: {
            artifacts: ctx.artifacts,
            repair: undefined,
          },
          disableRepair: true,
          cwd: ctx.cwd,
          resultMeta: config.resultMeta,
        })
      : await extractResult({
          invocation: retryInvocation,
          ports: {
            artifacts: ctx.artifacts,
            repair: undefined,
          },
          disableRepair: true,
          cwd: ctx.cwd,
        });

    if (!retryExtracted.ok) {
      const failure = buildFailure(
        ctx,
        config.phase as string,
        'invalid_result',
        `Result extraction failed on correction retry: ${retryExtracted.detail}`,
        false,
        'Review the agent output and result schema. The agent produced an invalid result on correction retry.',
      );
      emit(`${String(config.phase)}.failed`, 'error', failure.message);
      return { outcome: 'failed', failure };
    }

    return { outcome: 'passed', result: retryExtracted.result };
  };

  const canAttemptExtractionRescue =
    !canAttemptCorrectionRetry &&
    !config.skipResultExtraction &&
    agentResult.outcome === 'contract_violation' &&
    agentResult.contractViolations.length > 0 &&
    agentResult.contractViolations.every(
      (v) => v === CONTRACT_VIOLATION_CODES.MISSING_REQUIRED_ARTIFACT,
    ) &&
    ctx.repair !== undefined &&
    hasCandidateOnDisk();

  const isOnlyMissingArtifact =
    agentResult.outcome === 'contract_violation' &&
    agentResult.contractViolations.length > 0 &&
    agentResult.contractViolations.every(
      (v) => v === CONTRACT_VIOLATION_CODES.MISSING_REQUIRED_ARTIFACT,
    );

  let extractedResult: unknown;

  if (canAttemptCorrectionRetry && isOnlyMissingArtifact) {
    const retryRes = await executeCorrectionRetry({
      category: 'missing_artifact',
      detail: `Required result artifact '${resolvedResultJsonPath}' was not created (contract violation: missing_required_artifact)`,
      observedApproved: false,
    });
    if (retryRes.outcome !== 'passed') {
      return retryRes;
    }
    extractedResult = retryRes.result;
  } else if (agentResult.outcome !== 'success' && !canAttemptExtractionRescue) {
    const kind: Failure['kind'] =
      agentResult.outcome === 'timeout'
        ? 'timeout'
        : agentResult.outcome === 'contract_violation'
          ? 'agent_contract_violation'
          : 'command_failed';
    const violationDetail =
      agentResult.contractViolations?.length > 0
        ? `: ${agentResult.contractViolations.join(', ')}`
        : '';
    const failure = buildFailure(
      ctx,
      config.phase as string,
      kind,
      `Agent invocation [${invocationId}] failed with outcome '${agentResult.outcome}' (exit code ${agentResult.exitCode})${violationDetail}`,
      kind !== 'agent_contract_violation',
      kind === 'agent_contract_violation'
        ? 'Review agent contract requirements and produced deliverables.'
        : 'Check agent infrastructure and timeout settings, then retry.',
    );
    emit(`${String(config.phase)}.failed`, 'error', failure.message);
    return { outcome: 'failed', failure };
  }

  // 7. Build AgentInvocation domain object
  let invocation = buildAgentInvocation(
    ctx,
    config,
    request,
    agentResult,
    renderedPrompt.length,
    startedAt,
    effectiveInvocationId,
    resolvedResultJsonPath,
  );

  // 8. Validate contract
  if (extractedResult === undefined && agentResult.outcome === 'success') {
    const violations = await validateAgentContract({
      contract: config.agentContract,
      invocation,
      ports: {
        artifacts: ctx.artifacts,
        git: ctx.git,
        github: ctx.github,
      },
      cwd: ctx.cwd,
      expectedBranch,
      repoFullName: ctx.repoFullName,
    });

    if (violations.length > 0) {
      if (
        canAttemptCorrectionRetry &&
        violations.every((v) => v === CONTRACT_VIOLATION_CODES.MISSING_REQUIRED_ARTIFACT)
      ) {
        const retryRes = await executeCorrectionRetry({
          category: 'missing_artifact',
          detail: `Required result artifact '${resolvedResultJsonPath}' was missing during contract validation`,
          observedApproved: false,
        });
        if (retryRes.outcome !== 'passed') {
          return retryRes;
        }
        extractedResult = retryRes.result;
      } else {
        const failure = buildFailure(
          ctx,
          config.phase as string,
          'agent_contract_violation',
          `Agent contract violations: ${violations.join(', ')}`,
          false,
          'Review agent output and contract requirements. The agent violated its instructions.',
        );
        emit(`${String(config.phase)}.blocked`, 'error', failure.message, { violations });
        return { outcome: 'blocked', failure };
      }
    }
  }

  // 9. Worktree artifact verification and recovery
  if (extractedResult === undefined && config.agentContract.requiredArtifacts) {
    for (const artifactPath of config.agentContract.requiredArtifacts) {
      const fullPath = join(ctx.cwd, artifactPath);
      if (!existsSync(fullPath)) {
        try {
          const contents = await ctx.artifacts.read(ctx.runUuid, artifactPath);
          await ctx.artifacts.write({
            runId: ctx.runUuid,
            phaseId: config.phase as string,
            relativePath: artifactPath,
            contents,
          });
          emit(
            `${String(config.phase)}.worktree_artifact_recovered`,
            'warn',
            `re-materialized missing worktree artifact: ${artifactPath}`,
            { path: artifactPath },
          );
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          emit(
            `${String(config.phase)}.worktree_artifact_recovery_failed`,
            'error',
            `failed to re-materialize missing worktree artifact ${artifactPath}: ${message}`,
            { path: artifactPath, error: message },
          );
        }
      }
    }
  }

  // 10. Extract result
  //     Skipped for phases where the agent produces draft artifacts only,
  //     and the result values are determined by handler-level operations.
  if (extractedResult === undefined && !config.skipResultExtraction) {
    const repairPort = canAttemptCorrectionRetry ? undefined : ctx.repair;
    const extracted = config.resultMeta
      ? await extractResult({
          invocation,
          ports: {
            artifacts: ctx.artifacts,
            repair: repairPort,
          },
          disableRepair: canAttemptCorrectionRetry,
          cwd: ctx.cwd,
          resultMeta: config.resultMeta,
        })
      : await extractResult({
          invocation,
          ports: {
            artifacts: ctx.artifacts,
            repair: repairPort,
          },
          disableRepair: canAttemptCorrectionRetry,
          cwd: ctx.cwd,
        });

    if (!extracted.ok) {
      if (
        canAttemptCorrectionRetry &&
        extracted.violationCode !== CONTRACT_VIOLATION_CODES.ARTIFACT_READ_ERROR
      ) {
        let category: 'missing_artifact' | 'invalid_json' | 'schema_violation';
        if (extracted.reason === 'missing') {
          category = 'missing_artifact';
        } else if (extracted.detail.includes('JSON.parse failed')) {
          category = 'invalid_json';
        } else {
          category = 'schema_violation';
        }
        const observedApproved = extracted.detail.includes('APPROVED');
        const retryRes = await executeCorrectionRetry({
          category,
          detail: extracted.detail,
          observedApproved,
        });
        if (retryRes.outcome !== 'passed') {
          return retryRes;
        }
        extractedResult = retryRes.result;
      } else {
        const failure = buildFailure(
          ctx,
          config.phase as string,
          agentResult.outcome === 'contract_violation'
            ? 'agent_contract_violation'
            : 'invalid_result',
          `Result extraction failed: ${extracted.detail}`,
          false,
          'Review the agent output and result schema. The agent produced an invalid result.',
        );
        emit(`${String(config.phase)}.failed`, 'error', failure.message);
        return { outcome: 'failed', failure };
      }
    } else {
      extractedResult = extracted.result;
    }
  }

  // 11. Success
  // When skipResultExtraction or skipCompletedEmit is set, the parent handler
  // performs additional deterministic work (e.g. GitHub operations) before
  // completion. Skip the phase.completed emit so the parent handler's own emit
  // captures the true completion time including those side effects.
  if (!config.skipResultExtraction && !config.skipCompletedEmit) {
    emit(`${String(config.phase)}.completed`, 'info', `${config.phase as string} completed`);
  }

  if (config.cleanArtifacts) {
    let validationResult: string | undefined;
    try {
      validationResult = await ctx.artifacts.read(ctx.runUuid, 'validation.result');
    } catch (err) {
      if (!(err instanceof ArtifactNotFoundError)) {
        throw err;
      }
    }

    try {
      const gitGuard = ctx.git as Partial<ArtifactGuardPort>;
      if (typeof gitGuard.cleanOrchestratorArtifacts === 'function') {
        await gitGuard.cleanOrchestratorArtifacts(ctx.cwd, ctx.baseBranch, ctx.startCommitSha);
      }
    } catch (err) {
      if (err instanceof ProtectedArtifactCollisionError) {
        emit(`${String(config.phase)}.protected_artifact_collision`, 'error', err.message, {
          paths: err.protectedPaths,
          baselineCommit: err.startCommitSha,
        });
        const failure = buildFailure(
          ctx,
          config.phase as string,
          'needs_human_review',
          err.message,
          false,
          'Review the protected pre-existing repository file collision and restore the affected source file(s).',
        );
        emit(`${String(config.phase)}.failed`, 'error', failure.message);
        return { outcome: 'needs_human_review', failure };
      }
      throw err;
    } finally {
      if (validationResult !== undefined && validationResult.trim() !== '') {
        await ctx.artifacts.write({
          runId: ctx.runUuid,
          phaseId: config.phase as string,
          relativePath: 'validation.result',
          contents: validationResult,
        });
      }
    }
  }

  if (config.skipResultExtraction) {
    return { outcome: 'passed' };
  }

  return {
    outcome: 'passed',
    result: extractedResult!,
  };
}
