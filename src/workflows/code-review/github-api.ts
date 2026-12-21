/**
 * GitHub API operations for the code review workflow.
 */

import type { PreviousComment, RepoContext, ReviewResult, FilePatch, DroppedComment } from './types';
import { ErrorCodeDescriptions, ErrorCode } from './error-codes';
import { attachFingerprint, computeFingerprint, parseFingerprint } from './fingerprint';
import { computeFingerprint as computeIssueFingerprint } from './issue-identity';
import { identityForReviewComment } from './issue-builder';
import { normalizeEntityType, normalizeRuleId, normalizeSymbolName } from './issue-identity';
import { deriveIssueKey } from './issue-key';
import { filterCriticalIssuesByQuality, filterLineCommentsByQuality, hasBlockingFindings } from './processor-utils';
import {
  buildPrFilesPageUrl,
  shouldStopPaginating,
  GITHUB_PR_FILES_HARD_CAP,
  type PrFileEntry,
  type PrFilesDiscovery,
} from './review-snapshot';
import type { CoverageManifest } from './review-coverage';
import { checkConclusion, coverageReportText } from './review-coverage';
import { buildCommentableMap, validateInlineComments } from './comment-anchors';
import { GitHubApiError, withBoundedRetry, isTransientGitHubError, isTransportError, TRANSIENT_RETRY_DELAYS_MS } from './github-retry';
import { isDegenerateReviewBody, DEGENERATE_BODY_FALLBACK, reviewSkipDecision } from './review-body-guard';

const RESOLVED_REPLY_MARKER = '✅ **Fixed!**';
/** Reply marker for a thread DonMerge withdrew after re-verification refuted it. */
export const WITHDRAWN_REPLY_MARKER = '↩️ **Withdrawn**';
const META_MARKER_PREFIX = '<!-- DONMERGE_META:';
const REVIEW_META_PREFIX = '<!-- DONMERGE_REVIEW:';

/**
 * Build a per-review metadata HTML comment pinning the reviewed commit and base ref.
 * Invisible in rendered markdown but machine-parseable, so a reader can tell whether
 * findings are stale after a push. Distinct from the per-comment DONMERGE marker.
 * `runId` makes the publication idempotent: a step replay can detect its own
 * earlier POST and reconcile instead of duplicating the review (plan 004-U4).
 */
function buildReviewMeta(input: { headSha: string; baseRef?: string; runId?: string }): string {
  const payload = {
    headSha: input.headSha,
    baseRef: input.baseRef,
    runId: input.runId,
    reviewedAt: new Date().toISOString(),
  };
  return `${REVIEW_META_PREFIX} ${JSON.stringify(payload)} -->\n\n`;
}

/** Parsed DONMERGE_REVIEW marker from a review body. */
export interface ReviewMarker {
  headSha: string;
  baseRef?: string;
  /** Present on reviews published after run fencing landed (plan 004). */
  runId?: string;
  reviewedAt?: string;
}

/** Extract the DONMERGE_REVIEW marker from a review body, or null. */
export function parseReviewMarker(body: string): ReviewMarker | null {
  const start = body.indexOf(REVIEW_META_PREFIX);
  if (start === -1) return null;
  const jsonStart = start + REVIEW_META_PREFIX.length;
  const end = body.indexOf('-->', jsonStart);
  if (end === -1) return null;
  try {
    const parsed = JSON.parse(body.slice(jsonStart, end).trim());
    if (typeof parsed?.headSha === 'string') return parsed;
    return null;
  } catch {
    return null;
  }
}

export const SUPERSEDED_NOTE_PREFIX = '⚠️ **OUTDATED — superseded:**';

/**
 * Insert a superseded note after the marker comment. Idempotent: a body that
 * already carries the note is returned untouched.
 */
export function buildSupersededBody(body: string, oldBaseRef: string, newBaseRef: string): string {
  if (body.includes(SUPERSEDED_NOTE_PREFIX)) return body;
  const note =
    `> ${SUPERSEDED_NOTE_PREFIX} this review ran against the old base \`${oldBaseRef}\`. ` +
    `A newer review below covers the current base \`${newBaseRef}\`.`;
  const markerEnd = body.indexOf('-->');
  if (markerEnd === -1) return `${note}\n\n${body}`;
  return `${body.slice(0, markerEnd + 3)}\n\n${note}${body.slice(markerEnd + 3)}`;
}

/**
 * Edit previous bot reviews whose marker baseRef differs from the current base,
 * marking them as superseded. Best-effort: failures never block the new review.
 */
export async function supersedeBaseChangedReviews(
  owner: string,
  repo: string,
  prNumber: number,
  currentBaseRef: string | undefined,
  token: string
): Promise<number> {
  if (!currentBaseRef) return 0;
  try {
    const reviews = await githubFetch<
      Array<{ id: number; body?: string; user?: { type?: string } }>
    >(`https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}/reviews?per_page=100`, token);

    let superseded = 0;
    for (const review of reviews) {
      if (review.user?.type !== 'Bot' || !review.body) continue;
      const marker = parseReviewMarker(review.body);
      if (!marker?.baseRef || marker.baseRef === currentBaseRef) continue;
      await githubFetch(
        `https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}/reviews/${review.id}`,
        token,
        'PUT',
        { body: buildSupersededBody(review.body, marker.baseRef, currentBaseRef) }
      );
      superseded += 1;
    }
    return superseded;
  } catch (error) {
    console.warn('Failed to supersede outdated reviews', { owner, repo, prNumber, error });
    return 0;
  }
}

/**
 * Find PR refs (#N) of commits in a divergent ahead-range that were already
 * merged elsewhere — squash-merge subjects (`(#N)`) or merge commits
 * (`Merge pull request #N from ...`). The PR's own number is excluded.
 */
