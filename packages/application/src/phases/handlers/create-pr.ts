import type { PhaseName, Failure } from '@ai-sdlc/domain';
import type { PhaseHandler, PhaseHandlerContext, PhaseResult } from '../handler.js';
import { createEventEmitter } from '../handler.js';
import { ArtifactNotFoundError, type Artifact } from '../../ports/artifact-store.js';
import { type ArtifactGuardPort, ProtectedArtifactCollisionError } from '../../ports/git-port.js';
import {
  uncommittedSourcePaths,
  formatDirtyPaths,
  isBlockedOrchestratorCommitArtifact,
} from '../../artifacts/orchestrator-artifacts.js';
import {
  isProtectedFilePath,
  isAdditiveOrchestratorConfigChange,
} from '../../scratch-file-remediation.js';
import { recordValidationHeadSha } from '../validation-headsha.js';
import { RunId, normalizeTaskPath } from '@ai-sdlc/domain';
import type { RunValidation } from '../../run-validation.js';
import type { MergeMethod } from '../../ports/github-port.js';
import {
  isRecognizedCandidatePath,
  classifyCandidateContent,
} from '../../candidate-validation/candidate-validation-classifier.js';
import type { GovernanceFinding } from '../../candidate-validation/types.js';

export interface CreatePrHandlerOpts {
  headBranch: (ctx: PhaseHandlerContext) => string;
  /**
   * Used to re-validate when the recorded validation SHA is missing or stale.
   * Phases after validate (review-fix, compound) legitimately commit, which
   * moves HEAD, so a stale SHA is the normal case rather than an error — but
   * those commits genuinely are unvalidated, so the answer is to validate them,
   * not to trust the old result.
   */
  revalidate?: {
    runValidation: RunValidation;
    commands: string[];
    tiers?: string[][];
    maxTierConcurrency?: number;
    timeoutSeconds: number;
    logDir: string;
  };
  /**
   * Merge method requested via GitHub auto-merge after PR creation. Best-effort:
   * requesting it does not bypass GitHub's configured branch protection, required
   * checks, or required approvals — those remain the authoritative merge gate.
   * Defaults to 'squash'.
   */
  autoMergeMethod?: MergeMethod;
}

export class CreatePrHandler implements PhaseHandler {
  readonly phase = 'create-pr' as PhaseName;
  constructor(private readonly opts: CreatePrHandlerOpts) {}

