export interface GitHubIssue {
  number: number;
  title: string;
  body: string;
  labels: string[];
  state?: 'open' | 'closed' | string;
}

export interface GitHubIssueComment {
  id: number;
  author: string;
  body: string;
  createdAt: Date;
}

export interface PullRequest {
  number: number;
  url: string;
  state: 'open' | 'closed' | 'merged';
}

/** PR metadata including branch name, used by the poller. */
export interface PullRequestDetail extends PullRequest {
  headRefName: string;
  baseRefName?: string;
  title?: string;
  body?: string;
}

export interface ListPullRequestsInput {
  repoFullName: string;
  headBranch?: string;
  baseBranch?: string;
  state?: 'open' | 'closed' | 'merged' | 'all';
}

export interface PullRequestSummary extends PullRequest {
  headRefName: string;
  baseRefName?: string;
  mergeCommitSha?: string;
  mergedAt?: string;
}

/** Raw GitHub review comment (wire shape from REST API).
 *  Distinct from the persisted `PrReviewComment` domain record in @ai-sdlc/domain. */
export interface GitHubReviewComment {
  id: number;
  prNumber: number;
  path: string;
  line: number | null;
  reviewer: string;
  body: string;
  createdAt: Date;
  /** Present when this comment is itself a reply to another comment. */
  inReplyToId?: number;
  /** The pull request review ID this inline comment belongs to (from pull_request_review_id). Used for APPROVED review filtering. */
  reviewId?: number;
}

export interface CreatePullRequestInput {
  repoFullName: string;
  baseBranch: string;
  headBranch: string;
  title: string;
  body: string;
  draft?: boolean;
}

export interface UpdatePullRequestInput {
  repoFullName: string;
  prNumber: number;
  title?: string | undefined;
  body?: string | undefined;
}

export interface PullRequestReview {
  id: number;
  state: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENT' | 'PENDING';
  user: string;
}

export interface PrMergeReadiness {
  prNumber: number;
  state: 'open' | 'closed' | 'merged';
  isMerged: boolean;
  ciStatus: 'passed' | 'failed' | 'pending';
  checkCount?: number | undefined;
  mergeStateStatus?: 'clean' | 'blocked' | 'dirty' | 'behind' | 'unstable' | 'unknown' | undefined;
  autoMergeEnabled?: boolean | undefined;
  details?: string | undefined;
  baseRefName?: string | undefined;
  mergedAt?: string | undefined;
  mergeCommitSha?: string | undefined;
}

export type MergeMethod = 'squash' | 'merge' | 'rebase';

/**
 * Best-effort result of requesting GitHub auto-merge. `requested: false` is
 * not an error — it means the repository has auto-merge disabled or the
 * request otherwise couldn't be honored (e.g. branch protection). GitHub's
 * configured merge requirements remain the authoritative gate either way;
 * this never bypasses them.
 */
export interface RequestAutoMergeResult {
  requested: boolean;
  reason?: string | undefined;
}

export interface GitHubPort {
  getIssue(repoFullName: string, issueNumber: number): Promise<GitHubIssue>;
  listIssueComments(repoFullName: string, issueNumber: number): Promise<GitHubIssueComment[]>;
  getPr(repoFullName: string, prNumber: number): Promise<PullRequestDetail>;
  getPrMergeReadiness(repoFullName: string, prNumber: number): Promise<PrMergeReadiness>;
  createPullRequest(input: CreatePullRequestInput): Promise<PullRequest>;
  requestAutoMerge(
    repoFullName: string,
    prNumber: number,
    mergeMethod: MergeMethod,
  ): Promise<RequestAutoMergeResult>;
  listReviewComments(repoFullName: string, prNumber: number): Promise<GitHubReviewComment[]>;
  listPrCommentsSince(
    repoFullName: string,
    prNumber: number,
    sinceIso: string,
  ): Promise<GitHubReviewComment[]>;
  replyToReviewComment(
    repoFullName: string,
    prNumber: number,
    commentId: number,
    body: string,
  ): Promise<GitHubReviewComment>;
  resolveReviewThread(repoFullName: string, prNumber: number, commentId: number): Promise<void>;
  updateIssueLabels(
    repoFullName: string,
    issueNumber: number,
    labels: { add?: string[]; remove?: string[] },
  ): Promise<void>;
  listReviews(repoFullName: string, prNumber: number): Promise<PullRequestReview[]>;
  listPullRequests?(input: ListPullRequestsInput): Promise<PullRequestSummary[]>;
  updatePullRequest?(input: UpdatePullRequestInput): Promise<void>;
  searchIssues?(repoFullName: string, query: string): Promise<GitHubIssue[]>;
  verifyCapabilities?(repoFullName: string): Promise<{ canWrite: boolean; permission: string }>;
  isAutoMergeAllowed?(repoFullName: string): Promise<boolean>;
  /**
   * Best-effort: copies `sourceBranch`'s required-status-check branch
   * protection onto `targetBranch`, if `sourceBranch` has any configured.
   * Branches created dynamically by the orchestrator (e.g. release-batch
   * branches) start with no branch protection at all, which means GitHub's
   * native `--auto` merge (see `requestAutoMerge`) has nothing to wait on
   * and will merge as soon as the PR is mergeable, regardless of whether
   * CI has finished or failed. Mirroring the source branch's required
   * checks (typically the default branch) restores the intended gate.
   * `applied: false` is not an error — the source branch may simply have
   * no protection to mirror, or the operation may not be permitted.
   */
  mirrorBranchProtection?(
    repoFullName: string,
    sourceBranch: string,
    targetBranch: string,
  ): Promise<{ applied: boolean; reason?: string }>;
}