export function findInheritedCommitRefs(commitSubjects: string[], prNumber: number): string[] {
  const refs = new Set<string>();
  for (const subject of commitSubjects) {
    const squash = subject.match(/\s\(#(\d+)\)\s*$/);
    const merge = subject.match(/^Merge pull request #(\d+) from /);
    const match = squash ?? merge;
    if (match && Number(match[1]) !== prNumber) {
      refs.add(`#${match[1]}`);
    }
  }
  return Array.from(refs);
}

/**
 * Detect a contaminated three-dot diff: head contains commits that were already
 * merged via other PRs (typical when a fix branch based on master targets develop).
 * Fail-open: on API errors returns [] so the review proceeds as before.
 */
export async function fetchInheritedCommitRefs(
  owner: string,
  repo: string,
  baseRef: string,
  headSha: string,
  prNumber: number,
  token: string
): Promise<string[]> {
  try {
    const compare = await githubFetch<{
      status?: string;
      commits?: Array<{ commit?: { message?: string } }>;
    }>(`https://api.github.com/repos/${owner}/${repo}/compare/${baseRef}...${headSha}`, token);
    if (compare.status !== 'diverged') return [];
    const subjects = (compare.commits ?? []).map((entry) =>
      (entry.commit?.message ?? '').split('\n')[0]
    );
    return findInheritedCommitRefs(subjects, prNumber);
  } catch (error) {
    console.warn('Divergence check failed, proceeding with review', { owner, repo, prNumber, error });
    return [];
  }
}

/**
 * Generic GitHub API fetch helper.
 */
export async function githubFetch<T>(
  url: string,
  token: string,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE' = 'GET',
  body?: unknown
): Promise<T> {
  const response = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'codex-review-worker',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  if (!response.ok) {
    const errorBody = await response.text();
    throw new GitHubApiError(response.status, errorBody);
  }

  return (await response.json()) as T;
}

/**
 * Create a check run for the PR.
 */
export async function createCheckRun(
  owner: string,
  repo: string,
  headSha: string,
  token: string
): Promise<{ id: number }> {
  return githubFetch<{ id: number }>(
    `https://api.github.com/repos/${owner}/${repo}/check-runs`,
    token,
    'POST',
    {
      name: 'DonMerge 🤠 Review',
      head_sha: headSha,
      status: 'in_progress',
      started_at: new Date().toISOString(),
    }
  );
}

/**
 * Complete check run with the review result.
 *
 * The conclusion is honest about scope (plan 002-U4): a run that could not
 * review the whole PR (budget/focus/API cap) reports `neutral`, never a green
 * success, unless blocking findings make it a failure regardless.
 */
export async function completeCheckRun(
  owner: string,
  repo: string,
  checkRunId: number,
  review: ReviewResult,
  token: string,
  droppedComments: DroppedComment[] = [],
  coverage?: CoverageManifest,
  missingPolicyFiles: string[] = []
): Promise<void> {
  const approved = !hasBlockingFindings(review);
  const conclusion = checkConclusion(!approved, coverage, review.verificationPending || review.qualityFilterPending || review.memoryProvenancePending ||
    (review.unresolvedReviewThreads ?? 0) > 0 || missingPolicyFiles.length > 0);
  const title = !approved
    ? '⚠️ Ojo, some things need attention'
    : conclusion === 'success'
      ? '✅ All good, compadre!'
      : missingPolicyFiles.length > 0
        ? '🟡 Review completed with incomplete policy'
      : review.qualityFilterPending
        ? '🟡 Review needs attention — critical candidate withheld'
      : review.verificationPending
        ? '🟡 No blocking findings verified — unverified finding(s) pending'
      : review.memoryProvenancePending
        ? '🟡 Review memory provenance unavailable'
      : (review.unresolvedReviewThreads ?? 0) > 0
        ? '🟡 Previous review threads need attention'
        : '🟡 Partial review — no blocking issues in the reviewed scope';
  const criticalFindings = collectCriticalFindings(review);
  const critical =
    criticalFindings.length > 0
      ? criticalFindings.map((issue) => `- ${issue}`).join('\n')
      : review.qualityFilterPending
        ? '- None confirmed; a critical candidate was withheld.'
        : (review.unresolvedReviewThreads ?? 0) > 0
        ? '- Prior review threads remain unresolved; inspect them before merging.'
        : '- None, ¡nada que objetar!';
  const suggestions =
    review.suggestions.length > 0
      ? review.suggestions.map((issue) => `- ${issue}`).join('\n')
      : '- All clean!';

  const droppedNote = formatDroppedCommentsNote(droppedComments);
  const coverageNote = coverage ? `\n\n${coverageReportText(coverage)}` : '';
  const policyNote = missingPolicyFiles.length ? `\n\n${formatMissingPolicyFiles(missingPolicyFiles)}` : '';
  const qualityNote = review.qualityFilterPending
    ? '\n\nA potentially critical candidate was withheld by the quality filter. Inspect the summary and reviewed changes; this review does not certify the PR as clean.'
    : '';
  const memoryNote = review.memoryProvenancePending ? `\n\n${formatMissingMemoryProvenance()}` : '';
  const text = `🔴 Critical Issues:\n${critical}\n\n💡 Suggestions:\n${suggestions}${droppedNote}${coverageNote}${policyNote}${qualityNote}${memoryNote}`;
  // When comments were dropped, flag it in the title so it is visible at a glance.
  const finalTitle = droppedComments.length > 0 ? `${title} · ${droppedComments.length} comment(s) dropped` : title;

  await githubFetch(
    `https://api.github.com/repos/${owner}/${repo}/check-runs/${checkRunId}`,
    token,
    'PATCH',
    {
      status: 'completed',
      conclusion,
      completed_at: new Date().toISOString(),
      output: {
        title: finalTitle,
        summary: review.summary,
        text,
      },
    }
  );
}

/** Make a failed memory audit visible without claiming the code is defective. */
export function formatMissingMemoryProvenance(): string {
  return 'The review used memory rules, but memory provenance could not be recorded. Restore memory storage and re-run to make the rules auditable.';
}

/** Known-absent policy files must be visible without treating a 404 as a read failure. */
export function formatMissingPolicyFiles(paths: string[]): string {
  const safe = paths.map(path => `\`${path.replace(/[\r\n`]/g, '?').slice(0, 300)}\``);
  return `Policy incomplete: these files declared in .donmerge are absent at the destination commit: ${safe.join(', ')}. Restore them or update .donmerge, then re-run the review.`;
}

/** Fail a check run with a user-facing description and log the full detail. */
export async function failCheckRun(
  owner: string,
  repo: string,
  checkRunId: number,
  code: ErrorCode,
  detail: string,
  token: string
): Promise<void> {
  console.error(`[${code}] ${detail}`);

  const description =
    ErrorCodeDescriptions[code] ?? 'Check worker logs for details.';

  await githubFetch(
    `https://api.github.com/repos/${owner}/${repo}/check-runs/${checkRunId}`,
    token,
    'PATCH',
    {
      status: 'completed',
      conclusion: 'failure',
      completed_at: new Date().toISOString(),
      output: {
        title: `🤠 DonMerge hit a snag [${code}]`,
        summary: code === ErrorCode.POLICY_UNAVAILABLE
          ? 'The destination policy could not be loaded; the review did not complete.'
          : code === ErrorCode.MEMORY_SCHEMA_UNAVAILABLE
          ? 'The review memory schema is missing; the review did not complete.'
          : 'Something went wrong during the review.',
        text: `Error code: ${code} — ${description}${code === ErrorCode.POLICY_UNAVAILABLE ? `\n\n${detail.replace(/^\[POLICY_UNAVAILABLE\]\s*/, '').slice(0, 500)}` : ''}`,
      },
    }
  );
}

/**
 * Complete a check run with a neutral conclusion and custom output.
 * Used when the review is intentionally not run (e.g. contaminated diff).
 */
export async function completeCheckRunNeutral(
  owner: string,
  repo: string,
  checkRunId: number,
  title: string,
  summary: string,
  text: string,
  token: string
): Promise<void> {
  await githubFetch(
    `https://api.github.com/repos/${owner}/${repo}/check-runs/${checkRunId}`,
    token,
    'PATCH',
    {
      status: 'completed',
      conclusion: 'neutral',
      completed_at: new Date().toISOString(),
      output: { title, summary, text },
    }
  );
}

/**
 * Add a reaction to a comment.
 */
export async function addCommentReaction(
  owner: string,
  repo: string,
  commentId: number,
  commentType: 'issue' | 'review',
  token: string,
  content: 'eyes' | 'thumbsup' | 'thumbsdown' | 'heart' | 'tada' = 'eyes'
): Promise<void> {
  const url =
    commentType === 'issue'
      ? `https://api.github.com/repos/${owner}/${repo}/issues/comments/${commentId}/reactions`
      : `https://api.github.com/repos/${owner}/${repo}/pulls/comments/${commentId}/reactions`;

  try {
    const githubContent = content === 'thumbsup' ? '+1' : content === 'thumbsdown' ? '-1' : content === 'tada' ? 'hooray' : content;
    await githubFetch(url, token, 'POST', { content: githubContent });
  } catch (error) {
    console.error('Failed to add reaction', {
      owner,
      repo,
      commentId,
      error: error instanceof Error ? error.message : error,
    });
  }
}

/**
 * Reply to an existing comment so the acknowledgment lands in the same thread.
 *
 * - Review comments (inline threads): POST /pulls/{pr}/comments/{commentId}/replies
 * - Issue comments (PR conversation): posts a regular issue comment (flat —
 *   GitHub has no reply endpoint there), so callers should use it sparingly.
 *
 * Returns the created comment id, or null when the reply could not be posted
 * (the error is logged, never thrown — acknowledgments are best-effort).
 */
