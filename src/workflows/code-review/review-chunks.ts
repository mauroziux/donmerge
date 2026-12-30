/**
 * Chunked review of large PRs.
 *
 * One prompt has a diff-character budget (DEFAULT_DIFF_CHAR_BUDGET). Large PRs
 * used to be cut at that budget, so most of their files never reached the
 * model while the review still read as clean. The coverage planner now packs
 * the riskiest files first into up to N prompt-sized chunks; this module runs
 * one model pass per chunk and merges the results into one review.
 *
 * Pure orchestration: the caller supplies the per-chunk model call, so this is
 * testable without a sandbox.
 */

import type { FilePatch, PRSummary, ReviewComment, ReviewResult } from './types';

/** Default number of prompts a large PR may be split into. */
export const DEFAULT_MAX_REVIEW_CHUNKS = 3;
/** Hard upper bound, whatever the environment says (cost and time). */
export const MAX_REVIEW_CHUNKS_LIMIT = 6;
/** A later chunk does not start with less than this left in the run budget. */
export const MIN_CHUNK_REMAINING_MS = 6 * 60_000;

/** At most this many unseen test files are named in the scope note. */
const MAX_UNSEEN_TEST_FILES = 60;

/** DONMERGE_MAX_REVIEW_CHUNKS → a sane chunk count (default 3, 1..6). */
export function parseMaxReviewChunks(raw: string | undefined): number {
  const parsed = Number.parseInt(raw ?? '', 10);
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_MAX_REVIEW_CHUNKS;
  return Math.min(parsed, MAX_REVIEW_CHUNKS_LIMIT);
}

/** Render a chunk's files the same way the single-prompt diff is rendered. */
export function chunkDiffText(files: FilePatch[]): string {
  return files.map((file) => `FILE: ${file.filename}\n${file.patch}\n`).join('\n');
}

/**
 * Scope note shown right above the diff. Tells the model exactly what it is
 * (and is not) looking at, so the summary never vouches for unseen files.
 */
export function reviewScopeNote(args: {
  chunkIndex: number;
  chunkCount: number;
  otherReviewedFiles: string[];
  unreviewedCount: number;
  /** Test files this PR changes that are not in this part's diff. */
  unseenTestFiles?: string[];
}): string | undefined {
  const { chunkIndex, chunkCount, otherReviewedFiles, unreviewedCount, unseenTestFiles = [] } = args;
  if (chunkCount <= 1 && unreviewedCount === 0 && unseenTestFiles.length === 0) return undefined;

  const lines = ['REVIEW SCOPE:'];
  if (chunkCount > 1) {
    lines.push(
      `This PR is large, so it is reviewed in ${chunkCount} parts. This is part ${chunkIndex + 1} of ${chunkCount}.`,
      'Other parts are reviewed separately; do not report findings for files that are not in the DIFF below.'
    );
    if (otherReviewedFiles.length > 0) {
      const shown = otherReviewedFiles.slice(0, 40).map((path) => `- ${path}`).join('\n');
      const more = otherReviewedFiles.length > 40 ? `\n- … and ${otherReviewedFiles.length - 40} more` : '';
      lines.push(`Files covered by the other parts:\n${shown}${more}`);
    }
  }
  if (unreviewedCount > 0) {
    lines.push(
      `${unreviewedCount} changed file(s) of this PR are NOT reviewed in this run (budget or repo policy).`
    );
  }
  if (unseenTestFiles.length > 0) {
    const shown = unseenTestFiles.slice(0, MAX_UNSEEN_TEST_FILES).map((path) => `- ${path}`).join('\n');
    const more = unseenTestFiles.length > MAX_UNSEEN_TEST_FILES
      ? `\n- … and ${unseenTestFiles.length - MAX_UNSEEN_TEST_FILES} more`
      : '';
    lines.push(`This PR also changes these test files, which are not in the DIFF below:\n${shown}${more}`);
  }
  lines.push(
    'Your summary, prSummary and verdict must describe ONLY the code in the DIFF below.',
    'Never state or imply that code you did not see is correct, secure or covered by tests.'
  );
  return lines.join('\n');
}

export interface ChunkRunOutcome {
  /** Merged review of every chunk that ran. */
  result: ReviewResult;
  /** Indices of the chunks the model actually reviewed. */
  reviewedChunks: number[];
  /** Chunks that did not run, with the reason (their files stay unreviewed). */
  skippedChunks: Array<{ index: number; reason: string }>;
}

/**
 * Run one model pass per chunk, sequentially (one sandbox), and merge.
 *
 *   - The first chunk always runs; its failure fails the review as before.
 *   - A later chunk is skipped when the run budget cannot fit it (estimated
 *     from the slowest chunk so far) or when its model call fails. Its files
 *     are then reported as not reviewed — never as clean.
 */
