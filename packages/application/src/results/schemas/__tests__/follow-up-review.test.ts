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
});