export async function postReplyComment(
  owner: string,
  repo: string,
  prNumber: number,
  commentId: number,
  commentType: 'issue' | 'review',
  body: string,
  token: string
): Promise<number | null> {
  const url =
    commentType === 'review'
      ? `https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}/comments/${commentId}/replies`
      : `https://api.github.com/repos/${owner}/${repo}/issues/${prNumber}/comments`;

  try {
    const created = await githubFetch<{ id: number }>(url, token, 'POST', { body });
    return created.id;
  } catch (error) {
    console.error('Failed to post reply comment', {
      owner,
      repo,
      prNumber,
      commentId,
      error: error instanceof Error ? error.message : error,
    });
    return null;
  }
}

/**
 * Fetch a single comment by ID (for extracting fingerprint from reacted comment).
 * Reactions can occur on both PR review comments (inline) and issue comments (conversation),
 * so we try the appropriate endpoint first and fall back to the other.
 */
export async function fetchCommentById(
  owner: string,
  repo: string,
  commentId: number,
  token: string,
  commentType?: 'review' | 'issue'
): Promise<{ body: string; id: number; in_reply_to_id: number | null; path?: string; user?: { login?: string; type?: string } } | null> {
  try {
    const endpoint = commentType === 'issue'
      ? `https://api.github.com/repos/${owner}/${repo}/issues/comments/${commentId}`
      : `https://api.github.com/repos/${owner}/${repo}/pulls/comments/${commentId}`;

    const comment = await githubFetch<{ body: string; id: number; in_reply_to_id: number | null; path?: string; user?: { login?: string; type?: string } }>(
      endpoint,
      token
    );
    return comment;
  } catch {
    // If the primary endpoint fails, try the other one
    try {
      const fallbackEndpoint = commentType === 'issue'
        ? `https://api.github.com/repos/${owner}/${repo}/pulls/comments/${commentId}`
        : `https://api.github.com/repos/${owner}/${repo}/issues/comments/${commentId}`;

      const comment = await githubFetch<{ body: string; id: number; in_reply_to_id: number | null; path?: string; user?: { login?: string; type?: string } }>(
        fallbackEndpoint,
        token
      );
      return comment;
    } catch {
      return null;
    }
  }
}

/**
 * Publish a review with line comments.
 *
 * Pre-validates inline comment anchors against the PR file patches (when provided)
 * so a single comment targeting a line outside a diff hunk cannot sink the whole
 * review with a 422. Returns the list of dropped comments so the caller can
 * surface them in the check-run summary.
 */
export async function publishReview(
  owner: string,
  repo: string,
  prNumber: number,
  headSha: string,
  review: ReviewResult,
  token: string,
  previousComments?: PreviousComment[],
  filePatches?: FilePatch[],
  baseRef?: string,
  runId?: string,
  pollOptions: { tries?: number; delayMs?: number } = {},
  reservePublication?: () => Promise<boolean>,
  onExpectedComments?: (comments: Array<{ path: string; fingerprint: string }>) => void,
  reintroducedFingerprints: ReadonlySet<string> = new Set(),
  /** Submit a clean review as APPROVE instead of COMMENT. */
  approve = false
): Promise<DroppedComment[]> {
  const existingFingerprints = new Set<string>();
  const emittedFingerprints = new Set<string>();
  if (previousComments && previousComments.length > 0) {
    for (const comment of previousComments) {
      if (comment.resolved) {
        continue;
      }
      if (comment.fingerprint) existingFingerprints.add(comment.fingerprint);
    }
  }

  // Pre-validate anchors before dedup: drop comments whose line is not inside a
  // diff hunk so GitHub never 422s the whole review over one bad anchor.
  let droppedComments: DroppedComment[] = [];
  let candidateComments = review.lineComments;
  if (filePatches && filePatches.length > 0) {
    const commentableMap = buildCommentableMap(filePatches);
    const validation = validateInlineComments(review.lineComments, commentableMap);
    candidateComments = validation.valid;
    droppedComments = validation.dropped;
    if (droppedComments.length > 0) {
      console.log(
        `Dropping ${droppedComments.length}/${review.lineComments.length} inline comment(s) that do not anchor to PR diff lines`
      );
    }
  }

  const uniqueLineComments: Array<{
    path: string;
    body: string;
    line: number;
    side: 'LEFT' | 'RIGHT';
  }> = [];

  for (const comment of candidateComments) {
    const fingerprint = await computeIssueFingerprint(identityForReviewComment(comment));
    if (emittedFingerprints.has(fingerprint) ||
        (!reintroducedFingerprints.has(fingerprint) && existingFingerprints.has(fingerprint))) {
      continue;
    }
    emittedFingerprints.add(fingerprint);

    existingFingerprints.add(fingerprint);
    const bodyWithMeta = attachCommentMeta(attachFingerprint(comment.body, fingerprint), {
      ruleId: comment.ruleId,
      entityType: comment.entityType,
      symbolName: comment.symbolName,
      codeSnippet: comment.codeSnippet,
    });

    uniqueLineComments.push({
      path: comment.path,
      body: bodyWithMeta,
      line: comment.line,
      side: comment.side,
    });
  }

  const comments = uniqueLineComments.slice(0, 40);
  onExpectedComments?.(comments.map((comment) => ({
    path: comment.path,
    fingerprint: parseFingerprint(comment.body)!.fingerprint,
  })));

  // Skip decision FIRST (on original intent): if there is nothing to post and
  // it would 422 (empty non-approve COMMENT), skip the POST entirely. An empty
  // APPROVE is legitimate and is NOT skipped.
  const skip = reviewSkipDecision({
    approved: review.approved,
    body: review.summary,
    hasComments: comments.length > 0,
  });
  if (skip) {
    console.log(`Skipping review submission: ${skip.reason}`);
    return droppedComments;
  }

  // THEN guard the body for reviews that will actually post: never publish a
  // degenerate/placeholder summary verbatim. Substitute a safe fallback so the
  // review still posts (with any valid comments) but never with placeholder text.
  let body = review.summary;
  if (isDegenerateReviewBody(body)) {
    console.warn('Review summary is degenerate, substituting fallback', {
      originalLength: body.length,
    });
    body = DEGENERATE_BODY_FALLBACK;
  }

  // Idempotent publication (plan 004-U4): a durable step replay (or a retry
  // after an ambiguous transport failure) must not post the same run's review
  // twice. If a review carrying THIS run's marker already exists, reconcile
  // by skipping the POST. `unknown` (past the scan safety ceiling) REFUSES
  // the POST: on a replay that may be our own earlier publication, and a
  // blind POST could duplicate it. The step retry re-searches later; a
  // genuinely unpublished review is delayed, never lost.
  if (runId) {
    const lookup = await findPublishedReviewForRun(owner, repo, prNumber, runId, headSha, token);
    if (lookup === 'found') {
      console.log('Publication already recorded for this run — skipping duplicate POST', {
        owner,
        repo,
        prNumber,
        runId,
      });
      return droppedComments;
    }
    if (lookup === 'unknown') {
      throw new Error(
        `publication state unknown for run ${runId} (marker scan ceiling) — refusing POST to avoid duplication`
      );
    }
  }

  const payload = {
    commit_id: headSha,
    body: buildReviewMeta({ headSha, baseRef, runId }) + body,
    event: !review.approved ? 'REQUEST_CHANGES' : approve ? 'APPROVE' : 'COMMENT',
    comments,
  };

  // Base changed since a previous review (retarget): mark the old review(s)
  // as superseded so readers do not mistake them for the current verdict.
  const supersededCount = await supersedeBaseChangedReviews(owner, repo, prNumber, baseRef, token);
  if (supersededCount > 0) {
    console.log('Superseded outdated review(s) with a different base', { supersededCount });
  }

  // Persist intent before any POST. On replay an invisible marker is not proof
  // of failure: an existing reservation prohibits another POST for this run.
  if (reservePublication && !(await reservePublication())) {
    throw new Error(`publication unresolved for run ${runId} — manual verification required, automated re-POST disabled`);
  }

  // Wrap the POST in a bounded retry for GitHub's transient "internal error" 422.
  // bail predicate scopes retries to the transient body only — real validation 422s
  // (anchor / body-length / suggestion) fail fast so they surface, not loop.
  // Ambiguous transport failures reconcile against the publication marker before
  // re-sending: an accepted-but-lost POST is detected, never duplicated (004-U4).
  // Idempotency-safe: githubFetch throws on non-2xx before returning, so a
  // successful post is never retried.
  const postReview = () => githubFetch(
    `https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}/reviews`,
    token,
    'POST',
    payload
  );
  await withBoundedRetry(
    async () => {
      try {
        try {
          return await postReview();
        } catch (error) {
          // A 403 or validation 422 is a definite "not accepted", so posting
          // again cannot duplicate. GitHub answers that when it will not take
          // an APPROVE (e.g. on DonMerge's own PR): keep the review as COMMENT.
          const refused = payload.event === 'APPROVE' &&
            error instanceof GitHubApiError &&
            (error.status === 403 || error.status === 422) &&
            !isTransientGitHubError(error);
          if (!refused) throw error;
          console.warn('GitHub refused the approval; posting a comment review', { owner, repo, prNumber, status: error.status });
          payload.event = 'COMMENT';
          return await postReview();
        }
      } catch (error) {
        // Any failure on the POST may be an accepted-but-lost request (transient
        // 422, dropped connection, transport rejection). Poll for the marker:
        //   found      → reconcile (never a second POST)
        //   not-found / poll error → the publication state is UNRESOLVED —
        //                a temporary absence does not prove the POST failed,
        //                so this call NEVER posts again: fail the step and let
        //                the durable retry re-search with fresh eyes.
        //   unknown    → page-capped scan → same refusal.
        if (runId) {
          let lookup: PublicationLookup;
          try {
            lookup = await waitForPublishedReviewForRun(
              owner,
              repo,
              prNumber,
              runId,
              headSha,
              token,
              pollOptions
            );
          } catch {
            lookup = 'unknown';
          }
          if (lookup === 'found') {
            console.log('Ambiguous publication failure reconciled — review already posted', {
              owner,
              repo,
              prNumber,
              runId,
            });
            return { reconciled: true };
          }
          throw new Error(
            `publication unresolved for run ${runId} after ambiguous failure — manual verification required, automated re-POST disabled`
          );
        }
        throw error;
      }
    },
    {
      delays: TRANSIENT_RETRY_DELAYS_MS,
      bail: (err) =>
        !(
          isTransientGitHubError(err) ||
          (isTransportError(err) &&
            !/publication unresolved|refusing POST|refusing blind retry/.test(
              err instanceof Error ? err.message : String(err)
            ))
        ),
      name: 'publishReview',
    }
  );

  return droppedComments;
}

