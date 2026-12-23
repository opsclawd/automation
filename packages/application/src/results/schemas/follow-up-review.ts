import { z } from 'zod';
import { wholeChangeReviewFindingSchema } from './whole-change-review.js';

function normalizeEvaluationItem(
  item: unknown,
  defaultResolved?: boolean,
): Record<string, unknown> | unknown {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    return item;
  }
  const raw = item as Record<string, unknown>;
  const findingId =
    typeof raw.finding_id === 'string'
      ? raw.finding_id
      : typeof raw.id === 'string'
        ? raw.id
        : undefined;

  let resolved: unknown = raw.resolved;
  if (typeof resolved !== 'boolean') {
    if (typeof raw.status === 'string') {
      const normalizedStatus = raw.status.trim().toLowerCase();
      if (normalizedStatus === 'resolved') {
        resolved = true;
      } else if (normalizedStatus === 'unresolved' || normalizedStatus === 'open') {
        resolved = false;
      }
    }
    if (typeof resolved !== 'boolean' && typeof defaultResolved === 'boolean') {
      resolved = defaultResolved;
    }
  }

  return {
    ...raw,
    ...(findingId !== undefined ? { finding_id: findingId } : {}),
    ...(resolved !== undefined ? { resolved } : {}),
  };
}

function normalizeFollowUpReviewInput(input: unknown): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return input;
  }
  const raw = input as Record<string, unknown>;
  const hasCanonicalEvaluations = Array.isArray(raw.evaluations) && raw.evaluations.length > 0;
  if (hasCanonicalEvaluations) {
    return {
      ...raw,
      evaluations: (raw.evaluations as unknown[]).map((item) => normalizeEvaluationItem(item)),
    };
  }

  const resolvedList = Array.isArray(raw.resolved_findings) ? raw.resolved_findings : [];
  const unresolvedList = Array.isArray(raw.unresolved_findings) ? raw.unresolved_findings : [];
  if (resolvedList.length === 0 && unresolvedList.length === 0) {
    return input;
  }

  const normalizedEvaluations = [
    ...resolvedList.map((item) => normalizeEvaluationItem(item, true)),
    ...unresolvedList.map((item) => normalizeEvaluationItem(item, false)),
  ];

  return {
    ...raw,
    evaluations: normalizedEvaluations,
  };
}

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

const followUpReviewResultObjectSchema = z.object({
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

export const followUpReviewResultSchema = z.preprocess(
  normalizeFollowUpReviewInput,
  followUpReviewResultObjectSchema,
);

export type FollowUpFindingEvaluation = z.infer<typeof followUpFindingEvaluationSchema>;
export type FollowUpReviewResult = z.infer<typeof followUpReviewResultSchema>;
