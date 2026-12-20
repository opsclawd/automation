# Default Routing Policy

## Overview

This document defines the model routing policy for the AI SDLC Orchestrator.
Routing is configured via `.ai-orchestrator.json` under `agent.profiles`, `agent.roles`, `agent.phaseProfiles`, and `agent.pinnedRuntimeProfiles` (with machine-specific overrides in gitignored `.ai-orchestrator.local.json`).

## Canonical Phase Roles

Phase handlers resolve agent profiles through six canonical roles (`PHASE_ROLES` in `packages/domain/src/phase-role.ts`):

| Phase Role | Default Profile | Fallback | Phases |
|---|---|---|---|
| `planner` | `neon` | `gemini` | `plan-design` |
| `pr-reviewer` | `neon` | `gemini` | `architecture-review` |
| `implementer` | `gemini` | `neon` | `implement`, `architecture-fix` |
| `fixer` | `gemini` | `neon` | `fix-review`, `fix-validate` |
| `critic` | `neon` | `gemini` | `spec-review`, `quality-review`, `follow-up-review` |
| `task-agent` | `gemini-low` | `gemini` | `create-pr`, `result-writer` |

## Fallback Triggers

Each `phaseProfiles` entry can specify a `fallbackTriggers` array. Default triggers (when unset):

| Trigger | Description |
|---|---|
| `timeout` | Agent exceeded the profile's `timeoutMinutes` |
| `contract_violation` | Agent returned an invalid result or missing artifact |

Additional supported triggers (see `fallbackTriggerSchema` in `packages/shared/src/config/schema.ts`):

- `missing_required_artifact`, `prompt_budget_exceeded`, `invalid_result_json`, `runtime_error`, `token_limit_exceeded`, `quota_exceeded`, `provider_error`, `no_output`.

### Synthesis-from-transcript events

When an agent invocation ends with `contract_violation` for `MISSING_REQUIRED_ARTIFACT` on a prose artifact (e.g., `implementation-log.md`) and git state shows real work was committed without a summary, the orchestrator invokes the `result-writer` profile to synthesize the summary from the transcript tail:

| Event | Level | When |
|---|---|---|
| `artifact.synthesized_from_transcript` | warn | Synthesis invocation wrote the missing artifact |
| `artifact.synthesis_failed` | warn | Synthesis invocation ran but produced no usable artifact (or BLOCKED) |
| `artifact.synthesis_policy_not_satisfied` | info | Pre-flight policy returned `no_policy_match` (no invocation attempted) |

The synthesis row is linked to the primary invocation via `fallbackOfInvocationId` and `fallbackReason: 'synthesized_from_transcript'` (metadata-only; not configured in `fallbackTriggers`).

## Customizing Routing

Override per-repo in `.ai-orchestrator.json` or locally in `.ai-orchestrator.local.json`:

```json
{
  "agent": {
    "phaseProfiles": {
      "implement": {
        "role": "implementer",
        "fallbackTriggers": ["timeout", "contract_violation", "missing_required_artifact"]
      }
    }
  }
}
```

## Runtime Pinning & Role Profile Mapping

By default, phases route independently via `agent.phaseProfiles`. To avoid mid-run provider switching (contract drift, prompt cache loss, harder debugging), runs can pin a single runtime (`antigravity`, `claude-code`, `codex`, or `opencode`) for their entire lifecycle.

### Runtime × Role Profile Matrix

| Phase Role | `antigravity` | `claude-code` | `codex` | `opencode` |
|---|---|---|---|---|
| `planner` | `neon` | `opus` | `luna` | `minimax` |
| `pr-reviewer` | `neon` | `opus` | `luna` | `minimax` |
| `implementer` | `gemini` | `sonnet` | `luna` | `minimax` |
| `fixer` | `gemini` | `sonnet` | `luna` | `minimax` |
| `critic` | `neon` | `sonnet` | `luna` | `minimax` |
| `task-agent` | `gemini-low` | `haiku` | `luna` | `minimax` |

### Fail-Loudly Policy

When a run has a pinned runtime and encounters a role with no mapped profile (or a profile whose `runtime` does not match the pin), the orchestrator throws `PinnedRuntimeResolutionError` rather than silently switching providers.

Config validation enforces:
1. Every pinned runtime key is one of `claude-code`, `antigravity`, `codex`, `opencode`.
2. Every target profile exists in `agent.profiles`.
3. Every target profile's `runtime` matches the pinned runtime key.

## Measuring Impact

Compare routing strategies and token efficiency across runs:

```bash
pnpm run compare-runs <run-id-a> <run-id-b>
```

Primary efficiency metric: **fresh input tokens per accepted unit of work** (`max(input_tokens - cached_tokens, 0)`), alongside cache hit rate, invocations per task/comment, and duplicate-invocation detection.
