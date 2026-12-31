/**
 * Detects newly introduced CI workflow validation steps in `.github/workflows/*.ya?ml`
 * that invoke repository-local `pnpm` or `npm run` scripts not present in the
 * orchestrator's resolved validation command list.
 *
 * Follows #1148's detect-don't-run, fail-closed posture (see
 * `vitest-config-wiring.ts`): never executes commands discovered from workflow
 * diffs; only compares `beforeContent` vs `afterContent` and reports newly added
 * unwired commands with actionable guidance pointing to `.ai-orchestrator.json`'s
 * `validation.additionalCommands`.
 */

import { isCommandWired } from './vitest-config-wiring.js';

const CI_WORKFLOW_PATTERN = /^\.github\/workflows\/[^/]+\.ya?ml$/;

const PNPM_BUILTIN_COMMANDS = new Set([
  'install',
  'i',
  'add',
  'remove',
  'rm',
  'uninstall',
  'un',
  'update',
  'up',
  'store',
  'config',
  'env',
  'setup',
  'dlx',
  'exec',
  'create',
  'publish',
  'pack',
  'version',
  'init',
  'link',
  'ln',
  'unlink',
  'prune',
  'why',
  'list',
  'ls',
  'outdated',
  'audit',
  'patch',
  'patch-commit',
  'patch-remove',
  'rebuild',
  'rb',
  'fetch',
  'import',
  'deploy',
  'server',
  'bin',
  'root',
  'help',
  'licenses',
  'dedupe',
  'self-update',
]);

const PNPM_FLAGS_WITH_VALUE = new Set([
  '--filter',
  '-F',
  '--dir',
  '-C',
  '--workspace-concurrency',
  '--reporter',
  '--loglevel',
]);

export interface WorkflowStep {
  readonly name?: string | undefined;
  readonly run: string;
}

export interface RepoLocalScriptInvocation {
  readonly command: string;
  readonly script: string;
}

export interface CiWorkflowDiffInput {
  readonly file: string;
  readonly beforeContent: string;
  readonly afterContent: string;
}

export interface FindUnwiredCiWorkflowStepsInput {
  readonly workflowDiffs: readonly CiWorkflowDiffInput[];
  readonly resolvedCommands: readonly string[];
  readonly packageJsonScripts?: Readonly<Record<string, string>> | undefined;
}

export interface UnwiredCiWorkflowStepFinding {
  readonly file: string;
  readonly stepName?: string | undefined;
  readonly command: string;
  readonly script: string;
}

