import { getGitCommitExcludePathspecsString } from '../artifacts/orchestrator-artifacts.js';

export const WORKSPACE_CONSTRAINTS = `## WORKSPACE CONSTRAINTS

Your working directory is a dedicated git worktree with the repository's complete history. Run all commands from it. Do NOT cd to or read paths outside this directory — external-directory access is automatically rejected. git log, git diff, etc. work here directly.

.ai-orchestrator.local.json, if one exists, lives only in the main checkout and is intentionally not copied into your worktree — it is operator-machine-specific and not part of your task. Do not search for it or read it outside this directory. Reason about configuration using only .ai-orchestrator.json in your own working directory; treat it as the effective config for your task.`;

export const SCRATCH_FILE_POLICY = `Transient working files and scratch scripts MUST be written inside \`.ai-tmp/\`. \`.ai-tmp/\` is excluded via worktree-local git excludes and must never be staged or committed. Nothing may be written to the worktree root unless it is a declared deliverable.`;

export const JSON_ESCAPING = `All string values in the JSON output must be valid JSON string literals. If evidence, rationale, summary, or other freeform text (including embedded Markdown such as design_md/plan_md) quotes a code identifier, file path, backslash-containing path, or literal string, escape every \`"\` as \`\\"\` and every backslash as \`\\\\\` inside that value. Do not emit a raw, unescaped \`"\` or \`\\\` inside a JSON string.`;

export const DEFAULT_SELF_VERIFY_INSTRUCTIONS =
  'Limit your own verification to: typecheck and lint for the files you changed, plus only the specific unit test(s) that directly cover them.';

export function formatSelfVerifyInstructions(commands?: readonly string[]): string {
  if (!commands || commands.length === 0) {
    return DEFAULT_SELF_VERIFY_INSTRUCTIONS;
  }
  const formattedList = commands.map((c) => `- \`${c}\``).join('\n');
  return `Limit your own verification to:\n${formattedList}\nplus only the specific unit test(s) that directly cover your changes.`;
}

export function getPostPrReviewCommitPolicy(isBatch: boolean): string {
  const subject = isBatch ? 'these comments' : 'this comment';
  const verb = isBatch ? 'are' : 'is';
  const readSubject = isBatch ? 'the comments' : 'the comment';
  const excludes = getGitCommitExcludePathspecsString();
  return `## Instructions

Make a judgement call: ${verb} ${subject} technically valid?

If code changes are required:
1. Edit the relevant source files
2. Commit your changes:
   a. Record HEAD before: \`PRE_HEAD=$(git rev-parse HEAD)\`
   b. Stage and commit: \`git add -A -- . ${excludes} && git commit -m "fix: address PR review feedback"\`
   c. If git commit exits non-zero, the pre-commit hook failed. Read the hook/lint
      output, FIX the reported errors, and retry the commit. Never report a fixed action with a failed or skipped commit.
   d. After a successful commit, confirm HEAD advanced:
      \`[ "$(git rev-parse HEAD)" != "$PRE_HEAD" ] || { echo "COMMIT DID NOT ADVANCE HEAD"; exit 1; }\`
   e. Confirm clean worktree:
      \`[ -z "$(git status --porcelain -- . ${excludes})" ] || { echo "WORKTREE DIRTY AFTER COMMIT"; exit 1; }\`
3. Do NOT push. The orchestrator will push only after validation passes.

If ${isBatch ? 'comments are' : 'the comment is'} invalid, include your reasoning in replyBody.

IMPORTANT: Do NOT post replies yourself. The orchestrator handles posting.
IMPORTANT: Do NOT push to any remote branch.

---

**CRITICAL: Do NOT run any of the following commands.**
- Do NOT run npm/pnpm/yarn/bun build, test, lint, typecheck, boundaries, or test:bash
- Do NOT run any shell scripts that invoke tests or linters
- Do NOT run npm/pnpm/yarn/bun install or any package manager commands
- Do NOT verify your fix - the orchestrator handles all verification deterministically

Your ONLY responsibility is: read ${readSubject}, make code changes (if needed), commit the changes locally (verifying HEAD advanced), write your output, and stop immediately.`;
}
