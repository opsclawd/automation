import { z } from 'zod';
import { wholeChangeReviewFindingSchema } from './whole-change-review.js';

export const followUpFindingEvaluationSchema = z.object({
  finding_id: z.string().min(1),
  resolved: z.boolean(),
  evidence: z.string().min(1),
  rationale: z.string().optional(),
});

const VERDICT_SYNONYMS: Record<string, string> = {
  APPROVED: 'APPROVE',
  approved: 'approve',
  PASSED: 'PASS',
  passed: 'pass',
  FAILED: 'FAIL',
  failed: 'fail',
  REJECT: 'REQUEST_CHANGES',
  reject: 'request_changes',
  REJECTED: 'REQUEST_CHANGES',
  rejected: 'request_changes',
};

export const followUpReviewResultSchema = z.object({
  verdict: z.preprocess(
    (val) => (typeof val === 'string' && val in VERDICT_SYNONYMS ? VERDICT_SYNONYMS[val] : val),
    z.enum([
      'APPROVE',
      'REQUEST_CHANGES',
      'approve',
      'request_changes',
      'PASS',
      'FAIL',
      'pass',
      'fail',
    ]),
  ),
  evaluations: z.array(followUpFindingEvaluationSchema).default([]),
  new_findings: z.array(wholeChangeReviewFindingSchema).optional().default([]),
  summary: z.string().optional(),
  review_md: z.string().optional(),
});

export type FollowUpFindingEvaluation = z.infer<typeof followUpFindingEvaluationSchema>;
export type FollowUpReviewResult = z.infer<typeof followUpReviewResultSchema>;