  async run(ctx: PhaseHandlerContext): Promise<PhaseResult> {
    const emit = createEventEmitter(ctx, this.phase);
    emit('create_pr.started', 'info', 'starting create-pr');

    const writtenArtifacts: string[] = [];

    // ── Stage -1: Clean-worktree gate — dirty source blocks PR creation / application-owned staging ──
    let rawStatus: string;
    try {
      rawStatus = await ctx.git.status(ctx.cwd);
    } catch (e) {
      const msg = `failed to inspect git status: ${(e as Error).message}`;
      emit('create_pr.failed', 'error', msg);
      return this._fail(
        ctx,
        'git_failed',
        msg,
        false,
        'Check git repository state and permissions.',
        writtenArtifacts,
      );
    }

    let dirtyPaths = uncommittedSourcePaths(rawStatus);
    const isLeanPolicy =
      ctx.executionPolicy === 'standard' ||
      ctx.executionPolicy === 'strict' ||
      ctx.executionPolicy === 'legacy';

    if (isLeanPolicy && dirtyPaths.length > 0) {
      const allowedSet = new Set((ctx.allowProtectedPaths ?? []).map(normalizeTaskPath));
      const protectedPaths = dirtyPaths.filter((p) =>
        isProtectedFilePath(p, ctx.governanceProtectedPaths),
      );
      const unapprovedProtected: string[] = [];
      for (const p of protectedPaths) {
        if (allowedSet.has(normalizeTaskPath(p))) {
          emit(
            'create_pr.protected_file_permitted',
            'info',
            `permitting explicitly allowed protected path ${p}`,
            { path: p },
          );
          continue;
        }
        if (p === '.ai-orchestrator.json') {
          const [headContent, worktreeContent] = await Promise.all([
            ctx.git.fileContent(ctx.cwd, 'HEAD', p).catch(() => undefined),
            ctx.git.worktreeFileContent(ctx.cwd, p),
          ]);
          if (
            headContent !== undefined &&
            worktreeContent !== undefined &&
            isAdditiveOrchestratorConfigChange(headContent, worktreeContent)
          ) {
            emit(
              'create_pr.protected_file_permitted',
              'info',
              `permitting additive-only validation-command change to ${p}`,
            );
            continue;
          }
        }
        unapprovedProtected.push(p);
      }
      if (unapprovedProtected.length > 0) {
        const msg = `PR creation blocked by unpermitted protected files in worktree: ${unapprovedProtected.join(', ')}`;
        emit('create_pr.blocked', 'error', msg, { paths: unapprovedProtected });
        return this._fail(
          ctx,
          'git_failed',
          msg,
          false,
          'Revert unpermitted changes to protected files before creating a PR.',
          writtenArtifacts,
        );
      }

      // Application owns staging and committing dirty source changes
      emit(
        'create_pr.staging',
        'info',
        `staging and committing ${dirtyPaths.length} modified files`,
      );
      try {
        await ctx.git.add(ctx.cwd, dirtyPaths);
        await ctx.git.commit(ctx.cwd, `feat: implement issue #${ctx.issueNumber}`, dirtyPaths);
        dirtyPaths = [];
      } catch (e) {
        const msg = `failed to stage and commit changes: ${(e as Error).message}`;
        emit('create_pr.failed', 'error', msg);
        return this._fail(
          ctx,
          'git_failed',
          msg,
          false,
          'Check git repository permissions and status.',
          writtenArtifacts,
        );
      }
    }

    if (dirtyPaths.length > 0) {
      const msg = `PR creation blocked by uncommitted source changes: ${formatDirtyPaths(dirtyPaths)}`;
      emit('create_pr.blocked', 'error', msg, { paths: dirtyPaths });
      return this._fail(
        ctx,
        'git_failed',
        msg,
        false,
        'Return to implementation and commit or discard the listed source changes.',
        writtenArtifacts,
      );
    }

    // ── Stage 0: Hard gate — validation must pass before creating a PR (#514) ──
    let validationResult: string | undefined;
    try {
      const raw = await ctx.artifacts.read(ctx.runUuid, 'validation.result');
      validationResult = raw.trim().split('\n')[0];
    } catch {
      validationResult = undefined;
    }
    if (validationResult !== 'passed') {
      const msg = `Validation did not pass (status: ${validationResult || 'missing'}). PR creation blocked.`;
      emit('create_pr.blocked', 'error', msg);
      return this._fail(
        ctx,
        'validation_failed',
        msg,
        false,
        'Re-run the issue to fix validation failures before creating a PR.',
        writtenArtifacts,
      );
    }

    let validationHeadSha: string | undefined;
    try {
      const rawHead = await ctx.artifacts.read(ctx.runUuid, 'validation.headsha');
      validationHeadSha = rawHead.trim().split('\n')[0];
    } catch {
      validationHeadSha = undefined;
    }

    let currentHeadSha: string | undefined;
    try {
      currentHeadSha = (await ctx.git.headCommitSha(ctx.cwd)).trim();
    } catch {
      currentHeadSha = undefined;
    }

    if (!validationHeadSha || !currentHeadSha || validationHeadSha !== currentHeadSha) {
      const staleMsg = `Validation SHA (${validationHeadSha || 'missing'}) does not match current HEAD SHA (${currentHeadSha || 'unknown'}).`;

      if (!this.opts.revalidate || !currentHeadSha) {
        const msg = `${staleMsg} PR creation blocked.`;
        emit('create_pr.blocked', 'error', msg);
        return this._fail(
          ctx,
          'validation_failed',
          msg,
          false,
          'Re-run validation on current HEAD before creating a PR.',
          writtenArtifacts,
        );
      }

      emit('create_pr.revalidating', 'info', `${staleMsg} Re-validating current HEAD.`);
      let revalidated = false;
      try {
        const revalCommands = ctx.validation?.commands ?? this.opts.revalidate.commands;
        const revalTiers = ctx.validation ? ctx.validation.tiers : this.opts.revalidate.tiers;
        const revalMaxConcurrency = ctx.validation
          ? ctx.validation.maxTierConcurrency
          : this.opts.revalidate.maxTierConcurrency;
        const revalTimeout = ctx.validation?.timeoutSeconds ?? this.opts.revalidate.timeoutSeconds;
        const result = await this.opts.revalidate.runValidation.execute({
          runId: RunId(ctx.runUuid),
          phaseId: this.phase,
          cwd: ctx.cwd,
          logDir: this.opts.revalidate.logDir,
          commands: revalCommands,
          ...(revalTiers ? { tiers: revalTiers } : {}),
          ...(revalMaxConcurrency !== undefined ? { maxTierConcurrency: revalMaxConcurrency } : {}),
          timeoutSeconds: revalTimeout,
          env: { GITHUB_REPOSITORY: ctx.repoFullName },
        });
        revalidated = result.passed;
      } catch (e) {
        emit('create_pr.revalidation_error', 'error', (e as Error).message);
        revalidated = false;
      }

      if (!revalidated) {
        const msg = `${staleMsg} Re-validation of current HEAD failed. PR creation blocked.`;
        emit('create_pr.blocked', 'error', msg);
        return this._fail(
          ctx,
          'validation_failed',
          msg,
          false,
          'Fix the failing validation on current HEAD, then resume create-pr.',
          writtenArtifacts,
        );
      }

      await recordValidationHeadSha(ctx, this.phase);
      emit('create_pr.revalidated', 'info', 'current HEAD passed re-validation');
    }

    // ── Stage 1: Idempotency — reuse existing PR if pr-url.txt exists ──
    let prUrl: string | undefined;
    try {
      prUrl = (await ctx.artifacts.read(ctx.runUuid, 'pr-url.txt')).trim();
    } catch (e) {
      if (e instanceof ArtifactNotFoundError) {
        prUrl = undefined;
      } else {
        const msg = `failed to read pr-url.txt: ${(e as Error).message}`;
        emit('create_pr.failed', 'error', msg);
        return this._fail(
          ctx,
          'command_failed',
          msg,
          false,
          'Check artifact store health and resume create-pr.',
          writtenArtifacts,
        );
      }
    }

    if (prUrl) {
      const prNumber = _parsePrNumber(prUrl);
      if (prNumber === undefined) {
        const msg = `invalid pr-url.txt artifact content: ${prUrl}`;
        emit('create_pr.failed', 'error', msg);
        return this._fail(
          ctx,
          'github_failed',
          msg,
          false,
          'Fix or remove pr-url.txt artifact and resume.',
          writtenArtifacts,
        );
      }

      let existingPr;
      try {
        existingPr = await ctx.github.getPr(ctx.repoFullName, prNumber);
      } catch (e) {
        const msg = `failed to inspect pull request #${prNumber} referenced by pr-url.txt: ${(e as Error).message}`;
        emit('create_pr.failed', 'error', msg);
        return this._fail(
          ctx,
          'github_failed',
          msg,
          true,
          'Verify GitHub API access or PR existence; resume create-pr.',
          writtenArtifacts,
        );
      }

      if (existingPr.state === 'open') {
        const reuseHeadBranch = this.opts.headBranch(ctx);
        try {
          await ctx.git.push({ cwd: ctx.cwd, branch: reuseHeadBranch });
        } catch (e) {
          const msg = `failed to push branch ${reuseHeadBranch}: ${(e as Error).message}`;
          emit('create_pr.failed', 'error', msg);
          return this._fail(
            ctx,
            'git_failed',
            msg,
            true,
            'Check git remote/auth state; resume create-pr.',
            writtenArtifacts,
          );
        }
        emit('pr.reused', 'info', `reusing existing PR url ${prUrl}`, { url: prUrl });
        try {
          await ctx.github.updateIssueLabels(ctx.repoFullName, ctx.issueNumber, {
            remove: ['ai:in-progress'],
            add: ['ai:pr-ready'],
          });
        } catch (e) {
          const msg = `failed to update issue labels: ${(e as Error).message}`;
          emit('github.label_update_failed', 'error', msg);
          emit('create_pr.failed', 'error', msg);
          return this._fail(
            ctx,
            'github_failed',
            msg,
            true,
            "Restore the issue's expected label state and resume create-pr.",
            writtenArtifacts,
          );
        }
        emit('create_pr.completed', 'info', 'create-pr complete');
        return { outcome: 'passed' };
      }

      emit(
        'pr.stale',
        'info',
        `existing PR #${existingPr.number} at ${prUrl} is ${existingPr.state}; creating replacement PR`,
        { number: existingPr.number, url: prUrl, state: existingPr.state },
      );
    }

    // ── Stage 2: Deterministic PR summary assembly ──
    const summary = await _assemblePrSummary(ctx);

    // Write pr-summary.md
    try {
      await ctx.artifacts.write({
        runId: ctx.runUuid,
        phaseId: 'create-pr',
        relativePath: 'pr-summary.md',
        contents: summary,
      });
      writtenArtifacts.push('pr-summary.md');
    } catch (e) {
      const msg = `failed to write pr-summary.md: ${(e as Error).message}`;
      emit('create_pr.failed', 'error', msg);
      return this._fail(
        ctx,
        'command_failed',
        msg,
        false,
        'Check artifact store and resume.',
        writtenArtifacts,
      );
    }

    // ── Stage 3: Branch hygiene before deterministic GitHub operations ──
    const headBranch = this.opts.headBranch(ctx);
    const baseBranch = ctx.baseBranch ?? 'main';

    const fetchBranch = baseBranch.startsWith('origin/')
      ? baseBranch.slice('origin/'.length)
      : baseBranch;
    const remoteBaseRef = baseBranch.startsWith('origin/') ? baseBranch : `origin/${baseBranch}`;

    try {
      await ctx.git.fetch(ctx.cwd, 'origin', fetchBranch);
    } catch (e) {
      const msg = `failed to fetch base branch ${fetchBranch} from origin: ${(e as Error).message}`;
      emit('create_pr.failed', 'error', msg);
      return this._fail(
        ctx,
        'git_failed',
        msg,
        true,
        'Verify network and git remote state, then resume create-pr.',
        writtenArtifacts,
      );
    }

    let resolvedBaseRef: string | undefined;
    try {
      resolvedBaseRef = await ctx.git.resolveRef(ctx.cwd, remoteBaseRef);
    } catch (e) {
      const msg = `failed to resolve base ref ${remoteBaseRef}: ${(e as Error).message}`;
      emit('create_pr.failed', 'error', msg);
      return this._fail(
        ctx,
        'git_failed',
        msg,
        true,
        'Verify remote tracking refs and git repository state, then resume create-pr.',
        writtenArtifacts,
      );
    }

    if (!resolvedBaseRef) {
      const msg = `failed to resolve base ref ${remoteBaseRef}: ref not found`;
      emit('create_pr.failed', 'error', msg);
      return this._fail(
        ctx,
        'git_failed',
        msg,
        true,
        'Verify remote tracking refs and git repository state, then resume create-pr.',
        writtenArtifacts,
      );
    }

    const baseRef = resolvedBaseRef;

    // Clean up orchestrator artifacts now that the PR body has been assembled.
    // Non-fatal: cleanup failure does not block the run outcome, EXCEPT for
    // protected artifact collisions which fail closed to human review.
    try {
      const gitGuard = ctx.git as Partial<ArtifactGuardPort>;
      if (typeof gitGuard.cleanOrchestratorArtifacts === 'function') {
        await gitGuard.cleanOrchestratorArtifacts(ctx.cwd, baseRef, ctx.startCommitSha);
      }
    } catch (err) {
      if (err instanceof ProtectedArtifactCollisionError) {
        const msg = err.message;
        emit('create_pr.protected_artifact_collision', 'error', msg, {
          paths: err.protectedPaths,
          baselineCommit: err.startCommitSha,
        });
        emit('create_pr.failed', 'error', msg);
        return this._needsHumanReview(
          ctx,
          msg,
          'Review the protected pre-existing repository file collision and restore the affected source file(s).',
          writtenArtifacts,
        );
      }
      // ignore
    }

    let fullyMerged = false;
    try {
      fullyMerged = await ctx.git.isAncestor(ctx.cwd, headBranch, baseRef);
    } catch (e) {
      const msg = `failed to check branch ancestry for ${headBranch} against ${baseBranch}: ${(e as Error).message}`;
      emit('create_pr.failed', 'error', msg);
      return this._fail(
        ctx,
        'git_failed',
        msg,
        true,
        'Verify local refs and git repository state, then resume create-pr.',
        writtenArtifacts,
      );
    }

    if (fullyMerged) {
      const msg = `head branch ${headBranch} is already contained in base branch ${baseBranch} (no new commits)`;
      emit('create_pr.failed', 'error', msg);
      return this._fail(
        ctx,
        'git_failed',
        msg,
        false,
        'Add new commits to the head branch or stop the Run.',
        writtenArtifacts,
      );
    }

    // ── Stage 3b: Branch diff inspection — verify no unpermitted protected files were committed ──

    if (typeof ctx.git.changedFiles === 'function') {
      try {
        const changedInBranch = await ctx.git.changedFiles(ctx.cwd, baseRef);
        const allowedSet = new Set((ctx.allowProtectedPaths ?? []).map(normalizeTaskPath));
        const unapprovedCommittedProtected: string[] = [];
        for (const p of changedInBranch) {
          if (isProtectedFilePath(p, ctx.governanceProtectedPaths)) {
            if (allowedSet.has(normalizeTaskPath(p))) {
              emit(
                'create_pr.protected_file_permitted',
                'info',
                `permitting explicitly allowed protected path committed in branch: ${p}`,
                { path: p },
              );
              continue;
            }
            if (p === '.ai-orchestrator.json') {
              const [baseContent, headContent] = await Promise.all([
                ctx.git.fileContent(ctx.cwd, baseRef, p).catch(() => undefined),
                ctx.git.fileContent(ctx.cwd, 'HEAD', p).catch(() => undefined),
              ]);
              if (
                baseContent !== undefined &&
                headContent !== undefined &&
                isAdditiveOrchestratorConfigChange(baseContent, headContent)
              ) {
                continue;
              }
            }
            unapprovedCommittedProtected.push(p);
          }
        }
        if (unapprovedCommittedProtected.length > 0) {
          const msg = `PR creation blocked by unpermitted protected files committed in branch: ${unapprovedCommittedProtected.join(', ')}`;
          emit('create_pr.blocked', 'error', msg, { paths: unapprovedCommittedProtected });
          return this._fail(
            ctx,
            'git_failed',
            msg,
            false,
            'Revert unpermitted changes to protected files before creating a PR.',
            writtenArtifacts,
          );
        }

        const blockedArtifactCandidates = changedInBranch.filter(
          isBlockedOrchestratorCommitArtifact,
        );
        if (blockedArtifactCandidates.length > 0) {
          let blockedArtifacts = blockedArtifactCandidates;
          if (typeof ctx.git.listFilesAtCommit === 'function') {
            try {
              const resolvedHead = await ctx.git.resolveCommitSha(ctx.cwd, 'HEAD');
              if (resolvedHead) {
                const headFiles = new Set(await ctx.git.listFilesAtCommit(ctx.cwd, resolvedHead));
                blockedArtifacts = blockedArtifactCandidates.filter((p) => headFiles.has(p));
              }
            } catch {
              // If tree inspection fails on a synthetic SHA, retain changedFiles matches
            }
          }
          if (blockedArtifacts.length > 0) {
            const msg = `PR creation blocked: orchestrator artifact files committed in branch: ${blockedArtifacts.join(', ')}`;
            emit('create_pr.blocked', 'error', msg, { paths: blockedArtifacts });
            return this._fail(
              ctx,
              'git_failed',
              msg,
              false,
              'Remove committed .ai-tmp/ or orchestrator validate/* artifact files before creating a PR.',
              writtenArtifacts,
            );
          }
        }
      } catch {
        // Non-fatal if changedFiles probe errors; branch ancestry check above guarantees validity
      }
    }

    // ── Stage 3c: Candidate-validation governance guard — committed tree and worktree inspection ──
    let headSha: string | undefined;
    try {
      headSha = await ctx.git.resolveCommitSha(ctx.cwd, 'HEAD');
    } catch (e) {
      const msg = `failed to resolve HEAD commit SHA: ${(e as Error).message}`;
      emit('create_pr.failed', 'error', msg);
      return this._fail(
        ctx,
        'git_failed',
        msg,
        false,
        'Check git repository state.',
        writtenArtifacts,
      );
    }

    if (!headSha) {
      const msg = 'PR creation blocked: HEAD does not resolve to an immutable commit object';
      emit('create_pr.failed', 'error', msg);
      return this._fail(
        ctx,
        'git_failed',
        msg,
        false,
        'Ensure HEAD points to a valid commit object.',
        writtenArtifacts,
      );
    }

    // Confirm live HEAD equality
    let liveSha: string;
    try {
      liveSha = await ctx.git.headCommitSha(ctx.cwd);
    } catch (e) {
      const msg = `failed to inspect live HEAD commit SHA: ${(e as Error).message}`;
      emit('create_pr.failed', 'error', msg);
      return this._fail(
        ctx,
        'git_failed',
        msg,
        false,
        'Check git repository state.',
        writtenArtifacts,
      );
    }

    if (liveSha !== headSha) {
      const msg = `PR creation blocked: HEAD moved during verification (resolved ${headSha} !== live ${liveSha})`;
      emit('create_pr.failed', 'error', msg);
      return this._fail(
        ctx,
        'git_failed',
        msg,
        false,
        'Ensure no concurrent processes modify git HEAD during PR creation.',
        writtenArtifacts,
      );
    }

    // Exact-tree committed inspection (CommittedInspection)
    const governanceFindings: GovernanceFinding[] = [];
    try {
      const committedFiles = await ctx.git.listFilesAtCommit(ctx.cwd, headSha);
      const candidateCommitted = committedFiles.filter(
        (p) => isRecognizedCandidatePath(p) !== null,
      );

      for (const p of candidateCommitted) {
        const headContent = await ctx.git.fileContent(ctx.cwd, headSha, p);
        const baseContent = await ctx.git.fileContent(ctx.cwd, baseRef, p).catch(() => undefined);
        // If file exists in baseRef with identical content, tolerate as pre-existing operator-authored artifact
        if (baseContent !== undefined && baseContent === headContent) {
          continue;
        }
        const kind = isRecognizedCandidatePath(p)!;
        const findings = classifyCandidateContent(p, headContent, kind);
        governanceFindings.push(...findings);
      }
    } catch (e) {
      const msg = `failed to inspect committed tree for candidate governance artifacts: ${(e as Error).message}`;
      emit('create_pr.failed', 'error', msg);
      return this._fail(
        ctx,
        'git_failed',
        msg,
        false,
        'Check git repository state.',
        writtenArtifacts,
      );
    }

    // Worktree candidates inspection (uncommitted tracked, untracked, or ignored)
    try {
      const worktreeFiles = await ctx.git.listWorktreeFiles(ctx.cwd, { includeIgnored: true });
      const candidateWorktree = worktreeFiles.filter((p) => isRecognizedCandidatePath(p) !== null);

      for (const p of candidateWorktree) {
        const worktreeContent = await ctx.git.worktreeFileContent(ctx.cwd, p);
        if (worktreeContent !== undefined) {
          const headContent = await ctx.git.fileContent(ctx.cwd, headSha, p).catch(() => undefined);
          // Only classify uncommitted candidate files that are untracked, ignored, or modified in the worktree relative to headSha.
          // Do not re-classify tracked worktree files that are identical to headSha.
          if (headContent !== undefined && headContent === worktreeContent) {
            continue;
          }
          const kind = isRecognizedCandidatePath(p)!;
          const findings = classifyCandidateContent(p, worktreeContent, kind);
          governanceFindings.push(...findings);
        }
      }
    } catch (e) {
      const msg = `failed to inspect worktree files for candidate governance artifacts: ${(e as Error).message}`;
      emit('create_pr.failed', 'error', msg);
      return this._fail(
        ctx,
        'git_failed',
        msg,
        false,
        'Check git repository state.',
        writtenArtifacts,
      );
    }

    if (governanceFindings.length > 0) {
      const findingMessages = governanceFindings.map((f) => `${f.code}: ${f.message}`).join('; ');
      const msg = `PR creation blocked by candidate-validation governance violation: ${findingMessages}`;
      emit('create_pr.governance_violation', 'error', msg, { findings: governanceFindings });
      emit('create_pr.needs_human_review', 'error', msg, { findings: governanceFindings });
      return this._needsHumanReview(
        ctx,
        msg,
        'Review candidate-validation artifacts. Candidate reports, sign-offs, and release promotion decisions must be authored exclusively by human operators.',
        writtenArtifacts,
      );
    }

    const title = _firstHeadingOrLine(summary, ctx.issueNumber);

    // Push the branch so gh pr create's --head ref exists on remote.
    try {
      await ctx.git.push({ cwd: ctx.cwd, branch: headBranch });
    } catch (e) {
      const msg = `failed to push branch ${headBranch}: ${(e as Error).message}`;
      emit('create_pr.failed', 'error', msg);
      return this._fail(
        ctx,
        'git_failed',
        msg,
        true,
        'Check git remote/auth state; resume create-pr.',
        writtenArtifacts,
      );
    }

    let createdPrNumber: number | undefined;
    try {
      const pr = await ctx.github.createPullRequest({
        repoFullName: ctx.repoFullName,
        baseBranch,
        headBranch,
        title,
        body: summary,
      });
      prUrl = pr.url;
      createdPrNumber = pr.number;
      emit('pr.created', 'info', `opened PR ${pr.number}`, { number: pr.number, url: pr.url });
    } catch (e) {
      const msg = `failed to create PR: ${(e as Error).message}`;
      emit('create_pr.failed', 'error', msg);
      return this._fail(
        ctx,
        'github_failed',
        msg,
        true,
        'Check gh auth/branch state; resume create-pr.',
        writtenArtifacts,
      );
    }

    // Write pr-url.txt artifact immediately after PR creation so resume is idempotent if labels fail.
    try {
      await ctx.artifacts.write({
        runId: ctx.runUuid,
        phaseId: 'create-pr',
        relativePath: 'pr-url.txt',
        contents: prUrl + '\n',
      });
      writtenArtifacts.push('pr-url.txt');
    } catch (e) {
      const msg = `failed to write pr-url.txt: ${(e as Error).message}`;
      emit('create_pr.failed', 'error', msg);
      return this._fail(
        ctx,
        'command_failed',
        msg,
        false,
        `PR created at ${prUrl} but pr-url.txt write failed. Verify PR and record URL manually, then resume.`,
        writtenArtifacts,
      );
    }

    // Request GitHub auto-merge (best-effort, non-fatal). GitHub's configured
    // branch protection, required checks, and required approvals remain the
    // authoritative merge gate — this only asks GitHub to merge once those
    // pass; it never bypasses them. If the repository has auto-merge disabled,
    // this simply doesn't get requested and wait-merge falls back to polling
    // for a manual merge, same as before this existed.
    try {
      if (createdPrNumber !== undefined) {
        const autoMergeResult = await ctx.github.requestAutoMerge(
          ctx.repoFullName,
          createdPrNumber,
          this.opts.autoMergeMethod ?? 'squash',
        );
        if (autoMergeResult.requested) {
          emit('pr.auto_merge_requested', 'info', 'requested GitHub auto-merge', {
            prUrl,
          });
        } else {
          emit(
            'pr.auto_merge_not_requested',
            'warn',
            `GitHub auto-merge unavailable: ${autoMergeResult.reason ?? 'unknown reason'}`,
            { prUrl },
          );
        }
      }
    } catch (e) {
      emit(
        'pr.auto_merge_not_requested',
        'warn',
        `failed to request auto-merge: ${(e as Error).message}`,
        { prUrl },
      );
    }

    // Update issue labels (fatal on failure; resume safe because pr-url.txt is already written)
    try {
      await ctx.github.updateIssueLabels(ctx.repoFullName, ctx.issueNumber, {
        remove: ['ai:in-progress'],
        add: ['ai:pr-ready'],
      });
    } catch (e) {
      const msg = `failed to update issue labels: ${(e as Error).message}`;
      emit('github.label_update_failed', 'error', msg);
      emit('create_pr.failed', 'error', msg);
      return this._fail(
        ctx,
        'github_failed',
        msg,
        true,
        "Restore the issue's expected label state and resume create-pr.",
        writtenArtifacts,
      );
    }

    emit('create_pr.completed', 'info', 'create-pr complete');
    return { outcome: 'passed' };
  }