export async function runChunkedReview(args: {
  chunkCount: number;
  runChunk: (index: number) => Promise<ReviewResult>;
  deadlineMs: number;
  now?: () => number;
  minRemainingMs?: number;
}): Promise<ChunkRunOutcome> {
  const now = args.now ?? Date.now;
  const minRemaining = args.minRemainingMs ?? MIN_CHUNK_REMAINING_MS;
  const results: ReviewResult[] = [];
  const reviewedChunks: number[] = [];
  const skippedChunks: Array<{ index: number; reason: string }> = [];
  let slowestMs = 0;

  for (let index = 0; index < args.chunkCount; index++) {
    if (index > 0) {
      const remaining = args.deadlineMs - now();
      const needed = Math.max(minRemaining, Math.ceil(slowestMs * 1.25));
      if (remaining < needed) {
        for (let rest = index; rest < args.chunkCount; rest++) {
          skippedChunks.push({ index: rest, reason: 'review time budget reached' });
        }
        break;
      }
    }

    const startedAt = now();
    if (index === 0) {
      results.push(await args.runChunk(index));
    } else {
      try {
        results.push(await args.runChunk(index));
      } catch (error) {
        console.warn('[chunks] review chunk failed; its files stay unreviewed', {
          index,
          error: error instanceof Error ? error.message : String(error),
        });
        skippedChunks.push({ index, reason: 'model review of this part failed' });
        continue;
      }
    }
    slowestMs = Math.max(slowestMs, now() - startedAt);
    reviewedChunks.push(index);
  }

  return { result: mergeChunkResults(results), reviewedChunks, skippedChunks };
}

const normalize = (text: string) => text.replace(/\s+/g, ' ').trim().toLowerCase();

function dedupeText(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const key = normalize(item);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function commentKey(comment: ReviewComment): string {
  return `${comment.path}:${comment.side}:${comment.line}:${comment.issueKey ?? comment.ruleId ?? normalize(comment.body).slice(0, 80)}`;
}

function mergePrSummaries(summaries: PRSummary[]): PRSummary | undefined {
  if (summaries.length === 0) return undefined;
  if (summaries.length === 1) return summaries[0];
  const join = (pick: (s: PRSummary) => string) => dedupeText(summaries.map(pick)).join(' ');
  return {
    overview: join((s) => s.overview),
    keyChanges: dedupeText(summaries.flatMap((s) => s.keyChanges)),
    codeQuality: join((s) => s.codeQuality),
    testingNotes: join((s) => s.testingNotes),
    riskAssessment: join((s) => s.riskAssessment),
  };
}

/** Merge per-chunk reviews: findings add up, approval needs every chunk. */
export function mergeChunkResults(results: ReviewResult[]): ReviewResult {
  if (results.length === 0) throw new Error('mergeChunkResults needs at least one result');
  if (results.length === 1) return results[0];

  const seen = new Set<string>();
  const lineComments: ReviewComment[] = [];
  for (const comment of results.flatMap((r) => r.lineComments)) {
    const key = commentKey(comment);
    if (seen.has(key)) continue;
    seen.add(key);
    lineComments.push(comment);
  }

  const resolved = [...new Set(results.flatMap((r) => r.resolvedComments ?? []))];
  const fileSummaries = results.flatMap((r) => r.fileSummaries ?? []);
  const unresolvedThreads = results
    .map((r) => r.unresolvedReviewThreads)
    .filter((n): n is number => typeof n === 'number');

  return {
    approved: results.every((r) => r.approved),
    summary: dedupeText(results.map((r) => r.summary)).join(' '),
    prSummary: mergePrSummaries(results.map((r) => r.prSummary).filter((s): s is PRSummary => Boolean(s))),
    lineComments,
    criticalIssues: dedupeText(results.flatMap((r) => r.criticalIssues)),
    suggestions: dedupeText(results.flatMap((r) => r.suggestions)),
    ...(resolved.length > 0 ? { resolvedComments: resolved } : {}),
    ...(fileSummaries.length > 0 ? { fileSummaries } : {}),
    ...(results.some((r) => r.verificationPending) ? { verificationPending: true } : {}),
    ...(results.some((r) => r.qualityFilterPending) ? { qualityFilterPending: true } : {}),
    ...(results.some((r) => r.memoryProvenancePending) ? { memoryProvenancePending: true } : {}),
    ...(unresolvedThreads.length > 0 ? { unresolvedReviewThreads: Math.max(...unresolvedThreads) } : {}),
  };
}
