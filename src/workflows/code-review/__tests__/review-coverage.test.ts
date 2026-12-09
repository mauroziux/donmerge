/**
 * Tests for review-coverage.ts (plan 002-U2).
 *
 * The planner decides which discovered files reach the LLM prompt and
 * produces a manifest that makes every omission visible. The invariants:
 *   - focus scope is explicit and never silently widened
 *   - .donmerge policy excludes are recorded as policy, not as reviewed
 *   - budgets drop whole files with a reason, never mid-hunk
 *   - files without a patch never count as reviewed
 *   - scopeComplete is true ONLY for a full-PR review with nothing pending
 */

import { describe, it, expect } from 'vitest';

import {
  DEFAULT_DIFF_CHAR_BUDGET,
  planReviewFiles,
  buildCoverageManifest,
  coverageReportText,
  fileReviewPriority,
  markFilesUnreviewed,
  partialScopeSummaryNote,
  prioritizeFiles,
  type DiscoveredFile,
} from '../review-coverage';

function file(name: string, patchChars = 100): DiscoveredFile {
  return { filename: name, patch: '@@ -1,1 +1,1 @@\n' + 'x'.repeat(patchChars) };
}

const NO_EXCLUDE = () => false;
const BIG_BUDGET = { maxFiles: 50, diffCharBudget: DEFAULT_DIFF_CHAR_BUDGET };

describe('planReviewFiles', () => {
  it('selects all eligible files and marks them reviewed', () => {
    const plan = planReviewFiles({
      discovered: [file('a.ts'), file('src/b.ts')],
      isExcluded: NO_EXCLUDE,
      ...BIG_BUDGET,
    });

    expect(plan.selected.map((f) => f.filename)).toEqual(['a.ts', 'src/b.ts']);
    expect(plan.entries.every((e) => e.status === 'reviewed')).toBe(true);
    expect(plan.focused).toBe(false);
    expect(plan.diffTruncated).toBe(false);
  });

  it('applies focus before the file budget: a focused file beyond maxFiles is still selected', () => {
    const discovered = Array.from({ length: 60 }, (_, i) => file(`f${i}.ts`));
    discovered[55] = file('critical/late-file.ts');

    const plan = planReviewFiles({
      discovered,
      focusFiles: ['critical/late-file.ts'],
      isExcluded: NO_EXCLUDE,
      maxFiles: 10,
      diffCharBudget: DEFAULT_DIFF_CHAR_BUDGET,
    });

    expect(plan.selected.map((f) => f.filename)).toEqual(['critical/late-file.ts']);
    expect(plan.focused).toBe(true);
    expect(plan.entries.find((e) => e.path === 'critical/late-file.ts')?.status).toBe('reviewed');
    // Everything else is focused-out — including files that would normally
    // have competed for the maxFiles budget.
    expect(plan.entries.filter((e) => e.status === 'focused-out')).toHaveLength(59);
  });

  it('focus that matches nothing selects nothing and flags focusNoMatch (no silent full review)', () => {
    const plan = planReviewFiles({
      discovered: [file('a.ts'), file('b.ts')],
      focusFiles: ['does/not/exist.rs'],
      isExcluded: NO_EXCLUDE,
      ...BIG_BUDGET,
    });

    expect(plan.selected).toEqual([]);
    expect(plan.focusNoMatch).toBe(true);
    expect(plan.entries.every((e) => e.status === 'focused-out')).toBe(true);
  });

  it('records policy excludes as excluded-policy, not reviewed', () => {
    const plan = planReviewFiles({
      discovered: [file('src/keep.ts'), file('docs/generated.md'), file('src/also-keep.ts')],
      isExcluded: (p) => p.startsWith('docs/'),
      ...BIG_BUDGET,
    });

    expect(plan.selected.map((f) => f.filename)).toEqual(['src/keep.ts', 'src/also-keep.ts']);
    expect(plan.entries.find((e) => e.path === 'docs/generated.md')?.status).toBe('excluded-policy');
  });

  it('maxFiles budget drops whole files with a pending-budget reason', () => {
    const discovered = Array.from({ length: 12 }, (_, i) => file(`f${i}.ts`));

    const plan = planReviewFiles({
      discovered,
      isExcluded: NO_EXCLUDE,
      maxFiles: 5,
      diffCharBudget: DEFAULT_DIFF_CHAR_BUDGET,
    });

    expect(plan.selected).toHaveLength(5);
    expect(plan.entries.filter((e) => e.status === 'pending-budget')).toHaveLength(7);
    expect(plan.entries.find((e) => e.path === 'f5.ts')?.reason).toContain('max file budget');
  });

  it('diff character budget drops whole files and flags diffTruncated', () => {
    // Two files that each fit, but not together.
    const a = file('a-big.ts', 400);
    const b = file('b-big.ts', 400);

    const plan = planReviewFiles({
      discovered: [a, b],
      isExcluded: NO_EXCLUDE,
      maxFiles: 50,
      diffCharBudget: 500,
    });

    expect(plan.selected.map((f) => f.filename)).toEqual(['a-big.ts']);
    expect(plan.diffTruncated).toBe(true);
    expect(plan.entries.find((e) => e.path === 'b-big.ts')?.reason).toContain('diff character budget');
  });

  it('never selects mid-hunk: a file that does not fit whole stays out entirely', () => {
    const plan = planReviewFiles({
      discovered: [file('huge.ts', 10_000)],
      isExcluded: NO_EXCLUDE,
      maxFiles: 50,
      diffCharBudget: 500,
    });

    expect(plan.selected).toEqual([]);
    expect(plan.entries[0].status).toBe('pending-budget');
    expect(plan.diffTruncated).toBe(true);
  });

  it('files without a patch never consume budget and are recorded as no-patch', () => {
    const plan = planReviewFiles({
      discovered: [
        { filename: 'binary.png' }, // no patch
        file('text.ts'),
      ],
      isExcluded: NO_EXCLUDE,
      maxFiles: 1,
      diffCharBudget: DEFAULT_DIFF_CHAR_BUDGET,
    });

    // binary.png did not burn the single-file budget: text.ts still got it.
    expect(plan.selected.map((f) => f.filename)).toEqual(['text.ts']);
    expect(plan.entries.find((e) => e.path === 'binary.png')?.status).toBe('no-patch');
  });
});

