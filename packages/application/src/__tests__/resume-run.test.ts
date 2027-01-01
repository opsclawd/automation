import { describe, expect, it, vi } from 'vitest';
import type { RunId, WorkerId, RepositoryId } from '@ai-sdlc/domain';
import { ResumeRun, ResumeDispositionRequiredError } from '../resume-run.js';
import { FakeRepositoryPort } from '../test-doubles/fake-repository-port.js';
import { FakeWorkerLeasePort } from '../test-doubles/fake-worker-lease-port.js';
import { FakeJobQueuePort } from '../test-doubles/fake-job-queue-port.js';
import { FakeStepRepository } from '../test-doubles/fake-step-repository.js';
import { FakePhaseRepository } from '../test-doubles/fake-phase-repository.js';
import { FakeWorkerRegistryPort } from '../test-doubles/fake-worker-registry-port.js';
import { FakeRunRepository } from '../test-doubles/fake-run-repository.js';
import type { RunRecord } from '../ports.js';
import type {
  WorktreeLifecyclePort,
  InspectWorktreeLifecycleInput,
  WorktreeLifecyclePlan,
  ExecuteWorktreeLifecyclePlanInput,
  WorktreeLifecycleExecutionResult,
} from '../ports/worktree-lifecycle-port.js';

class FakeWorktreeLifecycle implements WorktreeLifecyclePort {
  discardedPaths: string[] = [];
  inspectCalls: InspectWorktreeLifecycleInput[] = [];

  async inspect(input: InspectWorktreeLifecycleInput): Promise<WorktreeLifecyclePlan> {
    this.inspectCalls.push(input);
    return {
      mode: input.mode,
      cwd: input.cwd,
      fingerprint: 'test-fingerprint',
      discardedPaths: this.discardedPaths,
      preservedPaths: [],
      trackedChanges: [],
      untrackedPaths: [],
    };
  }

  async execute(
    _input: ExecuteWorktreeLifecyclePlanInput,
  ): Promise<WorktreeLifecycleExecutionResult> {
    return { success: true, discardedPaths: [], preservedPaths: [] };
  }
}

const wid = (s: string) => s as WorkerId;
const rid = (s: string) => s as RunId;
const repoid = (s: string) => s as RepositoryId;

const fakeNow = new Date('2026-06-01T00:00:00Z');
const fixedNow = () => fakeNow;

function makeRun(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    uuid: 'run-1',
    displayId: 'issue-1-20260601-000000',
    repoId: repoid('run-1'),
    issueNumber: 1,
    type: 'issue_to_pr',
    status: 'failed',
    completedPhases: [],
    skippedPhases: [],
    startedAt: new Date('2026-06-01T00:00:00Z'),
    ...overrides,
  };
}

const seededRepo = {
  id: repoid('run-1'),
  owner: 'o',
  name: 'n',
  fullName: 'o/n',
  defaultBranch: 'main',
  localBasePath: '/tmp',
  enabled: true,
  maxConcurrentRuns: 1,
  createdAt: new Date(),
  updatedAt: new Date(),
};

