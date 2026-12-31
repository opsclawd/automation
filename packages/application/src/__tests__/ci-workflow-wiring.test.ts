import { describe, it, expect } from 'vitest';
import {
  findUnwiredCiWorkflowSteps,
  formatUnwiredCiWorkflowStepsMessage,
  extractWorkflowSteps,
  extractRepoLocalScriptInvocations,
} from '../ci-workflow-wiring.js';

describe('extractWorkflowSteps', () => {
  it('extracts inline, quoted, and multiline block scalar run steps', () => {
    const yaml = `
name: CI
on: [push]
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Inline step
        run: pnpm test:assembly # run assembly suite
      - run: "npm run check:migrations"
        name: Quoted step
      - name: Block step
        run: |
          pnpm install --frozen-lockfile
          pnpm build
          pnpm check:security
      - name: Folded step
        run: >-
          pnpm lint &&
          pnpm check:schema
`;

    expect(extractWorkflowSteps(yaml)).toEqual([
      { name: 'Inline step', run: 'pnpm test:assembly' },
      { name: 'Quoted step', run: 'npm run check:migrations' },
      {
        name: 'Block step',
        run: 'pnpm install --frozen-lockfile\npnpm build\npnpm check:security',
      },
      { name: 'Folded step', run: 'pnpm lint && pnpm check:schema' },
    ]);
  });
});

describe('extractRepoLocalScriptInvocations', () => {
  it('extracts pnpm and npm run scripts while ignoring pnpm/npm built-in subcommands', () => {
    const script = `
      pnpm install --frozen-lockfile
      npm ci
      pnpm dlx tsx scripts/gen.ts
      NODE_ENV=test pnpm -r build
      pnpm --filter @ai-sdlc/api run check:migrations
      npm run check:security && npm test
      echo "done"
    `;

    expect(extractRepoLocalScriptInvocations(script)).toEqual([
      { command: 'pnpm -r build', script: 'build' },
      { command: 'pnpm --filter @ai-sdlc/api run check:migrations', script: 'check:migrations' },
      { command: 'npm run check:security', script: 'check:security' },
      { command: 'npm test', script: 'test' },
    ]);
  });
});

describe('findUnwiredCiWorkflowSteps', () => {
  const baseWorkflow = `
jobs:
  ci:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Install
        run: pnpm install --frozen-lockfile
      - name: Build
        run: pnpm -r build
`;

  it('flags a newly added CI step invoking an unwired pnpm script', () => {
    const afterWorkflow = `${baseWorkflow}      - name: Assembly suite\n        run: pnpm test:assembly\n`;
    const findings = findUnwiredCiWorkflowSteps({
      workflowDiffs: [
        {
          file: '.github/workflows/ci.yml',
          beforeContent: baseWorkflow,
          afterContent: afterWorkflow,
        },
      ],
      resolvedCommands: ['pnpm build', 'pnpm test'],
    });

    expect(findings).toEqual([
      {
        file: '.github/workflows/ci.yml',
        stepName: 'Assembly suite',
        command: 'pnpm test:assembly',
        script: 'test:assembly',
      },
    ]);
  });

  it('flags a newly added CI step invoking an unwired npm run script', () => {
    const afterWorkflow = `${baseWorkflow}      - name: Verify migrations\n        run: npm run check:migrations\n`;
    const findings = findUnwiredCiWorkflowSteps({
      workflowDiffs: [
        {
          file: '.github/workflows/ci.yml',
          beforeContent: baseWorkflow,
          afterContent: afterWorkflow,
        },
      ],
      resolvedCommands: ['pnpm build'],
    });

    expect(findings).toEqual([
      {
        file: '.github/workflows/ci.yml',
        stepName: 'Verify migrations',
        command: 'npm run check:migrations',
        script: 'check:migrations',
      },
    ]);
  });

  it('flags only unwired commands inside a multiline run: | block', () => {
    const afterWorkflow = `${baseWorkflow}      - name: Checks\n        run: |\n          pnpm install --frozen-lockfile\n          pnpm build\n          pnpm check:security\n`;
    const findings = findUnwiredCiWorkflowSteps({
      workflowDiffs: [
        {
          file: '.github/workflows/ci.yml',
          beforeContent: baseWorkflow,
          afterContent: afterWorkflow,
        },
      ],
      resolvedCommands: ['pnpm build'],
    });

    expect(findings).toEqual([
      {
        file: '.github/workflows/ci.yml',
        stepName: 'Checks',
        command: 'pnpm check:security',
        script: 'check:security',
      },
    ]);
  });

  it('flags newly created workflow files introducing unwired scripts', () => {
    const findings = findUnwiredCiWorkflowSteps({
      workflowDiffs: [
        {
          file: '.github/workflows/security.yaml',
          beforeContent: '',
          afterContent: `
jobs:
  sec:
    steps:
      - name: Custom audit
        run: pnpm run audit:custom
`,
        },
      ],
      resolvedCommands: ['pnpm build'],
    });

    expect(findings).toEqual([
      {
        file: '.github/workflows/security.yaml',
        stepName: 'Custom audit',
        command: 'pnpm run audit:custom',
        script: 'audit:custom',
      },
    ]);
  });

  it('passes when the added step script is already wired (including with flags or -r)', () => {
    const afterWorkflow = `${baseWorkflow}      - name: Lint\n        run: pnpm lint\n      - name: Assembly\n        run: pnpm test:assembly\n`;
    const findings = findUnwiredCiWorkflowSteps({
      workflowDiffs: [
        {
          file: '.github/workflows/ci.yml',
          beforeContent: baseWorkflow,
          afterContent: afterWorkflow,
        },
      ],
      resolvedCommands: ['pnpm build', 'pnpm lint', 'pnpm test:assembly --reporter=verbose'],
    });

    expect(findings).toEqual([]);
  });

  it('never flags pre-existing unwired steps when editing another part of the workflow', () => {
    const beforeWithLegacy = `${baseWorkflow}      - name: Legacy check\n        run: pnpm legacy:check\n`;
    const afterWithInstallUpdate = `${beforeWithLegacy}      - name: Cache\n        run: pnpm store prune\n`;
    const findings = findUnwiredCiWorkflowSteps({
      workflowDiffs: [
        {
          file: '.github/workflows/ci.yml',
          beforeContent: beforeWithLegacy,
          afterContent: afterWithInstallUpdate,
        },
      ],
      resolvedCommands: ['pnpm build'],
    });

    expect(findings).toEqual([]);
  });
});

describe('formatUnwiredCiWorkflowStepsMessage', () => {
  it('names the workflow file, step name, missing command, and validation.additionalCommands', () => {
    const message = formatUnwiredCiWorkflowStepsMessage([
      {
        file: '.github/workflows/ci.yml',
        stepName: 'Verify migrations',
        command: 'pnpm check:migrations',
        script: 'check:migrations',
      },
    ]);

    expect(message).toContain('.github/workflows/ci.yml');
    expect(message).toContain('Verify migrations');
    expect(message).toContain('pnpm check:migrations');
    expect(message).toContain('check:migrations');
    expect(message).toContain('validation.additionalCommands');
  });
});
