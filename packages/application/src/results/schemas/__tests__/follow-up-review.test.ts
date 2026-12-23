import { describe, it, expect } from 'vitest';
import { followUpReviewResultSchema } from '../follow-up-review.js';

describe('followUpReviewResultSchema', () => {
  it('accepts canonical verdicts unchanged', () => {
    for (const verdict of [
      'APPROVE',
      'REQUEST_CHANGES',
      'approve',
      'request_changes',
      'PASS',
      'FAIL',
      'pass',
      'fail',
    ]) {
      const parsed = followUpReviewResultSchema.parse({ verdict });
      expect(parsed.verdict).toBe(verdict);
    }
  });

  it('normalizes verdict synonyms to canonical values', () => {
    const cases: Array<[string, string]> = [
      ['APPROVED', 'APPROVE'],
      ['approved', 'approve'],
      ['PASSED', 'PASS'],
      ['passed', 'pass'],
      ['FAILED', 'FAIL'],
      ['failed', 'fail'],
      ['REJECT', 'REQUEST_CHANGES'],
      ['reject', 'request_changes'],
      ['REJECTED', 'REQUEST_CHANGES'],
      ['rejected', 'request_changes'],
    ];

    for (const [input, expected] of cases) {
      const parsed = followUpReviewResultSchema.parse({ verdict: input });
      expect(parsed.verdict).toBe(expected);
    }
  });

  it('rejects unrecognized verdicts', () => {
    expect(() => followUpReviewResultSchema.parse({ verdict: 'MAYBE' })).toThrow();
  });

  it('normalizes resolved_findings and unresolved_findings synonym arrays into evaluations', () => {
    const parsed = followUpReviewResultSchema.parse({
      verdict: 'APPROVE',
      resolved_findings: [
        {
          id: 'AC-19',
          status: 'resolved',
          evidence: 'packages/domain/src/foo.ts:10-20',
        },
        {
          finding_id: 'F-1234',
          evidence: 'apps/api/src/bar.ts:5',
          rationale: 'Verified end-to-end.',
        },
      ],
      unresolved_findings: [
        {
          id: 'AC-99',
          evidence: 'packages/domain/src/baz.ts:42 still missing check',
        },
      ],
      summary: 'Mixed evaluation.',
    });

    expect(parsed.verdict).toBe('APPROVE');
    expect(parsed.evaluations).toEqual([
      {
        finding_id: 'AC-19',
        resolved: true,
        evidence: 'packages/domain/src/foo.ts:10-20',
      },
      {
        finding_id: 'F-1234',
        resolved: true,
        evidence: 'apps/api/src/bar.ts:5',
        rationale: 'Verified end-to-end.',
      },
      {
        finding_id: 'AC-99',
        resolved: false,
        evidence: 'packages/domain/src/baz.ts:42 still missing check',
      },
    ]);
  });

  it('normalizes id to finding_id inside canonical evaluations and preserves canonical evaluations over synonym arrays', () => {
    const parsed = followUpReviewResultSchema.parse({
      verdict: 'APPROVE',
      evaluations: [
        {
          id: 'AC-1',
          resolved: true,
          evidence: 'src/a.ts:1',
        },
      ],
      resolved_findings: [
        {
          id: 'IGNORED',
          evidence: 'src/b.ts:2',
        },
      ],
    });

    expect(parsed.evaluations).toEqual([
      {
        finding_id: 'AC-1',
        resolved: true,
        evidence: 'src/a.ts:1',
      },
    ]);
  });

  it('still rejects malformed entries inside resolved_findings lacking evidence', () => {
    expect(() =>
      followUpReviewResultSchema.parse({
        verdict: 'APPROVE',
        resolved_findings: [{ id: 'AC-19', evidence: '' }],
      }),
    ).toThrow();
  });
});
