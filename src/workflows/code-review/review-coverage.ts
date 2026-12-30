/**
 * Review coverage planning and manifest (plan 002-U2).
 *
 * The reviewer must never present a partially-reviewed diff as a complete,
 * clean review. This module owns the deterministic planning that decides which
 * discovered PR files actually reach the LLM prompt, and produces a manifest
 * that records, per file, whether it was reviewed, excluded by policy, left
 * out of a focused review, or skipped because of a budget/patch limitation.
 *
 * Pure logic only — no fetch, no storage. The workflow wires it in
 * prepare-files and the publisher turns the manifest into an honest check-run
 * conclusion (success / neutral / failure).
 */

/** Why a discovered file did or did not reach the LLM prompt. */
export type FileCoverageStatus =
  /** Included in the prompt within budget. */
  | 'reviewed'
  /** Removed by .donmerge exclude/include policy (explicit repo config). */
  | 'excluded-policy'
  /** Not part of the requested focus scope (explicit user request). */
  | 'focused-out'
  /** Eligible but left out by the file-count or diff-character budget. */
  | 'pending-budget'
  /** GitHub returned no patch text; content cannot be reviewed. */
  | 'no-patch';

export interface FileCoverageEntry {
  path: string;
  status: FileCoverageStatus;
  /** Machine-readable detail for pending/limitation statuses. */
  reason?: string;
  /** Length of the patch text (0 when no patch). */
  patchChars: number;
}

export interface DiscoveredFile {
  filename: string;
  patch?: string;
}

export interface PlanReviewFilesInput {
  /** Every file discovered from the PR files API (all pages). */
  discovered: DiscoveredFile[];
  /** Explicit focus paths requested by the user (comment/API). */
  focusFiles?: string[];
  /** .donmerge exclude/include predicate (true = excluded by policy). */
  isExcluded: (path: string) => boolean;
  /** Max files allowed in the prompt (MAX_REVIEW_FILES / push-API override). */
  maxFiles: number;
  /** Max total diff characters allowed in ONE prompt (per review chunk). */
  diffCharBudget: number;
  /**
   * How many prompts (chunks) a large PR may be split into. Each chunk gets
   * its own `maxFiles` and `diffCharBudget`, so the reviewable diff grows to
   * `maxChunks × diffCharBudget` without overloading any single prompt.
   * Defaults to 1 (single prompt, the historical behaviour).
   */
  maxChunks?: number;
  /**
   * Order eligible files by review risk (entrypoints, auth, migrations and
   * backend code before frontend, tests and docs) before budgets apply, so a
   * budget that runs out drops the least risky files. Defaults to true.
   */
  prioritize?: boolean;
}

export interface CoveragePlan {
  /** Files that should be rendered into the prompt, in order. */
  selected: DiscoveredFile[];
  /**
   * `selected` split into prompt-sized chunks (each within the per-prompt
   * file and character budgets). Always at least one chunk when anything is
   * selected; `selected` is these chunks flattened in order.
   */
  chunks: DiscoveredFile[][];
  /** Per-file coverage decision for every discovered file. */
  entries: FileCoverageEntry[];
  /** Focus paths were requested but matched none of the discovered files. */
  focusNoMatch: boolean;
  /** True when focus filtering applied (scope narrower than the PR). */
  focused: boolean;
  /** True when at least one eligible file was dropped for the char budget. */
  diffTruncated: boolean;
}

export const DEFAULT_DIFF_CHAR_BUDGET = 50_000;

/** Rough per-file overhead in the rendered `FILE: name\npatch\n` block. */
const FILE_BLOCK_OVERHEAD_CHARS = 8; // "FILE: \n" + trailing "\n"

function fileBlockChars(file: DiscoveredFile): number {
  const patch = file.patch ?? '';
  return file.filename.length + patch.length + FILE_BLOCK_OVERHEAD_CHARS;
}

function normalizeFocus(focusFiles?: string[]): string[] {
  return (focusFiles ?? [])
    .map((f) => f.trim())
    .filter((f) => f.length > 0);
}

function matchesFocus(filename: string, focus: string): boolean {
  return filename === focus || filename.endsWith(`/${focus}`);
}

// ── Review priority ─────────────────────────────────────────────────────────