describe('buildCoverageManifest', () => {
  const baseCtx = { headSha: 'abc123', changedFilesCount: 3, apiFileCapReached: false };

  it('scopeComplete=true only for a full review with nothing pending', () => {
    const plan = planReviewFiles({
      discovered: [file('a.ts'), file('b.ts'), file('c.ts')],
      isExcluded: NO_EXCLUDE,
      ...BIG_BUDGET,
    });
    const manifest = buildCoverageManifest(plan, baseCtx);

    expect(manifest.scopeComplete).toBe(true);
    expect(manifest.reviewedCount).toBe(3);
    expect(manifest.pendingCount).toBe(0);
  });

  it('scopeComplete=false when files were left out by budget', () => {
    const plan = planReviewFiles({
      discovered: Array.from({ length: 10 }, (_, i) => file(`f${i}.ts`)),
      isExcluded: NO_EXCLUDE,
      maxFiles: 5,
      diffCharBudget: DEFAULT_DIFF_CHAR_BUDGET,
    });
    const manifest = buildCoverageManifest(plan, { ...baseCtx, changedFilesCount: 10 });

    expect(manifest.scopeComplete).toBe(false);
    expect(manifest.pendingCount).toBe(5);
  });

  it('scopeComplete=false for focused reviews even when the focus is fully covered', () => {
    const plan = planReviewFiles({
      discovered: [file('a.ts'), file('b.ts')],
      focusFiles: ['a.ts'],
      isExcluded: NO_EXCLUDE,
      ...BIG_BUDGET,
    });
    const manifest = buildCoverageManifest(plan, baseCtx);

    expect(manifest.focused).toBe(true);
    expect(manifest.reviewedCount).toBe(1);
    expect(manifest.scopeComplete).toBe(false);
  });

  it('scopeComplete=false when discovery missed declared files or hit the API cap', () => {
    const shortDiscovery = planReviewFiles({
      discovered: [file('a.ts')],
      isExcluded: NO_EXCLUDE,
      ...BIG_BUDGET,
    });
    expect(
      buildCoverageManifest(shortDiscovery, { ...baseCtx, changedFilesCount: 3 }).scopeComplete
    ).toBe(false);

    const capped = planReviewFiles({
      discovered: [file('a.ts')],
      isExcluded: NO_EXCLUDE,
      ...BIG_BUDGET,
    });
    expect(
      buildCoverageManifest(capped, { ...baseCtx, changedFilesCount: 1, apiFileCapReached: true })
        .scopeComplete
    ).toBe(false);
  });

  it('policy excludes break scopeComplete (strict whole-PR coverage) and are reported distinctly', () => {
    const plan = planReviewFiles({
      discovered: [file('a.ts'), file('dist/bundle.js')],
      isExcluded: (p) => p.startsWith('dist/'),
      ...BIG_BUDGET,
    });
    const manifest = buildCoverageManifest(plan, { ...baseCtx, changedFilesCount: 2 });

    // A configured exclude is explicit, but it still means the file was NOT
    // reviewed: the verdict must be neutral, with the exclusion visible.
    expect(manifest.scopeComplete).toBe(false);
    expect(manifest.excludedPolicyCount).toBe(1);
    const text = coverageReportText(manifest);
    expect(text).toContain('excluded by repo policy');
    expect(text).toContain('does not certify them');
  });
});

