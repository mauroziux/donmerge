/**
 * Tests for review-chunks.ts: large PRs reviewed in several prompt-sized parts.
 *
 * Invariants:
 *   - the first part always runs and its failure fails the review
 *   - a later part that cannot fit the time budget, or fails, is reported as
 *     skipped (its files stay unreviewed), never silently treated as clean
 *   - merged findings add up and approval needs every part
 */

import { describe, it, expect, vi } from 'vitest';

import type { ReviewComment, ReviewResult } from '../types';
import {
  DEFAULT_MAX_REVIEW_CHUNKS,
  MAX_REVIEW_CHUNKS_LIMIT,
  mergeChunkResults,
  parseMaxReviewChunks,
  reviewScopeNote,
  runChunkedReview,
} from '../review-chunks';

function comment(path: string, line: number, severity: ReviewComment['severity'] = 'suggestion'): ReviewComment {
  return { path, line, side: 'RIGHT', severity, body: `finding in ${path}:${line}`, issueKey: `k-${path}-${line}` };
}

function result(overrides: Partial<ReviewResult> = {}): ReviewResult {
  return {
    approved: true,
    summary: 'Clean part.',
    lineComments: [],
    criticalIssues: [],
    suggestions: [],
    ...overrides,
  };
}

describe('parseMaxReviewChunks', () => {
  it('defaults, clamps and ignores junk', () => {
    expect(parseMaxReviewChunks(undefined)).toBe(DEFAULT_MAX_REVIEW_CHUNKS);
    expect(parseMaxReviewChunks('nope')).toBe(DEFAULT_MAX_REVIEW_CHUNKS);
    expect(parseMaxReviewChunks('0')).toBe(DEFAULT_MAX_REVIEW_CHUNKS);
    expect(parseMaxReviewChunks('2')).toBe(2);
    expect(parseMaxReviewChunks('99')).toBe(MAX_REVIEW_CHUNKS_LIMIT);
  });
});

describe('reviewScopeNote', () => {
  it('is absent for a single complete prompt', () => {
    expect(reviewScopeNote({ chunkIndex: 0, chunkCount: 1, otherReviewedFiles: [], unreviewedCount: 0 })).toBeUndefined();
  });

  it('names the part, the other parts and forbids vouching for unseen code', () => {
    const note = reviewScopeNote({ chunkIndex: 1, chunkCount: 3, otherReviewedFiles: ['app/A.php'], unreviewedCount: 4 })!;
    expect(note).toContain('part 2 of 3');
    expect(note).toContain('- app/A.php');
    expect(note).toContain('4 changed file(s)');
    expect(note).toMatch(/ONLY the code in the DIFF below/);
    expect(note).toMatch(/Never state or imply/);
  });

  it('still warns on a single partial prompt', () => {
    const note = reviewScopeNote({ chunkIndex: 0, chunkCount: 1, otherReviewedFiles: [], unreviewedCount: 2 })!;
    expect(note).not.toContain('part 1');
    expect(note).toContain('2 changed file(s) of this PR are NOT reviewed');
  });
});

describe('reviewScopeNote with tests outside the part', () => {
  const note = (unseenTestFiles: string[]) =>
    reviewScopeNote({ chunkIndex: 0, chunkCount: 1, otherReviewedFiles: [], unreviewedCount: 0, unseenTestFiles });

  it('names the test files the model does not see', () => {
    expect(note(['tests/Feature/Teo/TeoOperationsTest.php'])).toContain('- tests/Feature/Teo/TeoOperationsTest.php');
    expect(note([])).toBeUndefined();
  });

  it('caps a long list and says how many are left', () => {
    const text = note(Array.from({ length: 70 }, (_, i) => `tests/T${i}Test.php`))!;
    expect(text).toContain('- tests/T59Test.php');
    expect(text).not.toContain('- tests/T60Test.php');
    expect(text).toContain('and 10 more');
  });
});

describe('runChunkedReview', () => {
  it('runs every part in order and merges them', async () => {
    const runChunk = vi.fn(async (i: number) => result({ lineComments: [comment(`f${i}.ts`, 1)] }));
    const out = await runChunkedReview({ chunkCount: 3, runChunk, deadlineMs: Date.now() + 3_600_000 });
    expect(runChunk.mock.calls.map(([i]) => i)).toEqual([0, 1, 2]);
    expect(out.reviewedChunks).toEqual([0, 1, 2]);
    expect(out.skippedChunks).toEqual([]);
    expect(out.result.lineComments.map((c) => c.path)).toEqual(['f0.ts', 'f1.ts', 'f2.ts']);
  });

  it('propagates a failure of the first part', async () => {
    await expect(runChunkedReview({
      chunkCount: 2,
      runChunk: async () => { throw new Error('all models failed'); },
      deadlineMs: Date.now() + 3_600_000,
    })).rejects.toThrow('all models failed');
  });

  it('skips a failed later part instead of failing the review', async () => {
    const out = await runChunkedReview({
      chunkCount: 3,
      runChunk: async (i) => { if (i === 1) throw new Error('boom'); return result(); },
      deadlineMs: Date.now() + 3_600_000,
    });
    expect(out.reviewedChunks).toEqual([0, 2]);
    expect(out.skippedChunks).toEqual([{ index: 1, reason: 'model review of this part failed' }]);
  });

  it('stops starting parts when the time budget cannot fit the next one', async () => {
    let clock = 0;
    const out = await runChunkedReview({
      chunkCount: 3,
      // each part takes 10 minutes
      runChunk: async () => { clock += 10 * 60_000; return result(); },
      deadlineMs: 15 * 60_000,
      now: () => clock,
      minRemainingMs: 60_000,
    });
    expect(out.reviewedChunks).toEqual([0]);
    expect(out.skippedChunks.map((s) => s.index)).toEqual([1, 2]);
    expect(out.skippedChunks[0].reason).toBe('review time budget reached');
  });
});

describe('mergeChunkResults', () => {
  it('returns a single result untouched', () => {
    const only = result({ summary: 'x' });
    expect(mergeChunkResults([only])).toBe(only);
  });

  it('needs every part to approve and adds findings up without duplicates', () => {
    const shared = comment('a.ts', 3, 'critical');
    const merged = mergeChunkResults([
      result({ lineComments: [shared], criticalIssues: ['Race in a.ts'], resolvedComments: [1] }),
      result({
        approved: false,
        summary: 'Second part.',
        lineComments: [shared, comment('b.ts', 9)],
        criticalIssues: ['race in  a.ts'],
        suggestions: ['Rename b'],
        resolvedComments: [1, 2],
        qualityFilterPending: true,
      }),
    ]);
    expect(merged.approved).toBe(false);
    expect(merged.lineComments.map((c) => c.path)).toEqual(['a.ts', 'b.ts']);
    expect(merged.criticalIssues).toEqual(['Race in a.ts']);
    expect(merged.suggestions).toEqual(['Rename b']);
    expect(merged.resolvedComments).toEqual([1, 2]);
    expect(merged.qualityFilterPending).toBe(true);
    expect(merged.summary).toBe('Clean part. Second part.');
  });

  it('merges structured summaries', () => {
    const s = (overview: string, change: string) => ({
      overview, keyChanges: [change], codeQuality: 'ok', testingNotes: 'tests', riskAssessment: 'low',
    });
    const merged = mergeChunkResults([result({ prSummary: s('A.', 'x') }), result({ prSummary: s('B.', 'y') })]);
    expect(merged.prSummary).toEqual({
      overview: 'A. B.', keyChanges: ['x', 'y'], codeQuality: 'ok', testingNotes: 'tests', riskAssessment: 'low',
    });
  });
});