export interface FetchedReviewComment {
  id: number;
  path: string;
  line: number;
  body: string;
  userLogin?: string;
  userType?: string;
}

/**
 * Fetch all review comments. GitHub paginates this endpoint at 30 by default;
 * use 100/page and continue until the final partial page so ID correlation
 * still works on busy PRs.
 */
export async function fetchReviewComments(
  owner: string,
  repo: string,
  prNumber: number,
  token: string
): Promise<FetchedReviewComment[]> {
  const all: FetchedReviewComment[] = [];
  let page = 1;

  while (true) {
    const comments = await githubFetch<
      Array<{ id: number; path: string; line: number; body: string; user?: { login: string; type?: string } }>
    >(`https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}/comments?per_page=100&page=${page}`, token);

    all.push(...comments.map((comment) => ({
      id: comment.id,
      path: comment.path,
      line: comment.line,
      body: comment.body,
      userLogin: comment.user?.login,
      userType: comment.user?.type,
    })));

    if (comments.length < 100) return all;
    page += 1;
  }
}

/** Verify the one GitHub App account that owns DonMerge review comments. */
export function isDonmergeBotAuthor(user: { login?: string; type?: string } | null | undefined): boolean {
  return user?.type === 'Bot' && user.login?.toLowerCase() === 'donmerge[bot]';
}

/** Find a matching DonMerge-authored inline comment, not a copied user marker. */
export function findDonmergeReviewComment(
  comments: FetchedReviewComment[],
  path: string,
  fingerprint: string
): FetchedReviewComment | undefined {
  return comments.find((comment) => {
    const metadata = parseFingerprint(comment.body);
    return comment.path === path &&
      metadata?.fingerprint === fingerprint &&
      isDonmergeBotAuthor({ login: comment.userLogin, type: comment.userType });
  });
}

/**
 * Discover every file in the PR (all pages) for a versioned snapshot.
 *
 * Paginates the files listing until a short page, the PR's declared
 * `changed_files` count, or GitHub's 3000-file hard cap. The caller must
 * re-check the PR head afterwards (fetchPrHeadSha) — this endpoint describes
 * a mutable PR, so a push mid-pagination can mix versions.
 */
export async function fetchAllPrFiles(
  owner: string,
  repo: string,
  prNumber: number,
  token: string,
  declaredCount: number
): Promise<PrFilesDiscovery> {
  const files: PrFileEntry[] = [];
  let page = 1;
  let apiFileCapReached = false;

  for (;;) {
    const batch = await githubFetch<Array<{ filename: string; patch?: string }>>(
      buildPrFilesPageUrl(owner, repo, prNumber, page),
      token
    );
    files.push(...batch);

    if (
      shouldStopPaginating({
        fetchedThisPage: batch.length,
        totalFetched: files.length,
        declaredCount,
        page,
      })
    ) {
      apiFileCapReached = files.length >= GITHUB_PR_FILES_HARD_CAP;
      break;
    }

    page += 1;
  }

  return { files, apiFileCapReached, pagesFetched: page };
}

export interface PrFilesBetween {
  files: Array<{ filename: string; patch?: string }>;
  /**
   * False when the range cannot be trusted (force-push rewrote history, SHA
   * unknown to the repo, API failure, or a truncating 300-file cap): the caller
   * must fall back to the full PR diff instead of reviewing an unknown scope.
   */
  usable: boolean;
}

/**
 * Files changed between two commits (incremental re-review, cost control).
 *
 * A retrigger that follows a fully-reviewed SHA only needs the commits since
 * that SHA — not the whole accumulated PR diff. Fail-open: any doubt about the
 * range's validity returns `usable: false` and the caller reviews the full PR.
 */
export async function fetchPrFilesBetween(
  owner: string,
  repo: string,
  fromSha: string,
  toSha: string,
  token: string
): Promise<PrFilesBetween> {
  try {
    const compare = await githubFetch<{
      status?: string;
      merge_base_commit?: { sha?: string };
      files?: Array<{ filename: string; patch?: string }>;
    }>(
      `https://api.github.com/repos/${owner}/${repo}/compare/${fromSha}...${toSha}?per_page=300`,
      token
    );
    if (
      compare.status !== 'ahead' ||
      compare.merge_base_commit?.sha !== fromSha ||
      !Array.isArray(compare.files) ||
      !compare.files.every((file) => file && typeof file.filename === 'string')
    ) {
      console.warn('[incremental] compare does not establish a linear history and complete file list');
      return { files: [], usable: false };
    }
    const files = compare.files;
    // The compare API caps its file list at 300 entries: at exactly the cap the
    // list may be truncated, so the incremental scope would be silently partial.
    if (files.length >= 300) {
      console.warn('Incremental compare hit the 300-file cap — falling back to full PR diff', {
        owner,
        repo,
        fromSha,
        toSha,
      });
      return { files: [], usable: false };
    }
    return { files, usable: true };
  } catch (error) {
    console.warn('Incremental compare failed — falling back to full PR diff', {
      owner,
      repo,
      fromSha,
      toSha,
      error: error instanceof Error ? error.message : String(error),
    });
    return { files: [], usable: false };
  }
}