describe('coverageReportText', () => {
  it('reports full coverage compactly', () => {
    const plan = planReviewFiles({
      discovered: [file('a.ts')],
      isExcluded: NO_EXCLUDE,
      ...BIG_BUDGET,
    });
    const text = coverageReportText(buildCoverageManifest(plan, {
      headSha: 'a',
      changedFilesCount: 1,
      apiFileCapReached: false,
    }));

    expect(text).toContain('Coverage: full');
  });

  it('lists pending files and warns the verdict is scope-limited', () => {
    const plan = planReviewFiles({
      discovered: Array.from({ length: 4 }, (_, i) => file(`f${i}.ts`)),
      isExcluded: NO_EXCLUDE,
      maxFiles: 2,
      diffCharBudget: DEFAULT_DIFF_CHAR_BUDGET,
    });
    const text = coverageReportText(buildCoverageManifest(plan, {
      headSha: 'a',
      changedFilesCount: 4,
      apiFileCapReached: false,
    }));

    expect(text).toContain('Coverage: partial');
    expect(text).toContain('`f2.ts`');
    expect(text).toContain('does not certify the rest of the PR');
  });

  it('focus without matches says nothing was reviewed', () => {
    const plan = planReviewFiles({
      discovered: [file('a.ts')],
      focusFiles: ['nope.rs'],
      isExcluded: NO_EXCLUDE,
      ...BIG_BUDGET,
    });
    const text = coverageReportText(buildCoverageManifest(plan, {
      headSha: 'a',
      changedFilesCount: 1,
      apiFileCapReached: false,
    }));

    expect(text).toContain('matched none of the changed files');
    expect(text).toContain('nothing was reviewed');
  });
});