/**
 * Review-risk tier of a path: lower reviews first. Deterministic and
 * path-only, so the same PR always plans the same way.
 *
 *   0 — entrypoints and trust boundaries: controllers/routes/APIs, middleware,
 *       auth/policies, webhooks, migrations/schema, config, CI/deploy, and
 *       hand-written public JavaScript served to browsers
 *   1 — other backend/application source
 *   2 — frontend components and client code
 *   3 — tests, fixtures, mocks, stories
 *   4 — docs, translations, styles, snapshots, lockfiles, generated output
 */
export function fileReviewPriority(path: string): number {
  const p = path.replace(/\\/g, '/');
  const lower = p.toLowerCase();
  const base = lower.split('/').pop() ?? lower;

  if (
    /(^|\/)(lang|locales?|i18n|translations?)\//.test(lower) ||
    /\.(md|mdx|txt|rst|adoc|css|scss|sass|less|svg|png|jpe?g|gif|webp|ico|snap|lock|map)$/.test(lower) ||
    /(^|\/)(docs?|documentation)\//.test(lower) ||
    /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|composer\.lock)$/.test(lower) ||
    /\.min\.(js|css)$/.test(lower) ||
    /(^|\/)(dist|build|vendor|generated)\//.test(lower)
  ) {
    return 4;
  }

  if (
    /(^|\/)(tests?|__tests__|spec|specs|fixtures?|__mocks__|mocks?|stories|e2e|cypress|playwright)\//.test(lower) ||
    /\.(test|spec|stories)\.[a-z0-9]+$/.test(base) ||
    /test\.php$/.test(base)
  ) {
    return 3;
  }

  if (
    /(^|\/)(http\/)?controllers?\//.test(lower) ||
    /(^|\/)(middleware|policies|guards?|auth|security|permissions?)\//.test(lower) ||
    /(middleware|policy|guard|auth|permission|signature|webhook|token|crypto|session)[^/]*\.(php|ts|js|mjs|cjs|py|rb|go|java|kt|cs|rs)$/.test(base) ||
    /(^|\/)(routes?|api|webhooks?)\//.test(lower) ||
    /(^|\/)(database\/)?migrations?\//.test(lower) ||
    /(^|\/)(schema|prisma)\b/.test(lower) ||
    /(^|\/)config\//.test(lower) ||
    /(^|\/)\.github\/workflows\//.test(lower) ||
    /(^|\/)(dockerfile|docker-compose[^/]*|wrangler\.(jsonc?|toml))$/.test(lower) ||
    /^public\/[^/]+\.(js|mjs)$/.test(lower) ||
    /\.sql$/.test(lower)
  ) {
    return 0;
  }

  if (/\.(vue|svelte|jsx|tsx)$/.test(lower) || /(^|\/)(resources\/js|frontend|client|web|ui|components|pages|views)\//.test(lower)) {
    return 2;
  }

  return 1;
}

/** Tests rank low, so on a large PR they are the first files left out of the prompt. */
export function isTestFile(path: string): boolean {
  return fileReviewPriority(path) === 3;
}

/** Stable sort by review priority (ties keep GitHub's order). */
export function prioritizeFiles<T extends { filename: string }>(files: T[]): T[] {
  return files
    .map((file, index) => ({ file, index, tier: fileReviewPriority(file.filename) }))
    .sort((a, b) => a.tier - b.tier || a.index - b.index)
    .map(({ file }) => file);
}

/**
 * Decide which discovered files reach the prompt.
 *
 * Order of precedence (plan 002-U1):
 *   1. focus scope (explicit request; no match is surfaced, never silently
 *      widened back to the full diff)
 *   2. .donmerge exclude/include policy
 *   3. review priority (riskiest files first, see fileReviewPriority)
 *   4. file-count budget (maxFiles, per chunk)
 *   5. diff-character budget (per chunk; files whole, never mid-hunk cuts)
 *
 * Files are packed first-fit into up to `maxChunks` prompt-sized chunks.
 *
 * Files without a patch never consume prompt budget: they are recorded as
 * `no-patch` so the manifest can report the limitation honestly.
 */