export type PublicationLookup = 'found' | 'not-found' | 'unknown';

/** Safety ceiling for the marker scan. Beyond it the PR has an absurd
 * number of reviews and `unknown` semantics apply (never a blind POST). */
const MARKER_SCAN_MAX_PAGES = 200; // 20,000 reviews

/**
 * Find a review already published by THIS run (same runId + headSha) by
 * scanning the PR's reviews for our machine marker — to the END of the list,
 * so a replay of an already-published run cannot POST again just because the
 * marker sits deep in the history. `unknown` is only possible past the
 * safety ceiling; callers must refuse a blind POST on it.
 */
export async function findPublishedReviewForRun(
  owner: string,
  repo: string,
  prNumber: number,
  runId: string,
  headSha: string,
  token: string
): Promise<PublicationLookup> {
  for (let page = 1; page <= MARKER_SCAN_MAX_PAGES; page += 1) {
    const reviews = await githubFetch<Array<{ body?: string }>>(
      `https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}/reviews?per_page=100&page=${page}`,
      token
    );
    for (const review of reviews) {
      const marker = review.body ? parseReviewMarker(review.body) : null;
      if (marker?.runId === runId && marker.headSha === headSha) {
        return 'found';
      }
    }
    if (reviews.length < 100) return 'not-found';
  }
  return 'unknown';
}

/**
 * Poll briefly for the publication marker after an ambiguous POST failure:
 * GitHub's review listing can lag the write. Finds → reconciled. Still
 * absent after the poll → 'not-found'; page-capped → 'unknown'.
 */
