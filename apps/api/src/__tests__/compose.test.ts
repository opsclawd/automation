import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  statSync,
  writeFileSync,
  chmodSync,
  rmSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as childProcess from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { composeRoot, captureExecOutput, type ComposeOptions } from '../compose.js';
import { openDatabase, applyMigrations, GitWorktreeAdapter } from '@ai-sdlc/infrastructure';
import {
  createRun,
  RunId,
  RepositoryId,
  PhaseName,
  Step,
  createReleaseBatch,
  ReleaseBatchId,
} from '@ai-sdlc/domain';
import {
  RunExecutor,
  ReadIssueHandler,
  PlanDesignHandler,
  ImplementHandler,
  ValidateHandler,
  SpecReviewHandler,
  QualityReviewHandler,
  FixReviewHandler,
  FollowUpReviewHandler,
  CompoundHandler,
  CreatePrHandler,
  WaitMergeHandler,
  type GitPort,
} from '@ai-sdlc/application';
import type { GitHubPort } from '@ai-sdlc/application/ports';
import type { PrReviewPollerDeps } from '@ai-sdlc/application';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFileSync: vi.fn(
      (
        file: Parameters<typeof actual.execFileSync>[0],
        args: Parameters<typeof actual.execFileSync>[1],
        options: Parameters<typeof actual.execFileSync>[2],
      ) => actual.execFileSync(file, args, options),
    ),
  };
});

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function trackDir<T>(fn: () => T): T {
  const result = fn();
  tempDirs.push(result);
  return result;
}