export function planReviewFiles(input: PlanReviewFilesInput): CoveragePlan {
  const focus = normalizeFocus(input.focusFiles);
  const focused = focus.length > 0;

  const focusMatches = focused
    ? input.discovered.filter((file) => focus.some((f) => matchesFocus(file.filename, f)))
    : [];
  const focusNoMatch = focused && focusMatches.length === 0;

  const entries: FileCoverageEntry[] = [];
  let diffTruncated = false;
  const charBudget = Math.max(0, input.diffCharBudget);
  const fileBudget = Math.max(0, input.maxFiles);
  const maxChunks = Math.max(1, Math.floor(input.maxChunks ?? 1));
  const chunks: Array<{ files: DiscoveredFile[]; chars: number }> = [];

  const unordered = focused ? focusMatches : input.discovered;
  const candidates = input.prioritize === false ? unordered : prioritizeFiles(unordered);

  for (const file of input.discovered) {
    if (focused && !focus.some((f) => matchesFocus(file.filename, f))) {
      entries.push({
        path: file.filename,
        status: 'focused-out',
        reason: `outside requested focus: ${focus.join(', ')}`,
        patchChars: file.patch?.length ?? 0,
      });
    }
  }

  for (const file of candidates) {
    const patchChars = file.patch?.length ?? 0;

    if (input.isExcluded(file.filename)) {
      entries.push({
        path: file.filename,
        status: 'excluded-policy',
        reason: '.donmerge exclude/include policy',
        patchChars,
      });
      continue;
    }

    if (!file.patch) {
      // No patch text (binary / too-large diff): nothing reviewable. Never
      // spend prompt budget on a "[no patch available]" placeholder.
      entries.push({
        path: file.filename,
        status: 'no-patch',
        reason: 'GitHub returned no patch text (binary or oversized file)',
        patchChars: 0,
      });
      continue;
    }

    const blockChars = fileBlockChars(file);
    let target = fileBudget > 0
      ? chunks.find((chunk) => chunk.files.length < fileBudget && chunk.chars + blockChars <= charBudget)
      : undefined;
    if (!target && fileBudget > 0 && blockChars <= charBudget && chunks.length < maxChunks) {
      target = { files: [], chars: 0 };
      chunks.push(target);
    }

    if (!target) {
      const fileBudgetExhausted =
        fileBudget === 0 ||
        (chunks.length >= maxChunks && chunks.every((chunk) => chunk.files.length >= fileBudget));
      if (!fileBudgetExhausted) diffTruncated = true;
      entries.push({
        path: file.filename,
        status: 'pending-budget',
        reason: fileBudgetExhausted
          ? `max file budget (${input.maxFiles}${maxChunks > 1 ? ` × ${maxChunks} chunks` : ''}) reached`
          : `diff character budget (${input.diffCharBudget}${maxChunks > 1 ? ` × ${maxChunks} chunks` : ''}) reached`,
        patchChars,
      });
      continue;
    }

    target.files.push(file);
    target.chars += blockChars;
    entries.push({ path: file.filename, status: 'reviewed', patchChars });
  }

  const chunkFiles = chunks.map((chunk) => chunk.files);
  const selected = chunkFiles.flat();
  return { selected, chunks: chunkFiles, entries, focusNoMatch, focused, diffTruncated };
}

// ── Manifest ────────────────────────────────────────────────────────────────

export interface CoverageManifest {
  /** PR head the manifest was built against. */
  headSha: string;
  baseSha?: string;
  /** Files the PR object declares as changed (may exceed what the API lists). */
  changedFilesCount: number;
  /** Files actually discovered through the files API (all pages). */
  discoveredCount: number;
  /** GitHub's 3000-file listing cap was hit; discovery is incomplete. */
  apiFileCapReached: boolean;
  /** Files rendered into the LLM prompt. */
  reviewedCount: number;
  excludedPolicyCount: number;
  focusedOutCount: number;
  /** pending-budget + no-patch files: limitations of this run. */
  pendingCount: number;
  /** The run reviewed a user-requested subset of the PR. */
  focused: boolean;
  /** Focus paths matched nothing; nothing was reviewed. */
  focusNoMatch: boolean;
  /** At least one eligible file was dropped by the character budget. */
  diffTruncated: boolean;
  /**
   * True only when the whole PR was covered: nothing pending, not focused,
   * discovery matched the PR's declared file count and no API cap was hit.
   * On incremental runs (incrementalSince set) it means the whole compare
   * range was covered; files unchanged since that commit inherit the previous
   * full review's verdict.
   */
  scopeComplete: boolean;
  /** Present on incremental re-reviews: files changed since this previously
   * fully-reviewed commit were the run's scope. */
  incrementalSince?: string;
  /** Pending entries (budget/no-patch), capped for display. */
  pending: Array<{ path: string; status: FileCoverageStatus; reason?: string }>;
}

