import { describe, it, expect, vi } from 'vitest';
import { ValidateHandler, type ValidateWorkspaceDiscoveryResult } from '../validate.js';
import { RunValidation } from '../../../run-validation.js';
import { FakeValidationPort } from '../../../test-doubles/fake-validation-port.js';
import { FakeValidationRunRepository } from '../../../test-doubles/fake-validation-run-repository.js';
import { FakeArtifactStore } from '../../../test-doubles/fake-artifact-store.js';
import { FakeGitPort } from '../../../test-doubles/fake-git-port.js';
import type { PhaseHandlerContext } from '../../handler.js';
import type { OrchestratorEvent } from '@ai-sdlc/shared';
import type { ValidationCommandResult } from '../../../ports/validation-port.js';

function allPassResults(): ValidationCommandResult[] {
  return [
    {
      command: 'pnpm build',
      exitCode: 0,
      durationMs: 1500,
      stdout: 'Build succeeded',
      stderr: '',
      stdoutPath: 'validate/0-build.stdout.log',
      stderrPath: 'validate/0-build.stderr.log',
      outcome: 'passed',
    },
  ];
}

function deps(passing: 'passed' | 'failed') {
  const validation = new FakeValidationPort();
  if (passing === 'passed') {
    validation.result = allPassResults();
  } else {
    validation.result = [
      {
        command: 'pnpm build',
        exitCode: 1,
        durationMs: 1500,
        stdout: '',
        stderr: 'Build failed',
        stdoutPath: 'validate/0-build.stdout.log',
        stderrPath: 'validate/0-build.stderr.log',
        outcome: 'failed',
      },
    ];
  }
  const runValidation = new RunValidation({
    validation,
    validationRunRepository: new FakeValidationRunRepository(),
    idFactory: () => 'vr1',
    now: () => new Date('2026-06-16T00:00:00Z'),
  });
  return { runValidation, validation };
}

function makeCtx() {
  const events: OrchestratorEvent[] = [];
  const artifacts = new FakeArtifactStore();
  const git = new FakeGitPort();
  const ctx = {
    runId: 'human-readable-run',
    runUuid: '550e8400-e29b-41d4-a716-446655440000',
    repoFullName: 'acme/widgets',
    issueNumber: 7,
    cwd: '/tmp/wt',
    artifacts,
    github: {} as PhaseHandlerContext['github'],
    git,
    agent: {} as PhaseHandlerContext['agent'],
    events: {
      publish: (_u: string, e: OrchestratorEvent) => {
        events.push(e);
      },
      subscribe: () => () => {},
    },
    now: () => new Date('2026-06-16T00:00:00Z'),
  } satisfies PhaseHandlerContext;
  return { ctx, events, artifacts };
}