describe('incremental reviews (cost control)', () => {
  const incrementalCtx = {
    headSha: 'head-sha',
    changedFilesCount: 9, // whole-PR declared count — not applicable incrementally
    apiFileCapReached: false,
    incrementalSince: 'abcdef1234567890abcdef',
  };

  it('scopeComplete ignores the whole-PR declared count on incremental runs', () => {
    const plan = planReviewFiles({
      discovered: [file('new.ts')],
      isExcluded: NO_EXCLUDE,
      ...BIG_BUDGET,
    });
    const manifest = buildCoverageManifest(plan, incrementalCtx);
    expect(manifest.scopeComplete).toBe(true);
    expect(manifest.incrementalSince).toBe('abcdef1234567890abcdef');
  });

  it('full-scope manifests keep requiring the declared-count match', () => {
    const plan = planReviewFiles({
      discovered: [file('a.ts')],
      isExcluded: NO_EXCLUDE,
      ...BIG_BUDGET,
    });
    const manifest = buildCoverageManifest(plan, {
      headSha: 'head-sha',
      changedFilesCount: 9,
      apiFileCapReached: false,
    });
    expect(manifest.scopeComplete).toBe(false);
    expect(manifest.incrementalSince).toBeUndefined();
  });

  it('budget-excluded files still break scopeComplete on incremental runs', () => {
    const plan = planReviewFiles({
      discovered: [file('new.ts'), file('new2.ts', 60_000)],
      isExcluded: NO_EXCLUDE,
      maxFiles: 50,
      diffCharBudget: 5_000,
    });
    const manifest = buildCoverageManifest(plan, incrementalCtx);
    expect(manifest.scopeComplete).toBe(false);
  });

  it('report text explains the incremental basis on a clean run', () => {
    const plan = planReviewFiles({
      discovered: [file('new.ts')],
      isExcluded: NO_EXCLUDE,
      ...BIG_BUDGET,
    });
    const text = coverageReportText(buildCoverageManifest(plan, incrementalCtx));
    expect(text).toContain('Incremental review');
    expect(text).toContain('abcdef123456');
    expect(text).toContain("inherit that review's verdict");
    expect(text).toContain('Coverage: full');
  });

  it('report text keeps the partial warning below the incremental note', () => {
    const plan = planReviewFiles({
      discovered: [file('new.ts'), file('new2.ts')],
      isExcluded: NO_EXCLUDE,
      maxFiles: 1,
      diffCharBudget: DEFAULT_DIFF_CHAR_BUDGET,
    });
    const text = coverageReportText(buildCoverageManifest(plan, incrementalCtx));
    expect(text.indexOf('Incremental review')).toBeLessThan(text.indexOf('Coverage: partial'));
    expect(text).toContain('does not certify');
  });
});

// ── Priority ordering, chunking, honest summaries ──────────────────────────

describe('fileReviewPriority', () => {
  it.each([
    ['app/Http/Controllers/Aima/AimaWebChatController.php', 0],
    ['app/Http/Middleware/VerifyAimaEventSignature.php', 0],
    ['database/migrations/2026_12_09_create_chats.php', 0],
    ['routes/api.php', 0],
    ['config/services.php', 0],
    ['public/chat.js', 0],
    ['.github/workflows/deploy.yml', 0],
    ['app/Domain/Aima/Services/AimaWebChat.php', 1],
    ['src/workflows/code-review/review-coverage.ts', 1],
    ['resources/js/inertia/pages/aima/Chats.vue', 2],
    ['resources/js/components/AuthorAvatar.vue', 2],
    ['tests/Feature/Teo/TeoChangeSettingProposalTest.php', 3],
    ['src/__tests__/foo.test.ts', 3],
    ['tests/Fixtures/teo-link-targets.json', 3],
    ['lang/en/aima-chat.php', 4],
    ['docs/adr/011.md', 4],
    ['resources/css/site.css', 4],
    ['public/js/app.min.js', 4],
  ])('%s → tier %i', (path, tier) => {
    expect(fileReviewPriority(path)).toBe(tier);
  });

  it('sorts stably by tier', () => {
    const files = ['tests/A.test.ts', 'resources/js/B.vue', 'app/C.php', 'app/Http/Controllers/D.php', 'app/E.php']
      .map((filename) => ({ filename }));
    expect(prioritizeFiles(files).map((f) => f.filename)).toEqual([
      'app/Http/Controllers/D.php', 'app/C.php', 'app/E.php', 'resources/js/B.vue', 'tests/A.test.ts',
    ]);
  });
});

