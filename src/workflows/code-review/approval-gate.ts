/**
 * Approval gate based on outstanding DonMerge-originated review threads.
 *
 * DonMerge must never post an approving ("all good") review while any review
 * thread it previously raised remains unresolved on the PR — even when the
 * current diff is clean. A prior unresolved thread means a known issue is still
 * open; approving anyway signals "mergeable" when it is not.
 *
 * This gate counts unresolved DonMerge threads from the already-fetched
 * `activePreviousComments` (step 2 fetches and pre-filters them to unresolved +
 * DonMerge-authored). When the LLM would approve but outstanding threads exist,
 * the verdict is downgraded: the review posts as REQUEST_CHANGES instead of
 * COMMENT, and a note is appended to the summary so the reason is visible.
 *
 * The gate degrades, never blocks: it never throws, so a gating decision never
 * loses the valid new findings the run produced. Adapted from pullfrog's
 * `countOutstandingPullfrogThreads` (mcp/review.ts), using DonMerge comments
 * filtered by author and GitHub GraphQL thread resolution state.
 */

import type { PreviousComment, ReviewResult } from './types';

/**
 * Count unresolved DonMerge-originated review threads from the active previous
 * comments. `activePreviousComments` is pre-filtered in step 2 to unresolved +
 * DonMerge-authored, so this is a defensive count of entries where
 * `resolved !== true`. Kept as an explicit function so the gate reads as intent
 * and remains correct if the pre-filter ever changes.
 */
export function countOutstandingDonmergeThreads(comments: PreviousComment[]): number {
  return comments.filter((c) => c.resolved !== true).length;
}

/**
 * Whether an open DonMerge thread should keep approval withheld. Only threads
 * DonMerge itself labelled non-blocking (🟡 Suggestion / 🟢 low / "This is
 * non-blocking") are exempt; anything else, including a body we cannot
 * classify, still blocks (fail-closed).
 */
export function isBlockingThread(comment: PreviousComment): boolean {
  const body = comment.body.replace(/<!--[\s\S]*?-->/g, '').trim();
  if (/🔴|\*\*(?:Critical\s+)?Issue:\*\*/i.test(body)) return true;
  return !/^(?:🟡|🟢|🔵)|\*\*(?:Suggestion|Nit|Low)\b[^*]*:\*\*|\bthis is non-blocking\b/i.test(body);
}

export interface ApprovalGateResult {
  /** The review, with approved possibly downgraded to false. */
  review: ReviewResult;
  /** Number of outstanding DonMerge threads at decision time. */
  outstandingCount: number;
  /** True iff the verdict was downgraded from approve to non-approve. */
  overridden: boolean;
  /** Human-readable reason when overridden; empty otherwise. */
  reason: string;
}

/**
 * If the review would approve but outstanding DonMerge threads exist, downgrade
 * `approved` to false and append a note to the summary. Returns the (possibly
 * modified) review plus gating metadata. Never throws.
 *
 * Note on the event mapping: in DonMerge, `approved=true` posts a non-blocking
 * COMMENT ("all good") and `approved=false` posts REQUEST_CHANGES. Whether
 * that prevents a merge depends on repository protection settings. The check
 * remains neutral when the current diff is otherwise clean but those threads
 * remain unresolved; it must not certify the PR as clean.
 */
export function applyApprovalGate(
  review: ReviewResult,
  activePreviousComments: PreviousComment[]
): ApprovalGateResult {
  if (!review.approved) {
    return { review, outstandingCount: 0, overridden: false, reason: '' };
  }

  // Open non-blocking suggestion threads stay visible on the PR but do not
  // turn a clean review into REQUEST_CHANGES.
  const outstanding = countOutstandingDonmergeThreads(activePreviousComments.filter(isBlockingThread));
  if (outstanding === 0) {
    return { review, outstandingCount: 0, overridden: false, reason: '' };
  }

  const reason =
    `🤠 Approval withheld: ${outstanding} prior DonMerge review thread(s) are still unresolved. ` +
    `Please address or dismiss them, then re-run DonMerge. The current diff itself is clean.`;

  return {
    review: {
      ...review,
      approved: false,
      unresolvedReviewThreads: outstanding,
      // Append the reason so it surfaces in both the posted review body and the
      // check-run summary. Prefix with a separator to keep it distinct.
      summary: review.summary.trim().length > 0
        ? `${review.summary.trim()}\n\n---\n${reason}`
        : reason,
    },
    outstandingCount: outstanding,
    overridden: true,
    reason,
  };
}
