import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { GhCliAdapter } from '../gh-cli-adapter.js';
import { GitHubFailedError } from '../errors.js';

const fixtures = join(fileURLToPath(new URL('.', import.meta.url)), '..', '__fixtures__');
const ok = new GhCliAdapter({ ghPath: join(fixtures, 'fake-gh-success.sh'), maxRetries: 0 });
const bad = new GhCliAdapter({
  ghPath: join(fixtures, 'fake-gh-fail.sh'),
  maxRetries: 1,
  backoffMs: 1,
});

describe('GhCliAdapter reads', () => {
  it('parses an issue', async () => {
    const issue = await ok.getIssue('o/r', 7);
    expect(issue.title).toBe('T');
    expect(issue.labels).toEqual(['bug']);
  });

  it('normalises issue state to lowercase, matching PR state normalisation', async () => {
    const issue = await ok.getIssue('o/r', 7);
    expect(issue.state).toBe('open');
  });

  it('parses issue comments from REST shape', async () => {
    const cs = await ok.listIssueComments('o/r', 7);
    expect(cs).toHaveLength(1);
    expect(cs[0]).toEqual({
      id: 9001,
      author: 'octocat',
      body: 'issue comment body',
      createdAt: new Date('2026-06-04T00:00:00Z'),
    });
  });

  it('parses PR metadata and normalises state to lowercase, including baseRefName', async () => {
    const pr = await ok.getPr('o/r', 5);
    expect(pr.headRefName).toBe('feat-x');
    expect(pr.baseRefName).toBe('main');
    expect(pr.state).toBe('open');
    expect(pr.title).toBe('T');
    expect(pr.body).toBe('B');
  });

  it('parses PR merge readiness including baseRefName, mergedAt, mergeCommitSha, and checkCount', async () => {
    const readiness = await ok.getPrMergeReadiness('o/r', 5);
    expect(readiness.prNumber).toBe(5);
    expect(readiness.baseRefName).toBe('main');
    expect(readiness.mergeStateStatus).toBe('clean');
    expect(readiness.autoMergeEnabled).toBe(true);
    expect(readiness.mergedAt).toBe('2026-09-11T12:00:00Z');
    expect(readiness.mergeCommitSha).toBe('sha-merge-123');
    expect(readiness.checkCount).toBe(0);
  });

  it('lists pull requests filtered by head, base, and state', async () => {
    const prs = await ok.listPullRequests({
      repoFullName: 'o/r',
      headBranch: 'ai/issue-1',
      baseBranch: 'release/batch-1',
      state: 'all',
    });
    expect(prs).toEqual([
      {
        number: 11,
        url: 'https://x/pr/11',
        state: 'merged',
        headRefName: 'ai/issue-1',
        baseRefName: 'release/batch-1',
        mergeCommitSha: 'sha-merged-11',
        mergedAt: '2026-12-31T02:27:07Z',
      },
    ]);
  });

  it('checks isAutoMergeAllowed returning true when allowed and false on failure', async () => {
    const allowed = await ok.isAutoMergeAllowed('o/r');
    expect(allowed).toBe(true);

    const disallowed = await bad.isAutoMergeAllowed('o/r');
    expect(disallowed).toBe(false);
  });

  it('maps review comments from REST shape', async () => {
    const cs = await ok.listReviewComments('o/r', 5);
    expect(cs[0]).toMatchObject({ id: 9001, path: 'a.ts', reviewer: 'octocat' });
    expect(cs[0].inReplyToId).toBeUndefined();
  });

  it('throws GitHubFailedError after retries exhausted', async () => {
    await expect(bad.getIssue('o/r', 7)).rejects.toBeInstanceOf(GitHubFailedError);
  });
});