export interface BuildManifestContext {
  headSha: string;
  baseSha?: string;
  changedFilesCount: number;
  apiFileCapReached: boolean;
  /**
   * Set on incremental re-reviews: the manifest then describes only the files
   * changed since this (previously fully-reviewed) commit, not the whole PR.
   * The declared-count cross-check is skipped — the discovery basis is the
   * compare range, not the PR's declared changed-file count.
   */
  incrementalSince?: string;
}

const MAX_PENDING_DISPLAY = 15;

/** Collapse a plan into the reportable manifest for this run. */
export function buildCoverageManifest(
  plan: CoveragePlan,
  ctx: BuildManifestContext
): CoverageManifest {
  const byStatus = (status: FileCoverageStatus) =>
    plan.entries.filter((entry) => entry.status === status);

  const pending = [...byStatus('pending-budget'), ...byStatus('no-patch')];
  const excluded = byStatus('excluded-policy');
  const discoveredCount = plan.entries.length;

  // Strict whole-scope coverage: even policy-excluded files break
  // `scopeComplete` — the check reports neutral with the exclusions listed, so
  // a configured exclude can never produce a green "full" verdict the diff
  // does not back (judge-hardened plan 002-U4). The exclusions remain visible
  // and distinct from budget limitations. For incremental runs the scope is
  // the compare range; the PR's declared changed-file count does not apply.
  const scopeComplete =
    !plan.focused &&
    !plan.focusNoMatch &&
    !plan.diffTruncated &&
    pending.length === 0 &&
    excluded.length === 0 &&
    (ctx.incrementalSince !== undefined || discoveredCount >= ctx.changedFilesCount) &&
    !ctx.apiFileCapReached;

  return {
    headSha: ctx.headSha,
    baseSha: ctx.baseSha,
    changedFilesCount: ctx.changedFilesCount,
    discoveredCount,
    apiFileCapReached: ctx.apiFileCapReached,
    reviewedCount: byStatus('reviewed').length,
    excludedPolicyCount: byStatus('excluded-policy').length,
    focusedOutCount: byStatus('focused-out').length,
    pendingCount: pending.length,
    focused: plan.focused,
    focusNoMatch: plan.focusNoMatch,
    diffTruncated: plan.diffTruncated,
    scopeComplete,
    incrementalSince: ctx.incrementalSince,
    pending: pending
      .slice(0, MAX_PENDING_DISPLAY)
      .map(({ path, status, reason }) => ({ path, status, reason })),
  };
}

/**
 * Check-run conclusion for a review outcome (plan 002-U4 + 003-U3).
 *
 *   failure — blocking findings exist (regardless of coverage)
 *   success — clean review AND full-PR scope AND nothing pending verification
 *   neutral — clean review but the scope was partial/focused/limited, or an
 *             unverified critical limitation is outstanding
 */
export function checkConclusion(
  hasBlocking: boolean,
  coverage?: CoverageManifest,
  verificationPending?: boolean
): 'success' | 'neutral' | 'failure' {
  if (hasBlocking) return 'failure';
  const scopeComplete = coverage ? coverage.scopeComplete : true;
  if (scopeComplete && !verificationPending) return 'success';
  return 'neutral';
}

