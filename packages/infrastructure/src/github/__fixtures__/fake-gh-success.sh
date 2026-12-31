#!/usr/bin/env bash
# Fake `gh` for adapter tests. Dispatches on argv and prints canned JSON.
# Records every invocation to $FAKE_GH_LOG (one line per call) so tests can assert.
set -uo pipefail
[[ -n "${FAKE_GH_LOG:-}" ]] && printf '%s\n' "$*" >> "$FAKE_GH_LOG"

case "$1 ${2:-}" in
  "issue view")
    echo '{"number":7,"title":"T","body":"B","labels":[{"name":"bug"}],"state":"OPEN"}' ;;
  "repo view")
    echo '{"viewerPermission":"ADMIN"}' ;;
  "pr view")
    echo '{"number":5,"url":"https://x/pr/5","state":"OPEN","headRefName":"feat-x","baseRefName":"main","title":"T","body":"B","statusCheckRollup":[],"mergeStateStatus":"CLEAN","autoMergeRequest":{"enabledAt":"2026-09-11T00:00:00Z"},"mergedAt":"2026-09-11T12:00:00Z","mergeCommit":{"oid":"sha-merge-123"}}' ;;
  "pr list")
    echo '[{"number":11,"url":"https://x/pr/11","state":"MERGED","headRefName":"ai/issue-1","baseRefName":"release/batch-1","mergeCommit":{"oid":"sha-merged-11"},"mergedAt":"2026-12-31T02:27:07Z"}]' ;;
  "api graphql")
    # resolveReviewThread query or mutation — return minimal success
    echo '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[{"id":"T_1","isResolved":false,"comments":{"nodes":[{"databaseId":9001}]}}]}}}}}' ;;
  "api"*)
    # REST: pulls/.../comments listing or replies post
    if [[ "$*" == *".allow_auto_merge"* ]]; then
      echo 'true'
    elif [[ "$*" == *"--method PUT"* && "$*" == *"/branches/"*"/protection"* ]]; then
      echo '{"required_status_checks":{"strict":true,"contexts":["quality-gates"]}}'
    elif [[ "$*" == *"/branches/protected-source/protection"* ]]; then
      echo '{"required_status_checks":{"strict":true,"contexts":["quality-gates"]}}'
    elif [[ "$*" == *"/branches/"*"/protection"* ]]; then
      echo '{"message":"Branch not protected","status":"404"}' >&2
      exit 1
    elif [[ "$*" == *"/replies"* ]]; then
      echo '{"id":9002,"path":"a.ts","line":3,"user":{"login":"octocat"},"body":"thanks","created_at":"2026-06-04T00:00:00Z","in_reply_to_id":9001}'
    elif [[ "$*" == *"/issues/"* ]]; then
      echo '[{"id":9001,"user":{"login":"octocat"},"body":"issue comment body","created_at":"2026-06-04T00:00:00Z"}]'
    else
      echo '[{"id":9001,"path":"a.ts","line":3,"user":{"login":"octocat"},"body":"fix","created_at":"2026-06-04T00:00:00Z","in_reply_to_id":null}]'
    fi ;;
  "pr create")
    echo "https://github.com/o/r/pull/99" ;;
  "pr edit")
    : ;;  # PR edit, no output
  "pr merge")
    echo '{"merged":false}' ;;
  "issue edit")
    : ;;  # label edit, no output
  *)
    echo "unhandled args: $*" >&2; exit 64 ;;
esac
