import type {
  GitHubPort,
  GitHubIssue,
  GitHubIssueComment,
  PullRequest,
  PullRequestDetail,
  PullRequestReview,
  GitHubReviewComment,
  CreatePullRequestInput,
  UpdatePullRequestInput,
  ListPullRequestsInput,
  PullRequestSummary,
  MergeMethod,
  RequestAutoMergeResult,
} from '../ports/github-port.js';

export class FakeGitHubPort implements GitHubPort {
  issues = new Map<string, GitHubIssue>();
  prs = new Map<string, PullRequestDetail>();
  comments = new Map<string, GitHubReviewComment[]>();
  issueComments = new Map<string, GitHubIssueComment[]>();
  repliesPosted: Array<{
    repoFullName: string;
    prNumber: number;
    commentId: number;
    body: string;
  }> = [];
  resolvedThreads: Array<{ repoFullName: string; prNumber: number; commentId: number }> = [];
  labelChanges: Array<{
    repoFullName: string;
    issueNumber: number;
    add?: string[];
    remove?: string[];
  }> = [];
  createdPrs: PullRequest[] = [];
  createdPrInputs: CreatePullRequestInput[] = [];
  updatedPrInputs: UpdatePullRequestInput[] = [];
  reviews = new Map<string, PullRequestReview[]>();
  mergeReadiness = new Map<string, import('../ports/github-port.js').PrMergeReadiness>();
  autoMergeRequests: Array<{ repoFullName: string; prNumber: number; mergeMethod: MergeMethod }> =
    [];
  autoMergeResult: RequestAutoMergeResult = { requested: true };
  autoMergeAllowedByRepo = new Map<string, boolean>();
  defaultAutoMergeAllowed = true;
  isAutoMergeAllowedCalls: string[] = [];
  viewerPermissionByRepo = new Map<string, string>();
  verifyCapabilitiesCalls: string[] = [];
  mirrorBranchProtectionCalls: Array<{
    repoFullName: string;
    sourceBranch: string;
    targetBranch: string;
  }> = [];
  mirrorBranchProtectionResult: { applied: boolean; reason?: string } = { applied: true };

  async getIssue(repoFullName: string, issueNumber: number): Promise<GitHubIssue> {
    const i = this.issues.get(`${repoFullName}/${issueNumber}`);
    if (!i) throw new Error(`no issue ${repoFullName}#${issueNumber}`);
    return i;
  }

  async listIssueComments(
    repoFullName: string,
    issueNumber: number,
  ): Promise<GitHubIssueComment[]> {
    return this.issueComments.get(`${repoFullName}/${issueNumber}`) ?? [];
  }

  async getPr(repoFullName: string, prNumber: number): Promise<PullRequestDetail> {
    const pr = this.prs.get(`${repoFullName}/${prNumber}`);
    if (!pr) throw new Error(`no pr ${repoFullName}#${prNumber}`);
    return pr;
  }

  async getPrMergeReadiness(
    repoFullName: string,
    prNumber: number,
  ): Promise<import('../ports/github-port.js').PrMergeReadiness> {
    const key = `${repoFullName}/${prNumber}`;
    const configured = this.mergeReadiness.get(key);
    if (configured) return configured;

    const pr = this.prs.get(key);
    if (pr) {
      return {
        prNumber,
        state: pr.state,
        isMerged: pr.state === 'merged',
        ciStatus: pr.state === 'merged' ? 'passed' : 'pending',
        mergeStateStatus: pr.state === 'merged' ? 'clean' : 'unknown',
        baseRefName: pr.baseRefName,
        autoMergeEnabled: true,
      };
    }
    throw new Error(`no pr ${repoFullName}#${prNumber}`);
  }

  async listPullRequests(input: ListPullRequestsInput): Promise<PullRequestSummary[]> {
    const prefix = `${input.repoFullName}/`;
    const results: PullRequestSummary[] = [];
    for (const [key, pr] of this.prs.entries()) {
      if (!key.startsWith(prefix)) continue;
      if (input.headBranch && pr.headRefName !== input.headBranch) continue;
      if (input.baseBranch && pr.baseRefName !== input.baseBranch) continue;
      if (input.state && input.state !== 'all' && pr.state !== input.state) continue;
      const readiness = this.mergeReadiness.get(key);
      results.push({
        number: pr.number,
        url: pr.url,
        state: pr.state,
        headRefName: pr.headRefName,
        ...(pr.baseRefName !== undefined ? { baseRefName: pr.baseRefName } : {}),
        ...(readiness?.mergeCommitSha ? { mergeCommitSha: readiness.mergeCommitSha } : {}),
        ...(readiness?.mergedAt ? { mergedAt: readiness.mergedAt } : {}),
      });
    }
    return results;
  }

