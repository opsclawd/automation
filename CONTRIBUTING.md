# Contributing

## Development setup

Requirements: Node.js 22+ (see `.nvmrc`) and pnpm 9+.

```bash
corepack enable
pnpm install
pnpm -r build
```

## Verification gates (required before opening a PR)

CI runs all five checks on every pull request. Run them locally before pushing:

```bash
pnpm -r build       # Build all workspace packages and apps
pnpm -r typecheck   # TypeScript typecheck across all workspaces
pnpm lint           # ESLint (--max-warnings=0)
pnpm boundaries     # Clean Architecture layer & circular-dependency checks
pnpm -r test        # Full test suite
```

## Architecture boundaries

Dependencies flow inward only (`shared ← domain ← application ← apps/api`, with `infrastructure` importing application port contracts only and wired in `apps/api/src/compose.ts`). See [`AGENTS.md`](AGENTS.md) for the full set of boundary rules and conventions.

## Local configuration

Do not commit machine-specific model choices or webhook URLs to `.ai-orchestrator.json`. Put local overrides in `.ai-orchestrator.local.json` (gitignored).
