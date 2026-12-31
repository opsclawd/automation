import { describe, it, expect } from 'vitest';
import {
  findUnwiredVitestConfigs,
  formatUnwiredVitestConfigsMessage,
  findUnwiredModifiedVitestConfigs,
  formatUnwiredModifiedVitestConfigsMessage,
  extractVitestIncludePatterns,
} from '../vitest-config-wiring.js';

describe('findUnwiredVitestConfigs', () => {
  it('reproduces the WhisperX incident: new config + script exist, but script is not wired', () => {
    const findings = findUnwiredVitestConfigs({
      createdFiles: ['vitest.whisperx.config.ts', 'scripts/whisperx_align.py'],
      packageJsonScripts: {
        'test:whisperx':
          'bash scripts/check-whisperx-version.sh && vitest run --config vitest.whisperx.config.ts',
        'test:kokoro':
          'bash scripts/check-kokoro-version.sh && vitest run --config vitest.kokoro.config.ts',
      },
      resolvedCommands: [
        'pnpm build',
        'pnpm lint',
        'pnpm test',
        'pnpm test:kokoro',
        'pnpm check:control-plane',
      ],
    });

    expect(findings).toEqual([{ file: 'vitest.whisperx.config.ts', script: 'test:whisperx' }]);
  });

  it('passes when the corresponding script is wired into resolvedCommands', () => {
    const findings = findUnwiredVitestConfigs({
      createdFiles: ['vitest.whisperx.config.ts'],
      packageJsonScripts: {
        'test:whisperx': 'vitest run --config vitest.whisperx.config.ts',
      },
      resolvedCommands: ['pnpm build', 'pnpm test:whisperx'],
    });

    expect(findings).toEqual([]);
  });

  it('flags a new config with no referencing package.json script at all', () => {
    const findings = findUnwiredVitestConfigs({
      createdFiles: ['vitest.piper.config.ts'],
      packageJsonScripts: {
        'test:kokoro': 'vitest run --config vitest.kokoro.config.ts',
      },
      resolvedCommands: ['pnpm build'],
    });

    expect(findings).toEqual([{ file: 'vitest.piper.config.ts', script: undefined }]);
  });

  it('flags a hardware-dependent config too — there is no exclusion list; the test should skip itself instead', () => {
    const findings = findUnwiredVitestConfigs({
      createdFiles: ['vitest.ltx.config.ts'],
      packageJsonScripts: {
        'test:ltx-production': 'vitest run --config vitest.ltx.config.ts',
      },
      resolvedCommands: ['pnpm build'],
    });

    expect(findings).toEqual([{ file: 'vitest.ltx.config.ts', script: 'test:ltx-production' }]);
  });

  it('never flags pre-existing configs that were merely modified, not created', () => {
    const findings = findUnwiredVitestConfigs({
      createdFiles: ['packages/application/src/use-cases/some-new-file.ts'],
      packageJsonScripts: {
        'test:db': 'vitest run --config vitest.integration.config.ts',
      },
      resolvedCommands: ['pnpm build'],
    });

    expect(findings).toEqual([]);
  });

  it('never flags the two standard configs by name shape (no middle segment / already the integration convention)', () => {
    const findings = findUnwiredVitestConfigs({
      createdFiles: ['vitest.config.ts'],
      packageJsonScripts: {},
      resolvedCommands: [],
    });

    expect(findings).toEqual([]);
  });

  it('handles multiple new unwired configs in one run', () => {
    const findings = findUnwiredVitestConfigs({
      createdFiles: ['vitest.whisperx.config.ts', 'vitest.piper.config.ts'],
      packageJsonScripts: {
        'test:whisperx': 'vitest run --config vitest.whisperx.config.ts',
      },
      resolvedCommands: ['pnpm build'],
    });

    expect(findings).toEqual([
      { file: 'vitest.whisperx.config.ts', script: 'test:whisperx' },
      { file: 'vitest.piper.config.ts', script: undefined },
    ]);
  });

  it('matches script references using a relative ./ prefix', () => {
    const findings = findUnwiredVitestConfigs({
      createdFiles: ['vitest.whisperx.config.ts'],
      packageJsonScripts: {
        'test:whisperx': 'vitest run --config ./vitest.whisperx.config.ts',
      },
      resolvedCommands: ['pnpm test:whisperx'],
    });

    expect(findings).toEqual([]);
  });
});

describe('formatUnwiredVitestConfigsMessage', () => {
  it('includes the file, the script name when known, and actionable next steps', () => {
    const message = formatUnwiredVitestConfigsMessage([
      { file: 'vitest.whisperx.config.ts', script: 'test:whisperx' },
    ]);
    expect(message).toContain('vitest.whisperx.config.ts');
    expect(message).toContain('test:whisperx');
    expect(message).toContain('validation.additionalCommands');
    expect(message).toContain('skip itself cleanly');
  });

  it('handles a finding with no known script', () => {
    const message = formatUnwiredVitestConfigsMessage([{ file: 'vitest.piper.config.ts' }]);
    expect(message).toContain('no package.json script found');
  });
});

