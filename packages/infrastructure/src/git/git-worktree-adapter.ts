import { access, rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve, join, isAbsolute, relative } from 'node:path';
import type {
  CreateWorktreeInput,
  GitPort,
  PushInput,
  ArtifactGuardPort,
  GitRenamePair,
} from '@ai-sdlc/application/ports';
import {
  TrackedSourceDriftError,
  ProtectedArtifactCollisionError,
} from '@ai-sdlc/application/ports';
import { git, GitFailedError, toLiteralGitPathspec } from './git-runner.js';

export class GitWorktreeAdapter implements GitPort, ArtifactGuardPort {
  private readonly excludePatterns: readonly string[];
  private readonly patternMatchers: readonly ((file: string, basename: string) => boolean)[];

  constructor(excludePatterns: readonly string[] = []) {
    this.excludePatterns = Object.freeze([...excludePatterns]);
    this.patternMatchers = Object.freeze(
      this.excludePatterns.map((pattern) => {
        if (pattern.endsWith('/')) {
          const dir = pattern.slice(0, -1);
          if (dir.includes('/')) {
            return (file: string): boolean => file === dir || file.startsWith(`${dir}/`);
          }
          return (file: string, basename: string): boolean =>
            file === dir || file.startsWith(`${dir}/`) || basename === dir;
        }
        if (pattern.includes('*')) {
          const regexStr =
            '^' +
            pattern
              .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
              .replace(/\*\*/g, '__GLOBSTAR__')
              .replace(/\*/g, '[^/]*')
              .replace(/__GLOBSTAR__/g, '.*') +
            '$';
          const regex = new RegExp(regexStr);
          const dirPrefix = pattern.endsWith('/**') ? pattern.slice(0, -3) : undefined;
          if (pattern.includes('/')) {
            return (file: string): boolean =>
              regex.test(file) || (dirPrefix !== undefined && file === dirPrefix);
          }
          return (file: string, basename: string): boolean =>
            regex.test(file) || regex.test(basename);
        }
        if (pattern.includes('/')) {
          return (file: string): boolean => file === pattern;
        }
        return (file: string, basename: string): boolean =>
          file === pattern || basename === pattern;
      }),
    );
  }
  async createWorktree(input: CreateWorktreeInput): Promise<void> {
    const { repoLocalBasePath, worktreePath, branch, baseBranch } = input;

    try {
      await access(worktreePath);
      // Path exists — verify it's a valid independent worktree, not a stale directory
      const topLevel = await git(worktreePath, ['rev-parse', '--show-toplevel']);
      if (topLevel === worktreePath) return;
      // Resolved to a parent directory — treat as stale
      await rm(worktreePath, { recursive: true, force: true });
    } catch {
      await rm(worktreePath, { recursive: true, force: true });
    }

    let branchExists = false;
    try {
      await git(repoLocalBasePath, ['rev-parse', '--verify', branch]);
      branchExists = true;
    } catch {
      // branch does not exist yet
    }

    await mkdir(dirname(worktreePath), { recursive: true });

    if (branchExists) {
      await git(repoLocalBasePath, ['worktree', 'add', worktreePath, branch]);
    } else {
      await git(repoLocalBasePath, ['worktree', 'add', '-b', branch, worktreePath, baseBranch]);
    }

    if (this.excludePatterns.length > 0) {
      await this.seedArtifactExcludes(worktreePath);
    }
  }

  async removeWorktree(worktreePath: string): Promise<void> {
    let baseRepoPath: string;
    try {
      const gitCommonDir = await git(worktreePath, ['rev-parse', '--git-common-dir']);
      baseRepoPath = dirname(gitCommonDir);
    } catch {
      await rm(worktreePath, { recursive: true, force: true });
      return;
    }

    try {
      await git(baseRepoPath, ['worktree', 'remove', '--force', worktreePath]);
    } catch {
      await rm(worktreePath, { recursive: true, force: true });
      await git(baseRepoPath, ['worktree', 'prune']);
    }
  }

  async currentBranch(cwd: string): Promise<string> {
    return git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  }

  async headCommitSha(cwd: string): Promise<string> {
    return git(cwd, ['rev-parse', 'HEAD']);
  }

  async headCommitShaOf(cwd: string): Promise<string | undefined> {
    try {
      return await git(cwd, ['rev-parse', 'HEAD']);
    } catch {
      return undefined;
    }
  }

  async resetHard(cwd: string, commitSha: string): Promise<void> {
    await git(cwd, ['reset', '--hard', commitSha]);
  }