describe('GhCliAdapter writes', () => {
  it('posts a reply via the REST replies endpoint and returns the created comment', async () => {
    const log = join(tmpdir(), `gh-log-${Date.now()}.txt`);
    writeFileSync(log, '');
    try {
      const adapter = new GhCliAdapter({
        ghPath: join(fixtures, 'fake-gh-success.sh'),
        maxRetries: 0,
        env: { FAKE_GH_LOG: log },
      });
      const res = await adapter.replyToReviewComment('o/r', 5, 9001, 'thanks');
      expect(res).toEqual({
        id: 9002,
        prNumber: 5,
        path: 'a.ts',
        line: 3,
        reviewer: 'octocat',
        body: 'thanks',
        createdAt: new Date('2026-06-04T00:00:00Z'),
        inReplyToId: 9001,
      });
      const calls = readFileSync(log, 'utf-8');
      expect(calls).toContain('api repos/o/r/pulls/5/comments/9001/replies --method POST');
    } finally {
      rmSync(log, { force: true });
    }
  });

  it('resolves a review thread via graphql', async () => {
    const adapter = new GhCliAdapter({
      ghPath: join(fixtures, 'fake-gh-success.sh'),
      maxRetries: 0,
    });
    await expect(adapter.resolveReviewThread('o/r', 5, 9001)).resolves.toBeUndefined();
  });

  it('updates issue labels', async () => {
    const adapter = new GhCliAdapter({
      ghPath: join(fixtures, 'fake-gh-success.sh'),
      maxRetries: 0,
    });
    await expect(
      adapter.updateIssueLabels('o/r', 7, { add: ['ai:pr-ready'], remove: ['ai:in-progress'] }),
    ).resolves.toBeUndefined();
  });

  it('creates a PR and returns the parsed number', async () => {
    const adapter = new GhCliAdapter({
      ghPath: join(fixtures, 'fake-gh-success.sh'),
      maxRetries: 0,
    });
    const pr = await adapter.createPullRequest({
      repoFullName: 'o/r',
      baseBranch: 'main',
      headBranch: 'feat-x',
      title: 'T',
      body: 'B',
    });
    expect(pr.number).toBe(99);
    expect(pr.state).toBe('open');
  });

  it('updates a PR title and body via gh pr edit', async () => {
    const log = join(tmpdir(), `gh-log-${Date.now()}.txt`);
    writeFileSync(log, '');
    try {
      const adapter = new GhCliAdapter({
        ghPath: join(fixtures, 'fake-gh-success.sh'),
        maxRetries: 0,
        env: { FAKE_GH_LOG: log },
      });
      await adapter.updatePullRequest({
        repoFullName: 'o/r',
        prNumber: 99,
        title: 'New Title',
        body: 'New Body',
      });
      const calls = readFileSync(log, 'utf-8');
      expect(calls).toContain('pr edit 99 --repo o/r --title New Title --body New Body');
    } finally {
      rmSync(log, { force: true });
    }
  });

  it('requests auto-merge with the given method and reports the flag used', async () => {
    const log = join(tmpdir(), `gh-log-${Date.now()}.txt`);
    writeFileSync(log, '');
    try {
      const adapter = new GhCliAdapter({
        ghPath: join(fixtures, 'fake-gh-success.sh'),
        maxRetries: 0,
        env: { FAKE_GH_LOG: log },
      });
      const result = await adapter.requestAutoMerge('o/r', 99, 'rebase');
      expect(result).toEqual({ requested: true });
      const calls = readFileSync(log, 'utf-8');
      expect(calls).toContain('pr merge 99 --repo o/r --auto --rebase');
    } finally {
      rmSync(log, { force: true });
    }
  });

  it('reports requested: false with a reason when auto-merge is unavailable', async () => {
    const result = await bad.requestAutoMerge('o/r', 99, 'squash');
    expect(result.requested).toBe(false);
    expect(result.reason).toContain('Service Unavailable');
  });
});

describe('GhCliAdapter verifyCapabilities', () => {
  it('returns canWrite: true and permission when viewerPermission is WRITE or ADMIN', async () => {
    const res = await ok.verifyCapabilities('o/r');
    expect(res).toEqual({ canWrite: true, permission: 'ADMIN' });
  });

  it('throws GitHubFailedError when gh command fails', async () => {
    await expect(bad.verifyCapabilities('o/r')).rejects.toBeInstanceOf(GitHubFailedError);
  });
});

describe('GhCliAdapter mirrorBranchProtection (#1247)', () => {
  it('applies the source branch required status checks to the target branch', async () => {
    const log = join(tmpdir(), `fake-gh-log-${Date.now()}-${Math.random()}.txt`);
    try {
      const adapter = new GhCliAdapter({
        ghPath: join(fixtures, 'fake-gh-success.sh'),
        maxRetries: 0,
        env: { FAKE_GH_LOG: log },
      });
      const result = await adapter.mirrorBranchProtection('o/r', 'protected-source', 'release/x');
      expect(result).toEqual({ applied: true });
      const calls = readFileSync(log, 'utf-8');
      expect(calls).toContain('branches/protected-source/protection');
      expect(calls).toContain('--method PUT');
      expect(calls).toContain('branches/release%2Fx/protection');
    } finally {
      rmSync(log, { force: true });
    }
  });

  it('reports applied: false with a reason when the source branch has no protection', async () => {
    const result = await ok.mirrorBranchProtection('o/r', 'unprotected-source', 'release/x');
    expect(result.applied).toBe(false);
    expect(result.reason).toContain('source branch has no protection to mirror');
  });

  it('reports applied: false with a reason when the GitHub API is entirely unavailable', async () => {
    const result = await bad.mirrorBranchProtection('o/r', 'main', 'release/x');
    expect(result.applied).toBe(false);
    expect(result.reason).toBeDefined();
  });
});