describe('extractVitestIncludePatterns', () => {
  it('extracts string literals and handles character-class globs and comments accurately', () => {
    const content = `
      import { defineConfig } from 'vitest/config';
      export default defineConfig({
        test: {
          // include: ['src/**/*.commented.test.ts'],
          include: [
            'src/**/*.assembly.test.[jt]s',
            \`src/**/*.media.test.ts\`,
            // 'src/**/*.disabled.test.ts',
          ] as const,
        },
      });
    `;

    expect(extractVitestIncludePatterns(content)).toEqual([
      'src/**/*.assembly.test.[jt]s',
      'src/**/*.media.test.ts',
    ]);
  });
});

describe('findUnwiredModifiedVitestConfigs', () => {
  it('flags a modified special vitest config that adds a new include glob when its script is unwired', () => {
    const findings = findUnwiredModifiedVitestConfigs({
      modifiedFiles: [
        {
          file: 'vitest.assembly.config.ts',
          beforeContent: `export default { test: { include: ['src/**/*.assembly.test.ts'] } };`,
          afterContent: `export default { test: { include: ['src/**/*.assembly.test.ts', 'src/**/*.webp.test.ts'] } };`,
        },
      ],
      packageJsonScripts: {
        'test:assembly': 'vitest run --config vitest.assembly.config.ts',
      },
      resolvedCommands: ['pnpm build', 'pnpm test'],
    });

    expect(findings).toEqual([
      {
        file: 'vitest.assembly.config.ts',
        script: 'test:assembly',
        addedIncludes: ['src/**/*.webp.test.ts'],
      },
    ]);
  });

  it('passes when the referencing script is wired into resolvedCommands', () => {
    const findings = findUnwiredModifiedVitestConfigs({
      modifiedFiles: [
        {
          file: 'vitest.assembly.config.ts',
          beforeContent: `export default { test: { include: ['src/**/*.assembly.test.ts'] } };`,
          afterContent: `export default { test: { include: ['src/**/*.assembly.test.ts', 'src/**/*.webp.test.ts'] } };`,
        },
      ],
      packageJsonScripts: {
        'test:assembly': 'vitest run --config vitest.assembly.config.ts',
      },
      resolvedCommands: ['pnpm build', 'pnpm test:assembly --reporter=verbose'],
    });

    expect(findings).toEqual([]);
  });

  it('flags a modified config adding include globs when no referencing package.json script exists', () => {
    const findings = findUnwiredModifiedVitestConfigs({
      modifiedFiles: [
        {
          file: 'vitest.assembly.config.ts',
          beforeContent: `export default { test: { include: ['src/**/*.assembly.test.ts'] } };`,
          afterContent: `export default { test: { include: ['src/**/*.assembly.test.ts', 'src/**/*.webp.test.ts'] } };`,
        },
      ],
      packageJsonScripts: {
        test: 'vitest run',
      },
      resolvedCommands: ['pnpm test'],
    });

    expect(findings).toEqual([
      {
        file: 'vitest.assembly.config.ts',
        addedIncludes: ['src/**/*.webp.test.ts'],
      },
    ]);
  });

  it('ignores modifications that only change timeouts, exclude, comments, or reorder/remove includes', () => {
    const findings = findUnwiredModifiedVitestConfigs({
      modifiedFiles: [
        {
          file: 'vitest.assembly.config.ts',
          beforeContent: `export default { test: { testTimeout: 5000, include: ['a.test.ts', 'b.test.ts'] } };`,
          afterContent: `export default { test: { testTimeout: 10000, exclude: ['c.test.ts'], include: ['b.test.ts'] } };`,
        },
      ],
      packageJsonScripts: {
        'test:assembly': 'vitest run --config vitest.assembly.config.ts',
      },
      resolvedCommands: ['pnpm build'],
    });

    expect(findings).toEqual([]);
  });

  it('ignores entries added under test.coverage.include', () => {
    const findings = findUnwiredModifiedVitestConfigs({
      modifiedFiles: [
        {
          file: 'vitest.assembly.config.ts',
          beforeContent: `export default { test: { include: ['src/**/*.assembly.test.ts'], coverage: { include: ['src/a.ts'] } } };`,
          afterContent: `export default { test: { include: ['src/**/*.assembly.test.ts'], coverage: { include: ['src/a.ts', 'src/b.ts'] } } };`,
        },
      ],
      packageJsonScripts: {
        'test:assembly': 'vitest run --config vitest.assembly.config.ts',
      },
      resolvedCommands: ['pnpm build'],
    });

    expect(findings).toEqual([]);
  });

  it('ignores standard vitest.config.ts modifications', () => {
    const findings = findUnwiredModifiedVitestConfigs({
      modifiedFiles: [
        {
          file: 'vitest.config.ts',
          beforeContent: `export default { test: { include: ['a.test.ts'] } };`,
          afterContent: `export default { test: { include: ['a.test.ts', 'b.test.ts'] } };`,
        },
      ],
      packageJsonScripts: {},
      resolvedCommands: [],
    });

    expect(findings).toEqual([]);
  });
});

describe('formatUnwiredModifiedVitestConfigsMessage', () => {
  it('includes file, added include patterns, script name, and actionable guidance', () => {
    const message = formatUnwiredModifiedVitestConfigsMessage([
      {
        file: 'vitest.assembly.config.ts',
        script: 'test:assembly',
        addedIncludes: ['src/**/*.webp.test.ts'],
      },
    ]);

    expect(message).toContain('vitest.assembly.config.ts');
    expect(message).toContain('src/**/*.webp.test.ts');
    expect(message).toContain('test:assembly');
    expect(message).toContain('validation.additionalCommands');
    expect(message).toContain('skip itself cleanly');
  });
});