export async function waitForPublishedReviewForRun(
  owner: string,
  repo: string,
  prNumber: number,
  runId: string,
  headSha: string,
  token: string,
  options: { tries?: number; delayMs?: number } = {}
): Promise<PublicationLookup> {
  // Wide window: GitHub's review listing can lag the write. The poll must
  // comfortably outlast that lag before we declare the state unresolved,
  // because the unresolved path refuses a second POST for the whole step.
  const tries = options.tries ?? 5;
  const delayMs = options.delayMs ?? 5_000;
  let last: PublicationLookup = 'not-found';
  for (let attempt = 0; attempt < tries; attempt += 1) {
    last = await findPublishedReviewForRun(owner, repo, prNumber, runId, headSha, token);
    if (last !== 'not-found') return last;
    if (attempt < tries - 1) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  return last;
}

/**
 * Fetch full file contents at an explicit ref for prompt context (plan 003-U1).
 * Host-side retrieval: the model receives code as DATA, never as a tool it
 * can point elsewhere. Budgeted — stops at the file/char caps.
 */
export async function fetchFileContentsAtRef(
  owner: string,
  repo: string,
  paths: string[],
  ref: string,
  token: string,
  limits: { maxFiles: number; maxCharsPerFile: number; maxCharsTotal: number }
): Promise<Array<{ path: string; content: string }>> {
  const candidates = paths.slice(0, limits.maxFiles);
  const results = await Promise.all(
    candidates.map(async (path) => ({
      path,
      content: await fetchRepoFile(owner, repo, path, token, ref),
    }))
  );

  const collected: Array<{ path: string; content: string }> = [];
  let total = 0;
  for (const { path, content } of results) {
    if (content === null || content === undefined) continue;
    const capped = content.slice(0, limits.maxCharsPerFile);
    if (total + capped.length > limits.maxCharsTotal) continue;
    collected.push({ path, content: capped });
    total += capped.length;
  }
  return collected;
}

/**
 * Current PR head SHA — used to detect that the PR moved while a snapshot
 * was being built (or right before publishing).
 */
export async function fetchPrHeadSha(
  owner: string,
  repo: string,
  prNumber: number,
  token: string
): Promise<string> {
  const pr = await githubFetch<{ head: { sha: string } }>(
    `https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}`,
    token
  );
  return pr.head.sha;
}

/**
 * Update the PR description with the review summary.
 */
export async function updatePRDescription(
  owner: string,
  repo: string,
  prNumber: number,
  review: ReviewResult,
  token: string,
  coverage?: CoverageManifest,
  missingPolicyFiles: string[] = []
): Promise<void> {
  const pr = await githubFetch<{ body: string; title: string }>(
    `https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}`,
    token
  );

  const separator = '<!-- donmerge-review -->';

  let newBody = pr.body ?? '';

  // Remove existing donmerge section if present
  const separatorIndex = newBody.indexOf(separator);
  if (separatorIndex !== -1) {
    newBody = newBody.substring(0, separatorIndex).trimEnd();
  }

  // Append new donmerge section
  newBody = `${newBody}\n\n${separator}\n${buildDonmergeSection(review, coverage, missingPolicyFiles)}`;

  await githubFetch(
    `https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}`,
    token,
    'PATCH',
    { body: newBody }
  );
}

/**
 * Build the DonMerge section for the PR description.
 */
function buildDonmergeSection(review: ReviewResult, coverage?: CoverageManifest, missingPolicyFiles: string[] = []): string {
  const statusEmoji = !review.approved ? '⚠️' : missingPolicyFiles.length || review.qualityFilterPending || review.verificationPending || review.memoryProvenancePending ? '🟡' : '✅';
  const statusText = !review.approved ? 'Ojo, some things need attention' : missingPolicyFiles.length ? 'Review completed with incomplete policy' : review.qualityFilterPending || review.verificationPending || review.memoryProvenancePending ? 'Review needs further attention' : 'All good, compadre!';
  const timestamp = new Date().toISOString();

  let section = `
## DonMerge 🤠 Code Review

**Status:** ${statusEmoji} ${statusText}
`;
  if (missingPolicyFiles.length) section += `\n${formatMissingPolicyFiles(missingPolicyFiles)}\n`;

  // Add structured summary if available
  if (review.prSummary) {
    const { overview, keyChanges, codeQuality, testingNotes, riskAssessment } = review.prSummary;

    section += `
### 📋 Overview
${overview}
`;

    if (keyChanges.length > 0) {
      section += `
### 🔧 Key Changes
${keyChanges.map((change) => `- ${change}`).join('\n')}
`;
    }

    section += `
### ✨ Code Quality
${codeQuality}

### 🧪 Testing Analysis
${testingNotes}

### ⚡ Risk Assessment
${riskAssessment}
`;
  } else {
    // Fallback to simple summary
    section += `\n${review.summary}\n`;
  }

  // Only add issue lists if there are issues
  const criticalFindings = collectCriticalFindings(review);
  if (criticalFindings.length > 0) {
    section += `\n### 🔴 Critical Issues\n${criticalFindings.map((i) => `- ${i}`).join('\n')}\n`;
  }

  if (review.suggestions.length > 0) {
    section += `\n### 💡 Suggestions\n${review.suggestions.map((s) => `- ${s}`).join('\n')}\n`;
  }

  if (coverage && !coverage.scopeComplete) {
    section += `\n### 📊 Coverage\n${coverageReportText(coverage)}\n`;
  }

  if (review.verificationPending) {
    section += `\n### 🔍 Verification\nSome critical finding(s) could not be verified with the available evidence. This review does not certify the PR as clean; re-trigger to re-establish them.\n`;
  }

  if (review.qualityFilterPending) {
    section += `\n### 🔍 Withheld critical candidate\nA potentially critical candidate was withheld by the quality filter. Inspect the summary and reviewed changes; this review does not certify the PR as clean.\n`;
  }

  if (review.memoryProvenancePending) {
    section += `\n### 🧠 Memory provenance\n${formatMissingMemoryProvenance()}\n`;
  }

  section += `\n---\n*Reviewed by DonMerge 🤠 — ${timestamp}*\n`;

  return section;
}

function collectCriticalFindings(review: ReviewResult): string[] {
  const criticalIssues = filterCriticalIssuesByQuality(review.criticalIssues);
  if (criticalIssues.length > 0) {
    return criticalIssues;
  }

  return filterLineCommentsByQuality(review.lineComments)
    .filter((comment) => comment.severity === 'critical')
    .map((comment) => summarizeCommentBody(comment.body));
}

function summarizeCommentBody(body: string): string {
  const issueMatch = body.match(/(?:🔴\s*)?\*\*(?:Critical\s+)?Issue:\*\*\s*([^\n]+)/i);
  return issueMatch?.[1]?.trim() || body.split('\n')[0]?.trim() || 'Critical inline finding';
}

/** Cap the dropped-comment list so a pathological run doesn't blow past GitHub's ~65KB body limit. */
const MAX_DROPPED_COMMENT_LINES = 10;

/**
 * Format dropped comments into a markdown note for the check-run text.
 * Returns an empty string when there is nothing to report.
 */
export function formatDroppedCommentsNote(dropped: DroppedComment[]): string {
  if (dropped.length === 0) return '';
  const renderEntry = (d: DroppedComment): string => {
    return `- \`${d.path}:${d.line}\` (${d.side}) — ${d.reason}`;
  };
  const shown = dropped.slice(0, MAX_DROPPED_COMMENT_LINES).map(renderEntry);
  const remainder = dropped.length - shown.length;
  if (remainder > 0) shown.push(`- …and ${remainder} more dropped comment(s) not shown`);
  return (
    `\n\n---\n\n` +
    `**Note:** ${dropped.length} inline comment(s) dropped because they did not anchor to lines inside the PR diff:\n` +
    shown.join('\n')
  );
}

interface ReviewThreadPage {
  errors?: unknown[];
  data?: { repository?: { pullRequest?: { reviewThreads?: {
    nodes: Array<{ id?: string; isResolved: boolean; comments: { nodes: Array<{ databaseId: number | null }> } }>;
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
  } } } };
}

interface ReviewThreadStates {
  /** Root comment ids whose thread is resolved on GitHub. */
  resolved: Set<number>;
  /** Root comment id -> review thread node id. */
  threadIds: Map<number, string>;
}

/** Read actual GitHub thread state; never treat a reply as proof of resolution. */
async function fetchReviewThreadStates(owner: string, repo: string, prNumber: number, token: string): Promise<ReviewThreadStates> {
  const resolved = new Set<number>();
  const threadIds = new Map<number, string>();
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  do {
    const response: ReviewThreadPage = await githubFetch('https://api.github.com/graphql', token, 'POST', {
      query: `query($owner:String!, $repo:String!, $number:Int!, $cursor:String) {
        repository(owner:$owner, name:$repo) { pullRequest(number:$number) {
          reviewThreads(first:100, after:$cursor) {
            nodes { id isResolved comments(first:1) { nodes { databaseId } } }
            pageInfo { hasNextPage endCursor }
          }
        } }
      }`,
      variables: { owner, repo, number: prNumber, cursor },
    });
    const page = response.data?.repository?.pullRequest?.reviewThreads;
    if (response.errors?.length || !page || !Array.isArray(page.nodes) || !page.pageInfo || typeof page.pageInfo.hasNextPage !== 'boolean') {
      throw new Error('Invalid GitHub review thread response');
    }
    for (const thread of page.nodes) {
      const id = thread.comments?.nodes?.[0]?.databaseId;
      if (thread.isResolved === true && typeof id === 'number') resolved.add(id);
      if (typeof id === 'number' && typeof thread.id === 'string' && thread.id) threadIds.set(id, thread.id);
    }
    if (page.pageInfo.hasNextPage && (!page.pageInfo.endCursor || seenCursors.has(page.pageInfo.endCursor))) {
      throw new Error('Invalid GitHub review thread cursor');
    }
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
    if (cursor) seenCursors.add(cursor);
  } while (cursor);
  return { resolved, threadIds };
}

/**
 * Fetch previous DonMerge review comments from the PR.
 */
export async function fetchPreviousDonMergeComments(
  owner: string,
  repo: string,
  prNumber: number,
  token: string
): Promise<PreviousComment[]> {
  try {
    // Fetch every page: old DonMerge findings may be beyond GitHub's default page.
    const comments: Array<{
      id: number;
      path: string;
      line: number;
      body: string;
      user: { login: string; type?: string } | null;
      in_reply_to_id?: number;
      original_commit_id?: string;
      original_line?: number | null;
      side?: 'LEFT' | 'RIGHT' | null;
    }> = [];
    let page = 1;
    while (true) {
      const batch = await githubFetch<typeof comments>(
        `https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}/comments?per_page=100&page=${page}`,
        token
      );
      comments.push(...batch);
      if (batch.length < 100) break;
      page += 1;
    }

    const donmergeComments = comments.filter((comment) => isDonmergeBotAuthor(comment.user));

    const resolutionReplies = new Map<number, number>();
    for (const comment of donmergeComments) {
      if (
        !comment.in_reply_to_id ||
        (!comment.body.includes(RESOLVED_REPLY_MARKER) && !comment.body.includes(WITHDRAWN_REPLY_MARKER))
      ) {
        continue;
      }
      resolutionReplies.set(comment.in_reply_to_id, comment.id);
    }

    // Replies humans left under a DonMerge comment (e.g. the author explaining
    // why a finding does not apply): evidence for re-verification.
    const humanReplies = new Map<number, string[]>();
    for (const comment of comments) {
      if (!comment.in_reply_to_id || isDonmergeBotAuthor(comment.user) || comment.user?.type === 'Bot') continue;
      const list = humanReplies.get(comment.in_reply_to_id) ?? [];
      list.push(comment.body);
      humanReplies.set(comment.in_reply_to_id, list);
    }

    const originalComments = donmergeComments.filter((comment) => !comment.in_reply_to_id);
    let resolvedIds = new Set<number>();
    let threadIds = new Map<number, string>();
    if (originalComments.length > 0) {
      try {
        ({ resolved: resolvedIds, threadIds } = await fetchReviewThreadStates(owner, repo, prNumber, token));
      } catch (error) {
        console.warn('Failed to fetch review thread state; keeping threads unresolved', { owner, repo, prNumber });
      }
    }

    const mapped = await Promise.all(
      originalComments.map(async (comment) => {
        const metadata = parseFingerprint(comment.body);
        const fingerprint =
          metadata?.fingerprint ?? (await computeFingerprint({ path: comment.path, line: comment.line }));
        const resolutionReplyId = resolutionReplies.get(comment.id);
        const issueKey = deriveIssueKey({ body: comment.body });
        const meta = parseCommentMeta(comment.body);

        return {
          id: comment.id,
          path: comment.path,
          line: comment.line,
          body: comment.body,
          fingerprint,
          issueKey,
          ruleId: meta?.ruleId,
          entityType: meta?.entityType as PreviousComment['entityType'],
          symbolName: meta?.symbolName,
          codeSnippet: meta?.codeSnippet,
          resolved: resolvedIds.has(comment.id),
          resolutionReplyId,
          ...(humanReplies.has(comment.id) ? { humanReplies: humanReplies.get(comment.id) } : {}),
          threadId: threadIds.get(comment.id),
          originalCommitId: comment.original_commit_id ?? undefined,
          originalLine: typeof comment.original_line === 'number' ? comment.original_line : undefined,
          side: comment.side ?? undefined,
        };
      })
    );

    return mapped;
  } catch (error) {
    console.error('Failed to fetch previous comments', {
      owner,
      repo,
      prNumber,
      error: error instanceof Error ? error.message : error,
    });
    throw error;
  }
}

function attachCommentMeta(
  body: string,
  meta: {
    ruleId?: string;
    entityType?: string;
    symbolName?: string;
    codeSnippet?: string;
  }
): string {
  const payload = {
    ruleId: normalizeRuleId(meta.ruleId),
    entityType: normalizeEntityType(meta.entityType),
    symbolName: normalizeSymbolName(meta.symbolName),
    codeSnippet: meta.codeSnippet ?? undefined,
  };

  return `${META_MARKER_PREFIX} ${JSON.stringify(payload)} -->\n\n${body}`;
}

function parseCommentMeta(body: string): {
  ruleId?: string;
  entityType?: string;
  symbolName?: string;
  codeSnippet?: string;
} | null {
  const markerIndex = body.indexOf(META_MARKER_PREFIX);
  if (markerIndex === -1) {
    return null;
  }

  const endIndex = body.indexOf('-->', markerIndex);
  if (endIndex === -1) {
    return null;
  }

  const raw = body.substring(markerIndex + META_MARKER_PREFIX.length, endIndex).trim();
  if (!raw) {
    return null;
  }

  try {
    const parsed = JSON.parse(raw) as {
      ruleId?: string;
      entityType?: string;
      symbolName?: string;
      codeSnippet?: string;
    };
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Resolve DonMerge review threads whose finding was verified as addressed.
 *
 * Resolution goes through GitHub's `resolveReviewThread` mutation, which is
 * idempotent, so a replayed step may safely resolve again. The acknowledgement
 * reply is a non-idempotent POST, so it is reserved first and skipped when a
 * prior run already left one. Returns the ids of comments whose thread is now
 * resolved on GitHub; failures are logged and the thread stays outstanding.
 */
export async function resolveFixedComments(
  owner: string,
  repo: string,
  prNumber: number,
  comments: PreviousComment[],
  headSha: string,
  token: string,
  reserveReply?: (commentId: number) => Promise<boolean>,
  replyBody?: (comment: PreviousComment) => string
): Promise<Set<number>> {
  const resolvedIds = new Set<number>();
  for (const comment of comments) {
    if (comment.resolved || !comment.threadId) continue;

    try {
      const response = await githubFetch<{ errors?: unknown[]; data?: { resolveReviewThread?: { thread?: { isResolved?: boolean } } } }>(
        'https://api.github.com/graphql',
        token,
        'POST',
        {
          query: `mutation($threadId:ID!) { resolveReviewThread(input:{threadId:$threadId}) { thread { isResolved } } }`,
          variables: { threadId: comment.threadId },
        }
      );
      if (response.errors?.length || response.data?.resolveReviewThread?.thread?.isResolved !== true) {
        throw new Error('resolveReviewThread did not resolve the thread');
      }
      resolvedIds.add(comment.id);
    } catch (error) {
      console.error('Failed to resolve fixed review thread', {
        owner,
        repo,
        commentId: comment.id,
        error: error instanceof Error ? error.message : error,
      });
      continue;
    }

    // Optional acknowledgement. Reserve before the non-idempotent POST: an
    // ambiguous response must never cause another POST.
    // Without a reservation a replayed step could not tell whether its POST
    // landed, so the reply is skipped and only the (idempotent) resolve runs.
    if (comment.resolutionReplyId || !reserveReply) continue;
    try {
      if (!(await reserveReply(comment.id))) continue;
      await githubFetch(
        `https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}/comments`,
        token,
        'POST',
        {
          in_reply_to: comment.id,
          body: replyBody
            ? replyBody(comment)
            : `${RESOLVED_REPLY_MARKER} Addressed as of \`${headSha.slice(0, 7)}\`, so DonMerge resolved this thread. Gracias, compadre! 🤠`,
        }
      );
    } catch (error) {
      console.error('Failed to reply to resolved comment', {
        owner,
        repo,
        commentId: comment.id,
        error: error instanceof Error ? error.message : error,
      });
    }
  }
  return resolvedIds;
}

/** One changed file between two commits, with its changed lines in old-side numbering. */
export interface ChangedFileRanges {
  status: string;
  /** Current filename (differs from the lookup key for a rename's previous name). */
  filename: string;
  /**
   * Inclusive [start, end] old-side ranges of deleted lines and insertion
   * points (unchanged context lines excluded); null when GitHub omitted the patch.
   */
  oldRanges: Array<[number, number]> | null;
}

/**
 * Collect the old-side line numbers a unified diff actually changes: each
 * deleted line, and for an insertion the old line it is inserted before.
 * Context lines are ignored so the hunk's surrounding context does not widen
 * what counts as "changed".
 */
export function parseOldSideRanges(patch: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let oldLine: number | null = null;
  // Added lines right after deletions replace them; they add no new position.
  let afterDeletion = false;
  const mark = (line: number) => {
    const last = ranges[ranges.length - 1];
    if (last && line <= last[1] + 1) last[1] = Math.max(last[1], line);
    else ranges.push([line, line]);
  };
  for (const raw of patch.split('\n')) {
    const header = raw.match(/^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/);
    if (header) {
      // A hunk with an empty old side (count 0) inserts after line `start`.
      oldLine = header[2] === '0' ? Number(header[1]) + 1 : Number(header[1]);
      afterDeletion = false;
      continue;
    }
    if (oldLine === null || raw.startsWith('\\')) continue;
    if (raw.startsWith('-')) {
      mark(oldLine);
      oldLine += 1;
      afterDeletion = true;
    } else if (raw.startsWith('+')) {
      if (!afterDeletion) mark(oldLine);
    } else {
      oldLine += 1;
      afterDeletion = false;
    }
  }
  return ranges;
}

/**
 * Collect the new-side line numbers a unified diff changes: each added line,
 * and for a deletion the new line it was removed before. Context is ignored.
 */
export function parseNewSideRanges(patch: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let newLine: number | null = null;
  let afterAddition = false;
  const mark = (line: number) => {
    const last = ranges[ranges.length - 1];
    if (last && line <= last[1] + 1) last[1] = Math.max(last[1], line);
    else ranges.push([line, line]);
  };
  for (const raw of patch.split('\n')) {
    const header = raw.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
    if (header) {
      newLine = header[2] === '0' ? Number(header[1]) + 1 : Number(header[1]);
      afterAddition = false;
      continue;
    }
    if (newLine === null || raw.startsWith('\\')) continue;
    if (raw.startsWith('+')) {
      mark(newLine);
      newLine += 1;
      afterAddition = true;
    } else if (raw.startsWith('-')) {
      if (!afterAddition) mark(newLine);
    } else {
      newLine += 1;
      afterAddition = false;
    }
  }
  return ranges;
}

/**
 * Files changed between `fromSha` and `headSha`, keyed by both their current
 * and previous filename. Returns null when the comparison is unusable (API
 * error, history rewritten, or GitHub's 300-file cap), so callers treat it as
 * "no evidence" rather than "unchanged".
 */
export async function fetchChangedRangesSince(
  owner: string,
  repo: string,
  fromSha: string,
  headSha: string,
  token: string
): Promise<Map<string, ChangedFileRanges> | null> {
  try {
    const compare = await githubFetch<{
      status?: string;
      files?: Array<{ filename: string; previous_filename?: string; status: string; patch?: string }>;
    }>(`https://api.github.com/repos/${owner}/${repo}/compare/${fromSha}...${headSha}`, token);
    if (compare.status !== 'ahead' && compare.status !== 'identical') {
      console.warn('Comment commit is not an ancestor of head (rebase or force-push); not auto-resolving', {
        owner,
        repo,
        fromSha,
        headSha,
        status: compare.status,
      });
      return null;
    }
    const files = compare.files ?? [];
    if (files.length >= 300) return null;
    const changed = new Map<string, ChangedFileRanges>();
    for (const file of files) {
      const entry: ChangedFileRanges = {
        status: file.status,
        filename: file.filename,
        oldRanges: typeof file.patch === 'string' ? parseOldSideRanges(file.patch) : null,
      };
      changed.set(file.filename, entry);
      if (file.previous_filename) changed.set(file.previous_filename, entry);
    }
    return changed;
  } catch (error) {
    console.warn('Failed to compare commits for thread resolution', { owner, repo, fromSha, headSha, error });
    return null;
  }
}

/**
 * Dismiss DonMerge's earlier CHANGES_REQUESTED reviews once a later review is
 * clean. A COMMENT review does not replace an earlier CHANGES_REQUESTED on
 * GitHub, so without this the PR keeps showing "changes requested" by
 * DonMerge. Best-effort: branch protection can restrict who may dismiss.
 */
export async function dismissStaleChangeRequests(
  owner: string,
  repo: string,
  prNumber: number,
  headSha: string,
  token: string
): Promise<number> {
  let dismissed = 0;
  try {
    // A newer push may have started a run that requests changes on a newer
    // head; this run's clean verdict only speaks for `headSha`.
    const pr = await githubFetch<{ head?: { sha?: string } }>(
      `https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}`,
      token
    );
    if (pr.head?.sha !== headSha) {
      console.log('Skipping review dismissal: PR head moved', { owner, repo, prNumber, headSha });
      return 0;
    }
    const reviews: Array<{ id: number; state: string; commit_id?: string; user: { login?: string; type?: string } | null }> = [];
    for (let page = 1; ; page += 1) {
      const batch = await githubFetch<typeof reviews>(
        `https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}/reviews?per_page=100&page=${page}`,
        token
      );
      reviews.push(...batch);
      if (batch.length < 100) break;
    }
    for (const review of reviews) {
      if (review.state !== 'CHANGES_REQUESTED' || !isDonmergeBotAuthor(review.user)) continue;
      try {
        await githubFetch(
          `https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}/reviews/${review.id}/dismissals`,
          token,
          'PUT',
          {
            message: `Superseded by DonMerge's clean review of ${headSha.slice(0, 7)}.`,
            event: 'DISMISS',
          }
        );
        dismissed += 1;
      } catch (error) {
        console.warn('Failed to dismiss stale DonMerge review', {
          owner,
          repo,
          prNumber,
          reviewId: review.id,
          error: error instanceof Error ? error.message : error,
        });
      }
    }
  } catch (error) {
    console.warn('Failed to list reviews for dismissal', { owner, repo, prNumber, error });
  }
  return dismissed;
}

/**
 * Fetch a single file from the repository (returns null if not found)
 */
export async function fetchRepoFile(
  owner: string,
  repo: string,
  path: string,
  token: string,
  ref?: string
): Promise<string | null> {
  try {
    const refQuery = ref ? `?ref=${encodeURIComponent(ref)}` : '';
    const response = await githubFetch<{ content: string; encoding: string }>(
      `https://api.github.com/repos/${owner}/${repo}/contents/${path}${refQuery}`,
      token
    );
    
    if (response.encoding === 'base64') {
      const binary = atob(response.content);
      return new TextDecoder().decode(
        Uint8Array.from(binary, c => c.charCodeAt(0))
      );
    }
    return response.content;
  } catch (error) {
    // File doesn't exist or other error - return null
    return null;
  }
}

/** Reads policy files without treating authorization or network errors as absence. */
export async function fetchPolicyFile(
  owner: string,
  repo: string,
  path: string,
  token: string,
  ref?: string
): Promise<string | null> {
  try {
    const refQuery = ref ? `?ref=${encodeURIComponent(ref)}` : '';
    const response = await githubFetch<{ content: string; encoding: string }>(
      `https://api.github.com/repos/${owner}/${repo}/contents/${path}${refQuery}`,
      token
    );
    if (response.encoding !== 'base64' || typeof response.content !== 'string') {
      throw new Error(`Invalid policy file response for ${path}`);
    }
    return new TextDecoder().decode(Uint8Array.from(atob(response.content), c => c.charCodeAt(0)));
  } catch (error) {
    if (error instanceof GitHubApiError && error.status === 404) return null;
    throw error;
  }
}

/**
 * Files to fetch for repo context. `priority` breaks ties within a key:
 * when several paths map to the same key (e.g. ESLint variants), the
 * lowest-priority-number existing file wins — deterministically, instead of
 * whichever parallel fetch happened to resolve last (plan 005-U1).
 */
const REPO_CONTEXT_FILES: Array<{ path: string; key: keyof RepoContext; priority: number }> = [
  // Standards/Instructions
  { path: 'AGENTS.md', key: 'agents', priority: 1 },
  { path: '.cursorrules', key: 'cursorrules', priority: 1 },
  { path: 'CLAUDE.md', key: 'claude', priority: 1 },
  { path: 'CONTRIBUTING.md', key: 'contributing', priority: 1 },
  { path: 'DEVELOPMENT.md', key: 'development', priority: 1 },

  // Config files (priority = preference order within the key)
  { path: 'package.json', key: 'packageJson', priority: 1 },
  { path: 'tsconfig.json', key: 'tsconfig', priority: 1 },
  { path: 'eslint.config.js', key: 'eslint', priority: 1 },
  { path: '.eslintrc.js', key: 'eslint', priority: 2 },
  { path: '.eslintrc.json', key: 'eslint', priority: 3 },
  { path: '.eslintrc', key: 'eslint', priority: 4 },
  { path: '.prettierrc', key: 'prettier', priority: 1 },
  { path: '.prettierrc.json', key: 'prettier', priority: 2 },
  { path: 'biome.json', key: 'biome', priority: 1 },

  // Documentation
  { path: 'README.md', key: 'readme', priority: 1 },
];

/**
 * Fetch repository context files (standards, configs, docs) for better reviews.
 * Reads at an explicit ref (the reviewed head) so the context matches the code
 * being reviewed instead of whatever the default branch points at.
 */
export async function fetchRepoContext(
  owner: string,
  repo: string,
  ref: string,
  token: string,
  policyRef: string = ref
): Promise<RepoContext> {
  const context: RepoContext = {};

  // Fetch all candidates in parallel, then select per key by declared priority.
  const results = await Promise.all(
    REPO_CONTEXT_FILES.map(async ({ path, key }) => ({
      path,
      content: ['agents', 'claude', 'cursorrules', 'contributing', 'development'].includes(key)
        ? await fetchPolicyFile(owner, repo, path, token, policyRef)
        : await fetchRepoFile(owner, repo, path, token, ref),
    }))
  );

  const contentByPath = new Map(results.map(({ path, content }) => [path, content]));
  const selectedPriority = new Map<keyof RepoContext, number>();
  for (const { path, key, priority } of REPO_CONTEXT_FILES) {
    const content = contentByPath.get(path);
    if (content === null || content === undefined) continue;
    const existingPriority = selectedPriority.get(key);
    if (existingPriority === undefined || priority < existingPriority) {
      selectedPriority.set(key, priority);
      context[key] = content;
    }
  }

  // Log what we found
  const found = Object.keys(context).filter(k => context[k as keyof RepoContext]);
  console.log('Fetched repo context files', { owner, repo, ref, files: found });

  return context;
}

/**
 * Reply posted when DonMerge withdraws one of its own threads because
 * re-verification on the current code refuted it. The model's explanation is
 * shortened and de-mentioned so it can never ping anyone.
 */
export function withdrawnReplyBody(headSha: string, explanation: string): string {
  const reason = explanation
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/@(?=[A-Za-z0-9-])/g, '@​')
    .slice(0, 600);
  return (
    `${WITHDRAWN_REPLY_MARKER} Re-checked against the full file at \`${headSha.slice(0, 7)}\`: ${reason || 'the claim does not hold on the current code.'}\n\n` +
    'DonMerge withdrew this finding and resolved the thread. If it still applies, reopen the thread and DonMerge will keep it in mind. 🤠'
  );
}