describe('ResumeRun', () => {
  it('resumes a failed run', async () => {
    const runRepo = new FakeRunRepository();
    runRepo.addRun(makeRun({ completedPhases: ['phase-1'], skippedPhases: ['phase-2'] }));
    const registry = new FakeWorkerRegistryPort();
    registry.register({ workerId: wid('w-1'), status: 'healthy' });
    const leases = new FakeWorkerLeasePort(registry);
    const repos = new FakeRepositoryPort([seededRepo]);
    const queue = new FakeJobQueuePort(repos);
    const stepRepo = new FakeStepRepository();
    const phaseRepo = new FakePhaseRepository();
    const usecase = new ResumeRun({
      runRepository: runRepo,
      repos,
      leases,
      queue,
      stepRepo,
      phaseRepo,
      now: fixedNow,
    });
    await usecase.execute({ runId: rid('run-1'), workerId: wid('w-1') });
    expect(runRepo.updates).toHaveLength(1);
    expect(runRepo.updates[0]!.patch.status).toBe('running');
    expect(runRepo.updates[0]!.patch.completedPhases).toEqual(['phase-1']);
    expect(runRepo.updates[0]!.patch.skippedPhases).toEqual(['phase-2']);
    expect(runRepo.updates[0]!.patch.completedAt).toBeNull();
    expect(runRepo.updates[0]!.patch.failureReason).toBeNull();
  });

  it('throws when run is not found', async () => {
    const runRepo = new FakeRunRepository();
    const registry = new FakeWorkerRegistryPort();
    registry.register({ workerId: wid('w-1'), status: 'healthy' });
    const usecase = new ResumeRun({
      runRepository: runRepo,
      repos: new FakeRepositoryPort([seededRepo]),
      leases: new FakeWorkerLeasePort(registry),
      queue: new FakeJobQueuePort(new FakeRepositoryPort([seededRepo])),
      stepRepo: new FakeStepRepository(),
      phaseRepo: new FakePhaseRepository(),
      now: fixedNow,
    });
    await expect(
      usecase.execute({ runId: rid('nonexistent'), workerId: wid('w-1') }),
    ).rejects.toThrow(/no run found/i);
  });

  it('throws when run is not recoverable', async () => {
    const runRepo = new FakeRunRepository();
    runRepo.addRun(makeRun({ status: 'running' }));
    const registry = new FakeWorkerRegistryPort();
    registry.register({ workerId: wid('w-1'), status: 'healthy' });
    const usecase = new ResumeRun({
      runRepository: runRepo,
      repos: new FakeRepositoryPort([seededRepo]),
      leases: new FakeWorkerLeasePort(registry),
      queue: new FakeJobQueuePort(new FakeRepositoryPort([seededRepo])),
      stepRepo: new FakeStepRepository(),
      phaseRepo: new FakePhaseRepository(),
      now: fixedNow,
    });
    await expect(usecase.execute({ runId: rid('run-1'), workerId: wid('w-1') })).rejects.toThrow(
      /cannot resume/i,
    );
  });

  it('resumes a blocked run', async () => {
    const runRepo = new FakeRunRepository();
    runRepo.addRun(makeRun({ status: 'blocked' }));
    const registry = new FakeWorkerRegistryPort();
    registry.register({ workerId: wid('w-1'), status: 'healthy' });
    const usecase = new ResumeRun({
      runRepository: runRepo,
      repos: new FakeRepositoryPort([seededRepo]),
      leases: new FakeWorkerLeasePort(registry),
      queue: new FakeJobQueuePort(new FakeRepositoryPort([seededRepo])),
      stepRepo: new FakeStepRepository(),
      phaseRepo: new FakePhaseRepository(),
      now: fixedNow,
    });
    await usecase.execute({ runId: rid('run-1'), workerId: wid('w-1') });
    expect(runRepo.updates).toHaveLength(1);
    expect(runRepo.updates[0]!.patch.status).toBe('running');
    expect(runRepo.updates[0]!.patch.completedAt).toBeNull();
    expect(runRepo.updates[0]!.patch.failureReason).toBeNull();
  });

  it('throws when run is passed', async () => {
    const runRepo = new FakeRunRepository();
    runRepo.addRun(makeRun({ status: 'passed' }));
    const registry = new FakeWorkerRegistryPort();
    registry.register({ workerId: wid('w-1'), status: 'healthy' });
    const usecase = new ResumeRun({
      runRepository: runRepo,
      repos: new FakeRepositoryPort([seededRepo]),
      leases: new FakeWorkerLeasePort(registry),
      queue: new FakeJobQueuePort(new FakeRepositoryPort([seededRepo])),
      stepRepo: new FakeStepRepository(),
      phaseRepo: new FakePhaseRepository(),
      now: fixedNow,
    });
    await expect(usecase.execute({ runId: rid('run-1'), workerId: wid('w-1') })).rejects.toThrow(
      /cannot resume/i,
    );
  });

  it('releases lease after successful resume', async () => {
    const runRepo = new FakeRunRepository();
    runRepo.addRun(makeRun());
    const registry = new FakeWorkerRegistryPort();
    registry.register({ workerId: wid('w-1'), status: 'healthy' });
    const leases = new FakeWorkerLeasePort(registry);
    const repos = new FakeRepositoryPort([seededRepo]);
    const usecase = new ResumeRun({
      runRepository: runRepo,
      repos,
      leases,
      queue: new FakeJobQueuePort(repos),
      stepRepo: new FakeStepRepository(),
      phaseRepo: new FakePhaseRepository(),
      now: fixedNow,
    });
    await usecase.execute({ runId: rid('run-1'), workerId: wid('w-1') });
    const lease = leases.current(repoid('run-1'));
    expect(lease).toBeUndefined();
  });

  it('enqueues a job on resume', async () => {
    const runRepo = new FakeRunRepository();
    runRepo.addRun(makeRun());
    const registry = new FakeWorkerRegistryPort();
    registry.register({ workerId: wid('w-1'), status: 'healthy' });
    const repos = new FakeRepositoryPort([seededRepo]);
    const queue = new FakeJobQueuePort(repos);
    const usecase = new ResumeRun({
      runRepository: runRepo,
      repos,
      leases: new FakeWorkerLeasePort(registry),
      queue,
      stepRepo: new FakeStepRepository(),
      phaseRepo: new FakePhaseRepository(),
      now: fixedNow,
    });
    const result = await usecase.execute({ runId: rid('run-1'), workerId: wid('w-1') });
    expect(result.jobId.startsWith('resume-')).toBe(true);
    expect(result.jobStatus).toBe('queued');

    const jobs = queue.listForRun(rid('run-1'));
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.status).toBe('queued');
    expect(jobs[0]!.repoId).toBe(repoid('run-1'));
  });

  it('receives the persisted run repository id when a resume job is queued', async () => {
    const runRepo = new FakeRunRepository();
    const runRepoId = repoid('custom-repo-id-123');
    runRepo.addRun(makeRun({ repoId: runRepoId }));
    const registry = new FakeWorkerRegistryPort();
    registry.register({ workerId: wid('w-1'), status: 'healthy' });
    const seededRepoWithCustomId = {
      ...seededRepo,
      id: runRepoId,
    };
    const repos = new FakeRepositoryPort([seededRepoWithCustomId]);
    const queue = new FakeJobQueuePort(repos);
    const usecase = new ResumeRun({
      runRepository: runRepo,
      repos,
      leases: new FakeWorkerLeasePort(registry),
      queue,
      stepRepo: new FakeStepRepository(),
      phaseRepo: new FakePhaseRepository(),
      now: fixedNow,
    });
    const result = await usecase.execute({ runId: rid('run-1'), workerId: wid('w-1') });
    expect(result.jobId.startsWith('resume-')).toBe(true);
    expect(result.jobStatus).toBe('queued');

    const jobs = queue.listForRun(rid('run-1'));
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.repoId).toBe(runRepoId);
  });

  it('proves lease release still happens after a successful returned enqueue', async () => {
    const runRepo = new FakeRunRepository();
    runRepo.addRun(makeRun());
    const registry = new FakeWorkerRegistryPort();
    registry.register({ workerId: wid('w-1'), status: 'healthy' });
    const leases = new FakeWorkerLeasePort(registry);
    const repos = new FakeRepositoryPort([seededRepo]);
    const usecase = new ResumeRun({
      runRepository: runRepo,
      repos,
      leases,
      queue: new FakeJobQueuePort(repos),
      stepRepo: new FakeStepRepository(),
      phaseRepo: new FakePhaseRepository(),
      now: fixedNow,
    });
    const result = await usecase.execute({ runId: rid('run-1'), workerId: wid('w-1') });
    expect(result.jobId.startsWith('resume-')).toBe(true);
    expect(result.jobStatus).toBe('queued');
    const lease = leases.current(repoid('run-1'));
    expect(lease).toBeUndefined();
  });

  it('enqueues a job even if repository lease is already held by another worker', async () => {
    const runRepo = new FakeRunRepository();
    runRepo.addRun(makeRun());
    const registry = new FakeWorkerRegistryPort();
    registry.register({ workerId: wid('w-1'), status: 'healthy' });
    registry.register({ workerId: wid('w-2'), status: 'healthy' });
    const leases = new FakeWorkerLeasePort(registry);
    // w-2 acquires lease first
    leases.acquire({
      repoId: repoid('run-1'),
      workerId: wid('w-2'),
      runId: rid('run-other'),
      now: fixedNow(),
      ttlMs: 30_000,
    });
    const repos = new FakeRepositoryPort([seededRepo]);
    const queue = new FakeJobQueuePort(repos);
    const usecase = new ResumeRun({
      runRepository: runRepo,
      repos,
      leases,
      queue,
      stepRepo: new FakeStepRepository(),
      phaseRepo: new FakePhaseRepository(),
      now: fixedNow,
    });
    const result = await usecase.execute({ runId: rid('run-1'), workerId: wid('w-1') });
    expect(result.jobId.startsWith('resume-')).toBe(true);
    expect(result.jobStatus).toBe('queued');

    const jobs = queue.listForRun(rid('run-1'));
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.status).toBe('queued');

    // Lease should still be held by w-2
    const lease = leases.current(repoid('run-1'));
    expect(lease?.workerId).toBe('w-2');
  });

  it('throws when repo is disabled', async () => {
    const runRepo = new FakeRunRepository();
    runRepo.addRun(makeRun());
    const registry = new FakeWorkerRegistryPort();
    registry.register({ workerId: wid('w-1'), status: 'healthy' });
    const repos = new FakeRepositoryPort([{ ...seededRepo, enabled: false }]);
    const usecase = new ResumeRun({
      runRepository: runRepo,
      repos,
      leases: new FakeWorkerLeasePort(registry),
      queue: new FakeJobQueuePort(repos),
      stepRepo: new FakeStepRepository(),
      phaseRepo: new FakePhaseRepository(),
      now: fixedNow,
    });
    await expect(usecase.execute({ runId: rid('run-1'), workerId: wid('w-1') })).rejects.toThrow(
      /disabled/i,
    );
  });

  it('transition with fromPhase resets steps but defers currentPhase to executor', async () => {
    const runRepo = new FakeRunRepository();
    runRepo.addRun(makeRun());
    const registry = new FakeWorkerRegistryPort();
    registry.register({ workerId: wid('w-1'), status: 'healthy' });
    const repos = new FakeRepositoryPort([seededRepo]);
    const stepRepo = new FakeStepRepository();
    stepRepo.upsert({
      id: 's1',
      runId: 'run-1',
      phaseId: 'test-phase',
      index: 0,
      title: 'Step 1',
      status: 'failed',
      startedAt: new Date(),
      completedAt: new Date(),
      revertCounts: {},
    });
    const usecase = new ResumeRun({
      runRepository: runRepo,
      repos,
      leases: new FakeWorkerLeasePort(registry),
      queue: new FakeJobQueuePort(repos),
      stepRepo,
      phaseRepo: new FakePhaseRepository(),
      now: fixedNow,
    });
    await usecase.transition({
      runId: rid('run-1'),
      workerId: wid('w-1'),
      fromPhase: 'test-phase',
    });
    const steps = stepRepo.listForRun(rid('run-1'));
    expect(steps).toHaveLength(1);
    expect(steps[0]!.status).toBe('pending');
    expect(steps[0]!.startedAt).toBeUndefined();
    expect(steps[0]!.completedAt).toBeUndefined();
    expect(runRepo.updates[0]!.patch.currentPhase).toBeNull();
  });

  it('reverts status on enqueue failure, restores failure metadata', async () => {
    class FakeQueueWithThrow extends FakeJobQueuePort {
      override enqueue(): void {
        throw new Error('queue unavailable');
      }
    }
    const runRepo = new FakeRunRepository();
    const completedAt = new Date('2026-06-01T12:00:00Z');
    runRepo.addRun(makeRun({ completedAt, failureReason: 'lint failed' }));
    const registry = new FakeWorkerRegistryPort();
    registry.register({ workerId: wid('w-1'), status: 'healthy' });
    const leases = new FakeWorkerLeasePort(registry);
    const repos = new FakeRepositoryPort([seededRepo]);
    const queue = new FakeQueueWithThrow(repos);
    const stepRepo = new FakeStepRepository();
    const stepStartedAt = new Date();
    const stepCompletedAt = new Date();
    stepRepo.upsert({
      id: 's1',
      runId: 'run-1',
      phaseId: 'test-phase',
      index: 0,
      title: 'Step 1',
      status: 'failed',
      startedAt: stepStartedAt,
      completedAt: stepCompletedAt,
      revertCounts: {},
    });
    const phaseRepo = new FakePhaseRepository();
    const phaseStartedAt = new Date();
    const phaseCompletedAt = new Date();
    phaseRepo.insert({
      id: 'run-1-test-phase',
      runUuid: 'run-1',
      name: 'test-phase',
      status: 'failed',
      attempt: 1,
      startedAt: phaseStartedAt,
      completedAt: phaseCompletedAt,
    });
    const usecase = new ResumeRun({
      runRepository: runRepo,
      repos,
      leases,
      queue,
      stepRepo,
      phaseRepo,
      now: fixedNow,
    });
    await expect(
      usecase.execute({ runId: rid('run-1'), workerId: wid('w-1'), fromPhase: 'test-phase' }),
    ).rejects.toThrow(/queue unavailable/);

    // Verify rollback through recorded updates
    const lastUpdate = runRepo.updates[runRepo.updates.length - 1]!;
    expect(lastUpdate.patch.status).toBe('failed');
    expect(lastUpdate.patch.completedAt).toEqual(completedAt);
    const run = runRepo.findByUuid('run-1')!;
    expect(run.failureReason).toBe('lint failed');
    const steps = stepRepo.listForRun(rid('run-1'));
    expect(steps).toHaveLength(1);
    expect(steps[0]!.status).toBe('failed');
    expect(steps[0]!.startedAt).toEqual(stepStartedAt);
    expect(steps[0]!.completedAt).toEqual(stepCompletedAt);
    const phases = phaseRepo.listByRun(rid('run-1'));
    expect(phases).toHaveLength(1);
    expect(phases[0]!.status).toBe('failed');
    expect(leases.current(repoid('run-1'))).toBeUndefined();
  });

  it('reverts status on enqueue failure for needs_human_review, restores failure metadata', async () => {
    class FakeQueueWithThrow extends FakeJobQueuePort {
      override enqueue(): void {
        throw new Error('queue unavailable');
      }
    }
    const runRepo = new FakeRunRepository();
    const completedAt = new Date('2026-06-01T12:00:00Z');
    const runStatus = 'needs_human_review';
    runRepo.addRun(makeRun({ status: runStatus, completedAt, failureReason: 'review needed' }));
    const registry = new FakeWorkerRegistryPort();
    registry.register({ workerId: wid('w-1'), status: 'healthy' });
    const leases = new FakeWorkerLeasePort(registry);
    const repos = new FakeRepositoryPort([seededRepo]);
    const queue = new FakeQueueWithThrow(repos);
    const stepRepo = new FakeStepRepository();
    const usecase = new ResumeRun({
      runRepository: runRepo,
      repos,
      leases,
      queue,
      stepRepo,
      phaseRepo: new FakePhaseRepository(),
      now: fixedNow,
    });
    await expect(
      usecase.execute({ runId: rid('run-1'), workerId: wid('w-1'), fromPhase: 'test-phase' }),
    ).rejects.toThrow(/queue unavailable/);

    // Verify rollback through recorded updates
    const lastUpdate = runRepo.updates[runRepo.updates.length - 1]!;
    expect(lastUpdate.patch.status).toBe(runStatus);
    expect(lastUpdate.patch.completedAt).toEqual(completedAt);
    const run = runRepo.findByUuid('run-1')!;
    expect(run.failureReason).toBe('review needed');
    expect(leases.current(repoid('run-1'))).toBeUndefined();
  });

  it('preserves successful steps when resuming from phase, only resets non-success steps', async () => {
    const runRepo = new FakeRunRepository();
    runRepo.addRun(makeRun());
    const registry = new FakeWorkerRegistryPort();
    registry.register({ workerId: wid('w-1'), status: 'healthy' });
    const repos = new FakeRepositoryPort([seededRepo]);
    const stepRepo = new FakeStepRepository();
    stepRepo.upsert({
      id: 's1',
      runId: 'run-1',
      phaseId: 'test-phase',
      index: 0,
      title: 'Step 1',
      status: 'success',
      startedAt: new Date('2026-06-01T00:00:00Z'),
      completedAt: new Date('2026-06-01T00:05:00Z'),
      revertCounts: {},
    });
    stepRepo.upsert({
      id: 's2',
      runId: 'run-1',
      phaseId: 'test-phase',
      index: 1,
      title: 'Step 2',
      status: 'failed',
      startedAt: new Date('2026-06-01T00:06:00Z'),
      completedAt: new Date('2026-06-01T00:10:00Z'),
      revertCounts: {},
    });
    const usecase = new ResumeRun({
      runRepository: runRepo,
      repos,
      leases: new FakeWorkerLeasePort(registry),
      queue: new FakeJobQueuePort(repos),
      stepRepo,
      phaseRepo: new FakePhaseRepository(),
      now: fixedNow,
    });
    await usecase.execute({ runId: rid('run-1'), workerId: wid('w-1'), fromPhase: 'test-phase' });
    const steps = stepRepo.listForRun(rid('run-1'));
    expect(steps).toHaveLength(2);
    const s1 = steps.find((s) => s.id === 's1')!;
    const s2 = steps.find((s) => s.id === 's2')!;
    expect(s1.status).toBe('success');
    expect(s1.startedAt).toEqual(new Date('2026-06-01T00:00:00Z'));
    expect(s1.completedAt).toEqual(new Date('2026-06-01T00:05:00Z'));
    expect(s2.status).toBe('pending');
    expect(s2.startedAt).toBeUndefined();
    expect(s2.completedAt).toBeUndefined();
  });

  it('releases lease when atomicUpdateByUuid fails', async () => {
    class FakeRunRepoWithFailedAtomicUpdate extends FakeRunRepository {
      override atomicUpdateByUuid(): boolean {
        return false;
      }
    }
    const runRepo = new FakeRunRepoWithFailedAtomicUpdate();
    runRepo.addRun(makeRun());
    const registry = new FakeWorkerRegistryPort();
    registry.register({ workerId: wid('w-1'), status: 'healthy' });
    const leases = new FakeWorkerLeasePort(registry);
    const repos = new FakeRepositoryPort([seededRepo]);
    const usecase = new ResumeRun({
      runRepository: runRepo,
      repos,
      leases,
      queue: new FakeJobQueuePort(repos),
      stepRepo: new FakeStepRepository(),
      phaseRepo: new FakePhaseRepository(),
      now: fixedNow,
    });
    await expect(usecase.execute({ runId: rid('run-1'), workerId: wid('w-1') })).rejects.toThrow(
      /concurrent modification/,
    );
    expect(leases.current(repoid('run-1'))).toBeUndefined();
  });

  it('defaults failed resume to reset_to_baseline', async () => {
    const runRepo = new FakeRunRepository();
    runRepo.addRun(makeRun({ status: 'failed' }));
    const registry = new FakeWorkerRegistryPort();
    registry.register({ workerId: wid('w-1'), status: 'healthy' });
    const leases = new FakeWorkerLeasePort(registry);
    const repos = new FakeRepositoryPort([seededRepo]);
    const queue = new FakeJobQueuePort(repos);
    const stepRepo = new FakeStepRepository();
    const phaseRepo = new FakePhaseRepository();
    const usecase = new ResumeRun({
      runRepository: runRepo,
      repos,
      leases,
      queue,
      stepRepo,
      phaseRepo,
      now: fixedNow,
    });
    const result = await usecase.execute({ runId: rid('run-1'), workerId: wid('w-1') });
    const job = queue.findById(result.jobId);
    expect(job?.resumeDisposition).toBe('reset_to_baseline');

    runRepo.atomicUpdateByUuid(
      rid('run-1'),
      { status: 'failed', completedPhases: [], skippedPhases: [] },
      'running',
    );
    const transitionResult = await usecase.transition({
      runId: rid('run-1'),
      workerId: wid('w-1'),
    });
    expect(transitionResult.effectiveDisposition).toBe('reset_to_baseline');
  });

  it('defaults cancelled resume to reset_to_baseline', async () => {
    const runRepo = new FakeRunRepository();
    runRepo.addRun(makeRun({ status: 'cancelled' }));
    const registry = new FakeWorkerRegistryPort();
    registry.register({ workerId: wid('w-1'), status: 'healthy' });
    const leases = new FakeWorkerLeasePort(registry);
    const repos = new FakeRepositoryPort([seededRepo]);
    const queue = new FakeJobQueuePort(repos);
    const stepRepo = new FakeStepRepository();
    const phaseRepo = new FakePhaseRepository();
    const usecase = new ResumeRun({
      runRepository: runRepo,
      repos,
      leases,
      queue,
      stepRepo,
      phaseRepo,
      now: fixedNow,
    });
    const result = await usecase.execute({ runId: rid('run-1'), workerId: wid('w-1') });
    const job = queue.findById(result.jobId);
    expect(job?.resumeDisposition).toBe('reset_to_baseline');

    runRepo.atomicUpdateByUuid(
      rid('run-1'),
      { status: 'cancelled', completedPhases: [], skippedPhases: [] },
      'running',
    );
    const transitionResult = await usecase.transition({
      runId: rid('run-1'),
      workerId: wid('w-1'),
    });
    expect(transitionResult.effectiveDisposition).toBe('reset_to_baseline');
  });

  it('requires explicit disposition for dirty needs_human_review before mutation', async () => {
    const runRepo = new FakeRunRepository();
    runRepo.addRun(makeRun({ status: 'needs_human_review' }));
    const registry = new FakeWorkerRegistryPort();
    registry.register({ workerId: wid('w-1'), status: 'healthy' });
    const leases = new FakeWorkerLeasePort(registry);
    const repos = new FakeRepositoryPort([seededRepo]);
    const queue = new FakeJobQueuePort(repos);
    const stepRepo = new FakeStepRepository();
    const phaseRepo = new FakePhaseRepository();
    const worktreeLifecycle = new FakeWorktreeLifecycle();
    worktreeLifecycle.discardedPaths = ['src/dirty.ts'];
    const usecase = new ResumeRun({
      runRepository: runRepo,
      repos,
      leases,
      queue,
      stepRepo,
      phaseRepo,
      worktreeLifecycle,
      now: fixedNow,
    });

    const acquireSpy = vi.spyOn(leases, 'acquire');

    await expect(usecase.execute({ runId: rid('run-1'), workerId: wid('w-1') })).rejects.toThrow(
      ResumeDispositionRequiredError,
    );

    expect(acquireSpy).not.toHaveBeenCalled();
    expect(runRepo.updates).toHaveLength(0);
    expect(queue.listForRun(rid('run-1'))).toHaveLength(0);
    expect(leases.current(repoid('run-1'))).toBeUndefined();

    await expect(usecase.transition({ runId: rid('run-1'), workerId: wid('w-1') })).rejects.toThrow(
      ResumeDispositionRequiredError,
    );
    expect(runRepo.updates).toHaveLength(0);
  });

  it('accepts either explicit disposition for dirty human review', async () => {
    let nowCounter = 1000;
    const movingNow = () => new Date(1780272000000 + (nowCounter += 1000));
    const runRepo = new FakeRunRepository();
    runRepo.addRun(makeRun({ status: 'needs_human_review' }));
    const registry = new FakeWorkerRegistryPort();
    registry.register({ workerId: wid('w-1'), status: 'healthy' });
    const leases = new FakeWorkerLeasePort(registry);
    const repos = new FakeRepositoryPort([seededRepo]);
    const queue = new FakeJobQueuePort(repos);
    const stepRepo = new FakeStepRepository();
    const phaseRepo = new FakePhaseRepository();
    const worktreeLifecycle = new FakeWorktreeLifecycle();
    worktreeLifecycle.discardedPaths = ['src/dirty.ts'];
    const usecase = new ResumeRun({
      runRepository: runRepo,
      repos,
      leases,
      queue,
      stepRepo,
      phaseRepo,
      worktreeLifecycle,
      now: movingNow,
    });

    // Test preserve_working_tree
    const resPreserve = await usecase.execute({
      runId: rid('run-1'),
      workerId: wid('w-1'),
      resumeDisposition: 'preserve_working_tree',
    });
    expect(queue.findById(resPreserve.jobId)?.resumeDisposition).toBe('preserve_working_tree');

    // Reset run status to needs_human_review for transition test
    runRepo.atomicUpdateByUuid(
      rid('run-1'),
      { status: 'needs_human_review', completedPhases: [], skippedPhases: [] },
      'running',
    );

    const transPreserve = await usecase.transition({
      runId: rid('run-1'),
      workerId: wid('w-1'),
      resumeDisposition: 'preserve_working_tree',
    });
    expect(transPreserve.effectiveDisposition).toBe('preserve_working_tree');

    // Test reset_to_baseline
    runRepo.atomicUpdateByUuid(
      rid('run-1'),
      { status: 'needs_human_review', completedPhases: [], skippedPhases: [] },
      'running',
    );
    const resReset = await usecase.execute({
      runId: rid('run-1'),
      workerId: wid('w-1'),
      resumeDisposition: 'reset_to_baseline',
    });
    expect(queue.findById(resReset.jobId)?.resumeDisposition).toBe('reset_to_baseline');

    runRepo.atomicUpdateByUuid(
      rid('run-1'),
      { status: 'needs_human_review', completedPhases: [], skippedPhases: [] },
      'running',
    );
    const transReset = await usecase.transition({
      runId: rid('run-1'),
      workerId: wid('w-1'),
      resumeDisposition: 'reset_to_baseline',
    });
    expect(transReset.effectiveDisposition).toBe('reset_to_baseline');
  });

  it('defaults clean human review to reset', async () => {
    const runRepo = new FakeRunRepository();
    runRepo.addRun(makeRun({ status: 'needs_human_review' }));
    const registry = new FakeWorkerRegistryPort();
    registry.register({ workerId: wid('w-1'), status: 'healthy' });
    const leases = new FakeWorkerLeasePort(registry);
    const repos = new FakeRepositoryPort([seededRepo]);
    const queue = new FakeJobQueuePort(repos);
    const stepRepo = new FakeStepRepository();
    const phaseRepo = new FakePhaseRepository();
    const worktreeLifecycle = new FakeWorktreeLifecycle();
    worktreeLifecycle.discardedPaths = []; // Clean worktree
    const usecase = new ResumeRun({
      runRepository: runRepo,
      repos,
      leases,
      queue,
      stepRepo,
      phaseRepo,
      worktreeLifecycle,
      now: fixedNow,
    });

    const result = await usecase.execute({ runId: rid('run-1'), workerId: wid('w-1') });
    expect(queue.findById(result.jobId)?.resumeDisposition).toBe('reset_to_baseline');

    runRepo.atomicUpdateByUuid(
      rid('run-1'),
      { status: 'needs_human_review', completedPhases: [], skippedPhases: [] },
      'running',
    );
    const trans = await usecase.transition({ runId: rid('run-1'), workerId: wid('w-1') });
    expect(trans.effectiveDisposition).toBe('reset_to_baseline');
  });

  it('restores prior state when disposition-bearing enqueue fails', async () => {
    class FakeQueueWithThrow extends FakeJobQueuePort {
      override enqueue(): void {
        throw new Error('queue unavailable');
      }
    }
    const runRepo = new FakeRunRepository();
    const completedAt = new Date('2026-06-01T12:00:00Z');
    runRepo.addRun(
      makeRun({ status: 'needs_human_review', completedAt, failureReason: 'manual review' }),
    );
    const registry = new FakeWorkerRegistryPort();
    registry.register({ workerId: wid('w-1'), status: 'healthy' });
    const leases = new FakeWorkerLeasePort(registry);
    const repos = new FakeRepositoryPort([seededRepo]);
    const queue = new FakeQueueWithThrow(repos);
    const stepRepo = new FakeStepRepository();
    const phaseRepo = new FakePhaseRepository();
    const worktreeLifecycle = new FakeWorktreeLifecycle();
    worktreeLifecycle.discardedPaths = ['dirty.ts'];
    const usecase = new ResumeRun({
      runRepository: runRepo,
      repos,
      leases,
      queue,
      stepRepo,
      phaseRepo,
      worktreeLifecycle,
      now: fixedNow,
    });

    await expect(
      usecase.execute({
        runId: rid('run-1'),
        workerId: wid('w-1'),
        resumeDisposition: 'preserve_working_tree',
      }),
    ).rejects.toThrow(/queue unavailable/);

    const lastUpdate = runRepo.updates[runRepo.updates.length - 1]!;
    expect(lastUpdate.patch.status).toBe('needs_human_review');
    expect(lastUpdate.patch.completedAt).toEqual(completedAt);
    const run = runRepo.findByUuid('run-1')!;
    expect(run.failureReason).toBe('manual review');
    expect(leases.current(repoid('run-1'))).toBeUndefined();
  });

  it('computes meaningfulDirtyPaths only once when execute delegates to transition', async () => {
    const runRepo = new FakeRunRepository();
    runRepo.addRun(makeRun({ status: 'failed' }));
    const registry = new FakeWorkerRegistryPort();
    registry.register({ workerId: wid('w-1'), status: 'healthy' });
    const leases = new FakeWorkerLeasePort(registry);
    const repos = new FakeRepositoryPort([seededRepo]);
    const queue = new FakeJobQueuePort(repos);
    const stepRepo = new FakeStepRepository();
    const phaseRepo = new FakePhaseRepository();
    const worktreeLifecycle = new FakeWorktreeLifecycle();
    worktreeLifecycle.discardedPaths = [];
    const usecase = new ResumeRun({
      runRepository: runRepo,
      repos,
      leases,
      queue,
      stepRepo,
      phaseRepo,
      worktreeLifecycle,
      now: fixedNow,
    });

    await usecase.execute({ runId: rid('run-1'), workerId: wid('w-1') });
    expect(worktreeLifecycle.inspectCalls).toHaveLength(1);
  });

  it('preserves initial executionPolicy across run resume', async () => {
    const runRepo = new FakeRunRepository();
    runRepo.addRun(makeRun({ status: 'failed', executionPolicy: 'standard' }));
    const registry = new FakeWorkerRegistryPort();
    registry.register({ workerId: wid('w-1'), status: 'healthy' });
    const leases = new FakeWorkerLeasePort(registry);
    const repos = new FakeRepositoryPort([seededRepo]);
    const queue = new FakeJobQueuePort(repos);
    const stepRepo = new FakeStepRepository();
    const phaseRepo = new FakePhaseRepository();
    const usecase = new ResumeRun({
      runRepository: runRepo,
      repos,
      leases,
      queue,
      stepRepo,
      phaseRepo,
      now: fixedNow,
    });

    await usecase.execute({ runId: rid('run-1'), workerId: wid('w-1') });
    const resumed = runRepo.findByUuid('run-1')!;
    expect(resumed.status).toBe('running');
    expect(resumed.executionPolicy).toBe('standard');
  });

  it('preserves initial pinnedRuntime across run resume', async () => {
    const runRepo = new FakeRunRepository();
    runRepo.addRun(makeRun({ status: 'failed', pinnedRuntime: 'claude-code' }));
    const registry = new FakeWorkerRegistryPort();
    registry.register({ workerId: wid('w-1'), status: 'healthy' });
    const leases = new FakeWorkerLeasePort(registry);
    const repos = new FakeRepositoryPort([seededRepo]);
    const queue = new FakeJobQueuePort(repos);
    const stepRepo = new FakeStepRepository();
    const phaseRepo = new FakePhaseRepository();
    const usecase = new ResumeRun({
      runRepository: runRepo,
      repos,
      leases,
      queue,
      stepRepo,
      phaseRepo,
      now: fixedNow,
    });

    await usecase.execute({ runId: rid('run-1'), workerId: wid('w-1') });
    const resumed = runRepo.findByUuid('run-1')!;
    expect(resumed.status).toBe('running');
    expect(resumed.pinnedRuntime).toBe('claude-code');
  });

  it('sets pinnedRuntime when overriding an unpinned run at resume', async () => {
    const runRepo = new FakeRunRepository();
    runRepo.addRun(makeRun({ status: 'failed' }));
    const registry = new FakeWorkerRegistryPort();
    registry.register({ workerId: wid('w-1'), status: 'healthy' });
    const leases = new FakeWorkerLeasePort(registry);
    const repos = new FakeRepositoryPort([seededRepo]);
    const queue = new FakeJobQueuePort(repos);
    const stepRepo = new FakeStepRepository();
    const phaseRepo = new FakePhaseRepository();
    const usecase = new ResumeRun({
      runRepository: runRepo,
      repos,
      leases,
      queue,
      stepRepo,
      phaseRepo,
      now: fixedNow,
    });

    await usecase.execute({
      runId: rid('run-1'),
      workerId: wid('w-1'),
      pinnedRuntime: 'antigravity',
    });
    const resumed = runRepo.findByUuid('run-1')!;
    expect(resumed.status).toBe('running');
    expect(resumed.pinnedRuntime).toBe('antigravity');
  });

  it('explicitly re-pins pinnedRuntime when overriding an already-pinned run at resume', async () => {
    const runRepo = new FakeRunRepository();
    runRepo.addRun(makeRun({ status: 'failed', pinnedRuntime: 'claude-code' }));
    const registry = new FakeWorkerRegistryPort();
    registry.register({ workerId: wid('w-1'), status: 'healthy' });
    const leases = new FakeWorkerLeasePort(registry);
    const repos = new FakeRepositoryPort([seededRepo]);
    const queue = new FakeJobQueuePort(repos);
    const stepRepo = new FakeStepRepository();
    const phaseRepo = new FakePhaseRepository();
    const usecase = new ResumeRun({
      runRepository: runRepo,
      repos,
      leases,
      queue,
      stepRepo,
      phaseRepo,
      now: fixedNow,
    });

    await usecase.execute({ runId: rid('run-1'), workerId: wid('w-1'), pinnedRuntime: 'codex' });
    const resumed = runRepo.findByUuid('run-1')!;
    expect(resumed.status).toBe('running');
    expect(resumed.pinnedRuntime).toBe('codex');
  });

  it('restores previous pinnedRuntime on rollback if transition fails', async () => {
    const runRepo = new FakeRunRepository();
    runRepo.addRun(makeRun({ status: 'failed', pinnedRuntime: 'claude-code' }));
    const repos = new FakeRepositoryPort([seededRepo]);
    const leases = new FakeWorkerLeasePort();
    const queue = new FakeJobQueuePort(repos);
    const stepRepo = new FakeStepRepository();
    const phaseRepo = new FakePhaseRepository();
    vi.spyOn(phaseRepo, 'insert').mockImplementationOnce(() => {
      throw new Error('phase insert failed');
    });

    const usecase = new ResumeRun({
      runRepository: runRepo,
      repos,
      leases,
      queue,
      stepRepo,
      phaseRepo,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      now: fixedNow,
    });

    await expect(
      usecase.transition({
        runId: rid('run-1'),
        workerId: wid('w-1'),
        fromPhase: 'phase-1',
        pinnedRuntime: 'antigravity',
      }),
    ).rejects.toThrow('phase insert failed');

    const restored = runRepo.findByUuid('run-1')!;
    expect(restored.status).toBe('failed');
    expect(restored.pinnedRuntime).toBe('claude-code');
  });

  it('prunes fromPhase and downstream phases from completedPhases and skippedPhases (#1336)', async () => {
    const runRepo = new FakeRunRepository();
    runRepo.addRun(
      makeRun({
        status: 'failed',
        executionPolicy: 'strict',
        completedPhases: [
          'read_issue',
          'plan-design',
          'architecture-review',
          'implement',
          'validate',
          'spec-review',
          'quality-review',
          'create-pr',
        ],
        skippedPhases: ['fix-validate', 'fix-review', 'follow-up-review'],
      }),
    );
    const repos = new FakeRepositoryPort([seededRepo]);
    const leases = new FakeWorkerLeasePort();
    const queue = new FakeJobQueuePort(repos);
    const stepRepo = new FakeStepRepository();
    const phaseRepo = new FakePhaseRepository();

    const usecase = new ResumeRun({
      runRepository: runRepo,
      repos,
      leases,
      queue,
      stepRepo,
      phaseRepo,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      now: fixedNow,
    });

    await usecase.transition({
      runId: rid('run-1'),
      workerId: wid('w-1'),
      fromPhase: 'validate',
    });

    const resumed = runRepo.findByUuid('run-1')!;
    expect(resumed.status).toBe('running');
    expect(resumed.completedPhases).toEqual([
      'read_issue',
      'plan-design',
      'architecture-review',
      'implement',
    ]);
    expect(resumed.skippedPhases).toEqual([]);
  });
});