  async createPullRequest(input: CreatePullRequestInput): Promise<PullRequest> {
    this.createdPrInputs.push(input);
    const prNumber = this.createdPrs.length + 1;
    const pr: PullRequest = {
      number: prNumber,
      url: `https://example/pr/${prNumber}`,
      state: 'open',
    };
    this.createdPrs.push(pr);
    this.prs.set(`${input.repoFullName}/${prNumber}`, {
      ...pr,
      headRefName: input.headBranch,
      baseRefName: input.baseBranch,
      title: input.title,
      body: input.body,
    });
    return pr;
  }

  async updatePullRequest(input: UpdatePullRequestInput): Promise<void> {
    this.updatedPrInputs.push(input);
    const key = `${input.repoFullName}/${input.prNumber}`;
    const pr = this.prs.get(key);
    if (pr) {
      this.prs.set(key, {
        ...pr,
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.body !== undefined ? { body: input.body } : {}),
      });
    }
  }

  async requestAutoMerge(
    repoFullName: string,
    prNumber: number,
    mergeMethod: MergeMethod,
  ): Promise<RequestAutoMergeResult> {
    this.autoMergeRequests.push({ repoFullName, prNumber, mergeMethod });
    return this.autoMergeResult;
  }

  async listReviewComments(repoFullName: string, prNumber: number): Promise<GitHubReviewComment[]> {
    return this.comments.get(`${repoFullName}/${prNumber}`) ?? [];
  }

  async listPrCommentsSince(
    repoFullName: string,
    prNumber: number,
    sinceIso: string,
  ): Promise<GitHubReviewComment[]> {
    const all = this.comments.get(`${repoFullName}/${prNumber}`) ?? [];
    const since = new Date(sinceIso);
    return all.filter((c) => c.createdAt >= since);
  }

  async replyToReviewComment(
    repoFullName: string,
    prNumber: number,
    commentId: number,
    body: string,
  ): Promise<GitHubReviewComment> {
    this.repliesPosted.push({ repoFullName, prNumber, commentId, body });
    const key = `${repoFullName}/${prNumber}`;
    const existing = this.comments.get(key) ?? [];
    const newComment: GitHubReviewComment = {
      id: existing.length + 9000,
      prNumber,
      path: '',
      line: 0,
      reviewer: 'agent',
      body,
      createdAt: new Date(),
      inReplyToId: commentId,
    };
    existing.push(newComment);
    this.comments.set(key, existing);
    return newComment;
  }

  async resolveReviewThread(
    repoFullName: string,
    prNumber: number,
    commentId: number,
  ): Promise<void> {
    this.resolvedThreads.push({ repoFullName, prNumber, commentId });
  }

  async updateIssueLabels(
    repoFullName: string,
    issueNumber: number,
    labels: { add?: string[]; remove?: string[] },
  ): Promise<void> {
    this.labelChanges.push({ repoFullName, issueNumber, ...labels });
  }

  async listReviews(repoFullName: string, prNumber: number): Promise<PullRequestReview[]> {
    return this.reviews.get(`${repoFullName}/${prNumber}`) ?? [];
  }

  async searchIssues(repoFullName: string, query: string): Promise<GitHubIssue[]> {
    const results: GitHubIssue[] = [];
    const prefix = `${repoFullName}/`;
    for (const [key, issue] of this.issues.entries()) {
      if (key.startsWith(prefix)) {
        if (
          query === '' ||
          issue.title.toLowerCase().includes(query.toLowerCase()) ||
          issue.body.toLowerCase().includes(query.toLowerCase())
        ) {
          results.push(issue);
        }
      }
    }
    return results;
  }

  async verifyCapabilities(
    repoFullName: string,
  ): Promise<{ canWrite: boolean; permission: string }> {
    this.verifyCapabilitiesCalls.push(repoFullName);
    const permission = this.viewerPermissionByRepo.get(repoFullName) ?? 'ADMIN';
    const writePermissions = new Set(['ADMIN', 'MAINTAIN', 'WRITE']);
    if (!writePermissions.has(permission)) {
      throw new Error(
        `Insufficient GitHub permissions on ${repoFullName}: got '${permission}', required WRITE or ADMIN`,
      );
    }
    return { canWrite: true, permission };
  }

  async isAutoMergeAllowed(repoFullName: string): Promise<boolean> {
    this.isAutoMergeAllowedCalls.push(repoFullName);
    return this.autoMergeAllowedByRepo.get(repoFullName) ?? this.defaultAutoMergeAllowed;
  }

  async mirrorBranchProtection(
    repoFullName: string,
    sourceBranch: string,
    targetBranch: string,
  ): Promise<{ applied: boolean; reason?: string }> {
    this.mirrorBranchProtectionCalls.push({ repoFullName, sourceBranch, targetBranch });
    return this.mirrorBranchProtectionResult;
  }
}