  private _fail(
    ctx: PhaseHandlerContext,
    kind: Failure['kind'],
    message: string,
    canRetry: boolean,
    suggestedAction: string,
    artifacts: string[] = [],
  ): PhaseResult {
    return {
      outcome: 'failed',
      failure: {
        runUuid: ctx.runUuid,
        phase: this.phase,
        kind,
        message,
        canRetry,
        suggestedAction,
        artifacts,
        detectedAt: ctx.now(),
      },
    };
  }

  private _needsHumanReview(
    ctx: PhaseHandlerContext,
    message: string,
    suggestedAction: string,
    artifacts: string[] = [],
  ): PhaseResult {
    return {
      outcome: 'needs_human_review',
      failure: {
        runUuid: ctx.runUuid,
        phase: this.phase,
        kind: 'needs_human_review',
        message,
        canRetry: false,
        suggestedAction,
        artifacts,
        detectedAt: ctx.now(),
      },
    };
  }
}

// ── Module-level helpers ──────────────────────────────────────────────────────

async function _assemblePrSummary(ctx: PhaseHandlerContext): Promise<string> {
  // Issue title: try GitHub API, fall back to generic string
  let issueTitle = `Resolve issue #${ctx.issueNumber}`;
  try {
    const issue = await ctx.github.getIssue(ctx.repoFullName, ctx.issueNumber);
    issueTitle = issue.title;
  } catch {
    // non-fatal — fallback title is acceptable
  }

  // Implementation summary paragraph
  let prSummary = '';
  try {
    const implLog = await ctx.artifacts.read(ctx.runUuid, 'implementation-log.md');
    prSummary = _extractSummaryParagraph(implLog);
  } catch {
    // optional artifact
  }

  // Task list: prefer task-manifest.json, fall back to plan.md headers
  let prTasks = '';
  try {
    const manifestJson = await ctx.artifacts.read(ctx.runUuid, 'task-manifest.json');
    prTasks = _extractTasksFromManifest(manifestJson);
  } catch {
    // try plan.md fallback
  }
  if (!prTasks) {
    try {
      const planText = await ctx.artifacts.read(ctx.runUuid, 'plan.md');
      prTasks = _extractTasksFromPlan(planText);
    } catch {
      // optional
    }
  }

  // Git diff stat
  let prChanges = '';
  if (ctx.startCommitSha) {
    try {
      prChanges = await ctx.git.diffStat(ctx.cwd, ctx.startCommitSha, 'HEAD');
    } catch {
      // non-fatal
    }
  }

  // Validation result
  let prValidation = 'Unknown';
  try {
    const result = await ctx.artifacts.read(ctx.runUuid, 'validation.result');
    prValidation = result.trim().split('\n')[0] ?? 'Unknown';
  } catch {
    // optional
  }

  let prValidationSteps = '';
  try {
    const validateLog = await ctx.artifacts.read(ctx.runUuid, 'validate.log');
    prValidationSteps = _parseValidationSteps(validateLog);
  } catch {
    // optional
  }

  // Review findings
  let prReview = 'No code review performed';
  try {
    const reviewText = await ctx.artifacts.read(ctx.runUuid, 'code-review.md');
    prReview = _parseReviewFindings(reviewText);
  } catch {
    try {
      const reviewText = await ctx.artifacts.read(ctx.runUuid, 'review.md');
      prReview = _parseReviewFindings(reviewText);
    } catch {
      // neither artifact present
    }
  }

  // Arbiter rationale and deviation records
  let allArtifacts: Artifact[] = [];
  try {
    allArtifacts = await ctx.artifacts.list(ctx.runUuid);
  } catch {
    // non-fatal — autonomous actions section is optional
  }
  const arbiterFiles = allArtifacts
    .filter((a) => /^arbiter-rationale-.+\.md$/.test(a.relativePath))
    .sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  const deviationFiles = allArtifacts
    .filter((a) => /^deviation-record-.+\.md$/.test(a.relativePath))
    .sort((a, b) => a.relativePath.localeCompare(b.relativePath));

  let prAutonomousActions = '';
  for (const arb of arbiterFiles) {
    try {
      const taskRef = arb.relativePath.replace(/^arbiter-rationale-/, '').replace(/\.md$/, '');
      const contents = await ctx.artifacts.read(ctx.runUuid, arb.relativePath);
      prAutonomousActions += `### Arbiter Rationale (Task ${taskRef})\n${contents}\n`;
    } catch {
      // skip unreadable
    }
  }
  for (const dev of deviationFiles) {
    try {
      const taskRef = dev.relativePath.replace(/^deviation-record-/, '').replace(/\.md$/, '');
      const contents = await ctx.artifacts.read(ctx.runUuid, dev.relativePath);
      prAutonomousActions += `### Deviation Record (Task ${taskRef})\n${contents}\n`;
    } catch {
      // skip unreadable
    }
  }
  if (prAutonomousActions) {
    prAutonomousActions = `## Autonomous Actions\n${prAutonomousActions}`;
  }

  // Assemble — match legacy heredoc exactly (lines 4719–4741 of ai-run-issue-v2)
  const parts: string[] = [`# ${issueTitle}`, '', `Closes #${ctx.issueNumber}`, ''];
  if (prSummary) parts.push(prSummary, '');
  parts.push('## Tasks', prTasks || '- None', '');
  parts.push('## Changes', prChanges || '- None', '');
  parts.push(`## Validation: ${prValidation}`);
  if (prValidationSteps) parts.push(prValidationSteps);
  parts.push('');
  parts.push('## Review Findings', prReview, '');
  if (prAutonomousActions) parts.push(prAutonomousActions, '');
  parts.push('## Artifacts', `Run logs and artifacts: \`ai/issues/${ctx.issueNumber}/\``);

  let body = parts.join('\n');
  if (Buffer.byteLength(body, 'utf-8') > MAX_PR_BODY_BYTES) {
    body = _truncateBody(body);
  }
  return body;
}