function fakeScript(exitCode: number): string {
  const dir = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-compose-')));
  const scriptPath = path.join(dir, 'run.sh');
  writeFileSync(scriptPath, `#!/usr/bin/env bash\nexit ${exitCode}\n`);
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

const FAKE_METADATA_RESOLVER: ComposeOptions['metadataResolver'] = {
  resolve: (p) => ({
    rootPath: p,
    nameWithOwner: 'owner/repo',
    defaultBranch: 'main',
    remoteUrl: 'https://github.com/owner/repo.git',
  }),
};

describe('composeRoot', () => {
  it('wires dependencies correctly', async () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-compose-')));
    const container = composeRoot({
      repoRoot: root,
      metadataResolver: FAKE_METADATA_RESOLVER,
    });

    expect(container.runRepository).toBeDefined();
    expect(container.phaseRepository).toBeDefined();
    expect(container.eventRepository).toBeDefined();
    expect(container.artifactRepository).toBeDefined();
    expect(container.failureRepository).toBeDefined();
    expect(container.releaseBatchRepository).toBeDefined();
    expect(container.startReleaseBatch).toBeDefined();
    expect(container.releaseBatchCoordinator).toBeDefined();
    expect(container.runsDir).toBe(path.join(root, '.ai-runs'));
    expect(container.buildPhaseHandlerContext).toBeDefined();
    expect(container.jobQueue).toBeDefined();

    const run = createRun({
      uuid: '11111111-1111-1111-1111-111111111111',
      displayId: '1-abcdef01',
      repoId: RepositoryId('owner/repo'),
      issueNumber: 1,
      startedAt: new Date(),
    });
    container.runRepository.insertIfNoActive(run);
    const row = container.runRepository.findByUuid(run.uuid);
    expect(row?.uuid).toBe(run.uuid);
  });

  it('throws when metadata resolution fails for an explicit targetRepoRoot', () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-compose-')));
    const target = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-target-')));
    const scriptPath = fakeScript(0);
    const throwingResolver: ComposeOptions['metadataResolver'] = {
      resolve: () => {
        throw new Error('not a git repository');
      },
    };
    expect(() =>
      composeRoot({
        repoRoot: root,
        targetRepoRoot: target,
        scriptPath,
        metadataResolver: throwingResolver,
      }),
    ).toThrow(
      /Failed to resolve repository metadata for --target-repo-root .*not a git repository/,
    );
  });

  it('falls back to GITHUB_REPOSITORY only when no explicit target is supplied', () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-compose-')));
    const scriptPath = fakeScript(0);
    const throwingResolver: ComposeOptions['metadataResolver'] = {
      resolve: () => {
        throw new Error('not a git repository');
      },
    };
    const orig = process.env.GITHUB_REPOSITORY;
    process.env.GITHUB_REPOSITORY = 'ambient/fallback';
    try {
      const container = composeRoot({
        repoRoot: root,
        scriptPath,
        metadataResolver: throwingResolver,
      });
      expect(container.repoFullName).toBe('ambient/fallback');
    } finally {
      if (orig !== undefined) process.env.GITHUB_REPOSITORY = orig;
      else delete process.env.GITHUB_REPOSITORY;
    }
  });

  it('buildPhaseHandlerContext adds idFactory and resolveProfile from compose wiring', () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-compose-')));
    const scriptPath = fakeScript(0);
    const container = composeRoot({
      metadataResolver: FAKE_METADATA_RESOLVER,
      repoRoot: root,
      scriptPath,
    });

    const ctx = container.buildPhaseHandlerContext(
      {
        runId: 'test-run',
        runUuid: '550e8400-e29b-41d4-a716-446655440000',
        repoFullName: 'acme/widgets',
        issueNumber: 1,
        cwd: '/tmp',
        artifacts: container.artifactRepository,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        github: {} as any,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        git: {} as any,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        agent: {} as any,
        events: container.eventBus,
        now: () => new Date(),
      },
      {
        promptsRoot: '/prompts',
        startCommitSha: 'abc123',
      },
    );

    // Compose root should populate idFactory (always)
    expect(ctx.idFactory).toBeDefined();
    expect(typeof ctx.idFactory).toBe('function');
    // resolveProfile will be defined when agentConfig is present (ee use case)
    // For the test repo (no config), it may be undefined — that's expected
    // Caller-supplied fields must pass through
    expect(ctx.promptsRoot).toBe('/prompts');
    expect(ctx.startCommitSha).toBe('abc123');
    // Base fields must be preserved
    expect(ctx.runId).toBe('test-run');
    expect(ctx.issueNumber).toBe(1);
  });

  it('exposes validationRunRepository', () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-compose-')));
    const scriptPath = fakeScript(0);
    const container = composeRoot({
      metadataResolver: FAKE_METADATA_RESOLVER,
      repoRoot: root,
      scriptPath,
    });
    expect(container.validationRunRepository).toBeDefined();
    expect(typeof container.validationRunRepository.listByRun).toBe('function');
  });

  it('exposes prReviewRepository', () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-compose-')));
    const scriptPath = fakeScript(0);
    const container = composeRoot({
      metadataResolver: FAKE_METADATA_RESOLVER,
      repoRoot: root,
      scriptPath,
    });
    expect(container.prReviewRepository).toBeDefined();
    expect(typeof container.prReviewRepository.listComments).toBe('function');
  });

  it('sweeps orphaned runs on compose and restores them to a non-terminal state', () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-compose-')));
    const scriptPath = fakeScript(0);
    // Manually insert a "running" row with a dead PID
    const dbPath = path.join(root, '.ai-runs', 'orchestrator.sqlite');
    const db = openDatabase(dbPath);
    applyMigrations(db);
    db.prepare(
      `INSERT INTO runs (uuid, display_id, issue_number, type, status, completed_phases, started_at, pid)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'dead-pid-uuid',
      'issue-999-20260513-000000',
      999,
      'issue_to_pr',
      'running',
      '[]',
      new Date().toISOString(),
      999999,
    );
    db.close();
    // Compose should sweep the dead PID and the orphan sweeper should
    // re-drive it back to running (no skip paths taken in this scenario).
    const container = composeRoot({
      metadataResolver: FAKE_METADATA_RESOLVER,
      repoRoot: root,
      scriptPath,
    });
    const run = container.runRepository.findByUuid('dead-pid-uuid');
    expect(run?.status).toBe('running');
  });

  it('creates .ai-tmp/ directory at compose time', () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-compose-')));
    const scriptPath = fakeScript(0);
    const origTmpdir = process.env.TMPDIR;
    delete process.env.TMPDIR;
    try {
      composeRoot({ metadataResolver: FAKE_METADATA_RESOLVER, repoRoot: root, scriptPath });
      expect(existsSync(path.join(root, '.ai-tmp'))).toBe(true);
      expect(statSync(path.join(root, '.ai-tmp')).isDirectory()).toBe(true);
    } finally {
      if (origTmpdir !== undefined) process.env.TMPDIR = origTmpdir;
      else delete process.env.TMPDIR;
    }
  });

  it('respects operator-set TMPDIR and sets baseTmpDir under it', () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-compose-')));
    const customTmp = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-custom-tmp-')));
    const origTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = customTmp;
    try {
      const container = composeRoot({
        metadataResolver: FAKE_METADATA_RESOLVER,
        repoRoot: root,
      });
      expect(container.baseTmpDir).toBe(path.join(customTmp, '.ai-tmp'));
    } finally {
      if (origTmpdir === undefined) {
        delete process.env.TMPDIR;
      } else {
        process.env.TMPDIR = origTmpdir;
      }
    }
  });

  it('sweeps orphaned tmp dirs on compose', () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-compose-')));
    const scriptPath = fakeScript(0);
    const origTmpdir = process.env.TMPDIR;
    delete process.env.TMPDIR;
    try {
      const dbPath = path.join(root, '.ai-runs', 'orchestrator.sqlite');
      const db = openDatabase(dbPath);
      applyMigrations(db);
      db.prepare(
        `INSERT INTO runs (uuid, display_id, issue_number, type, status, completed_phases, started_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'completed-uuid',
        'issue-888-20260513-000000',
        888,
        'issue_to_pr',
        'passed',
        '[]',
        new Date().toISOString(),
      );
      db.close();
      const tmpBase = path.join(root, '.ai-tmp');
      mkdirSync(tmpBase, { recursive: true });
      const orphanTmpDir = path.join(tmpBase, 'completed-uuid');
      mkdirSync(orphanTmpDir, { recursive: true });
      writeFileSync(path.join(orphanTmpDir, 'test.tmp'), 'orphan');
      expect(existsSync(orphanTmpDir)).toBe(true);
      composeRoot({ metadataResolver: FAKE_METADATA_RESOLVER, repoRoot: root, scriptPath });
      expect(existsSync(orphanTmpDir)).toBe(false);
    } finally {
      if (origTmpdir !== undefined) process.env.TMPDIR = origTmpdir;
      else delete process.env.TMPDIR;
    }
  });

  it('skips orphan and tmp-dir sweeps when runStartupSweeps is false', () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-compose-')));
    const scriptPath = fakeScript(0);
    const origTmpdir = process.env.TMPDIR;
    delete process.env.TMPDIR;
    try {
      const dbPath = path.join(root, '.ai-runs', 'orchestrator.sqlite');
      const db = openDatabase(dbPath);
      applyMigrations(db);
      db.prepare(
        `INSERT INTO runs (uuid, display_id, issue_number, type, status, completed_phases, started_at, pid)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'dead-pid-uuid',
        'issue-777-20260513-000000',
        777,
        'issue_to_pr',
        'running',
        '[]',
        new Date().toISOString(),
        999999,
      );
      db.prepare(
        `INSERT INTO runs (uuid, display_id, issue_number, type, status, completed_phases, started_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'completed-uuid',
        'issue-888-20260513-000000',
        888,
        'issue_to_pr',
        'passed',
        '[]',
        new Date().toISOString(),
      );
      db.close();

      const tmpBase = path.join(root, '.ai-tmp');
      mkdirSync(tmpBase, { recursive: true });
      const deadPidTmpDir = path.join(tmpBase, 'dead-pid-uuid');
      mkdirSync(deadPidTmpDir, { recursive: true });
      writeFileSync(path.join(deadPidTmpDir, 'prompt.md'), 'important prompt');
      const completedTmpDir = path.join(tmpBase, 'completed-uuid');
      mkdirSync(completedTmpDir, { recursive: true });
      writeFileSync(path.join(completedTmpDir, 'leftover.tmp'), 'data');

      composeRoot({
        metadataResolver: FAKE_METADATA_RESOLVER,
        repoRoot: root,
        scriptPath,
        runStartupSweeps: false,
      });

      expect(existsSync(deadPidTmpDir)).toBe(true);
      expect(existsSync(path.join(deadPidTmpDir, 'prompt.md'))).toBe(true);
      expect(existsSync(completedTmpDir)).toBe(true);
      expect(existsSync(path.join(completedTmpDir, 'leftover.tmp'))).toBe(true);

      const container2 = composeRoot({
        metadataResolver: FAKE_METADATA_RESOLVER,
        repoRoot: root,
        scriptPath,
      });
      expect(container2.runRepository.findByUuid('dead-pid-uuid')?.status).toBe('running');
      expect(existsSync(completedTmpDir)).toBe(false);
    } finally {
      if (origTmpdir !== undefined) process.env.TMPDIR = origTmpdir;
      else delete process.env.TMPDIR;
    }
  });

  it('does not sweep tmp dirs for unknown UUIDs', () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-compose-')));
    const scriptPath = fakeScript(0);
    const origTmpdir = process.env.TMPDIR;
    delete process.env.TMPDIR;
    try {
      const tmpBase = path.join(root, '.ai-tmp');
      mkdirSync(tmpBase, { recursive: true });
      const unknownTmpDir = path.join(tmpBase, 'unknown-uuid-from-another-instance');
      mkdirSync(unknownTmpDir, { recursive: true });
      writeFileSync(path.join(unknownTmpDir, 'test.tmp'), 'active run from another repo');
      expect(existsSync(unknownTmpDir)).toBe(true);
      composeRoot({ metadataResolver: FAKE_METADATA_RESOLVER, repoRoot: root, scriptPath });
      expect(existsSync(unknownTmpDir)).toBe(true);
    } finally {
      if (origTmpdir !== undefined) process.env.TMPDIR = origTmpdir;
      else delete process.env.TMPDIR;
    }
  });

  it('exposes runValidation use case', () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-compose-')));
    const scriptPath = fakeScript(0);
    const c = composeRoot({ metadataResolver: FAKE_METADATA_RESOLVER, repoRoot: root, scriptPath });
    expect(c.runValidation).toBeDefined();
    expect(typeof c.runValidation.execute).toBe('function');
  });

  it('exposes loopRepository and validateFixLoop', () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-compose-')));
    writeFileSync(
      path.join(root, '.ai-orchestrator.json'),
      JSON.stringify({
        validation: { commands: ['echo ok'], timeout: 60 },
        phases: {
          skip: [],
          reviewFix: { maxIterations: 3 },
          implement: { maxIterations: 3 },
        },
        timeouts: { readyMaxDays: 7, invocationMaxMinutes: 30 },
        agent: {
          defaultProfile: 'test',
          profiles: {
            test: { runtime: 'opencode', provider: 'test', model: 'test', timeoutMinutes: 1 },
          },
          phaseProfiles: {
            'whole-pr-review': { profile: 'test' },
            'fix-review': { profile: 'test' },
            'fix-validate': { profile: 'test' },
          },
        },
      }),
    );
    const c = composeRoot({
      metadataResolver: FAKE_METADATA_RESOLVER,
      repoRoot: root,
      scriptPath: '/dev/null',
      runStartupSweeps: false,
    });
    expect(c.loopRepository).toBeDefined();
    expect(c.validateFixLoop).toBeDefined();
    expect(typeof c.validateFixLoop!.execute).toBe('function');
  });

  it('exposes runExecutor and phaseRegistry on the container', () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-compose-')));
    writeFileSync(
      path.join(root, '.ai-orchestrator.json'),
      JSON.stringify({
        validation: { commands: ['echo ok'], timeout: 60 },
        phases: {
          skip: [],
          reviewFix: { maxIterations: 3 },
          implement: { maxIterations: 3 },
        },
        timeouts: { readyMaxDays: 7, invocationMaxMinutes: 30 },
        agent: {
          defaultProfile: 'test',
          profiles: {
            test: { runtime: 'opencode', provider: 'test', model: 'test', timeoutMinutes: 1 },
          },
          phaseProfiles: {
            'whole-pr-review': { profile: 'test' },
            'fix-review': { profile: 'test' },
          },
        },
      }),
    );
    const c = composeRoot({
      metadataResolver: FAKE_METADATA_RESOLVER,
      repoRoot: root,
      scriptPath: '/dev/null',
      runStartupSweeps: false,
    });
    expect(c.runExecutor).toBeDefined();
    expect(c.phaseRegistry).toBeDefined();
    expect(c.runExecutor).toBeInstanceOf(RunExecutor);
    expect(c.phaseRegistry.get(PhaseName('read_issue'))).toBeDefined();
    expect(typeof c.phaseRegistry.get(PhaseName('read_issue'))!.run).toBe('function');

    // Verify handlers are real implementations, not HandlerNotWiredError stubs
    const readIssueHandler = c.phaseRegistry.get(PhaseName('read_issue'));
    expect(readIssueHandler).toBeDefined();
    expect(readIssueHandler).toBeInstanceOf(ReadIssueHandler);

    // Verify all canonical lean phases have handlers registered and are real
    // implementations (not HandlerNotWiredError stubs)
    const handlerClasses: Record<string, unknown> = {
      read_issue: ReadIssueHandler,
      'plan-design': PlanDesignHandler,
      implement: ImplementHandler,
      validate: ValidateHandler,
      'spec-review': SpecReviewHandler,
      'quality-review': QualityReviewHandler,
      'fix-review': FixReviewHandler,
      'follow-up-review': FollowUpReviewHandler,
      compound: CompoundHandler,
      'create-pr': CreatePrHandler,
      'wait-merge': WaitMergeHandler,
    };
    for (const [phase, HandlerClass] of Object.entries(handlerClasses)) {
      const handler = c.phaseRegistry.get(PhaseName(phase));
      expect(handler).toBeDefined();
      expect(handler).toBeInstanceOf(HandlerClass as new (...args: never[]) => object);
    }
  });

  it('read_issue handler does not throw HandlerNotWiredError', async () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-compose-')));
    writeFileSync(
      path.join(root, '.ai-orchestrator.json'),
      JSON.stringify({
        validation: { commands: ['echo ok'], timeout: 60 },
        phases: {
          skip: [],
        },
        timeouts: { readyMaxDays: 7, invocationMaxMinutes: 30 },
        agent: {
          defaultProfile: 'test',
          profiles: {
            test: { runtime: 'opencode', provider: 'test', model: 'test', timeoutMinutes: 1 },
          },
          phaseProfiles: {
            'spec-review': { profile: 'test' },
            'fix-review': { profile: 'test' },
          },
        },
      }),
    );
    const c = composeRoot({
      metadataResolver: FAKE_METADATA_RESOLVER,
      repoRoot: root,
      scriptPath: '/dev/null',
      runStartupSweeps: false,
    });
    const handler = c.phaseRegistry.get(PhaseName('read_issue'));
    expect(handler).toBeDefined();
    // The handler should NOT be a HandlerNotWiredError stub
    expect(handler).toBeInstanceOf(ReadIssueHandler);
  });

  it('exposes a buildPrReviewPoller factory', () => {
    const c = composeRoot({
      metadataResolver: FAKE_METADATA_RESOLVER,
      repoRoot: trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-compose-'))),
      dbPath: ':memory:',
    });
    expect(typeof c.buildPrReviewPoller).toBe('function');
  });

  it(
    'wires processOnePass to ProcessPrReviewComments (no stub throw)',
    { timeout: 15000 },
    async () => {
      const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-compose-')));
      writeFileSync(
        path.join(root, '.ai-orchestrator.json'),
        JSON.stringify({
          validation: { commands: ['echo ok'], timeout: 60 },
          phases: {
            skip: [],
            reviewFix: { maxIterations: 3 },
            implement: { maxIterations: 3 },
          },
          timeouts: { readyMaxDays: 7, invocationMaxMinutes: 30 },
          agent: {
            defaultProfile: 'test',
            profiles: {
              test: { runtime: 'opencode', provider: 'test', model: 'test', timeoutMinutes: 1 },
            },
            phaseProfiles: {
              'post-pr-review': { profile: 'test' },
            },
          },
        }),
      );
      const c = composeRoot({
        metadataResolver: FAKE_METADATA_RESOLVER,
        repoRoot: root,
        scriptPath: '/dev/null',
        runStartupSweeps: false,
      });
      const poller = c.buildPrReviewPoller({
        maxPolls: 1,
        pollIntervalMs: 1000,
        readyMaxDays: 7,
        phaseStartedAt: new Date(),
      });
      const deps = (poller as unknown as { deps: PrReviewPollerDeps }).deps;
      // Intentional white-box: PrReviewPoller does not expose `deps` on its public
      // surface. We cast to the internal shape to assert the M6-05 wiring contract
      // (processOnePass delegates to ProcessPrReviewComments, not a stub throw).
      // If PrReviewPoller's internal field naming changes, this test must be
      // updated to match the new shape.
      await expect(
        deps.processOnePass({
          runId: RunId('test'),
          repoId: RepositoryId('o/r'),
          repoFullName: 'o/r',
          prNumber: 1,
          cwd: root,
          phaseId: PhaseName('post-pr-review'),
          pollNumber: 1,
        }),
      ).rejects.not.toThrow('processOnePass not wired — wire ProcessPrReviewComments in M6-05');
    },
  );

  it('throws ConfigError when buildPrReviewPoller is called without agent config', () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-compose-')));
    const c = composeRoot({
      metadataResolver: FAKE_METADATA_RESOLVER,
      repoRoot: root,
      scriptPath: '/dev/null',
      runStartupSweeps: false,
    });
    expect(() =>
      c.buildPrReviewPoller({
        maxPolls: 1,
        pollIntervalMs: 1000,
        readyMaxDays: 7,
        phaseStartedAt: new Date(),
      }),
    ).toThrow(/agent config required/);
  });

  it('exposes cancelRun use case', () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-compose-')));
    const scriptPath = fakeScript(0);
    const c = composeRoot({ metadataResolver: FAKE_METADATA_RESOLVER, repoRoot: root, scriptPath });
    expect(c.cancelRun).toBeDefined();
    expect(typeof c.cancelRun.execute).toBe('function');
  });

  it('exposes stepRepository backed by SQLite persistence', () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-compose-')));
    const scriptPath = fakeScript(0);
    const c = composeRoot({ metadataResolver: FAKE_METADATA_RESOLVER, repoRoot: root, scriptPath });

    const step: Step = {
      id: 'test-step-1',
      runId: 'test-run-uuid',
      phaseId: 'implement',
      index: 0,
      title: 'Test Step 1',
      status: 'success',
      startedAt: new Date('2026-06-01T00:00:00Z'),
      completedAt: new Date('2026-06-01T01:00:00Z'),
      revertCounts: {},
    };

    c.stepRepository.upsert(step);

    const steps = c.stepRepository.listForRun('test-run-uuid');
    expect(steps).toHaveLength(1);
    expect(steps[0].id).toBe('test-step-1');
    expect(steps[0].runId).toBe('test-run-uuid');
    expect(steps[0].status).toBe('success');
    expect(steps[0].startedAt).toBeDefined();
    expect(steps[0].completedAt).toBeDefined();

    // Verify SQLite persistence by creating a second container with the same db
    const c2 = composeRoot({
      metadataResolver: FAKE_METADATA_RESOLVER,
      repoRoot: root,
      scriptPath,
    });
    const steps2 = c2.stepRepository.listForRun('test-run-uuid');
    expect(steps2).toHaveLength(1);
    expect(steps2[0].id).toBe('test-step-1');
  });

  it('exposes resumeRun and retryFailedPhase use cases', () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-compose-')));
    const scriptPath = fakeScript(0);
    const c = composeRoot({ metadataResolver: FAKE_METADATA_RESOLVER, repoRoot: root, scriptPath });
    expect(c.resumeRun).toBeDefined();
    expect(typeof c.resumeRun.execute).toBe('function');
    expect(c.retryFailedPhase).toBeDefined();
    expect(typeof c.retryFailedPhase.execute).toBe('function');
  });

  it('cancelRun git dep is a GitWorktreeAdapter instance', () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-compose-')));
    const scriptPath = fakeScript(0);
    const c = composeRoot({ metadataResolver: FAKE_METADATA_RESOLVER, repoRoot: root, scriptPath });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((c.cancelRun as any).deps.git).toBeInstanceOf(GitWorktreeAdapter);
  });

  it('cancelRun cancels a running run in the DB', async () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-compose-')));
    const scriptPath = fakeScript(0);
    const dbPath = path.join(root, '.ai-runs', 'orchestrator.sqlite');
    const db = openDatabase(dbPath);
    applyMigrations(db);
    db.prepare(
      `INSERT INTO runs (uuid, display_id, issue_number, type, status, completed_phases, skipped_phases, started_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'cancel-test-uuid',
      'issue-42-20260601-000000',
      42,
      'issue_to_pr',
      'running',
      '[]',
      '[]',
      new Date().toISOString(),
    );
    db.close();

    const c = composeRoot({ metadataResolver: FAKE_METADATA_RESOLVER, repoRoot: root, scriptPath });
    await c.cancelRun.execute({ runId: RunId('cancel-test-uuid'), reason: 'test cancellation' });
    const run = c.runRepository.findByUuid('cancel-test-uuid');
    expect(run?.status).toBe('cancelled');
    expect(run?.failureReason).toBe('test cancellation');
    expect(run?.currentPhase).toBeUndefined();
  });

  it('cancelRun findCwd resolves from displayId', () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-compose-')));
    const scriptPath = fakeScript(0);
    const dbPath = path.join(root, '.ai-runs', 'orchestrator.sqlite');
    const db = openDatabase(dbPath);
    applyMigrations(db);
    db.prepare(
      `INSERT INTO runs (uuid, display_id, issue_number, type, status, completed_phases, skipped_phases, started_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'findcwd-test-uuid',
      'issue-99-20260601-000000',
      99,
      'issue_to_pr',
      'running',
      '[]',
      '[]',
      new Date().toISOString(),
    );
    db.close();

    const c = composeRoot({ metadataResolver: FAKE_METADATA_RESOLVER, repoRoot: root, scriptPath });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cwd = (c.cancelRun as any).deps.findCwd('findcwd-test-uuid' as RunId);
    expect(cwd).toContain('issue-99');
  });

  it('cancelRun findStartCommitSha reads from run record', () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-compose-')));
    const scriptPath = fakeScript(0);
    const dbPath = path.join(root, '.ai-runs', 'orchestrator.sqlite');
    const db = openDatabase(dbPath);
    applyMigrations(db);
    db.prepare(
      `INSERT INTO runs (uuid, display_id, issue_number, type, status, completed_phases, skipped_phases, started_at, start_commit_sha)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'startsha-test-uuid',
      'issue-77-20260601-000000',
      77,
      'issue_to_pr',
      'running',
      '[]',
      '[]',
      new Date().toISOString(),
      'abc123def456',
    );
    db.close();

    const c = composeRoot({ metadataResolver: FAKE_METADATA_RESOLVER, repoRoot: root, scriptPath });
    const run = c.runRepository.findByUuid('startsha-test-uuid');
    expect(run?.startCommitSha).toBe('abc123def456');
  });

  it('exposes git adapter on the container', () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-compose-')));
    const scriptPath = fakeScript(0);
    const c = composeRoot({ metadataResolver: FAKE_METADATA_RESOLVER, repoRoot: root, scriptPath });
    expect(c.git).toBeInstanceOf(GitWorktreeAdapter);
    expect(
      (c.git as unknown as { excludePatterns: readonly string[] }).excludePatterns,
    ).toBeDefined();
    expect(
      (c.git as unknown as { excludePatterns: readonly string[] }).excludePatterns.length,
    ).toBeGreaterThan(0);
  });

  it('exposes workerRegistry and workerLoopDeps on the container when agent config is present', () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'compose-wreg-')));
    const dbPath = path.join(root, 'test.db');
    writeFileSync(
      path.join(root, '.ai-orchestrator.json'),
      JSON.stringify({
        validation: { commands: ['echo ok'], timeout: 60 },
        phases: {
          skip: [],
          reviewFix: { maxIterations: 3, blockOnSeverity: 'medium' },
          implement: { maxIterations: 3 },
        },
        timeouts: { readyMaxDays: 7, invocationMaxMinutes: 30 },
        agent: {
          defaultProfile: 'test',
          profiles: {
            test: { runtime: 'opencode', provider: 'test', model: 'test', timeoutMinutes: 1 },
          },
          phaseProfiles: {
            'whole-pr-review': { profile: 'test' },
            'fix-review': { profile: 'test' },
          },
        },
      }),
    );
    const container = composeRoot({
      metadataResolver: FAKE_METADATA_RESOLVER,
      repoRoot: root,
      scriptPath: '/dev/null',
      dbPath,
      repoFullName: 'owner/repo',
      runStartupSweeps: false,
    });
    expect(container.workerRegistry).toBeDefined();
    expect(container.workerLoopDeps).toBeDefined();
  });

  it('workerLoopDeps.prepareWorktree calls git.createWorktree and updates startCommitSha on the run record', async () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'compose-prepare-wt-')));
    writeFileSync(
      path.join(root, '.ai-orchestrator.json'),
      JSON.stringify({
        validation: { commands: ['echo ok'], timeout: 60 },
        phases: {
          skip: [],
          reviewFix: { maxIterations: 3, blockOnSeverity: 'medium' },
          implement: { maxIterations: 3 },
        },
        timeouts: { readyMaxDays: 7, invocationMaxMinutes: 30 },
        agent: {
          defaultProfile: 'test',
          profiles: {
            test: { runtime: 'opencode', provider: 'test', model: 'test', timeoutMinutes: 1 },
          },
          phaseProfiles: {
            'whole-pr-review': { profile: 'test' },
            'fix-review': { profile: 'test' },
          },
        },
      }),
    );
    const container = composeRoot({
      metadataResolver: FAKE_METADATA_RESOLVER,
      repoRoot: root,
      scriptPath: '/dev/null',
      repoFullName: 'owner/repo',
      runStartupSweeps: false,
    });
    expect(container.workerLoopDeps).toBeDefined();

    // Seed a run row so prepareWorktree can find it via findByUuid
    container.runRepository.insertIfNoActive({
      uuid: 'prepare-wt-uuid',
      displayId: 'issue-71-20260622-000000',
      repoId: RepositoryId('owner/repo'),
      issueNumber: 71,
      type: 'issue_to_pr',
      status: 'running',
      completedPhases: [],
      skippedPhases: [],
      startedAt: new Date(),
    });

    const createWorktreeSpy = vi
      .spyOn(GitWorktreeAdapter.prototype, 'createWorktree')
      .mockResolvedValue(undefined);
    vi.spyOn(GitWorktreeAdapter.prototype, 'seedArtifactExcludes').mockResolvedValue(undefined);
    const headCommitShaSpy = vi
      .spyOn(GitWorktreeAdapter.prototype, 'headCommitSha')
      .mockResolvedValue('feedfacefeedfacefeedfacefeedfacefeedface');

    const ac = new AbortController();
    const result = await container.workerLoopDeps!(RepositoryId('owner/repo')).prepareWorktree({
      repoId: RepositoryId('owner/repo'),
      runId: RunId('prepare-wt-uuid'),
      signal: ac.signal,
    });

    expect(createWorktreeSpy).toHaveBeenCalledOnce();
    expect(createWorktreeSpy.mock.calls[0][0]).toMatchObject({
      worktreePath: path.join(root, '.ai-worktrees', 'issue-71'),
      branch: 'ai/issue-71',
    });
    expect(headCommitShaSpy).toHaveBeenCalledOnce();

    const updated = container.runRepository.findByUuid('prepare-wt-uuid');
    expect(updated?.startCommitSha).toBe('feedfacefeedfacefeedfacefeedfacefeedface');
    expect(result.cwd).toBe(path.join(root, '.ai-worktrees', 'issue-71'));

    createWorktreeSpy.mockRestore();
    headCommitShaSpy.mockRestore();
    vi.restoreAllMocks();
  });

  it('workerLoopDeps.prepareWorktree preserves existing startCommitSha and uses it as baseBranch (#1224)', async () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'compose-prepare-wt-sha-')));
    writeFileSync(
      path.join(root, '.ai-orchestrator.json'),
      JSON.stringify({
        validation: { commands: ['echo ok'], timeout: 60 },
        phases: {
          skip: [],
          reviewFix: { maxIterations: 3, blockOnSeverity: 'medium' },
          implement: { maxIterations: 3 },
        },
        timeouts: { readyMaxDays: 7, invocationMaxMinutes: 30 },
        agent: {
          defaultProfile: 'test',
          profiles: {
            test: { runtime: 'opencode', provider: 'test', model: 'test', timeoutMinutes: 1 },
          },
          phaseProfiles: {
            'whole-pr-review': { profile: 'test' },
            'fix-review': { profile: 'test' },
          },
        },
      }),
    );
    const container = composeRoot({
      metadataResolver: FAKE_METADATA_RESOLVER,
      repoRoot: root,
      scriptPath: '/dev/null',
      repoFullName: 'owner/repo',
      runStartupSweeps: false,
    });
    expect(container.workerLoopDeps).toBeDefined();

    const existingSha = '1111222233334444555566667777888899990000';
    container.runRepository.insertIfNoActive({
      uuid: 'prepare-wt-existing-sha-uuid',
      displayId: 'issue-72-20260622-000000',
      repoId: RepositoryId('owner/repo'),
      issueNumber: 72,
      type: 'issue_to_pr',
      status: 'running',
      baseBranch: 'release/batch-1',
      startCommitSha: existingSha,
      completedPhases: [],
      skippedPhases: [],
      startedAt: new Date(),
    });

    const createWorktreeSpy = vi
      .spyOn(GitWorktreeAdapter.prototype, 'createWorktree')
      .mockResolvedValue(undefined);
    vi.spyOn(GitWorktreeAdapter.prototype, 'seedArtifactExcludes').mockResolvedValue(undefined);
    const fetchSpy = vi.spyOn(GitWorktreeAdapter.prototype, 'fetch').mockResolvedValue(undefined);
    const headCommitShaSpy = vi
      .spyOn(GitWorktreeAdapter.prototype, 'headCommitSha')
      .mockResolvedValue('unexpected-different-sha');

    const ac = new AbortController();
    const result = await container.workerLoopDeps!(RepositoryId('owner/repo')).prepareWorktree({
      repoId: RepositoryId('owner/repo'),
      runId: RunId('prepare-wt-existing-sha-uuid'),
      signal: ac.signal,
    });

    expect(fetchSpy).toHaveBeenCalledWith(root, 'origin', 'release/batch-1');
    expect(createWorktreeSpy).toHaveBeenCalledOnce();
    expect(createWorktreeSpy.mock.calls[0][0]).toMatchObject({
      worktreePath: path.join(root, '.ai-worktrees', 'issue-72'),
      branch: 'ai/issue-72',
      baseBranch: existingSha,
    });
    expect(headCommitShaSpy).not.toHaveBeenCalled();

    const updated = container.runRepository.findByUuid('prepare-wt-existing-sha-uuid');
    expect(updated?.startCommitSha).toBe(existingSha);
    expect(result.cwd).toBe(path.join(root, '.ai-worktrees', 'issue-72'));

    createWorktreeSpy.mockRestore();
    headCommitShaSpy.mockRestore();
    fetchSpy.mockRestore();
    vi.restoreAllMocks();
  });

  it('workerLoopDeps.prepareWorktree bases a new run off origin/<branch>, not a same-named stale local branch', async () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'compose-prepare-wt-stale-')));
    writeFileSync(
      path.join(root, '.ai-orchestrator.json'),
      JSON.stringify({
        validation: { commands: ['echo ok'], timeout: 60 },
        phases: {
          skip: [],
          reviewFix: { maxIterations: 3, blockOnSeverity: 'medium' },
          implement: { maxIterations: 3 },
        },
        timeouts: { readyMaxDays: 7, invocationMaxMinutes: 30 },
        agent: {
          defaultProfile: 'test',
          profiles: {
            test: { runtime: 'opencode', provider: 'test', model: 'test', timeoutMinutes: 1 },
          },
          phaseProfiles: {
            'whole-pr-review': { profile: 'test' },
            'fix-review': { profile: 'test' },
          },
        },
      }),
    );
    const container = composeRoot({
      metadataResolver: FAKE_METADATA_RESOLVER,
      repoRoot: root,
      scriptPath: '/dev/null',
      repoFullName: 'owner/repo',
      runStartupSweeps: false,
    });
    expect(container.workerLoopDeps).toBeDefined();

    // New run, no startCommitSha pinned yet: the local repo happens to have a
    // long-lived local branch of the exact same name as the batch base
    // branch, left over from when the batch was created, stale at an old
    // commit while the remote has since moved on via GitHub-merged PRs.
    container.runRepository.insertIfNoActive({
      uuid: 'prepare-wt-stale-local-uuid',
      displayId: 'issue-427-20260622-000000',
      repoId: RepositoryId('owner/repo'),
      issueNumber: 427,
      type: 'issue_to_pr',
      status: 'running',
      baseBranch: 'release/batch-stale',
      completedPhases: [],
      skippedPhases: [],
      startedAt: new Date(),
    });

    const staleLocalSha = 'aaaa111122223333444455556666777788889999';
    const freshRemoteSha = 'bbbb111122223333444455556666777788889999';

    const createWorktreeSpy = vi
      .spyOn(GitWorktreeAdapter.prototype, 'createWorktree')
      .mockResolvedValue(undefined);
    vi.spyOn(GitWorktreeAdapter.prototype, 'seedArtifactExcludes').mockResolvedValue(undefined);
    const fetchSpy = vi.spyOn(GitWorktreeAdapter.prototype, 'fetch').mockResolvedValue(undefined);
    const resolveRefSpy = vi
      .spyOn(GitWorktreeAdapter.prototype, 'resolveRef')
      .mockImplementation(async (_cwd, ref) =>
        ref === 'origin/release/batch-stale' ? freshRemoteSha : staleLocalSha,
      );
    const headCommitShaSpy = vi
      .spyOn(GitWorktreeAdapter.prototype, 'headCommitSha')
      .mockResolvedValue(freshRemoteSha);

    const ac = new AbortController();
    await container.workerLoopDeps!(RepositoryId('owner/repo')).prepareWorktree({
      repoId: RepositoryId('owner/repo'),
      runId: RunId('prepare-wt-stale-local-uuid'),
      signal: ac.signal,
    });

    expect(fetchSpy).toHaveBeenCalledWith(root, 'origin', 'release/batch-stale');
    expect(resolveRefSpy).toHaveBeenCalledWith(root, 'origin/release/batch-stale');
    expect(createWorktreeSpy).toHaveBeenCalledOnce();
    expect(createWorktreeSpy.mock.calls[0][0]).toMatchObject({
      worktreePath: path.join(root, '.ai-worktrees', 'issue-427'),
      branch: 'ai/issue-427',
      // Must resolve the worktree base off the fresh remote-tracking ref,
      // never the bare branch name (which would silently prefer a stale
      // same-named local branch if one exists).
      baseBranch: 'origin/release/batch-stale',
    });

    createWorktreeSpy.mockRestore();
    headCommitShaSpy.mockRestore();
    fetchSpy.mockRestore();
    resolveRefSpy.mockRestore();
    vi.restoreAllMocks();
  });

  it('recovers a resumed null baseline from the base branch before creating the worktree', async () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'compose-resume-wt-')));
    writeFileSync(
      path.join(root, '.ai-orchestrator.json'),
      JSON.stringify({
        validation: { commands: ['echo ok'], timeout: 60 },
        phases: {
          skip: [],
          reviewFix: { maxIterations: 3, blockOnSeverity: 'medium' },
          implement: { maxIterations: 3 },
        },
        timeouts: { readyMaxDays: 7, invocationMaxMinutes: 30 },
        agent: {
          defaultProfile: 'test',
          profiles: {
            test: { runtime: 'opencode', provider: 'test', model: 'test', timeoutMinutes: 1 },
          },
          phaseProfiles: {
            'whole-pr-review': { profile: 'test' },
            'fix-review': { profile: 'test' },
          },
        },
      }),
    );
    const container = composeRoot({
      metadataResolver: FAKE_METADATA_RESOLVER,
      repoRoot: root,
      scriptPath: '/dev/null',
      repoFullName: 'owner/repo',
      runStartupSweeps: false,
    });
    const runUuid = 'prepare-wt-resume-uuid';
    container.runRepository.insertIfNoActive({
      uuid: runUuid,
      displayId: 'issue-73-20260622-000000',
      repoId: RepositoryId('owner/repo'),
      issueNumber: 73,
      type: 'issue_to_pr',
      status: 'failed',
      baseBranch: 'release/batch-1',
      completedPhases: [],
      skippedPhases: [],
      startedAt: new Date(),
    });
    const resolvedSha = '2222333344445555666677778888999900001111';
    const resolveRefSpy = vi
      .spyOn(GitWorktreeAdapter.prototype, 'resolveRef')
      .mockImplementation(async (_cwd, ref) =>
        ref === 'origin/release/batch-1' ? resolvedSha : undefined,
      );
    const createWorktreeSpy = vi
      .spyOn(GitWorktreeAdapter.prototype, 'createWorktree')
      .mockResolvedValue(undefined);
    vi.spyOn(GitWorktreeAdapter.prototype, 'seedArtifactExcludes').mockResolvedValue(undefined);
    const headCommitShaSpy = vi.spyOn(GitWorktreeAdapter.prototype, 'headCommitSha');

    const result = await container.workerLoopDeps!(RepositoryId('owner/repo')).prepareWorktree({
      repoId: RepositoryId('owner/repo'),
      runId: RunId(runUuid),
      signal: new AbortController().signal,
      resumeDisposition: 'reset_to_baseline',
    });

    expect(resolveRefSpy).toHaveBeenCalledWith(root, 'origin/release/batch-1');
    expect(createWorktreeSpy).toHaveBeenCalledWith(
      expect.objectContaining({ baseBranch: resolvedSha }),
    );
    expect(headCommitShaSpy).not.toHaveBeenCalled();
    expect(container.runRepository.findByUuid(runUuid)?.startCommitSha).toBe(resolvedSha);
    expect(result.cwd).toBe(path.join(root, '.ai-worktrees', 'issue-73'));
    vi.restoreAllMocks();
  });

  it('does not create a resumed worktree when recovered baseline persistence fails', async () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'compose-resume-wt-fail-')));
    writeFileSync(
      path.join(root, '.ai-orchestrator.json'),
      JSON.stringify({
        validation: { commands: ['echo ok'], timeout: 60 },
        phases: {
          skip: [],
          reviewFix: { maxIterations: 3, blockOnSeverity: 'medium' },
          implement: { maxIterations: 3 },
        },
        timeouts: { readyMaxDays: 7, invocationMaxMinutes: 30 },
        agent: {
          defaultProfile: 'test',
          profiles: {
            test: { runtime: 'opencode', provider: 'test', model: 'test', timeoutMinutes: 1 },
          },
          phaseProfiles: {
            'whole-pr-review': { profile: 'test' },
            'fix-review': { profile: 'test' },
          },
        },
      }),
    );
    const container = composeRoot({
      metadataResolver: FAKE_METADATA_RESOLVER,
      repoRoot: root,
      scriptPath: '/dev/null',
      repoFullName: 'owner/repo',
      runStartupSweeps: false,
    });
    const runUuid = 'prepare-wt-resume-persist-failure-uuid';
    container.runRepository.insertIfNoActive({
      uuid: runUuid,
      displayId: 'issue-74-20260622-000000',
      repoId: RepositoryId('owner/repo'),
      issueNumber: 74,
      type: 'issue_to_pr',
      status: 'failed',
      baseBranch: 'release/batch-1',
      completedPhases: [],
      skippedPhases: [],
      startedAt: new Date(),
    });
    const resolvedSha = '3333444455556666777788889999000011112222';
    const resolveRefSpy = vi
      .spyOn(GitWorktreeAdapter.prototype, 'resolveRef')
      .mockImplementation(async (_cwd, ref) =>
        ref === 'origin/release/batch-1' ? resolvedSha : undefined,
      );
    const createWorktreeSpy = vi
      .spyOn(GitWorktreeAdapter.prototype, 'createWorktree')
      .mockResolvedValue(undefined);
    vi.spyOn(GitWorktreeAdapter.prototype, 'seedArtifactExcludes').mockResolvedValue(undefined);
    vi.spyOn(container.runRepository, 'update').mockImplementation(() => {
      throw new Error('database unavailable');
    });

    await expect(
      container.workerLoopDeps!(RepositoryId('owner/repo')).prepareWorktree({
        repoId: RepositoryId('owner/repo'),
        runId: RunId(runUuid),
        signal: new AbortController().signal,
        resumeDisposition: 'reset_to_baseline',
      }),
    ).rejects.toThrow(
      `failed to persist recovered startCommitSha ${resolvedSha}: database unavailable`,
    );

    expect(resolveRefSpy).toHaveBeenCalledWith(root, 'origin/release/batch-1');
    expect(createWorktreeSpy).not.toHaveBeenCalled();
    expect(container.runRepository.findByUuid(runUuid)?.startCommitSha).toBeUndefined();
    vi.restoreAllMocks();
  });

  it('buildRunContext populates promptsRoot and expectedBranch from repoRoot and issueNumber', () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-compose-')));
    writeFileSync(
      path.join(root, '.ai-orchestrator.json'),
      JSON.stringify({
        validation: { commands: ['echo ok'], timeout: 60 },
        phases: {
          skip: [],
          reviewFix: { maxIterations: 3, blockOnSeverity: 'medium' },
          implement: { maxIterations: 3 },
        },
        timeouts: { readyMaxDays: 7, invocationMaxMinutes: 30 },
        agent: {
          defaultProfile: 'test',
          profiles: {
            test: { runtime: 'opencode', provider: 'test', model: 'test', timeoutMinutes: 1 },
          },
          phaseProfiles: {
            'whole-pr-review': { profile: 'test' },
            'fix-review': { profile: 'test' },
          },
        },
      }),
    );
    const scriptPath = fakeScript(0);
    const c = composeRoot({ metadataResolver: FAKE_METADATA_RESOLVER, repoRoot: root, scriptPath });
    // buildRunContext is only present when agent config loaded
    expect(c.buildRunContext).toBeDefined();
    const fakeRun = {
      uuid: '550e8400-e29b-41d4-a716-446655440042',
      displayId: 'issue-42-20260622-120000',
      issueNumber: 42,
      type: 'issue_to_pr' as const,
      status: 'running' as const,
      completedPhases: [],
      skippedPhases: [],
      startedAt: new Date(),
    };
    const ctx = c.buildRunContext!(fakeRun);
    expect(ctx.promptsRoot).toBe(path.join(root, 'prompts'));
    expect(ctx.expectedBranch).toBe('ai/issue-42');
    expect(ctx.cwd).toBe(path.join(root, '.ai-worktrees', 'issue-42'));
  });

  it('passes release-batch issue scope into run contexts and leaves standalone runs unscoped', () => {
    const root = trackDir(() =>
      mkdtempSync(path.join(os.tmpdir(), 'ai-orch-compose-batch-scope-')),
    );
    writeFileSync(
      path.join(root, '.ai-orchestrator.json'),
      JSON.stringify({
        validation: { commands: ['echo ok'], timeout: 60 },
        phases: { skip: [], reviewFix: { maxIterations: 3 }, implement: { maxIterations: 3 } },
        timeouts: { readyMaxDays: 7, invocationMaxMinutes: 30 },
        agent: {
          defaultProfile: 'test',
          profiles: {
            test: { runtime: 'opencode', provider: 'test', model: 'test', timeoutMinutes: 1 },
          },
          phaseProfiles: {
            'whole-pr-review': { profile: 'test' },
            'fix-review': { profile: 'test' },
          },
        },
      }),
    );

    const c = composeRoot({
      metadataResolver: FAKE_METADATA_RESOLVER,
      repoRoot: root,
      scriptPath: fakeScript(0),
    });
    expect(c.buildRunContext).toBeDefined();

    const batchRun = createRun({
      uuid: '550e8400-e29b-41d4-a716-446655440050',
      displayId: 'issue-42-batch',
      repoId: RepositoryId('owner/repo'),
      issueNumber: 42,
      startedAt: new Date(),
    });
    c.runRepository.insertIfNoActive(batchRun);
    c.releaseBatchRepository.insert(
      createReleaseBatch({
        id: ReleaseBatchId('batch-context-scope'),
        repoId: RepositoryId('owner/repo'),
        sourceBranch: 'main',
        sourceStartSha: 'start-sha-1234567890abcdef1234567890abcdef',
        releaseBranch: 'release/context-scope',
        createdAt: new Date(),
        items: [
          { position: 1, issueNumber: 42, runUuid: batchRun.uuid, status: 'active' },
          { position: 2, issueNumber: 43, status: 'pending' },
          { position: 3, issueNumber: 44, status: 'pending' },
        ],
      }),
    );

    const batchContext = c.buildRunContext!(batchRun);
    expect(batchContext.batchIssueNumbers).toEqual([42, 43, 44]);

    const standaloneRun = createRun({
      uuid: '550e8400-e29b-41d4-a716-446655440051',
      displayId: 'issue-45-standalone',
      repoId: RepositoryId('owner/repo'),
      issueNumber: 45,
      startedAt: new Date(),
    });
    expect(c.buildRunContext!(standaloneRun).batchIssueNumbers).toBeUndefined();
  });

  it('buildRunContext is undefined when agent config is absent', () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-compose-noagent-')));
    writeFileSync(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n');
    const scriptPath = fakeScript(0);
    const c = composeRoot({ metadataResolver: FAKE_METADATA_RESOLVER, repoRoot: root, scriptPath });
    expect(c.buildRunContext).toBeUndefined();
  });

  describe('worktreeSetup behavior', () => {
    const fakeAgentConfig = {
      validation: { commands: ['echo ok'], timeout: 60 },
      phases: {
        skip: [],
        reviewFix: { maxIterations: 3 },
        implement: { maxIterations: 3 },
      },
      timeouts: { readyMaxDays: 7, invocationMaxMinutes: 30 },
      agent: {
        defaultProfile: 'test',
        profiles: {
          test: { runtime: 'opencode', provider: 'test', model: 'test', timeoutMinutes: 1 },
        },
        phaseProfiles: {
          'whole-pr-review': { profile: 'test' },
          'fix-review': { profile: 'test' },
        },
      },
    };

    it('runs pnpm install and pnpm -r build when feature branch has no WIP commits', async () => {
      const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-compose-')));
      writeFileSync(path.join(root, '.ai-orchestrator.json'), JSON.stringify(fakeAgentConfig));
      const scriptPath = fakeScript(0);
      const container = composeRoot({
        metadataResolver: FAKE_METADATA_RESOLVER,
        repoRoot: root,
        scriptPath,
      });

      const implementHandler = container.phaseRegistry.get(PhaseName('implement')) as unknown as {
        opts: {
          setup: (cwd: string) => Promise<{ ok: boolean; error?: string }>;
        };
      };
      const setup = implementHandler.opts.setup;
      expect(setup).toBeDefined();

      const logBetweenSpy = vi
        .spyOn(GitWorktreeAdapter.prototype, 'logBetween')
        .mockResolvedValue([]);
      const execSpy = vi.mocked(childProcess.execFileSync);
      execSpy.mockImplementation(() => '');

      const res = await setup('/some/cwd');
      expect(res).toEqual({ ok: true });

      // pnpm install always runs
      expect(execSpy).toHaveBeenCalledWith(
        'pnpm',
        ['install', '--frozen-lockfile'],
        expect.any(Object),
      );
      // pnpm -r build runs because there are no WIP commits
      expect(execSpy).toHaveBeenCalledWith(
        'pnpm',
        ['-r', 'run', '--if-present', 'build'],
        expect.any(Object),
      );

      logBetweenSpy.mockRestore();
      execSpy.mockRestore();
    });

    it('runs pnpm install but skips pnpm -r build when feature branch has WIP commits', async () => {
      const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-compose-')));
      writeFileSync(path.join(root, '.ai-orchestrator.json'), JSON.stringify(fakeAgentConfig));
      const scriptPath = fakeScript(0);
      const container = composeRoot({
        metadataResolver: FAKE_METADATA_RESOLVER,
        repoRoot: root,
        scriptPath,
      });

      const implementHandler = container.phaseRegistry.get(PhaseName('implement')) as unknown as {
        opts: {
          setup: (cwd: string) => Promise<{ ok: boolean; error?: string }>;
        };
      };
      const setup = implementHandler.opts.setup;
      expect(setup).toBeDefined();

      const logBetweenSpy = vi
        .spyOn(GitWorktreeAdapter.prototype, 'logBetween')
        .mockResolvedValue(['wip']);
      const execSpy = vi.mocked(childProcess.execFileSync);
      execSpy.mockImplementation(() => '');

      const res = await setup('/some/cwd');
      expect(res).toEqual({ ok: true });

      // pnpm install always runs
      expect(execSpy).toHaveBeenCalledWith(
        'pnpm',
        ['install', '--frozen-lockfile'],
        expect.any(Object),
      );
      // pnpm -r build is skipped because logBetween returned a commit
      expect(execSpy).not.toHaveBeenCalledWith(
        'pnpm',
        ['-r', 'run', '--if-present', 'build'],
        expect.any(Object),
      );

      logBetweenSpy.mockRestore();
      execSpy.mockRestore();
    });

    it('falls back to a fresh build (and logs a warning) when logBetween throws', async () => {
      const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-compose-')));
      writeFileSync(path.join(root, '.ai-orchestrator.json'), JSON.stringify(fakeAgentConfig));
      const scriptPath = fakeScript(0);
      const container = composeRoot({
        metadataResolver: FAKE_METADATA_RESOLVER,
        repoRoot: root,
        scriptPath,
      });

      const implementHandler = container.phaseRegistry.get(PhaseName('implement')) as unknown as {
        opts: {
          setup: (cwd: string) => Promise<{ ok: boolean; error?: string }>;
        };
      };
      const setup = implementHandler.opts.setup;
      expect(setup).toBeDefined();

      const logBetweenSpy = vi
        .spyOn(GitWorktreeAdapter.prototype, 'logBetween')
        .mockRejectedValue(new Error('fatal git error: broken repo'));
      const execSpy = vi.mocked(childProcess.execFileSync);
      execSpy.mockImplementation(() => '');
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const res = await setup('/some/cwd');
      expect(res).toEqual({ ok: true });

      // pnpm install always runs
      expect(execSpy).toHaveBeenCalledWith(
        'pnpm',
        ['install', '--frozen-lockfile'],
        expect.any(Object),
      );
      // pnpm -r build ALSO runs because logBetween threw — hasWip defaults to false
      expect(execSpy).toHaveBeenCalledWith(
        'pnpm',
        ['-r', 'run', '--if-present', 'build'],
        expect.any(Object),
      );
      // The swallowed error is logged at warn level so operators can diagnose
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('[implement setup] logBetween failed'),
      );
      expect(warnSpy.mock.calls[0]?.[0]).toContain('fatal git error: broken repo');

      logBetweenSpy.mockRestore();
      execSpy.mockRestore();
      warnSpy.mockRestore();
    });
  });

  describe('captureExecOutput', () => {
    it('returns stdout+stderr from execFileSync error with both streams', () => {
      const err = new Error('Command failed') as NodeJS.ErrnoException & {
        stdout?: string;
        stderr?: string;
      };
      err.stdout = 'stdout output\n';
      err.stderr = 'stderr output\n';
      expect(captureExecOutput(err)).toBe('stdout output\n\nstderr output\n');
    });

    it('returns stderr when stdout is empty', () => {
      const err = new Error('Command failed') as NodeJS.ErrnoException & {
        stdout?: string;
        stderr?: string;
      };
      err.stdout = '';
      err.stderr = 'stderr only\n';
      expect(captureExecOutput(err)).toBe('stderr only\n');
    });

    it('returns stdout when stderr is empty', () => {
      const err = new Error('Command failed') as NodeJS.ErrnoException & {
        stdout?: string;
        stderr?: string;
      };
      err.stdout = 'stdout only\n';
      err.stderr = '';
      expect(captureExecOutput(err)).toBe('stdout only\n');
    });

    it('adds newline separator when stdout lacks trailing newline', () => {
      const err = new Error('Command failed') as NodeJS.ErrnoException & {
        stdout?: string;
        stderr?: string;
      };
      err.stdout = 'error TS2322';
      err.stderr = 'error TS2345\n';
      expect(captureExecOutput(err)).toBe('error TS2322\nerror TS2345\n');
    });

    it('returns String(err) for non-execFileSync errors', () => {
      const err = new Error('generic error');
      expect(captureExecOutput(err)).toBe('Error: generic error');
    });
  });

  describe('targetRepoRoot', () => {
    it('derives runsDir from targetRepoRoot when set', () => {
      const repoRoot = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-target-')));
      const target = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-target-other-')));
      const scriptPath = fakeScript(0);
      const container = composeRoot({
        metadataResolver: FAKE_METADATA_RESOLVER,
        repoRoot,
        scriptPath,
        targetRepoRoot: target,
      });
      expect(container.runsDir).toBe(path.join(target, '.ai-runs'));
    });

    it('falls back to repoRoot when targetRepoRoot is unset', () => {
      const repoRoot = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-target-fb-')));
      const scriptPath = fakeScript(0);
      const container = composeRoot({
        metadataResolver: FAKE_METADATA_RESOLVER,
        repoRoot,
        scriptPath,
      });
      expect(container.runsDir).toBe(path.join(repoRoot, '.ai-runs'));
    });
  });

  it('persistingEventBus dynamically resolves repoId for multi-repo isolation and wires background components', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const composeSource = fs.readFileSync(path.join(__dirname, '..', 'compose.ts'), 'utf-8');

    // Dynamic repoId resolution and caching in persistingEventBus
    expect(composeSource).toMatch(
      /let rId = runRepoIdCache\.get\(runUuid\);[\s\S]*?if \(rId === undefined\) \{[\s\S]*?const run = runRepository\.findByUuid\(runUuid\);[\s\S]*?runRepoIdCache\.set\(runUuid, rId\);/,
    );
    expect(composeSource).toMatch(/eventRepositoryCache\.get\(rId\)/);
    expect(composeSource).toMatch(/eventRepositoryFactory\(rId\)\.insert\(/);

    // buildPrReviewPoller uses persistingEventBus rather than bypassing through eventRepository.insert
    expect(composeSource).toMatch(
      /buildPrReviewPoller[\s\S]*?persistingEventBus\.publish\(runId,\s*\{\s*runId,\s*phase:\s*'post-pr-review',\s*level:\s*'warn',\s*type:\s*'post-pr-review\.build_verification_skipped'/,
    );
    expect(composeSource).toMatch(
      /buildPrReviewPoller[\s\S]*?persistingEventBus\.publish\(runId,\s*\{\s*runId,\s*phase:\s*'post-pr-review',\s*level:\s*'warn',\s*type:\s*'post-pr-review\.main_checkout_guard'/,
    );

    // Wired into RunExecutor
    expect(composeSource).toMatch(
      /runExecutor = new RunExecutor\(\{[\s\S]*?events: persistingEventBus/,
    );

    // Wired into buildContext (PhaseHandlerContext)
    expect(composeSource).toMatch(
      /const buildContext = \(run: Run\): PhaseHandlerContext => \{[\s\S]*?events: persistingEventBus/,
    );

    // Wired into WaitingRunsSweeper and OrphanedRunsSweeper builders
    expect(composeSource).toMatch(
      /const buildWaitingRunsSweeper = \(\) =>\s*new WaitingRunsSweeper\(\{[\s\S]*?eventBus: persistingEventBus/,
    );
    expect(composeSource).toMatch(
      /const buildOrphanedRunsSweeper = \(\) =>\s*new OrphanedRunsSweeper\(\{[\s\S]*?eventBus: persistingEventBus/,
    );

    // Returned in container export
    expect(composeSource).toMatch(/return \{[\s\S]*?eventBus:\s*persistingEventBus[\s\S]*?\};/);
  });

  it('persistingEventBus caches repoId lookup across publishes for the same runUuid', async () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'compose-persisting-bus-')));
    writeFileSync(
      path.join(root, '.ai-orchestrator.json'),
      JSON.stringify({
        validation: { commands: ['echo ok'], timeout: 60 },
        phases: {
          skip: [],
          reviewFix: { maxIterations: 3, blockOnSeverity: 'medium' },
          implement: { maxIterations: 3 },
        },
        timeouts: { readyMaxDays: 7, invocationMaxMinutes: 30 },
        agent: {
          defaultProfile: 'test',
          profiles: {
            test: { runtime: 'opencode', provider: 'test', model: 'test', timeoutMinutes: 1 },
          },
          phaseProfiles: {
            'whole-pr-review': { profile: 'test' },
            'fix-review': { profile: 'test' },
          },
        },
      }),
    );
    const container = composeRoot({
      metadataResolver: FAKE_METADATA_RESOLVER,
      repoRoot: root,
      scriptPath: '/dev/null',
      repoFullName: 'owner/repo',
      runStartupSweeps: false,
    });

    const runUuid = 'cache-test-run-uuid-1';
    container.runRepository.insertIfNoActive({
      uuid: runUuid,
      displayId: 'R-001',
      issueNumber: 1,
      type: 'issue_to_pr',
      status: 'running',
      repoId: RepositoryId('owner/repo'),
      completedPhases: [],
      skippedPhases: [],
      startedAt: new Date(),
    });

    const runRecord = container.runRepository.findByUuid(runUuid)!;
    const ctx = container.buildRunContext!(runRecord);
    const findByUuidSpy = vi.spyOn(container.runRepository, 'findByUuid');

    ctx.events.publish(runRecord.uuid, {
      level: 'info',
      type: 'step.started',
      message: 'test message 1',
      timestamp: new Date().toISOString(),
    });

    expect(findByUuidSpy).toHaveBeenCalledTimes(1);

    ctx.events.publish(runRecord.uuid, {
      level: 'info',
      type: 'step.completed',
      message: 'test message 2',
      timestamp: new Date().toISOString(),
    });

    // Should still be called only once due to runRepoIdCache
    expect(findByUuidSpy).toHaveBeenCalledTimes(1);

    const events = container.eventRepository.listByRunSince(runRecord.uuid);
    expect(events.length).toBeGreaterThanOrEqual(2);
  });

  it('persistingEventBus does not cache fallback repoId when run is not yet found, routing correctly once inserted', async () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'compose-bus-fallback-')));
    writeFileSync(
      path.join(root, '.ai-orchestrator.json'),
      JSON.stringify({
        validation: { commands: ['echo ok'], timeout: 60 },
        phases: {
          skip: [],
          reviewFix: { maxIterations: 3, blockOnSeverity: 'medium' },
          implement: { maxIterations: 3 },
        },
        timeouts: { readyMaxDays: 7, invocationMaxMinutes: 30 },
        agent: {
          defaultProfile: 'test',
          profiles: {
            test: { runtime: 'opencode', provider: 'test', model: 'test', timeoutMinutes: 1 },
          },
          phaseProfiles: {
            'whole-pr-review': { profile: 'test' },
            'fix-review': { profile: 'test' },
          },
        },
      }),
    );
    const container = composeRoot({
      metadataResolver: FAKE_METADATA_RESOLVER,
      repoRoot: root,
      scriptPath: '/dev/null',
      repoFullName: 'owner/root-repo',
      runStartupSweeps: false,
    });

    const runUuid = 'pre-insert-run-uuid';
    const dummyRun = {
      uuid: runUuid,
      displayId: 'issue-2-20260622-120000',
      issueNumber: 2,
      type: 'issue_to_pr' as const,
      status: 'running' as const,
      completedPhases: [],
      skippedPhases: [],
      startedAt: new Date(),
    };
    const persistingEventBus = container.buildRunContext!(dummyRun).events;
    const findByUuidSpy = vi.spyOn(container.runRepository, 'findByUuid');

    // 1. Publish event BEFORE run exists in DB (console.error will log foreign key constraint error because run is not in DB)
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    persistingEventBus.publish(runUuid, {
      level: 'info',
      type: 'step.started',
      message: 'early event before db insert',
      timestamp: new Date().toISOString(),
    });

    expect(findByUuidSpy).toHaveBeenCalledTimes(1);

    // 2. Now insert the run with a specific sub-repo repoId
    const targetRepoId = RepositoryId('owner/sub-repo');
    container.runRepository.insertIfNoActive({
      uuid: runUuid,
      displayId: 'R-002',
      issueNumber: 2,
      type: 'issue_to_pr',
      status: 'running',
      repoId: targetRepoId,
      completedPhases: [],
      skippedPhases: [],
      startedAt: new Date(),
    });

    // 3. Publish event AFTER run exists in DB
    // If fallback repoId was cached in step 1, this would NOT call findByUuid and would route to root-repo.
    // Because fallback was not cached, findByUuid is called again to discover the newly-inserted run.
    persistingEventBus.publish(runUuid, {
      level: 'info',
      type: 'step.completed',
      message: 'event after db insert',
      timestamp: new Date().toISOString(),
    });

    expect(findByUuidSpy).toHaveBeenCalledTimes(2);

    // 4. Subsequent publish uses the cached targetRepoId and does NOT query findByUuid again
    persistingEventBus.publish(runUuid, {
      level: 'info',
      type: 'step.completed',
      message: 'second event after db insert',
      timestamp: new Date().toISOString(),
    });

    expect(findByUuidSpy).toHaveBeenCalledTimes(2);

    // 5. Verify the persisted events were recorded with targetRepoId
    const events = container.eventRepository.listByRunSince(runUuid);
    expect(events).toHaveLength(2);
    expect(events[0].repoId).toBe(targetRepoId);
    expect(events[1].repoId).toBe(targetRepoId);

    consoleErrorSpy.mockRestore();
  });

  it('persistingEventBus logs error with console.error and does not crash when event persistence fails', () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'compose-bus-err-')));
    writeFileSync(
      path.join(root, '.ai-orchestrator.json'),
      JSON.stringify({
        validation: { commands: ['echo ok'], timeout: 60 },
        phases: {
          skip: [],
          reviewFix: { maxIterations: 3, blockOnSeverity: 'medium' },
          implement: { maxIterations: 3 },
        },
        timeouts: { readyMaxDays: 7, invocationMaxMinutes: 30 },
        agent: {
          defaultProfile: 'test',
          profiles: {
            test: { runtime: 'opencode', provider: 'test', model: 'test', timeoutMinutes: 1 },
          },
          phaseProfiles: {
            'whole-pr-review': { profile: 'test' },
            'fix-review': { profile: 'test' },
          },
        },
      }),
    );
    const container = composeRoot({
      metadataResolver: FAKE_METADATA_RESOLVER,
      repoRoot: root,
      scriptPath: '/dev/null',
      repoFullName: 'owner/repo',
      runStartupSweeps: false,
    });

    const dummyRun = {
      uuid: 'some-run-uuid',
      displayId: 'issue-3-20260622-120000',
      issueNumber: 3,
      type: 'issue_to_pr' as const,
      status: 'running' as const,
      completedPhases: [],
      skippedPhases: [],
      startedAt: new Date(),
    };
    const persistingEventBus = container.buildRunContext!(dummyRun).events;
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(container.eventRepository, 'insert').mockImplementation(() => {
      throw new Error('Database disk full');
    });

    expect(() => {
      persistingEventBus.publish('some-run-uuid', {
        level: 'error',
        type: 'step.failed',
        message: 'failure event',
        timestamp: new Date().toISOString(),
      });
    }).not.toThrow();

    expect(consoleErrorSpy).toHaveBeenCalledWith('Failed to persist event:', expect.any(Error));

    consoleErrorSpy.mockRestore();
  });

  it('container.eventBus publishes to in-memory listeners and persists to database', async () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'compose-container-bus-')));
    writeFileSync(
      path.join(root, '.ai-orchestrator.json'),
      JSON.stringify({
        validation: { commands: ['echo ok'], timeout: 60 },
        phases: {
          skip: [],
          reviewFix: { maxIterations: 3, blockOnSeverity: 'medium' },
          implement: { maxIterations: 3 },
        },
        timeouts: { readyMaxDays: 7, invocationMaxMinutes: 30 },
        agent: {
          defaultProfile: 'test',
          profiles: {
            test: { runtime: 'opencode', provider: 'test', model: 'test', timeoutMinutes: 1 },
          },
          phaseProfiles: {
            'whole-pr-review': { profile: 'test' },
            'fix-review': { profile: 'test' },
          },
        },
      }),
    );
    const container = composeRoot({
      metadataResolver: FAKE_METADATA_RESOLVER,
      repoRoot: root,
      scriptPath: '/dev/null',
      repoFullName: 'owner/repo',
      runStartupSweeps: false,
    });

    const runUuid = 'container-bus-test-uuid';
    container.runRepository.insertIfNoActive({
      uuid: runUuid,
      displayId: 'R-099',
      issueNumber: 99,
      type: 'issue_to_pr',
      status: 'running',
      repoId: RepositoryId('owner/repo'),
      completedPhases: [],
      skippedPhases: [],
      startedAt: new Date(),
    });

    const listener = vi.fn();
    const unsubscribe = container.eventBus.subscribe(runUuid, listener);

    const testEvent = {
      level: 'info' as const,
      type: 'user.command',
      message: 'test command from CLI',
      timestamp: new Date().toISOString(),
    };

    container.eventBus.publish(runUuid, testEvent);

    expect(listener).toHaveBeenCalledWith(testEvent);

    const persisted = container.eventRepository.listByRunSince(runUuid);
    expect(persisted).toHaveLength(1);
    expect(persisted[0].type).toBe('user.command');
    expect(persisted[0].message).toBe('test command from CLI');

    unsubscribe();
  });

  it('persistingEventBus caches empty string repoId (local directory mode) without redundant findByUuid queries', async () => {
    const root = trackDir(() =>
      mkdtempSync(path.join(os.tmpdir(), 'compose-persisting-bus-empty-repo-')),
    );
    writeFileSync(
      path.join(root, '.ai-orchestrator.json'),
      JSON.stringify({
        validation: { commands: ['echo ok'], timeout: 60 },
        phases: {
          skip: [],
          reviewFix: { maxIterations: 3, blockOnSeverity: 'medium' },
          implement: { maxIterations: 3 },
        },
        timeouts: { readyMaxDays: 7, invocationMaxMinutes: 30 },
        agent: {
          defaultProfile: 'test',
          profiles: {
            test: { runtime: 'opencode', provider: 'test', model: 'test', timeoutMinutes: 1 },
          },
          phaseProfiles: {
            'whole-pr-review': { profile: 'test' },
            'fix-review': { profile: 'test' },
          },
        },
      }),
    );
    const container = composeRoot({
      metadataResolver: FAKE_METADATA_RESOLVER,
      repoRoot: root,
      scriptPath: '/dev/null',
      repoFullName: '',
      runStartupSweeps: false,
    });

    const runUuid = 'cache-test-run-empty-repoid';
    const runRecord: RunRecord = {
      uuid: runUuid,
      displayId: 'R-001',
      issueNumber: 1,
      type: 'issue_to_pr',
      status: 'running',
      repoId: '' as RepositoryId,
      completedPhases: [],
      skippedPhases: [],
      startedAt: new Date(),
    };
    const dummyRun = {
      uuid: runUuid,
      displayId: 'R-001',
      issueNumber: 1,
      type: 'issue_to_pr' as const,
      status: 'running' as const,
      completedPhases: [],
      skippedPhases: [],
      startedAt: new Date(),
    };
    const ctx = container.buildRunContext!(dummyRun);
    const findByUuidSpy = vi
      .spyOn(container.runRepository, 'findByUuid')
      .mockReturnValue(runRecord);

    ctx.events.publish(runUuid, {
      level: 'info',
      type: 'step.started',
      message: 'test message 1',
      timestamp: new Date().toISOString(),
    });

    expect(findByUuidSpy).toHaveBeenCalledTimes(1);

    ctx.events.publish(runUuid, {
      level: 'info',
      type: 'step.completed',
      message: 'test message 2',
      timestamp: new Date().toISOString(),
    });

    // Empty string repoId should be treated as a valid cache hit, not re-querying findByUuid
    expect(findByUuidSpy).toHaveBeenCalledTimes(1);
  });

  it('persists batch-level events via releaseBatchCoordinator without SQLite foreign key violations (#1266)', async () => {
    const root = trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-compose-')));
    let releaseSha = 'release-sha-2';
    const fakeGit: GitPort = {
      fetch: vi.fn().mockResolvedValue(undefined),
      resolveRef: vi.fn().mockImplementation(async (_dir, ref) => {
        if (ref.includes('release')) return releaseSha;
        return 'source-sha-1';
      }),
      isAncestor: vi.fn().mockImplementation(async (_dir, _ancestor, descendant) => {
        return descendant === 'release-sha-3';
      }),
      createWorktree: vi.fn().mockResolvedValue(undefined),
      removeWorktree: vi.fn().mockResolvedValue(undefined),
      currentBranch: vi.fn().mockResolvedValue('release/2026-09-18-batch-fk-1266'),
      headCommitSha: vi.fn().mockResolvedValue('release-sha-3'),
      mergeBranch: vi.fn().mockResolvedValue({ success: true }),
      push: vi.fn().mockImplementation(async () => {
        releaseSha = 'release-sha-3';
      }),
    } as unknown as GitPort;

    const fakeGithub: GitHubPort = {
      listPullRequests: vi.fn().mockResolvedValue([]),
    } as unknown as GitHubPort;

    const container = composeRoot({
      repoRoot: root,
      metadataResolver: FAKE_METADATA_RESOLVER,
      runStartupSweeps: false,
      gitPort: fakeGit,
      githubPort: fakeGithub,
    });

    const runUuid = '550e8400-e29b-41d4-a716-446655440000';
    const run = createRun({
      uuid: runUuid,
      displayId: '1-abcdef01',
      repoId: RepositoryId('owner/repo'),
      issueNumber: 1,
      startedAt: new Date(),
    });
    container.runRepository.insertIfNoActive(run);

    const consoleErrorSpy = vi.spyOn(console, 'error');

    const batch = createReleaseBatch({
      id: ReleaseBatchId('batch-fk-1266'),
      repoId: RepositoryId('owner/repo'),
      sourceBranch: 'main',
      sourceStartSha: 'start-sha-1234567890abcdef1234567890abcdef',
      releaseBranch: 'release/2026-09-18-batch-fk-1266',
      createdAt: new Date(),
      items: [{ position: 1, issueNumber: 1, runUuid, status: 'active' }],
    });
    container.releaseBatchRepository.insert(batch);

    const result = await container.releaseBatchCoordinator.integrateSourceBranch(batch.id);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.outcome).toBe('merged');
      expect(result.newReleaseSha).toBe('release-sha-3');
    }

    // Verify constant release SHA guard prevents false success
    const fakeGitUnchanged = {
      ...fakeGit,
      resolveRef: vi.fn().mockImplementation(async (_dir, ref) => {
        if (ref.includes('release')) return 'release-sha-unchanged';
        return 'source-sha-1';
      }),
      isAncestor: vi.fn().mockResolvedValue(false),
      headCommitSha: vi.fn().mockResolvedValue('release-sha-unchanged'),
      push: vi.fn().mockResolvedValue(undefined),
    } as unknown as GitPort;
    const containerUnchanged = composeRoot({
      repoRoot: trackDir(() => mkdtempSync(path.join(os.tmpdir(), 'ai-orch-compose-'))),
      metadataResolver: FAKE_METADATA_RESOLVER,
      runStartupSweeps: false,
      gitPort: fakeGitUnchanged,
      githubPort: fakeGithub,
    });
    containerUnchanged.runRepository.insertIfNoActive(run);
    containerUnchanged.releaseBatchRepository.insert({
      ...batch,
      id: ReleaseBatchId('batch-fk-unchanged'),
    });
    const failedResult = await containerUnchanged.releaseBatchCoordinator.integrateSourceBranch(
      ReleaseBatchId('batch-fk-unchanged'),
    );
    expect(failedResult.success).toBe(false);
    expect(failedResult.error).toContain('Remote release branch head did not advance after push');

    const fkErrors = consoleErrorSpy.mock.calls.filter((call) =>
      call.some((arg) => String(arg).includes('FOREIGN KEY constraint failed')),
    );
    expect(fkErrors).toHaveLength(0);

    const events = container.eventRepository.listByRunSince(runUuid);
    const driftEvents = events.filter((e) => e.type === 'release_batch.source_drift_integrated');
    expect(driftEvents).toHaveLength(1);
    expect(driftEvents[0]?.runUuid).toBe(runUuid);
    expect(driftEvents[0]?.metadata?.['releaseBatchId']).toBe(batch.id);
  });
});