describe('planReviewFiles — priority and chunks', () => {
  it('spends the budget on the riskiest files first', () => {
    // Vue page first in GitHub order, controller last: the controller must win.
    const plan = planReviewFiles({
      discovered: [file('resources/js/Big.vue', 300), file('tests/BigTest.php', 300), file('app/Http/Controllers/X.php', 300)],
      isExcluded: NO_EXCLUDE,
      maxFiles: 50,
      diffCharBudget: 400,
    });
    expect(plan.selected.map((f) => f.filename)).toEqual(['app/Http/Controllers/X.php']);
    expect(plan.entries.find((e) => e.path === 'resources/js/Big.vue')?.status).toBe('pending-budget');
  });

  it('can keep GitHub order when prioritization is off', () => {
    const plan = planReviewFiles({
      discovered: [file('resources/js/Big.vue', 300), file('app/Http/Controllers/X.php', 300)],
      isExcluded: NO_EXCLUDE,
      maxFiles: 50,
      diffCharBudget: 400,
      prioritize: false,
    });
    expect(plan.selected.map((f) => f.filename)).toEqual(['resources/js/Big.vue']);
  });

  it('packs files into up to maxChunks prompt-sized chunks', () => {
    const discovered = Array.from({ length: 7 }, (_, i) => file(`app/F${i}.php`, 300));
    const plan = planReviewFiles({ discovered, isExcluded: NO_EXCLUDE, maxFiles: 50, diffCharBudget: 700, maxChunks: 3 });
    expect(plan.chunks.map((c) => c.length)).toEqual([2, 2, 2]);
    expect(plan.selected).toHaveLength(6);
    expect(plan.chunks.every((chunk) => chunk.reduce((n, f) => n + f.filename.length + f.patch!.length + 8, 0) <= 700)).toBe(true);
    const pending = plan.entries.filter((e) => e.status === 'pending-budget');
    expect(pending).toHaveLength(1);
    expect(pending[0].reason).toContain('× 3 chunks');
    expect(plan.diffTruncated).toBe(true);
  });

  it('fills an earlier chunk with a small file that still fits (first fit)', () => {
    const plan = planReviewFiles({
      discovered: [file('app/A.php', 500), file('app/B.php', 500), file('app/C.php', 50)],
      isExcluded: NO_EXCLUDE,
      maxFiles: 50,
      diffCharBudget: 650,
      maxChunks: 2,
    });
    expect(plan.chunks.map((c) => c.map((f) => f.filename))).toEqual([['app/A.php', 'app/C.php'], ['app/B.php']]);
  });

  it('applies maxFiles per chunk', () => {
    const discovered = Array.from({ length: 5 }, (_, i) => file(`app/F${i}.php`));
    const plan = planReviewFiles({ discovered, isExcluded: NO_EXCLUDE, maxFiles: 2, diffCharBudget: DEFAULT_DIFF_CHAR_BUDGET, maxChunks: 2 });
    expect(plan.chunks.map((c) => c.length)).toEqual([2, 2]);
    expect(plan.entries.find((e) => e.status === 'pending-budget')?.reason).toContain('max file budget');
    expect(plan.diffTruncated).toBe(false);
  });

  it('keeps a single chunk by default', () => {
    const plan = planReviewFiles({ discovered: [file('a.ts'), file('b.ts')], isExcluded: NO_EXCLUDE, ...BIG_BUDGET });
    expect(plan.chunks).toHaveLength(1);
  });
});

describe('markFilesUnreviewed / partialScopeSummaryNote', () => {
  const ctx = { headSha: 'h', changedFilesCount: 3, apiFileCapReached: false };

  it('moves files of a skipped chunk to pending and breaks full coverage', () => {
    const plan = planReviewFiles({ discovered: [file('a.ts'), file('b.ts'), file('c.ts')], isExcluded: NO_EXCLUDE, ...BIG_BUDGET });
    const full = buildCoverageManifest(plan, ctx);
    expect(full.scopeComplete).toBe(true);
    expect(partialScopeSummaryNote(full)).toBeUndefined();

    const partial = markFilesUnreviewed(full, ['b.ts', 'c.ts'], 'review time budget reached');
    expect(partial.scopeComplete).toBe(false);
    expect(partial.reviewedCount).toBe(1);
    expect(partial.pendingCount).toBe(2);
    expect(partial.pending[0]).toEqual({ path: 'b.ts', status: 'pending-budget', reason: 'review time budget reached' });
    expect(partialScopeSummaryNote(partial)).toContain('1 of 3 changed file(s) reached the model');
    expect(coverageReportText(partial)).toContain('review time budget reached');
  });

  it('does not warn when only repo-policy excludes are missing', () => {
    const plan = planReviewFiles({ discovered: [file('a.ts'), file('lang/en.php')], isExcluded: (p) => p.startsWith('lang/'), ...BIG_BUDGET });
    const manifest = buildCoverageManifest(plan, { ...ctx, changedFilesCount: 2 });
    expect(manifest.scopeComplete).toBe(false);
    expect(partialScopeSummaryNote(manifest)).toBeUndefined();
  });
});