  async diff(cwd: string, base: string, head?: string): Promise<string> {
    return head ? git(cwd, ['diff', base, head]) : git(cwd, ['diff', base]);
  }

  async diffStat(cwd: string, base: string, head?: string): Promise<string> {
    return head
      ? git(cwd, ['diff', '--stat', `${base}..${head}`])
      : git(cwd, ['diff', '--stat', base]);
  }

  async add(cwd: string, files: string[]): Promise<void> {
    if (files.length === 0) return;
    try {
      await git(cwd, ['add', '-A', '--', ...files.map(toLiteralGitPathspec)]);
    } catch (err) {
      if (err instanceof GitFailedError) {
        const raw = await git(cwd, ['diff', '-z', '--name-only', '--cached', '--diff-filter=D']);
        const stagedDeletions = new Set(raw.split('\0').filter(Boolean));
        if (stagedDeletions.size > 0) {
          const filesToStage: string[] = [];
          for (const file of files) {
            const normalized = isAbsolute(file) ? relative(cwd, file) : file.replace(/^\.\//, '');
            if (stagedDeletions.has(normalized)) {
              let exists = false;
              try {
                await access(resolve(cwd, file));
                exists = true;
              } catch {
                exists = false;
              }
              if (!exists) {
                continue;
              }
            }
            filesToStage.push(file);
          }
          if (filesToStage.length === 0) {
            return;
          }
          if (filesToStage.length < files.length) {
            await git(cwd, ['add', '-A', '--', ...filesToStage.map(toLiteralGitPathspec)]);
            return;
          }
        }
      }
      throw err;
    }
  }

  async addAll(cwd: string): Promise<void> {
    await git(cwd, ['add', '-A']);
  }

  async commit(cwd: string, message: string, files?: readonly string[]): Promise<string> {
    const args = ['commit', '-F', '-'];
    if (files && files.length > 0) {
      args.push('--', ...files.map(toLiteralGitPathspec));
    }
    try {
      await git(cwd, args, undefined, message);
    } catch (err) {
      if (err instanceof GitFailedError) {
        const causeObj = err.cause as { stdout?: string; stderr?: string } | undefined;
        const combined =
          `${err.stderr} ${err.message} ${causeObj?.stdout ?? ''} ${causeObj?.stderr ?? ''}`.toLowerCase();
        if (combined.includes('nothing to commit') || combined.includes('working tree clean')) {
          return git(cwd, ['rev-parse', 'HEAD']);
        }

        try {
          await git(cwd, ['diff', '--cached', '--quiet']);
          return git(cwd, ['rev-parse', 'HEAD']);
        } catch {
          // diff is non-empty or diff failed; rethrow original commit error
        }
      }
      throw err;
    }
    return git(cwd, ['rev-parse', 'HEAD']);
  }

  async amendCommitMessage(cwd: string, message: string): Promise<string> {
    await git(cwd, ['commit', '--amend', '-F', '-'], undefined, message);
    return git(cwd, ['rev-parse', 'HEAD']);
  }

  async push(input: PushInput): Promise<void> {
    const { cwd, branch, remote = 'origin' } = input;
    // 300s: pre-push hooks that run a full build can take ~2 minutes
    await git(cwd, ['push', remote, branch], 300_000);
  }

  async remoteRef(input: {
    cwd: string;
    remote: string;
    ref: string;
  }): Promise<string | undefined> {
    try {
      const out = await git(input.cwd, ['ls-remote', '--exit-code', input.remote, input.ref]);
      const lines = out.split('\n').filter(Boolean);
      if (lines.length === 0) return undefined;

      if (input.ref.startsWith('refs/')) {
        const exact = lines.find((l) => l.endsWith(`\t${input.ref}`));
        return exact?.split('\t')[0] ?? undefined;
      }

      const branchLine = lines.find((l) => l.endsWith(`\trefs/heads/${input.ref}`));
      return (branchLine ?? lines[0]!).split('\t')[0];
    } catch {
      return undefined;
    }
  }

  async fetch(cwd: string, remote: string, ref?: string): Promise<void> {
    const args = ['fetch', remote];
    if (ref) args.push(ref);
    await git(cwd, args);
  }

  async resolveRef(cwd: string, ref: string): Promise<string | undefined> {
    try {
      return await git(cwd, ['rev-parse', '--verify', ref]);
    } catch {
      return undefined;
    }
  }

  async createBranch(cwd: string, branch: string, startPoint: string): Promise<void> {
    await git(cwd, ['branch', '-f', branch, startPoint]);
  }

  async isAncestor(cwd: string, ancestor: string, descendant: string): Promise<boolean> {
    try {
      await git(cwd, ['merge-base', '--is-ancestor', ancestor, descendant]);
      return true;
    } catch (err) {
      if (err instanceof GitFailedError && err.stderr.trim() === '') {
        return false;
      }
      throw err;
    }
  }

  async treeSha(cwd: string, ref: string): Promise<string | undefined> {
    try {
      return await git(cwd, ['rev-parse', '--verify', `${ref}^{tree}`]);
    } catch {
      return undefined;
    }
  }

  async mergeBranch(
    cwd: string,
    sourceRef: string,
    message: string,
  ): Promise<{ success: boolean; conflict?: boolean; error?: string }> {
    try {
      await git(cwd, ['merge', sourceRef, '-m', message]);
      return { success: true };
    } catch (err) {
      if (err instanceof GitFailedError) {
        const isConflict =
          err.stderr.toLowerCase().includes('conflict') ||
          err.message.toLowerCase().includes('conflict');
        return { success: false, conflict: isConflict, error: err.stderr || err.message };
      }
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async logBetween(cwd: string, base: string, head: string): Promise<string[]> {
    const out = await git(cwd, ['log', '--format=%s', `${base}..${head}`]);
    return out ? out.split('\n').filter(Boolean) : [];
  }

  async cleanUntracked(cwd: string): Promise<void> {
    await git(cwd, ['clean', '-fdx', '-e', 'node_modules']);
  }

  async status(cwd: string, opts?: { includeIgnored?: boolean }): Promise<string> {
    const args = ['status', '--porcelain', '-uall'];
    if (opts?.includeIgnored) {
      args.push('--ignored=matching');
    }
    return git(cwd, args);
  }

  async resetWorktreeIfClean(cwd: string, baseBranch: string): Promise<void> {
    const status = await git(cwd, ['status', '--porcelain']);
    const driftedFiles = status
      .split('\n')
      .filter(Boolean)
      .filter((line) => !line.startsWith('??') && !line.startsWith('!!'))
      .map((line) => line.slice(3).trim());

    if (driftedFiles.length > 0) {
      throw new TrackedSourceDriftError(cwd, driftedFiles);
    }

    await git(cwd, ['reset', '--hard', baseBranch]);
  }

  async changedFiles(cwd: string, base: string, head = 'HEAD'): Promise<string[]> {
    const output = await git(cwd, ['diff', '-z', '--name-only', `${base}..${head}`]);
    return output
      .split('\0')
      .map((path) => path.trim().replace(/\\/g, '/'))
      .filter(Boolean)
      .sort();
  }

  async createdFiles(cwd: string, base: string, head = 'HEAD'): Promise<string[]> {
    const output = await git(cwd, [
      'diff',
      '--diff-filter=A',
      '--name-only',
      '-z',
      `${base}..${head}`,
    ]);
    const paths = output
      .split('\0')
      .map((path) => path.trim().replace(/\\/g, '/'))
      .filter(Boolean);
    return Array.from(new Set(paths)).sort();
  }

  async renamedFiles(cwd: string, base: string, head = 'HEAD'): Promise<GitRenamePair[]> {
    const output = await git(cwd, ['diff', '-z', '-M', '--name-status', `${base}..${head}`]);
    const parts = output.split('\0').filter(Boolean);
    const renames: GitRenamePair[] = [];
    let i = 0;
    while (i < parts.length) {
      const status = parts[i]!;
      if (status.startsWith('R') || status.startsWith('C')) {
        const oldPath = parts[i + 1]?.trim().replace(/\\/g, '/');
        const newPath = parts[i + 2]?.trim().replace(/\\/g, '/');
        if (oldPath && newPath) {
          renames.push({ oldPath, newPath });
        }
        i += 3;
      } else {
        i += 2;
      }
    }
    return renames;
  }

  async fileContent(cwd: string, ref: string, path: string): Promise<string> {
    return git(cwd, ['show', `${ref}:${path}`], undefined, undefined, { preserveOutput: true });
  }

  async worktreeFileContent(cwd: string, path: string): Promise<string | undefined> {
    try {
      const absPath = isAbsolute(path) ? path : resolve(cwd, path);
      return await readFile(absPath, 'utf8');
    } catch {
      return undefined;
    }
  }

  async seedArtifactExcludes(cwd: string): Promise<void> {
    const gitCommonDir = await git(cwd, ['rev-parse', '--git-common-dir']);
    const excludeFile = isAbsolute(gitCommonDir)
      ? join(gitCommonDir, 'info', 'exclude')
      : resolve(cwd, gitCommonDir, 'info', 'exclude');

    const excludeDir = dirname(excludeFile);
    await mkdir(excludeDir, { recursive: true });

    let content = '';
    try {
      content = await readFile(excludeFile, 'utf8');
    } catch {
      // File does not exist
    }

    const lines = content.split('\n').map((l) => l.trim());
    const existingSet = new Set(lines);

    const patterns = this.excludePatterns;
    const toAppend: string[] = [];
    for (const pattern of patterns) {
      if (!existingSet.has(pattern)) {
        toAppend.push(pattern);
      }
    }

    if (toAppend.length > 0) {
      let newContent = content;
      if (newContent && !newContent.endsWith('\n')) {
        newContent += '\n';
      }
      newContent += toAppend.join('\n') + '\n';
      await writeFile(excludeFile, newContent, 'utf8');
    }
  }

  async cleanOrchestratorArtifacts(
    cwd: string,
    baseBranch?: string,
    startCommitSha?: string,
  ): Promise<void> {
    const parseZOutput = (output: string): string[] =>
      output
        .split('\0')
        .map((p) => p.replace(/\\/g, '/'))
        .map((p) => p.replace(/^\/+/, ''))
        .map((p) => (p.endsWith('/') ? p.slice(0, -1) : p))
        .filter(Boolean);

    // 1. Get list of staged files
    let stagedSet = new Set<string>();
    try {
      const stagedOutput = await git(cwd, ['diff', '-z', '--cached', '--name-only']);
      stagedSet = new Set(parseZOutput(stagedOutput));
    } catch {
      // ignore
    }

    // 2. Get list of committed files on current branch relative to baseBranch
    const committedSet = new Set<string>();
    if (baseBranch) {
      try {
        const diffOutput = await git(cwd, ['diff', '-z', `${baseBranch}...HEAD`, '--name-only']);
        for (const file of parseZOutput(diffOutput)) {
          committedSet.add(file);
        }
      } catch {
        // Base branch diff failed or base branch doesn't exist yet
      }
    }

    // Get list of tracked files once
    let trackedSet = new Set<string>();
    try {
      const trackedOutput = await git(cwd, ['ls-files', '-z']);
      trackedSet = new Set(parseZOutput(trackedOutput));
    } catch {
      // ignore
    }

    // 3. Process untracked files (both unignored and ignored directories/files)
    let untrackedFiles: string[] = [];
    try {
      const [unignoredOutput, ignoredOutput] = await Promise.all([
        git(cwd, ['ls-files', '-z', '--others', '--exclude-standard']),
        git(cwd, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory']),
      ]);
      untrackedFiles = [...parseZOutput(unignoredOutput), ...parseZOutput(ignoredOutput)];
    } catch {
      // ignore
    }

    const allCandidates = new Set([
      ...untrackedFiles,
      ...stagedSet,
      ...committedSet,
      ...trackedSet,
    ]);

    const resolvedArtifacts = new Set<string>();
    for (const candidate of allCandidates) {
      const cleanPath = candidate.endsWith('/') ? candidate.slice(0, -1) : candidate;
      const basename = cleanPath.includes('/')
        ? cleanPath.slice(cleanPath.lastIndexOf('/') + 1)
        : cleanPath;
      for (const matcher of this.patternMatchers) {
        if (matcher(cleanPath, basename)) {
          resolvedArtifacts.add(cleanPath);
          break;
        }
      }
    }

    if (resolvedArtifacts.size === 0) {
      return;
    }

    // 4. Resolve baseline files if startCommitSha is provided
    let baselineFiles: Set<string> | undefined;
    if (startCommitSha) {
      try {
        const files = await this.listFilesAtCommit(cwd, startCommitSha);
        baselineFiles = new Set(
          files.map((p) => p.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/$/, '')),
        );
      } catch {
        baselineFiles = undefined;
      }
    }

    // If baseline could not be resolved (missing or invalid startCommitSha):
    // Fail closed: tracked candidates (in trackedSet or committedSet) cannot be deleted.
    if (baselineFiles === undefined) {
      const trackedCandidates = [...resolvedArtifacts].filter(
        (p) => trackedSet.has(p) || committedSet.has(p),
      );
      if (trackedCandidates.length > 0) {
        throw new ProtectedArtifactCollisionError(cwd, trackedCandidates.sort(), startCommitSha);
      }
      baselineFiles = new Set<string>();
    }

    const protectedArtifacts = new Set<string>();
    const safeArtifacts = new Set<string>();

    for (const artifact of resolvedArtifacts) {
      if (baselineFiles.has(artifact)) {
        protectedArtifacts.add(artifact);
      } else {
        safeArtifacts.add(artifact);
      }
    }

    // Check for collisions on protected artifacts: were any modified or deleted?
    const collidingProtectedPaths: string[] = [];
    if (protectedArtifacts.size > 0 && startCommitSha) {
      for (const artifact of protectedArtifacts) {
        let changedOrDeleted = false;
        try {
          const diffOutput = await git(cwd, [
            'diff',
            '-z',
            startCommitSha,
            '--name-only',
            '--',
            toLiteralGitPathspec(artifact),
          ]);
          if (parseZOutput(diffOutput).length > 0) {
            changedOrDeleted = true;
          }
        } catch {
          // Fallback if diff fails
        }

        if (!changedOrDeleted) {
          try {
            await access(join(cwd, artifact));
          } catch {
            changedOrDeleted = true;
          }
        }

        if (changedOrDeleted) {
          collidingProtectedPaths.push(artifact);
        }
      }
    }

    // 5. Clean only safe (non-protected) artifacts
    const removedCommittedArtifacts: string[] = [];

    for (const artifact of safeArtifacts) {
      const artifactPath = join(cwd, artifact);
      const isTracked = trackedSet.has(artifact);

      if (baseBranch && committedSet.has(artifact)) {
        try {
          await git(cwd, ['rm', '-rf', '--', toLiteralGitPathspec(artifact)]);
          removedCommittedArtifacts.push(artifact);
        } catch {
          // If git rm fails, ensure filesystem cleanup
          await rm(artifactPath, { recursive: true, force: true });
        }
      } else if (stagedSet.has(artifact)) {
        try {
          await git(cwd, ['reset', 'HEAD', '--', toLiteralGitPathspec(artifact)]);
        } catch {
          // ignore
        }
        await rm(artifactPath, { recursive: true, force: true });
      } else if (!isTracked) {
        await rm(artifactPath, { recursive: true, force: true });
      }
    }

    // 6. Commit removals if any committed safe artifacts were removed
    if (removedCommittedArtifacts.length > 0) {
      try {
        await git(cwd, [
          '-c',
          'user.name=Agent',
          '-c',
          'user.email=agent@local',
          'commit',
          '--no-verify',
          '--only',
          '-m',
          'fix: remove orchestrator artifacts that were committed by agent',
          '--',
          ...removedCommittedArtifacts.map(toLiteralGitPathspec),
        ]);
      } catch (err) {
        console.warn(
          `Failed to commit orchestrator artifact removal: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // 7. If any protected artifacts collided, fail closed
    if (collidingProtectedPaths.length > 0) {
      throw new ProtectedArtifactCollisionError(
        cwd,
        collidingProtectedPaths.sort(),
        startCommitSha,
      );
    }
  }

  async resolveCommitSha(cwd: string, ref: string): Promise<string | undefined> {
    try {
      const raw = await git(cwd, ['rev-parse', '--verify', `${ref}^{commit}`]);
      const sha = raw.trim();
      if (/^[0-9a-f]{40}$/i.test(sha)) {
        return sha;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  async listWorktreeFiles(cwd: string, opts?: { includeIgnored?: boolean }): Promise<string[]> {
    const parseZ = (out: string) =>
      out
        .split('\0')
        .filter(Boolean)
        .map((p) => p.replace(/\\/g, '/'));
    const trackedOut = await git(cwd, ['ls-files', '-z']);
    const untrackedOut = await git(cwd, ['ls-files', '-z', '--others', '--exclude-standard']);
    let ignoredOut = '';
    if (opts?.includeIgnored) {
      ignoredOut = await git(cwd, [
        'ls-files',
        '-z',
        '--others',
        '--ignored',
        '--exclude-standard',
      ]);
    }
    const all = new Set([
      ...parseZ(trackedOut),
      ...parseZ(untrackedOut),
      ...(opts?.includeIgnored ? parseZ(ignoredOut) : []),
    ]);
    return Array.from(all).sort();
  }

  async listFilesAtCommit(cwd: string, commitSha: string): Promise<string[]> {
    const verifiedSha = await this.resolveCommitSha(cwd, commitSha);
    if (!verifiedSha) {
      throw new Error(`Cannot list files: '${commitSha}' does not resolve to a commit object`);
    }
    const out = await git(cwd, ['ls-tree', '-r', '--name-only', '-z', verifiedSha]);
    return out
      .split('\0')
      .filter(Boolean)
      .map((p) => p.replace(/\\/g, '/'))
      .sort();
  }
}