/** Extract the first non-empty paragraph starting from line 2 of the impl log.
 *  Equivalent to: awk 'NR==2,/^$/ {if (/^$/) exit; print}' */
function _extractSummaryParagraph(implLog: string): string {
  const lines = implLog.split('\n');
  const result: string[] = [];
  let started = false;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (!started && line.trim() === '') continue;
    if (!started) started = true;
    if (line.trim() === '') break;
    result.push(line);
  }
  return result.join('\n');
}

/** Parse task titles from task-manifest.json and return as markdown bullet list. */
function _extractTasksFromManifest(manifestJson: string): string {
  try {
    const manifest = JSON.parse(manifestJson) as { tasks?: Array<{ title?: string }> };
    const tasks = manifest.tasks ?? [];
    return tasks
      .map((t) => t.title?.trim())
      .filter((t): t is string => Boolean(t))
      .map((t) => `- ${t}`)
      .join('\n');
  } catch {
    return '';
  }
}

/** Fallback: extract ### Task N: headers from plan.md as bullet list.
 *  Equivalent to: awk '/^#{2,3} Task [0-9]+:/ {sub(/^#{2,3} /, "- "); print}' */
function _extractTasksFromPlan(planText: string): string {
  return planText
    .split('\n')
    .filter((l) => /^#{2,3} Task \d+:/.test(l))
    .map((l) => l.replace(/^#{2,3} /, '- '))
    .join('\n');
}

/** Parse validate.log sentinel markers into per-step pass/fail lines.
 *  Sentinels: "=== <step> ===" opens a step; "[<step> failed]" or
 *  "[install completed with warnings]" closes it as failed; EOF closes as passed. */
function _parseValidationSteps(validateLog: string): string {
  const lines = validateLog.split('\n');
  let phaseName = '';
  const results: string[] = [];
  const failPattern = /^\[(build|lint|typecheck|test|install) failed\]$/;

  for (const line of lines) {
    const stepMatch = line.match(/^=== (.+) ===$/);
    if (stepMatch) {
      if (phaseName) results.push(`- ${phaseName}: passed`);
      phaseName = stepMatch[1]!;
    } else if (phaseName && line === '[install completed with warnings]') {
      results.push(`- ${phaseName}: warning`);
      phaseName = '';
    } else if (phaseName && failPattern.test(line) && line.startsWith(`[${phaseName}`)) {
      results.push(`- ${phaseName}: failed`);
      phaseName = '';
    }
  }
  if (phaseName) results.push(`- ${phaseName}: passed`);

  return results.join('\n');
}

/** Count Critical/High and Medium/Low severity findings in a review file. */
function _parseReviewFindings(reviewText: string): string {
  const critHigh = (reviewText.match(/- severity:\s*(critical|high)\b/gim) ?? []).length;
  const mediLow = (reviewText.match(/- severity:\s*(medium|low)\b/gim) ?? []).length;
  return `- Critical/High: ${critHigh}\n- Medium/Low: ${mediLow}`;
}

// GitHub PR body limit is 256 KB; stay well under to leave room for GitHub's response envelope.
const MAX_PR_BODY_BYTES = 240_000;

export function _truncateBody(body: string, maxBytesOverride?: number): string {
  const footer =
    '\n\n---\n> PR body truncated to fit within GitHub size limits. Some artifact content omitted.';

  const maxBytes = (maxBytesOverride ?? MAX_PR_BODY_BYTES) - Buffer.byteLength(footer, 'utf-8');

  // Try stripping autonomous actions section first (most variable)
  let candidate = _removeSection(body, '## Autonomous Actions');
  if (Buffer.byteLength(candidate, 'utf-8') <= maxBytes) {
    return candidate + footer;
  }

  // Then try stripping the review findings section
  candidate = _removeSection(candidate, '## Review Findings');
  if (Buffer.byteLength(candidate, 'utf-8') <= maxBytes) {
    return candidate + footer;
  }

  // Then try stripping validation steps
  candidate = _removeValidationSteps(candidate);
  if (Buffer.byteLength(candidate, 'utf-8') <= maxBytes) {
    return candidate + footer;
  }

  // Last resort: character-level truncation at a line boundary
  let result = candidate;
  while (Buffer.byteLength(result, 'utf-8') > maxBytes) {
    result = result.slice(0, Math.floor(result.length * 0.9));
    const nl = result.lastIndexOf('\n');
    if (nl > 0) result = result.slice(0, nl);
  }
  return result + footer;
}

/** Remove a section header and all content until the next section header or EOF. */
export function _removeSection(body: string, header: string): string {
  let idx = -1;
  if (body.startsWith(`${header}\n`) || body === header) {
    idx = 0;
  } else {
    const found = body.indexOf(`\n${header}\n`);
    if (found !== -1) {
      idx = found + 1;
    } else {
      const eofFound = body.indexOf(`\n${header}`);
      if (eofFound !== -1 && eofFound + 1 + header.length === body.length) {
        idx = eofFound + 1;
      }
    }
  }

  if (idx === -1) return body;

  const before = body.slice(0, idx).trimEnd();
  const headerLineEnd = body.indexOf('\n', idx);

  if (headerLineEnd === -1) {
    return before;
  }

  const remaining = body.slice(headerLineEnd);
  const nextHeaderOffset = remaining.search(/\n## /);
  if (nextHeaderOffset === -1) {
    return before;
  }

  const nextSection = remaining.slice(nextHeaderOffset + 1);
  return before ? `${before}\n\n${nextSection}` : nextSection;
}

/** Remove all ## Validation: steps content between the header status line and the next ## header or EOF. */
export function _removeValidationSteps(body: string): string {
  let idx = -1;
  if (body.startsWith('## Validation:')) {
    idx = 0;
  } else {
    const found = body.indexOf('\n## Validation:');
    if (found !== -1) {
      idx = found + 1;
    }
  }

  if (idx === -1) return body;

  const headerLineEnd = body.indexOf('\n', idx);
  if (headerLineEnd === -1) {
    return body;
  }

  const headerLine = body.slice(0, headerLineEnd);
  const remaining = body.slice(headerLineEnd);

  const nextHeaderOffset = remaining.search(/\n## /);
  if (nextHeaderOffset === -1) {
    return headerLine.trimEnd();
  }

  const nextSection = remaining.slice(nextHeaderOffset + 1);
  return `${headerLine.trimEnd()}\n\n${nextSection}`;
}

function _firstHeadingOrLine(summary: string, issueNumber: number): string {
  const heading = summary.split('\n').find((l) => l.startsWith('#'));
  if (heading) return heading.replace(/^#+\s*/, '').trim();
  const firstLine = summary.split('\n').find((l) => l.trim().length > 0);
  return firstLine?.trim() ?? `Resolve issue #${issueNumber}`;
}

function _parsePrNumber(prUrl: string): number | undefined {
  try {
    const parsed = new URL(prUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
    const match = parsed.pathname.match(/\/pull\/([1-9]\d*)\/?$/);
    return match ? Number(match[1]) : undefined;
  } catch {
    return undefined;
  }
}