/** Human-readable coverage note for check-run output and PR description. */
export function coverageReportText(manifest: CoverageManifest): string {
  const snapshot = manifest.baseSha
    ? `Snapshot: base \`${manifest.baseSha}\`, head \`${manifest.headSha}\`.\n\n`
    : '';
  const incrementalNote = manifest.incrementalSince
    ? `Incremental review: this run covers only the file(s) changed since the last fully reviewed commit \`${manifest.incrementalSince.slice(0, 12)}\`; files unchanged since then inherit that review's verdict.\n\n`
    : '';

  if (manifest.scopeComplete) {
    return (
      snapshot + incrementalNote +
      `Coverage: full — ${manifest.reviewedCount} file(s) reviewed, ${manifest.excludedPolicyCount} excluded by repo policy.`
    );
  }

  const lines: string[] = [];
  if (snapshot) lines.push(snapshot.trimEnd());
  if (incrementalNote) {
    lines.push(incrementalNote.trimEnd());
  }
  lines.push(
    `Coverage: partial — ${manifest.reviewedCount} of ${manifest.discoveredCount} discovered file(s) reached the review.`
  );

  if (manifest.focused) {
    lines.push(
      manifest.focusNoMatch
        ? 'Focused review requested, but the focus path(s) matched none of the changed files; nothing was reviewed.'
        : `Focused review: ${manifest.focusedOutCount} changed file(s) were outside the requested focus and were NOT reviewed.`
    );
  }
  if (manifest.diffTruncated) {
    lines.push('The diff character budget was reached; some files were not sent to the model.');
  }
  if (manifest.pendingCount > 0) {
    const shown = manifest.pending
      .map((p) => `- \`${p.path}\` (${p.status}${p.reason ? `: ${p.reason}` : ''})`)
      .join('\n');
    lines.push(`Not reviewed in this run:\n${shown}`);
    if (manifest.pendingCount > manifest.pending.length) {
      lines.push(`… and ${manifest.pendingCount - manifest.pending.length} more.`);
    }
  }
  if (manifest.excludedPolicyCount > 0) {
    lines.push(
      `${manifest.excludedPolicyCount} file(s) excluded by repo policy (.donmerge) were NOT reviewed; this verdict does not certify them.`
    );
  }
  if (manifest.apiFileCapReached) {
    lines.push(
      `GitHub's file-listing cap was reached (${manifest.discoveredCount} listed of ${manifest.changedFilesCount} declared); discovery itself is incomplete.`
    );
  } else if (manifest.discoveredCount < manifest.changedFilesCount) {
    lines.push(
      `Discovery mismatch: ${manifest.discoveredCount} listed vs ${manifest.changedFilesCount} declared by the PR.`
    );
  }

  lines.push('This verdict applies only to the reviewed scope; it does not certify the rest of the PR.');
  return lines.join('\n');
}

/**
 * Files that were planned but never reached a model (e.g. a review chunk was
 * skipped for time or failed): move them from reviewed to pending so the
 * manifest, the check run and the verdict stay honest.
 */
export function markFilesUnreviewed(
  manifest: CoverageManifest,
  paths: string[],
  reason: string
): CoverageManifest {
  const unique = [...new Set(paths)];
  if (unique.length === 0) return manifest;
  const added = unique.map((path) => ({ path, status: 'pending-budget' as const, reason }));
  return {
    ...manifest,
    reviewedCount: Math.max(0, manifest.reviewedCount - unique.length),
    pendingCount: manifest.pendingCount + unique.length,
    scopeComplete: false,
    pending: [...added, ...manifest.pending].slice(0, MAX_PENDING_DISPLAY),
  };
}

/**
 * One-line warning for the review summary when the run did not cover the
 * whole PR, so a clean-sounding summary can never read as a certification of
 * files the model never saw. Undefined for full-coverage and incremental runs
 * (an incremental run's scope is explained by its own note).
 */
export function partialScopeSummaryNote(manifest: CoverageManifest): string | undefined {
  if (manifest.scopeComplete || manifest.incrementalSince) return undefined;
  const notReviewed = manifest.pendingCount + manifest.focusedOutCount;
  if (notReviewed === 0) return undefined;
  return (
    `⚠️ Partial review: ${manifest.reviewedCount} of ${manifest.discoveredCount} changed file(s) reached the model ` +
    `(${notReviewed} not reviewed${manifest.excludedPolicyCount > 0 ? `, ${manifest.excludedPolicyCount} excluded by repo policy` : ''}). ` +
    'The summary and findings above cover only the reviewed files; see Coverage in the PR description for the list.'
  );
}