export function isCiWorkflowPath(path: string): boolean {
  return CI_WORKFLOW_PATTERN.test(path);
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return trimmed.replace(/\s+#.*$/, '').trim();
}

function isBlockScalarHeader(raw: string): { kind: 'literal' | 'folded' } | undefined {
  const withoutComment = raw
    .trim()
    .replace(/\s+#.*$/, '')
    .trim();
  const match = /^([|>])(?:[+-]?\d*|\d*[+-]?)$/.exec(withoutComment);
  if (!match) return undefined;
  return { kind: match[1] === '>' ? 'folded' : 'literal' };
}

function parseKeyValue(text: string): { key: string; value: string } | undefined {
  const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(text);
  if (!match) return undefined;
  return { key: match[1]!, value: match[2]! };
}

/**
 * Extracts GitHub Actions `steps:` entries that define a `run:` command.
 * Zero-dependency indentation-aware parser supporting inline scalars and
 * multiline block scalars (`|`, `|-`, `|+`, `>`, `>-`, `>+`).
 */
export function extractWorkflowSteps(yamlContent: string): WorkflowStep[] {
  const lines = yamlContent.replace(/\r\n/g, '\n').split('\n');
  const steps: WorkflowStep[] = [];

  let stepsIndent: number | undefined;
  let stepItemIndent: number | undefined;
  let stepKeyIndent: number | undefined;
  let currentStep: { name?: string | undefined; run?: string | undefined } | undefined;

  const flushStep = (): void => {
    if (currentStep?.run !== undefined && currentStep.run.trim().length > 0) {
      steps.push({
        ...(currentStep.name ? { name: currentStep.name } : {}),
        run: currentStep.run,
      });
    }
    currentStep = undefined;
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      i++;
      continue;
    }

    const indent = line.length - line.trimStart().length;

    if (stepsIndent !== undefined) {
      const isStepSequenceLine =
        indent >= stepsIndent && (trimmed.startsWith('- ') || trimmed === '-');
      if (indent < stepsIndent || (indent === stepsIndent && !isStepSequenceLine)) {
        flushStep();
        stepsIndent = undefined;
        stepItemIndent = undefined;
        stepKeyIndent = undefined;
      }
    }

    if (stepsIndent === undefined) {
      if (/^steps:\s*(?:#.*)?$/.test(trimmed)) {
        stepsIndent = indent;
        stepItemIndent = undefined;
        stepKeyIndent = undefined;
      }
      i++;
      continue;
    }

    const isDashItem = trimmed.startsWith('- ') || trimmed === '-';
    if (isDashItem && (stepItemIndent === undefined || indent === stepItemIndent)) {
      flushStep();
      stepItemIndent = indent;
      currentStep = {};

      const afterDash = trimmed === '-' ? '' : trimmed.slice(2).trimStart();
      if (afterDash.length > 0) {
        stepKeyIndent = line.indexOf(afterDash, indent);
        const kv = parseKeyValue(afterDash);
        if (kv) {
          i = applyStepKeyValue(kv, stepKeyIndent, lines, i, currentStep);
          continue;
        }
      } else {
        stepKeyIndent = undefined;
      }
      i++;
      continue;
    }

    if (currentStep && stepItemIndent !== undefined && indent > stepItemIndent) {
      if (stepKeyIndent === undefined) {
        stepKeyIndent = indent;
      }
      if (indent === stepKeyIndent) {
        const kv = parseKeyValue(trimmed);
        if (kv) {
          i = applyStepKeyValue(kv, stepKeyIndent, lines, i, currentStep);
          continue;
        }
      }
    }

    i++;
  }

  flushStep();
  return steps;
}

function applyStepKeyValue(
  kv: { key: string; value: string },
  keyIndent: number,
  lines: readonly string[],
  lineIndex: number,
  currentStep: { name?: string | undefined; run?: string | undefined },
): number {
  if (kv.key === 'name') {
    const val = unquoteYamlScalar(kv.value);
    if (val.length > 0) {
      currentStep.name = val;
    }
    return lineIndex + 1;
  }

  if (kv.key === 'run') {
    const block = isBlockScalarHeader(kv.value);
    if (!block) {
      currentStep.run = unquoteYamlScalar(kv.value);
      return lineIndex + 1;
    }

    const collected: string[] = [];
    let idx = lineIndex + 1;
    let blockIndent: number | undefined;

    while (idx < lines.length) {
      const nextLine = lines[idx]!;
      const nextTrimmed = nextLine.trim();
      if (nextTrimmed.length === 0) {
        collected.push('');
        idx++;
        continue;
      }
      const nextIndent = nextLine.length - nextLine.trimStart().length;
      if (nextIndent <= keyIndent) {
        break;
      }
      if (blockIndent === undefined) {
        blockIndent = nextIndent;
      }
      collected.push(nextLine.slice(Math.min(blockIndent, nextLine.length)));
      idx++;
    }

    if (block.kind === 'folded') {
      currentStep.run = collected
        .map((l) => l.trim())
        .filter((l) => l.length > 0)
        .join(' ');
    } else {
      currentStep.run = collected.join('\n').trim();
    }
    return idx;
  }

  return lineIndex + 1;
}

function stripShellComment(line: string): string {
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"') {
        i++;
        continue;
      }
      if (ch === quote) {
        quote = undefined;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]!))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function splitShellCommands(script: string): string[] {
  const normalized = script.replace(/\\\r?\n/g, ' ');
  const segments: string[] = [];

  for (const rawLine of normalized.split(/\r?\n/)) {
    const line = stripShellComment(rawLine);
    let current = '';
    let quote: "'" | '"' | undefined;

    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      const next = line[i + 1];

      if (quote) {
        current += ch;
        if (ch === '\\' && quote === '"' && next !== undefined) {
          current += next;
          i++;
          continue;
        }
        if (ch === quote) {
          quote = undefined;
        }
        continue;
      }

      if (ch === "'" || ch === '"') {
        quote = ch;
        current += ch;
        continue;
      }

      if (ch === ';' || (ch === '&' && next === '&') || (ch === '|' && next === '|')) {
        if (current.trim().length > 0) {
          segments.push(current.trim());
        }
        current = '';
        if (ch !== ';') i++;
        continue;
      }

      current += ch;
    }

    if (current.trim().length > 0) {
      segments.push(current.trim());
    }
  }

  return segments;
}