describe('ValidateHandler', () => {
  it('returns passed when all validation commands pass', async () => {
    const { runValidation } = deps('passed');
    const { ctx } = makeCtx();
    const result = await new ValidateHandler({
      runValidation,
      commands: ['pnpm build'],
      timeoutSeconds: 300,
      logDir: '/tmp/wt/.ai-runs/r1/validate',
    }).run(ctx);
    expect(result.outcome).toBe('passed');
  });

  describe('uncommitted source changes message enrichment', () => {
    it('names the step when validation is blocked by files reported by a step in .ai-tmp/scratch-files.json', async () => {
      const { runValidation } = deps('passed');
      const { ctx, artifacts } = makeCtx();

      await artifacts.write({
        runId: ctx.runUuid,
        phaseId: 'implement',
        relativePath: '.ai-tmp/scratch-files.json',
        contents: JSON.stringify({
          steps: [
            {
              stepIndex: 3,
              totalSteps: 3,
              stepTitle: 'AST exploration',
              files: ['test-ast.cjs', 'test-ast.js'],
            },
          ],
        }),
      });

      ctx.git.statusByCwd.set('/tmp/wt', '?? test-ast.cjs\n?? test-ast.js');

      const result = await new ValidateHandler({
        runValidation,
        commands: ['pnpm build'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: false,
      }).run(ctx);

      expect(result.outcome).toBe('failed');
      if (result.outcome === 'failed') {
        expect(result.failure.message).toBe(
          "Validation blocked by uncommitted source changes (reported by step 3): 'test-ast.cjs', 'test-ast.js'",
        );
      }
    });

    it('falls back to scratch-files.json when .ai-tmp/scratch-files.json is missing', async () => {
      const { runValidation } = deps('passed');
      const { ctx, artifacts } = makeCtx();

      await artifacts.write({
        runId: ctx.runUuid,
        phaseId: 'implement',
        relativePath: 'scratch-files.json',
        contents: JSON.stringify({
          steps: [
            {
              stepIndex: 2,
              totalSteps: 2,
              stepTitle: 'legacy fallback step',
              files: ['probe.ts'],
            },
          ],
        }),
      });

      ctx.git.statusByCwd.set('/tmp/wt', '?? probe.ts');

      const result = await new ValidateHandler({
        runValidation,
        commands: ['pnpm build'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: false,
      }).run(ctx);

      expect(result.outcome).toBe('failed');
      if (result.outcome === 'failed') {
        expect(result.failure.message).toBe(
          "Validation blocked by uncommitted source changes (reported by step 2): 'probe.ts'",
        );
      }
    });

    it('attributes subdirectory scratch files to the step that reported them', async () => {
      const { runValidation } = deps('passed');
      const { ctx, artifacts } = makeCtx();

      await artifacts.write({
        runId: ctx.runUuid,
        phaseId: 'implement',
        relativePath: '.ai-tmp/scratch-files.json',
        contents: JSON.stringify({
          steps: [
            {
              stepIndex: 1,
              totalSteps: 2,
              stepTitle: 'contracts task',
              files: ['packages/contracts/scratch.ts'],
            },
          ],
        }),
      });

      ctx.git.statusByCwd.set('/tmp/wt', '?? packages/contracts/scratch.ts');

      const result = await new ValidateHandler({
        runValidation,
        commands: ['pnpm build'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: false,
      }).run(ctx);

      expect(result.outcome).toBe('failed');
      if (result.outcome === 'failed') {
        expect(result.failure.message).toBe(
          "Validation blocked by uncommitted source changes (reported by step 1): 'packages/contracts/scratch.ts'",
        );
      }
    });

    it('formats per-file step attributions when dirty files come from multiple or partial steps', async () => {
      const { runValidation } = deps('passed');
      const { ctx, artifacts } = makeCtx();

      await artifacts.write({
        runId: ctx.runUuid,
        phaseId: 'implement',
        relativePath: 'scratch-files.json',
        contents: JSON.stringify({
          steps: [
            {
              stepIndex: 1,
              totalSteps: 3,
              stepTitle: 'step 1 title',
              files: ['probe.js'],
            },
            {
              stepIndex: 3,
              totalSteps: 3,
              stepTitle: 'step 3 title',
              files: ['test-ast.js'],
            },
          ],
        }),
      });

      ctx.git.statusByCwd.set('/tmp/wt', '?? probe.js\n?? test-ast.js\n?? unknown.ts');

      const result = await new ValidateHandler({
        runValidation,
        commands: ['pnpm build'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: false,
      }).run(ctx);

      expect(result.outcome).toBe('failed');
      if (result.outcome === 'failed') {
        expect(result.failure.message).toBe(
          "Validation blocked by uncommitted source changes: 'probe.js' (reported by step 1), 'test-ast.js' (reported by step 3), 'unknown.ts'",
        );
      }
    });
  });

  describe('failure paths', () => {
    it('returns deferred when a command fails and fix-validate is enabled', async () => {
      const { runValidation } = deps('failed');
      const { ctx } = makeCtx();
      const result = await new ValidateHandler({
        runValidation,
        commands: ['pnpm build'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: true,
      }).run(ctx);

      expect(result.outcome).toBe('deferred');
    });

    it('returns failed with full failure object when a command fails and fix-validate is disabled', async () => {
      const { runValidation } = deps('failed');
      const { ctx } = makeCtx();
      const result = await new ValidateHandler({
        runValidation,
        commands: ['pnpm build'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: false,
      }).run(ctx);

      expect(result.outcome).toBe('failed');
      if (result.outcome === 'failed') {
        expect(result.failure.kind).toBe('validation_failed');
        expect(result.failure.phase).toBe('validate');
        expect(result.failure.canRetry).toBe(true);
        expect(result.failure.artifacts).toContain('validate/0-build.stdout.log');
        expect(result.failure.artifacts).toContain('validate/0-build.stderr.log');
        expect(result.failure.artifacts).toContain('validate/validation-result.json');
      }
    });

    it('failure message lists only failing commands on mixed pass/fail', async () => {
      const validation = new FakeValidationPort();
      validation.result = [
        {
          command: 'pnpm build',
          exitCode: 0,
          durationMs: 1500,
          stdout: 'Build succeeded',
          stderr: '',
          stdoutPath: 'validate/0-build.stdout.log',
          stderrPath: 'validate/0-build.stderr.log',
          outcome: 'passed',
        },
        {
          command: 'pnpm lint',
          exitCode: 1,
          durationMs: 500,
          stdout: '',
          stderr: 'Lint errors found',
          stdoutPath: 'validate/1-lint.stdout.log',
          stderrPath: 'validate/1-lint.stderr.log',
          outcome: 'failed',
        },
        {
          command: 'pnpm typecheck',
          exitCode: 0,
          durationMs: 800,
          stdout: 'No type errors',
          stderr: '',
          stdoutPath: 'validate/2-typecheck.stdout.log',
          stderrPath: 'validate/2-typecheck.stderr.log',
          outcome: 'passed',
        },
      ];
      const runValidation = new RunValidation({
        validation,
        validationRunRepository: new FakeValidationRunRepository(),
        idFactory: () => 'vr2',
        now: () => new Date('2026-06-16T00:00:00Z'),
      });
      const { ctx } = makeCtx();
      const result = await new ValidateHandler({
        runValidation,
        commands: ['pnpm build', 'pnpm lint', 'pnpm typecheck'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: true,
      }).run(ctx);

      expect(result.outcome).toBe('deferred');
    });
  });

  describe('event emission', () => {
    it('emits phase.started, phase.completed on pass', async () => {
      const { runValidation } = deps('passed');
      const { ctx, events } = makeCtx();
      await new ValidateHandler({
        runValidation,
        commands: ['pnpm build'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: false,
      }).run(ctx);

      const started = events.filter((e) => e.type === 'validate.started');
      expect(started).toHaveLength(1);
      expect(started[0].level).toBe('info');
      expect(started[0].phase).toBe('validate');

      const completed = events.filter((e) => e.type === 'validate.completed');
      expect(completed).toHaveLength(1);
      expect(completed[0].level).toBe('info');
      expect(completed[0].phase).toBe('validate');
      expect(completed[0].metadata).toEqual({ commands: 1 });
    });

    it('emits phase.started, phase.failed on failure', async () => {
      const { runValidation } = deps('failed');
      const { ctx, events } = makeCtx();
      await new ValidateHandler({
        runValidation,
        commands: ['pnpm build'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: false,
      }).run(ctx);

      const started = events.filter((e) => e.type === 'validate.started');
      expect(started).toHaveLength(1);
      expect(started[0].phase).toBe('validate');

      const failed = events.filter((e) => e.type === 'validate.failed');
      expect(failed).toHaveLength(1);
      expect(failed[0].level).toBe('error');
      expect(failed[0].phase).toBe('validate');
      expect(failed[0].message).toContain('validation command(s) failed');
    });

    it('does not emit phase.completed on failure', async () => {
      const { runValidation } = deps('failed');
      const { ctx, events } = makeCtx();
      await new ValidateHandler({
        runValidation,
        commands: ['pnpm build'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: false,
      }).run(ctx);

      const completed = events.filter((e) => e.type === 'validate.completed');
      expect(completed).toHaveLength(0);
    });
  });

  describe('artifact emission', () => {
    it('writes failure.json on validation failure', async () => {
      const { runValidation } = deps('failed');
      const { ctx, artifacts } = makeCtx();
      const result = await new ValidateHandler({
        runValidation,
        commands: ['pnpm build'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: true,
      }).run(ctx);

      expect(result.outcome).toBe('deferred');
      const content = await artifacts.read(
        '550e8400-e29b-41d4-a716-446655440000',
        'validate/failure.json',
      );
      const parsed = JSON.parse(content);
      expect(parsed.phase).toBe('validate');
      expect(parsed.message).toContain('validation command(s) failed');
      expect(parsed.kind).toBe('validation_failed');
      expect(parsed.canRetry).toBe(true);
      expect(parsed.runUuid).toBe('550e8400-e29b-41d4-a716-446655440000');
      expect(parsed.artifacts).toEqual([
        'validate/0-build.stdout.log',
        'validate/0-build.stderr.log',
        'validate/validation-result.json',
      ]);
    });

    it('does not write failure.json on validation pass and writes validation evidence', async () => {
      const { runValidation } = deps('passed');
      const { ctx, artifacts } = makeCtx();
      ctx.git.headByCwd.set('/tmp/wt', 'head-sha-123');
      await new ValidateHandler({
        runValidation,
        commands: ['pnpm build'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: false,
      }).run(ctx);

      const list = await artifacts.list('550e8400-e29b-41d4-a716-446655440000');
      expect(list).toHaveLength(4);
      const paths = list.map((a) => a.relativePath).sort();
      expect(paths).toEqual([
        'validate/critical-files.json',
        'validation.fingerprint',
        'validation.headsha',
        'validation.result',
      ]);
      const contents = await artifacts.read(
        '550e8400-e29b-41d4-a716-446655440000',
        'validation.result',
      );
      expect(contents).toBe('passed\n');
      const headsha = await artifacts.read(
        '550e8400-e29b-41d4-a716-446655440000',
        'validation.headsha',
      );
      expect(headsha.trim()).toBe('head-sha-123');
      const fingerprint = await artifacts.read(
        '550e8400-e29b-41d4-a716-446655440000',
        'validation.fingerprint',
      );
      expect(fingerprint.trim().length).toBe(64);
      const criticalFiles = await artifacts.read(
        '550e8400-e29b-41d4-a716-446655440000',
        'validate/critical-files.json',
      );
      expect(JSON.parse(criticalFiles)).toEqual([]);
    });

    it('clears existing validate/critical-files.json snapshot when validation passes', async () => {
      const { runValidation } = deps('passed');
      const { ctx, artifacts } = makeCtx();

      await artifacts.write({
        runId: ctx.runUuid,
        phaseId: 'fix-validate',
        relativePath: 'validate/critical-files.json',
        contents: JSON.stringify([
          {
            path: '.ai-orchestrator.json',
            beforeHash: 'abc',
            afterHash: 'def',
            diagnostic: '1 validation command(s) failed',
          },
        ]),
      });

      const result = await new ValidateHandler({
        runValidation,
        commands: ['pnpm build'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: false,
      }).run(ctx);

      expect(result.outcome).toBe('passed');
      const clearedRaw = await artifacts.read(ctx.runUuid, 'validate/critical-files.json');
      expect(JSON.parse(clearedRaw)).toEqual([]);
    });

    it('retains existing validate/critical-files.json snapshot when validation fails', async () => {
      const { runValidation } = deps('failed');
      const { ctx, artifacts } = makeCtx();

      const initialSnapshot = [
        {
          path: '.ai-orchestrator.json',
          beforeHash: 'abc',
          afterHash: 'def',
          diagnostic: '1 validation command(s) failed',
        },
      ];

      await artifacts.write({
        runId: ctx.runUuid,
        phaseId: 'fix-validate',
        relativePath: 'validate/critical-files.json',
        contents: JSON.stringify(initialSnapshot),
      });

      const result = await new ValidateHandler({
        runValidation,
        commands: ['pnpm build'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: false,
      }).run(ctx);

      expect(result.outcome).toBe('failed');
      const retainedRaw = await artifacts.read(ctx.runUuid, 'validate/critical-files.json');
      expect(JSON.parse(retainedRaw)).toEqual(initialSnapshot);
    });

    it('emits validate.artifact_write_failed and continues returning passed if clearing critical-files artifact fails', async () => {
      const { runValidation } = deps('passed');
      const { ctx, artifacts, events } = makeCtx();

      const origWrite = artifacts.write.bind(artifacts);
      artifacts.write = vi.fn(async (input) => {
        if (input.relativePath === 'validate/critical-files.json') {
          throw new Error('disk full');
        }
        return origWrite(input);
      });

      const result = await new ValidateHandler({
        runValidation,
        commands: ['pnpm build'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: false,
      }).run(ctx);

      expect(result.outcome).toBe('passed');
      const warnEvents = events.filter(
        (e) =>
          e.type === 'validate.artifact_write_failed' &&
          e.message?.includes('validate/critical-files.json'),
      );
      expect(warnEvents.length).toBeGreaterThan(0);
    });

    it('overwrites validation.headsha on subsequent successful validations', async () => {
      const { runValidation } = deps('passed');
      const { ctx, artifacts } = makeCtx();
      ctx.git.headByCwd.set('/tmp/wt', 'head-sha-123');
      const handler = new ValidateHandler({
        runValidation,
        commands: ['pnpm build'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: false,
      });

      await handler.run(ctx);

      ctx.git.headByCwd.set('/tmp/wt', 'head-sha-456');
      await handler.run(ctx);

      const headsha = await artifacts.read(
        '550e8400-e29b-41d4-a716-446655440000',
        'validation.headsha',
      );
      expect(headsha.trim()).toBe('head-sha-456');
    });

    it('emits validate.artifact_write_failed when artifact write throws', async () => {
      const { runValidation } = deps('failed');
      const { ctx, events, artifacts } = makeCtx();
      artifacts.shouldThrowOnWrite = true;
      await new ValidateHandler({
        runValidation,
        commands: ['pnpm build'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: false,
      }).run(ctx);

      const artifactFailed = events.filter((e) => e.type === 'validate.artifact_write_failed');
      expect(artifactFailed.length).toBeGreaterThanOrEqual(1);
      expect(artifactFailed[0]?.level).toBe('warn');
    });
  });

  describe('scope narrowing (fix-review loop cost reduction)', () => {
    function singlePackageDiscovery(): (cwd: string) => Promise<ValidateWorkspaceDiscoveryResult> {
      return async () => ({
        success: true,
        descriptors: [{ name: '@ai-sdlc/application', directory: 'packages/application' }],
      });
    }

    it('runs the full configured commands when discoverWorkspacePackages is not provided, even with a start commit', async () => {
      const { runValidation, validation } = deps('passed');
      const { ctx } = makeCtx();
      ctx.git.headByCwd.set('/tmp/wt', 'head-sha');
      const result = await new ValidateHandler({
        runValidation,
        commands: ['pnpm build', 'pnpm lint'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: false,
      }).run({ ...ctx, startCommitSha: 'base-sha' });

      expect(result.outcome).toBe('passed');
      expect(validation.lastInput!.commands).toEqual(['pnpm build', 'pnpm lint']);
    });

    it('runs the full configured commands when no start commit is recorded, even with discovery provided', async () => {
      const { runValidation, validation } = deps('passed');
      const { ctx, artifacts } = makeCtx();
      await artifacts.write({
        runId: ctx.runUuid,
        phaseId: 'fix-review',
        relativePath: 'review-convergence.json',
        contents: JSON.stringify({ iteration: 3, subStep: 'validate', verdict: 'REQUEST_CHANGES' }),
      });

      await new ValidateHandler({
        runValidation,
        commands: ['pnpm build', 'pnpm lint'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: false,
        discoverWorkspacePackages: singlePackageDiscovery(),
      }).run(ctx); // no startCommitSha

      expect(validation.lastInput!.commands).toEqual(['pnpm build', 'pnpm lint']);
    });

    it('runs full validation on the first review-fix iteration (no review-convergence.json yet)', async () => {
      const { runValidation, validation } = deps('passed');
      const { ctx, events } = makeCtx();
      ctx.git.headByCwd.set('/tmp/wt', 'head-sha');
      ctx.git.changedFilesResults.set('base-sha|head-sha', ['packages/application/src/foo.ts']);

      await new ValidateHandler({
        runValidation,
        commands: ['pnpm build', 'pnpm lint'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: false,
        discoverWorkspacePackages: singlePackageDiscovery(),
      }).run({ ...ctx, startCommitSha: 'base-sha' });

      expect(validation.lastInput!.commands).toEqual(['pnpm build', 'pnpm lint']);
      const planned = events.filter((e) => e.type === 'validate.scope_planned');
      expect(planned).toHaveLength(1);
      expect(planned[0].metadata).toMatchObject({ mode: 'full', reason: 'first_iteration' });
    });

    it('narrows to the touched package and its dependents from the second review-fix iteration onward', async () => {
      const { runValidation, validation } = deps('passed');
      const { ctx, artifacts, events } = makeCtx();
      ctx.git.headByCwd.set('/tmp/wt', 'head-sha');
      ctx.git.changedFilesResults.set('base-sha|head-sha', ['packages/application/src/foo.ts']);
      await artifacts.write({
        runId: ctx.runUuid,
        phaseId: 'fix-review',
        relativePath: 'review-convergence.json',
        contents: JSON.stringify({ iteration: 2, subStep: 'validate', verdict: 'REQUEST_CHANGES' }),
      });

      await new ValidateHandler({
        runValidation,
        commands: ['pnpm build'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: false,
        discoverWorkspacePackages: singlePackageDiscovery(),
      }).run({ ...ctx, startCommitSha: 'base-sha' });

      expect(validation.lastInput!.commands).toEqual(['pnpm --filter @ai-sdlc/application build']);
      const planned = events.filter((e) => e.type === 'validate.scope_planned');
      expect(planned).toHaveLength(1);
      expect(planned[0].metadata).toMatchObject({
        mode: 'narrow',
        narrowedPackages: ['@ai-sdlc/application'],
      });
    });

    it('includes uncommitted (dirty) files alongside committed changes when computing the changed-path set', async () => {
      const { runValidation, validation } = deps('passed');
      const { ctx, artifacts } = makeCtx();
      ctx.git.headByCwd.set('/tmp/wt', 'head-sha');
      ctx.git.changedFilesResults.set('base-sha|head-sha', []);
      ctx.git.statusByCwd.set('/tmp/wt', '?? packages/application/src/new-file.ts');
      await artifacts.write({
        runId: ctx.runUuid,
        phaseId: 'fix-review',
        relativePath: 'review-convergence.json',
        contents: JSON.stringify({ iteration: 2, subStep: 'validate', verdict: 'REQUEST_CHANGES' }),
      });

      await new ValidateHandler({
        runValidation,
        commands: ['pnpm build'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: false,
        discoverWorkspacePackages: singlePackageDiscovery(),
      }).run({ ...ctx, startCommitSha: 'base-sha', executionPolicy: 'strict' });

      expect(validation.lastInput!.commands).toEqual(['pnpm --filter @ai-sdlc/application build']);
    });

    it('falls back to full validation when workspace discovery fails', async () => {
      const { runValidation, validation } = deps('passed');
      const { ctx, artifacts, events } = makeCtx();
      ctx.git.headByCwd.set('/tmp/wt', 'head-sha');
      ctx.git.changedFilesResults.set('base-sha|head-sha', ['packages/application/src/foo.ts']);
      await artifacts.write({
        runId: ctx.runUuid,
        phaseId: 'fix-review',
        relativePath: 'review-convergence.json',
        contents: JSON.stringify({ iteration: 2, subStep: 'validate', verdict: 'REQUEST_CHANGES' }),
      });

      await new ValidateHandler({
        runValidation,
        commands: ['pnpm build'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: false,
        discoverWorkspacePackages: async () => ({ success: false, reason: 'no manifests found' }),
      }).run({ ...ctx, startCommitSha: 'base-sha' });

      expect(validation.lastInput!.commands).toEqual(['pnpm build']);
      const skipped = events.filter((e) => e.type === 'validate.narrowing_skipped');
      expect(skipped).toHaveLength(1);
    });

    it('falls back to full validation (never throws) when computing changed files fails', async () => {
      const { runValidation, validation } = deps('passed');
      const { ctx, artifacts, events } = makeCtx();
      // headByCwd deliberately left unset so ctx.git.headCommitSha() throws.
      await artifacts.write({
        runId: ctx.runUuid,
        phaseId: 'fix-review',
        relativePath: 'review-convergence.json',
        contents: JSON.stringify({ iteration: 2, subStep: 'validate', verdict: 'REQUEST_CHANGES' }),
      });

      const result = await new ValidateHandler({
        runValidation,
        commands: ['pnpm build'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: false,
        discoverWorkspacePackages: singlePackageDiscovery(),
      }).run({ ...ctx, startCommitSha: 'base-sha' });

      expect(result.outcome).toBe('passed');
      expect(validation.lastInput!.commands).toEqual(['pnpm build']);
      const skipped = events.filter((e) => e.type === 'validate.narrowing_skipped');
      expect(skipped).toHaveLength(1);
    });

    it('narrows custom validation commands using commandScopes on review-fix iterations (#1207)', async () => {
      const { runValidation, validation } = deps('passed');
      const { ctx, artifacts, events } = makeCtx();
      ctx.git.headByCwd.set('/tmp/wt', 'head-sha');
      ctx.git.changedFilesResults.set('base-sha|head-sha', [
        'packages/application/src/ffmpeg/encoder.ts',
      ]);
      await artifacts.write({
        runId: ctx.runUuid,
        phaseId: 'fix-review',
        relativePath: 'review-convergence.json',
        contents: JSON.stringify({ iteration: 2, subStep: 'validate', verdict: 'REQUEST_CHANGES' }),
      });

      const result = await new ValidateHandler({
        runValidation,
        commands: ['pnpm build', 'pnpm test:assembly', 'pnpm test:db'],
        commandScopes: {
          'pnpm test:assembly': ['packages/application/src/ffmpeg'],
          'pnpm test:db': ['packages/application/src/db'],
        },
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: false,
        discoverWorkspacePackages: singlePackageDiscovery(),
      }).run({ ...ctx, startCommitSha: 'base-sha' });

      expect(result.outcome).toBe('passed');
      // test:assembly matches and is included; test:db does not match and is skipped
      expect(validation.lastInput!.commands).toEqual([
        'pnpm --filter @ai-sdlc/application build',
        'pnpm test:assembly',
      ]);
      const planned = events.filter((e) => e.type === 'validate.scope_planned');
      expect(planned).toHaveLength(1);
      expect(planned[0].metadata).toMatchObject({ mode: 'narrow' });
    });

    it('falls back to full validation when a command is not classified and has no declared scope (#1207)', async () => {
      const { runValidation, validation } = deps('passed');
      const { ctx, artifacts, events } = makeCtx();
      ctx.git.headByCwd.set('/tmp/wt', 'head-sha');
      ctx.git.changedFilesResults.set('base-sha|head-sha', ['packages/application/src/foo.ts']);
      await artifacts.write({
        runId: ctx.runUuid,
        phaseId: 'fix-review',
        relativePath: 'review-convergence.json',
        contents: JSON.stringify({ iteration: 2, subStep: 'validate', verdict: 'REQUEST_CHANGES' }),
      });

      const result = await new ValidateHandler({
        runValidation,
        commands: ['pnpm build', 'pnpm test:unknown'],
        commandScopes: {
          'pnpm test:other': ['packages/application'],
        },
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: false,
        discoverWorkspacePackages: singlePackageDiscovery(),
      }).run({ ...ctx, startCommitSha: 'base-sha' });

      expect(result.outcome).toBe('passed');
      // Runs full suite because test:unknown had no scope declared
      expect(validation.lastInput!.commands).toEqual(['pnpm build', 'pnpm test:unknown']);
      const planned = events.filter((e) => e.type === 'validate.scope_planned');
      expect(planned).toHaveLength(1);
      expect(planned[0].metadata).toMatchObject({ mode: 'full', reason: 'unknown_command' });
    });
  });

  describe('error handling', () => {
    it('returns failed with kind unknown when commands array is empty', async () => {
      const { runValidation } = deps('passed');
      const { ctx } = makeCtx();
      const result = await new ValidateHandler({
        runValidation,
        commands: [],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: false,
      }).run(ctx);

      expect(result.outcome).toBe('failed');
      if (result.outcome === 'failed') {
        expect(result.failure.kind).toBe('unknown');
        expect(result.failure.message).toContain('no validation commands configured');
        expect(result.failure.canRetry).toBe(false);
      }
    });

    it('forwards cwd, logDir, commands, and timeoutSeconds to RunValidation', async () => {
      const validation = new FakeValidationPort();
      validation.result = allPassResults();
      const runValidation = new RunValidation({
        validation,
        validationRunRepository: new FakeValidationRunRepository(),
        idFactory: () => 'vr-fwd',
        now: () => new Date('2026-06-16T00:00:00Z'),
      });
      const { ctx } = makeCtx();

      await new ValidateHandler({
        runValidation,
        commands: ['pnpm build'],
        timeoutSeconds: 120,
        logDir: '/custom/log/dir',
        fixValidateEnabled: false,
      }).run(ctx);

      expect(validation.lastInput).toBeDefined();
      expect(validation.lastInput!.cwd).toBe('/tmp/wt');
      expect(validation.lastInput!.commands).toEqual(['pnpm build']);
      expect(validation.lastInput!.timeoutSeconds).toBe(120);
      expect(validation.lastInput!.logDir).toBe('/custom/log/dir');
    });
  });

  describe('unwired vitest config gate', () => {
    function makeWiringCtx(scripts: Record<string, string>) {
      const { ctx, events, artifacts } = makeCtx();
      const withStart = { ...ctx, startCommitSha: 'start-sha' } as typeof ctx;
      const git = withStart.git as import('../../../test-doubles/fake-git-port.js').FakeGitPort;
      git.headByCwd.set(withStart.cwd, 'head-sha');
      git.worktreeFileContents.set(`${withStart.cwd}:package.json`, JSON.stringify({ scripts }));
      return { ctx: withStart, events, artifacts, git };
    }

    it('reproduces the WhisperX incident: fails (deferred) when a new vitest config script is not wired', async () => {
      const { ctx, git } = makeWiringCtx({
        'test:whisperx': 'vitest run --config vitest.whisperx.config.ts',
      });
      git.createdFilesResults.set('start-sha|head-sha', ['vitest.whisperx.config.ts']);

      const { runValidation } = deps('passed');
      const result = await new ValidateHandler({
        runValidation,
        commands: ['pnpm build'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: true,
      }).run(ctx);

      expect(result.outcome).toBe('deferred');
    });

    it('fails outcome (not deferred) when fixValidateEnabled is false', async () => {
      const { ctx, git } = makeWiringCtx({
        'test:whisperx': 'vitest run --config vitest.whisperx.config.ts',
      });
      git.createdFilesResults.set('start-sha|head-sha', ['vitest.whisperx.config.ts']);

      const { runValidation } = deps('passed');
      const result = await new ValidateHandler({
        runValidation,
        commands: ['pnpm build'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: false,
      }).run(ctx);

      expect(result.outcome).toBe('failed');
      if (result.outcome === 'failed') {
        expect(result.failure.message).toContain('vitest.whisperx.config.ts');
        expect(result.failure.message).toContain('test:whisperx');
      }
    });

    it('passes when the corresponding command is already wired', async () => {
      const { ctx, git } = makeWiringCtx({
        'test:whisperx': 'vitest run --config vitest.whisperx.config.ts',
      });
      git.createdFilesResults.set('start-sha|head-sha', ['vitest.whisperx.config.ts']);

      const { runValidation } = deps('passed');
      const result = await new ValidateHandler({
        runValidation,
        commands: ['pnpm build', 'pnpm test:whisperx'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
      }).run(ctx);

      expect(result.outcome).toBe('passed');
    });

    it('flags a hardware-dependent config too, since there is no exclusion list', async () => {
      const { ctx, git } = makeWiringCtx({
        'test:ltx-production': 'vitest run --config vitest.ltx.config.ts',
      });
      git.createdFilesResults.set('start-sha|head-sha', ['vitest.ltx.config.ts']);

      const { runValidation } = deps('passed');
      const result = await new ValidateHandler({
        runValidation,
        commands: ['pnpm build'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: true,
      }).run(ctx);

      expect(result.outcome).toBe('deferred');
    });

    it('does not run the check at all when startCommitSha is absent (never blocks pre-existing runs)', async () => {
      const { runValidation } = deps('passed');
      const { ctx } = makeCtx();
      expect(ctx.startCommitSha).toBeUndefined();

      const result = await new ValidateHandler({
        runValidation,
        commands: ['pnpm build'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
      }).run(ctx);

      expect(result.outcome).toBe('passed');
    });

    it('fails (deferred) when a modified vitest config adds new include globs and its script is unwired, without executing validation', async () => {
      const { ctx, git, artifacts, events } = makeWiringCtx({
        'test:assembly': 'vitest run --config vitest.assembly.config.ts',
      });
      git.createdFilesResults.set('start-sha|head-sha', []);
      git.changedFilesResults.set('start-sha|head-sha', ['vitest.assembly.config.ts']);
      git.fileContentResults.set(
        `start-sha:vitest.assembly.config.ts`,
        `export default { test: { include: ['src/**/*.assembly.test.ts'] } };`,
      );
      git.worktreeFileContents.set(
        `${ctx.cwd}:vitest.assembly.config.ts`,
        `export default { test: { include: ['src/**/*.assembly.test.ts', 'src/**/*.webp.test.ts'] } };`,
      );

      const { runValidation, validation } = deps('passed');
      const result = await new ValidateHandler({
        runValidation,
        commands: ['pnpm build'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: true,
      }).run(ctx);

      expect(result.outcome).toBe('deferred');
      expect(validation.lastInput).toBeUndefined();
      expect(events.some((e) => e.type === 'validate.unwired_vitest_config')).toBe(true);
      const failureJson = await artifacts.read(ctx.runUuid, 'validate/failure.json');
      expect(failureJson).toContain('vitest.assembly.config.ts');
      expect(failureJson).toContain('src/**/*.webp.test.ts');
      expect(failureJson).toContain('test:assembly');
    });

    it('passes when a modified vitest config has no newly added include globs', async () => {
      const { ctx, git } = makeWiringCtx({
        'test:assembly': 'vitest run --config vitest.assembly.config.ts',
      });
      git.createdFilesResults.set('start-sha|head-sha', []);
      git.changedFilesResults.set('start-sha|head-sha', ['vitest.assembly.config.ts']);
      git.fileContentResults.set(
        `start-sha:vitest.assembly.config.ts`,
        `export default { test: { testTimeout: 5000, include: ['src/**/*.assembly.test.ts'] } };`,
      );
      git.worktreeFileContents.set(
        `${ctx.cwd}:vitest.assembly.config.ts`,
        `export default { test: { testTimeout: 10000, include: ['src/**/*.assembly.test.ts'] } };`,
      );

      const { runValidation, validation } = deps('passed');
      const result = await new ValidateHandler({
        runValidation,
        commands: ['pnpm build'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: true,
      }).run(ctx);

      expect(result.outcome).toBe('passed');
      expect(validation.lastInput).toBeDefined();
    });

    it('flags an uncommitted newly created vitest config under strict policy without executing validation', async () => {
      const { ctx, git, events } = makeWiringCtx({
        'test:uncommitted': 'vitest run --config vitest.uncommitted.config.ts',
      });
      git.createdFilesResults.set('start-sha|head-sha', []);
      git.changedFilesResults.set('start-sha|head-sha', []);
      git.statusByCwd.set(ctx.cwd, '?? vitest.uncommitted.config.ts');
      git.fileContentThrows.set(
        'start-sha:vitest.uncommitted.config.ts',
        new Error('fatal: path does not exist'),
      );
      git.worktreeFileContents.set(
        `${ctx.cwd}:vitest.uncommitted.config.ts`,
        `export default { test: { setupFiles: ['src/setup.ts'] } };`,
      );

      const { runValidation, validation } = deps('passed');
      const result = await new ValidateHandler({
        runValidation,
        commands: ['pnpm build'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: false,
      }).run({ ...ctx, executionPolicy: 'strict' });

      expect(result.outcome).toBe('failed');
      if (result.outcome === 'failed') {
        expect(result.failure.message).toContain('vitest.uncommitted.config.ts');
        expect(result.failure.message).toContain('test:uncommitted');
      }
      expect(validation.lastInput).toBeUndefined();
      expect(events.some((e) => e.type === 'validate.unwired_vitest_config')).toBe(true);
    });
  });

  describe('unwired CI workflow step gate', () => {
    function makeCiWiringCtx(scripts: Record<string, string> = {}) {
      const { ctx, events, artifacts } = makeCtx();
      const withStart = { ...ctx, startCommitSha: 'start-sha' } as typeof ctx;
      const git = withStart.git as import('../../../test-doubles/fake-git-port.js').FakeGitPort;
      git.headByCwd.set(withStart.cwd, 'head-sha');
      git.createdFilesResults.set('start-sha|head-sha', []);
      git.worktreeFileContents.set(`${withStart.cwd}:package.json`, JSON.stringify({ scripts }));
      return { ctx: withStart, events, artifacts, git };
    }

    it('fails closed when a modified workflow adds an unwired script step, without executing it', async () => {
      const { ctx, git, events, artifacts } = makeCiWiringCtx({
        'check:migrations': 'tsx scripts/check-migrations.ts',
      });
      git.changedFilesResults.set('start-sha|head-sha', ['.github/workflows/ci.yml']);
      git.fileContentResults.set(
        `start-sha:.github/workflows/ci.yml`,
        `jobs:\n  ci:\n    steps:\n      - name: Build\n        run: pnpm build\n`,
      );
      git.worktreeFileContents.set(
        `${ctx.cwd}:.github/workflows/ci.yml`,
        `jobs:\n  ci:\n    steps:\n      - name: Build\n        run: pnpm build\n      - name: Verify migrations\n        run: pnpm check:migrations\n`,
      );

      const { runValidation, validation } = deps('passed');
      const result = await new ValidateHandler({
        runValidation,
        commands: ['pnpm build'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: false,
      }).run(ctx);

      expect(result.outcome).toBe('failed');
      expect(validation.lastInput).toBeUndefined();
      expect(events.some((e) => e.type === 'validate.unwired_ci_workflow_step')).toBe(true);
      const failureJson = await artifacts.read(ctx.runUuid, 'validate/failure.json');
      expect(failureJson).toContain('.github/workflows/ci.yml');
      expect(failureJson).toContain('Verify migrations');
      expect(failureJson).toContain('pnpm check:migrations');
    });

    it('passes when the newly added CI workflow script is wired in commands', async () => {
      const { ctx, git } = makeCiWiringCtx();
      git.changedFilesResults.set('start-sha|head-sha', ['.github/workflows/ci.yml']);
      git.fileContentResults.set(
        `start-sha:.github/workflows/ci.yml`,
        `jobs:\n  ci:\n    steps:\n      - name: Build\n        run: pnpm build\n`,
      );
      git.worktreeFileContents.set(
        `${ctx.cwd}:.github/workflows/ci.yml`,
        `jobs:\n  ci:\n    steps:\n      - name: Build\n        run: pnpm build\n      - name: Verify migrations\n        run: pnpm check:migrations\n`,
      );

      const { runValidation, validation } = deps('passed');
      const result = await new ValidateHandler({
        runValidation,
        commands: ['pnpm build', 'pnpm check:migrations'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: true,
      }).run(ctx);

      expect(result.outcome).toBe('passed');
      expect(validation.lastInput).toBeDefined();
    });

    it('combines modified vitest config and unwired CI workflow findings into one failure', async () => {
      const { ctx, git, artifacts, events } = makeCiWiringCtx({
        'test:assembly': 'vitest run --config vitest.assembly.config.ts',
      });
      git.changedFilesResults.set('start-sha|head-sha', [
        'vitest.assembly.config.ts',
        '.github/workflows/ci.yml',
      ]);
      git.fileContentResults.set(
        `start-sha:vitest.assembly.config.ts`,
        `export default { test: { include: ['src/**/*.a.test.ts'] } };`,
      );
      git.worktreeFileContents.set(
        `${ctx.cwd}:vitest.assembly.config.ts`,
        `export default { test: { include: ['src/**/*.a.test.ts', 'src/**/*.b.test.ts'] } };`,
      );
      git.fileContentResults.set(
        `start-sha:.github/workflows/ci.yml`,
        `jobs:\n  ci:\n    steps:\n      - run: pnpm build\n`,
      );
      git.worktreeFileContents.set(
        `${ctx.cwd}:.github/workflows/ci.yml`,
        `jobs:\n  ci:\n    steps:\n      - run: pnpm build\n      - name: Security\n        run: pnpm check:security\n`,
      );

      const { runValidation } = deps('passed');
      const result = await new ValidateHandler({
        runValidation,
        commands: ['pnpm build'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: true,
      }).run(ctx);

      expect(result.outcome).toBe('deferred');
      expect(events.some((e) => e.type === 'validate.unwired_vitest_config')).toBe(true);
      expect(events.some((e) => e.type === 'validate.unwired_ci_workflow_step')).toBe(true);
      const failureJson = await artifacts.read(ctx.runUuid, 'validate/failure.json');
      expect(failureJson).toContain('vitest.assembly.config.ts');
      expect(failureJson).toContain('.github/workflows/ci.yml');
      expect(failureJson).toContain('check:security');
    });
  });

  describe('failed command log persistence to ctx.artifacts', () => {
    it('persists stdout and stderr artifacts for failed commands to ctx.artifacts', async () => {
      const { runValidation, validation } = deps('failed');
      validation.result = [
        {
          command: 'pnpm build',
          exitCode: 1,
          durationMs: 1500,
          stdout: 'Building project...\n',
          stderr: 'Error: Type error in src/index.ts\n',
          stdoutPath: 'validate/0-build.stdout.log',
          stderrPath: 'validate/0-build.stderr.log',
          outcome: 'failed',
        },
      ];
      const { ctx, artifacts } = makeCtx();

      const result = await new ValidateHandler({
        runValidation,
        commands: ['pnpm build'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
      }).run(ctx);

      expect(result.outcome).toBe('failed');
      const failureJson = await artifacts.read(ctx.runUuid, 'validate/failure.json');
      expect(failureJson).toContain('1 validation command(s) failed');

      const stdout = await artifacts.read(ctx.runUuid, 'validate/0-build.stdout.log');
      expect(stdout).toBe('Building project...\n');

      const stderr = await artifacts.read(ctx.runUuid, 'validate/0-build.stderr.log');
      expect(stderr).toBe('Error: Type error in src/index.ts\n');
    });

    it('handles results: undefined without throwing (graceful fallback for older runValidation)', async () => {
      const { ctx, artifacts } = makeCtx();
      const fakeRunValidation = {
        execute: async () => ({
          validationRun: {
            id: 'vr-1',
            runId: ctx.runUuid,
            phaseId: 'validate',
            startedAt: ctx.now(),
            completedAt: ctx.now(),
            commands: [],
          },
          passed: false,
          failure: {
            runUuid: ctx.runUuid,
            phase: 'validate',
            kind: 'validation_failed' as const,
            message: 'validation failed',
            canRetry: true,
            suggestedAction: '',
            artifacts: [],
            detectedAt: ctx.now(),
          },
          results: undefined,
        }),
      } as unknown as RunValidation;

      const result = await new ValidateHandler({
        runValidation: fakeRunValidation,
        commands: ['pnpm build'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
      }).run(ctx);

      expect(result.outcome).toBe('failed');
      const failureJson = await artifacts.read(ctx.runUuid, 'validate/failure.json');
      expect(failureJson).toContain('validation failed');
    });

    it('completes cleanly when an artifact write fails (caught and warn-logged)', async () => {
      const { runValidation, validation } = deps('failed');
      validation.result = [
        {
          command: 'pnpm build',
          exitCode: 1,
          durationMs: 1500,
          stdout: 'Building project...\n',
          stderr: 'Error: Type error\n',
          stdoutPath: 'validate/0-build.stdout.log',
          stderrPath: 'validate/0-build.stderr.log',
          outcome: 'failed',
        },
      ];
      const { ctx, artifacts, events } = makeCtx();
      const origWrite = artifacts.write.bind(artifacts);
      artifacts.write = vi.fn(async (input) => {
        if (input.relativePath === 'validate/0-build.stderr.log') {
          throw new Error('disk full');
        }
        return origWrite(input);
      });

      const result = await new ValidateHandler({
        runValidation,
        commands: ['pnpm build'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
      }).run(ctx);

      expect(result.outcome).toBe('failed');
      // stdout still written
      const stdout = await artifacts.read(ctx.runUuid, 'validate/0-build.stdout.log');
      expect(stdout).toBe('Building project...\n');

      // stderr failure warn-logged
      const warnEvents = events.filter(
        (e) =>
          e.type === 'validate.artifact_write_failed' &&
          e.message?.includes('validate/0-build.stderr.log'),
      );
      expect(warnEvents.length).toBeGreaterThan(0);
    });
  });

  describe('maxTierConcurrency passthrough (#1243)', () => {
    it('forwards a configured maxTierConcurrency to the validation port', async () => {
      const { runValidation, validation } = deps('passed');
      const { ctx } = makeCtx();

      await new ValidateHandler({
        runValidation,
        commands: ['pnpm build'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        maxTierConcurrency: 2,
      }).run(ctx);

      expect(validation.lastInput?.maxTierConcurrency).toBe(2);
    });

    it('omits maxTierConcurrency from the validation port input when not configured', async () => {
      const { runValidation, validation } = deps('passed');
      const { ctx } = makeCtx();

      await new ValidateHandler({
        runValidation,
        commands: ['pnpm build'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
      }).run(ctx);

      expect(validation.lastInput?.maxTierConcurrency).toBeUndefined();
    });
  });

  describe('per-repository ctx.validation override (#1336)', () => {
    it('prefers ctx.validation commands, tiers, maxTierConcurrency, and timeoutSeconds over handler defaults', async () => {
      const { runValidation, validation } = deps('passed');
      const { ctx } = makeCtx();
      ctx.validation = {
        commands: ['pnpm -r build', 'pnpm test:browser'],
        tiers: [['pnpm -r build'], ['pnpm test:browser']],
        maxTierConcurrency: 2,
        timeoutSeconds: 900,
      };

      const res = await new ValidateHandler({
        runValidation,
        commands: ['pnpm build', 'pnpm test'],
        tiers: [['pnpm build'], ['pnpm test']],
        timeoutSeconds: 600,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: true,
      }).run(ctx);

      expect(res.outcome).toBe('passed');
      expect(validation.lastInput?.commands).toEqual(['pnpm -r build', 'pnpm test:browser']);
      expect(validation.lastInput?.tiers).toEqual([['pnpm -r build'], ['pnpm test:browser']]);
      expect(validation.lastInput?.maxTierConcurrency).toBe(2);
      expect(validation.lastInput?.timeoutSeconds).toBe(900);
    });
  });

  describe('validation side-effect detection (#1339)', () => {
    it('emits validate.side_effect_files warning only for newly introduced dirty worktree files', async () => {
      const { runValidation, validation } = deps('passed');
      const { ctx, events } = makeCtx();
      ctx.executionPolicy = 'strict';
      ctx.git.statusByCwd.set('/tmp/wt', ' M src/app.ts\n');

      const origRun = validation.run.bind(validation);
      validation.run = async (input) => {
        ctx.git.statusByCwd.set(
          '/tmp/wt',
          ' M src/app.ts\n?? apps/orchestrator/.data/validation-runs/RUN-1.json\n',
        );
        return origRun(input);
      };

      const res = await new ValidateHandler({
        runValidation,
        commands: ['pnpm test'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: true,
      }).run(ctx);

      expect(res.outcome).toBe('passed');
      const sideEffectEvent = events.find((e) => e.type === 'validate.side_effect_files');
      expect(sideEffectEvent).toBeDefined();
      expect(sideEffectEvent?.metadata).toMatchObject({
        paths: ['apps/orchestrator/.data/validation-runs/RUN-1.json'],
      });
    });

    it('does not emit validate.side_effect_files when validation leaves worktree unchanged', async () => {
      const { runValidation } = deps('passed');
      const { ctx, events } = makeCtx();

      const res = await new ValidateHandler({
        runValidation,
        commands: ['pnpm test'],
        timeoutSeconds: 300,
        logDir: '/tmp/wt/.ai-runs/r1/validate',
        fixValidateEnabled: true,
      }).run(ctx);

      expect(res.outcome).toBe('passed');
      expect(events.find((e) => e.type === 'validate.side_effect_files')).toBeUndefined();
    });
  });
});