function stripLeadingEnvAssignments(command: string): string {
  let rest = command.trim();
  while (true) {
    const match = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+(.*)$/.exec(rest);
    if (!match) break;
    rest = match[1]!.trim();
  }
  return rest;
}

/**
 * Extracts repository-local `pnpm` / `npm run` script invocations from a
 * step's `run:` shell script, filtering out pnpm/npm lifecycle and management
 * subcommands (e.g. `pnpm install`, `npm ci`, `pnpm dlx`).
 */
export function extractRepoLocalScriptInvocations(
  runScript: string,
  packageJsonScripts?: Readonly<Record<string, string>>,
): RepoLocalScriptInvocation[] {
  const results: RepoLocalScriptInvocation[] = [];

  for (const rawSegment of splitShellCommands(runScript)) {
    const segment = stripLeadingEnvAssignments(rawSegment);
    if (segment.length === 0) continue;

    const tokens = segment.split(/\s+/);
    const runner = tokens[0];

    if (runner === 'npm') {
      const sub = tokens[1];
      if (sub === 'test') {
        results.push({ command: segment, script: 'test' });
      } else if (
        (sub === 'run' || sub === 'run-script') &&
        tokens[2] &&
        !tokens[2].startsWith('-')
      ) {
        results.push({ command: segment, script: tokens[2] });
      }
      continue;
    }

    if (runner === 'pnpm') {
      let idx = 1;
      while (idx < tokens.length) {
        const tok = tokens[idx]!;
        if (PNPM_FLAGS_WITH_VALUE.has(tok)) {
          idx += 2;
          continue;
        }
        if (tok.startsWith('-')) {
          idx += 1;
          continue;
        }
        break;
      }

      const sub = tokens[idx];
      if (!sub) continue;

      if (sub === 'run' || sub === 'run-script') {
        const script = tokens[idx + 1];
        if (script && !script.startsWith('-')) {
          results.push({ command: segment, script });
        }
        continue;
      }

      const isKnownPackageScript =
        packageJsonScripts !== undefined &&
        Object.prototype.hasOwnProperty.call(packageJsonScripts, sub);

      if (sub === 'test' || isKnownPackageScript || !PNPM_BUILTIN_COMMANDS.has(sub)) {
        results.push({ command: segment, script: sub });
      }
    }
  }

  return results;
}

/**
 * Returns one finding per newly introduced CI workflow script invocation whose
 * script is not wired into `resolvedCommands`. Pre-existing steps present in
 * `beforeContent` are never flagged.
 */
export function findUnwiredCiWorkflowSteps(
  input: FindUnwiredCiWorkflowStepsInput,
): UnwiredCiWorkflowStepFinding[] {
  const findings: UnwiredCiWorkflowStepFinding[] = [];

  for (const diff of input.workflowDiffs) {
    if (!isCiWorkflowPath(diff.file)) continue;

    const beforeScripts = new Set<string>();
    for (const step of extractWorkflowSteps(diff.beforeContent)) {
      for (const inv of extractRepoLocalScriptInvocations(step.run, input.packageJsonScripts)) {
        beforeScripts.add(inv.script);
      }
    }

    const seenScriptsForFile = new Set<string>();
    for (const step of extractWorkflowSteps(diff.afterContent)) {
      for (const inv of extractRepoLocalScriptInvocations(step.run, input.packageJsonScripts)) {
        if (beforeScripts.has(inv.script)) continue;
        if (seenScriptsForFile.has(inv.script)) continue;

        const wired =
          isCommandWired(inv.script, input.resolvedCommands) ||
          input.resolvedCommands.some((cmd) => cmd.trim() === inv.command.trim());

        if (!wired) {
          seenScriptsForFile.add(inv.script);
          findings.push({
            file: diff.file,
            ...(step.name ? { stepName: step.name } : {}),
            command: inv.command,
            script: inv.script,
          });
        }
      }
    }
  }

  return findings;
}

export function formatUnwiredCiWorkflowStepsMessage(
  findings: readonly UnwiredCiWorkflowStepFinding[],
): string {
  const details = findings.map((f) => {
    const stepLabel = f.stepName ? `step "${f.stepName}"` : '(unnamed step)';
    return `${f.file} (${stepLabel} invokes "${f.command}" / script "${f.script}", which is not in validation.additionalCommands)`;
  });
  return (
    `CI workflow change(s) introduced validation/script step(s) without a wired local validation command: ${details.join('; ')}. ` +
    `Add the corresponding command(s) to .ai-orchestrator.json's validation.additionalCommands.`
  );
}
