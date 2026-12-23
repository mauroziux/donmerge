/**
 * Composition tests for CodeReviewWorkflow.publishReview (plan 002-U4).
 *
 * Step 4 with mocked GitHub fetch + mocked ReviewProcessor DO. Proves the
 * honest-verdict matrix end to end:
 *   - clean review + FULL coverage    → check conclusion `success`
 *   - clean review + PARTIAL coverage → check conclusion `neutral`,
 *     and unmatched open issues stay open (absence ≠ fixed)
 *   - blocking findings               → `failure` regardless of coverage
 *   - even full coverage cannot establish a fix from a missing finding
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// WorkflowEntrypoint comes from the Workers runtime module — stub it.
vi.mock('cloudflare:workers', () => ({
  WorkflowEntrypoint: class {
    state: unknown;
    env: unknown;
    constructor(state: unknown, env: unknown) {
      this.state = state;
      this.env = env;
    }
  },
  NonRetryableError: class extends Error {},
}));

vi.mock('cloudflare:workflows', () => ({
  NonRetryableError: class extends Error {},
}));

vi.mock('@cloudflare/sandbox', () => ({ getSandbox: vi.fn() }));

vi.mock('../../../lib/opencode-runtime', () => ({
  OpenCodeRuntime: class {
    constructor(_opts: unknown) {}
  },
}));

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

import { CodeReviewWorkflow } from '../code-review-workflow';
import { decideMergeRisk, type PathRisk } from '../merge-risk';
import { buildReviewPrompt } from '../prompts';
import { buildCurrentIssues } from '../issue-builder';
import type { CoverageManifest } from '../review-coverage';
import type { PreviousComment, ReviewResult, TrackedIssue } from '../types';
import { attachFingerprint } from '../fingerprint';
import { createTrackedIssue, resetIssueCounter } from './helpers';

type WorkflowPrData = {
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  checkRunId: number;
  githubToken: string;
  prTitle?: string;
  prBody?: string | null;
  baseBranch?: string;
  baseSha?: string;
  changedFilesCount?: number;
  willReview: boolean;
  retrigger: boolean;
  commentId?: number;
  commentType?: 'issue' | 'review';
  instruction?: string;
  focusFiles?: string[];
  model?: string;
  maxFiles?: number;
};
type WorkflowPreparedFiles = {
  prData: WorkflowPrData;
  diffText: string;
  repoContext: Record<string, never>;
  donmerge?: {
    config: Record<string, unknown>;
    skills: Array<[string, string]>;
    skillErrors: Array<[string, string]>;
  };
  activePreviousComments: PreviousComment[];
  filePatches: Array<{ filename: string; patch?: string }>;
  coverage: CoverageManifest;
};

// ── fixtures ─────────────────────────────────────────────────────────────────

function prData(): WorkflowPrData {
  return {
    owner: 'owner',
    repo: 'repo',
    prNumber: 42,
    headSha: 'headsha',
    checkRunId: 777,
    githubToken: 'token',
    baseBranch: 'main',
    baseSha: 'basesha',
    willReview: true,
    retrigger: false,
  };
}

function fullCoverage(): CoverageManifest {
  return {
    headSha: 'headsha',
    changedFilesCount: 2,
    discoveredCount: 2,
    apiFileCapReached: false,
    reviewedCount: 2,
    excludedPolicyCount: 0,
    focusedOutCount: 0,
    pendingCount: 0,
    focused: false,
    focusNoMatch: false,
    diffTruncated: false,
    scopeComplete: true,
    pending: [],
  };
}

function partialCoverage(): CoverageManifest {
  return {
    ...fullCoverage(),
    reviewedCount: 1,
    pendingCount: 1,
    pending: [{ path: 'b.ts', status: 'pending-budget', reason: 'diff character budget reached' }],
    scopeComplete: false,
  };
}

function cleanReview(): ReviewResult {
  return {
    approved: true,
    summary: 'No blocking findings.',
    prSummary: {
      overview: 'Adds a validation guard.',
      keyChanges: ['Validates payload before booking'],
      codeQuality: 'Fine.',
      testingNotes: 'Covered.',
      riskAssessment: 'Low.',
    },
    lineComments: [],
    criticalIssues: [],
    suggestions: [],
    resolvedComments: [],
  };
}

function blockingReview(): ReviewResult {
  return {
    ...cleanReview(),
    approved: false,
    criticalIssues: [
      'Missing idempotency key causes duplicate bookings when the webhook retries and the response is lost',
    ],
  };
}

function llmResult(coverage: CoverageManifest, result: ReviewResult) {
  const prepared: WorkflowPreparedFiles = {
    prData: prData(),
    diffText: 'FILE: a.ts\n+ok',
    repoContext: {},
    activePreviousComments: [],
    filePatches: [{ filename: 'a.ts', patch: '@@ -1 +1 @@\n+ok' }],
    coverage,
  };
  return { preparedFiles: prepared, result };
}

// (The unused PrData alias above is removed — structural types keep the
// harness decoupled from the module's private interfaces.)

// ── harness ──────────────────────────────────────────────────────────────────

interface CapturedCall {
  url: string;
  method: string;
  body?: unknown;
}

function setupGitHubMock(): CapturedCall[] {
  const calls: CapturedCall[] = [];
  mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push({ url, method, body: init?.body ? JSON.parse(init.body as string) : undefined });

    if (url.includes('/pulls/42/reviews?') && method === 'GET') {
      return { ok: true, json: async () => [] };
    }
    if (url.includes('/pulls/42/comments')) {
      return { ok: true, json: async () => [] };
    }
    if (url.includes('/check-runs') && method === 'PATCH') {
      return { ok: true, json: async () => ({}) };
    }
    if (url.includes('/repos/owner/repo/pulls/42') && method === 'GET') {
      return { ok: true, json: async () => ({ body: 'PR description', title: 't', head: { sha: 'headsha' }, base: { ref: 'main', sha: 'basesha' } }) };
    }
    if (url.includes('/repos/owner/repo/pulls/42') && method === 'PATCH') {
      return { ok: true, json: async () => ({}) };
    }
    if (url.includes('/repos/owner/repo/pulls/42/reviews') && method === 'POST') {
      return { ok: true, json: async () => ({ id: 1000 }) };
    }
    return { ok: true, json: async () => ({}) };
  });
  return calls;
}

function setupProcessorStub(seedIssues: TrackedIssue[]) {
  const saved: TrackedIssue[][] = [];
  const stub = {
    loadTrackedIssuesRpc: vi.fn(async () => seedIssues),
    saveTrackedIssuesRpc: vi.fn(async (issues: TrackedIssue[]) => {
      saved.push(issues);
    }),
    isIncrementalBaselineUncertain: vi.fn(async () => false),
    setIncrementalBaselineUncertain: vi.fn(async () => true),
    updateFromWorkflow: vi.fn(async () => {}),
  };
  return { stub, saved };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetIssueCounter();
});

function makeWorkflow() {
  return new CodeReviewWorkflow({} as never, { MAX_REVIEW_FILES: '50' } as never);
}

describe('workflow ownership at startup', () => {
  it('reuses the durable pre-publication snapshot when the publication step retries', async () => {
    const { stub } = setupProcessorStub([]);
    stub.updateFromWorkflow.mockResolvedValue(true as never);
    const workflow = new CodeReviewWorkflow({} as never, {
      ReviewProcessor: { idFromName: () => 'id', get: () => stub },
    } as never);
    const reviewResult = llmResult(fullCoverage(), cleanReview());
    let comments = [{ id: 8 }];
    mockFetch.mockImplementation(async () => ({ ok: true, json: async () => comments }));
    const publish = vi.fn(async (_result: unknown, _stub: unknown, _runId: unknown, _ids: number[]) => {})
      .mockImplementationOnce(async () => { comments = [{ id: 8 }, { id: 55 }]; throw new Error('retry'); });
    Object.assign(workflow, {
      fetchPrData: vi.fn(async () => reviewResult.preparedFiles.prData),
      prepareFiles: vi.fn(async () => reviewResult.preparedFiles),
      runLlmReview: vi.fn(async () => reviewResult),
      publishReview: publish,
    });
    const names: string[] = [];
    const step = { do: async (name: string, _options: unknown, callback: () => Promise<unknown>) => {
      names.push(name);
      try { return await callback(); } catch (error) {
        if (name !== 'publish-review') throw error;
        return callback();
      }
    } };
    await workflow.run({ payload: { owner: 'owner', repo: 'repo', prNumber: 42, retrigger: false, runId: 'run' } } as never, step as never);
    expect(names.filter((name) => name === 'snapshot-review-comment-ids')).toHaveLength(1);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish.mock.calls.map((args) => args[3])).toEqual([[8], [8]]);
  });

  it('does not start any step when the processor rejects the run', async () => {
    const updateFromWorkflow = vi.fn(async () => false);
    const step = { do: vi.fn() };
    const workflow = new CodeReviewWorkflow({} as never, {
      ReviewProcessor: { idFromName: () => 'id', get: () => ({ updateFromWorkflow }) },
    } as never);
    await workflow.run({ payload: { owner: 'o', repo: 'r', prNumber: 1, retrigger: false, runId: 'old' } } as never, step as never);
    expect(step.do).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

// ── the matrix ───────────────────────────────────────────────────────────────

describe('publishReview verdict matrix', () => {
  it('does not report a clean check when an earlier review thread is unresolved', async () => {
    const calls = setupGitHubMock();
    const input = llmResult({ ...fullCoverage(), incrementalSince: 'previous-head' }, cleanReview());
    input.preparedFiles.activePreviousComments = [{ id: 9, path: 'a.ts', line: 1, body: 'Prior issue', resolved: false }];
    const bindings: unknown[][] = [];
    const db = { prepare: vi.fn(() => ({ bind: (...args: unknown[]) => { bindings.push(args); return {}; } })), batch: vi.fn(async () => []) };
    const { stub } = setupProcessorStub([]);
    const workflow = new CodeReviewWorkflow({} as never, { MAX_REVIEW_FILES: '50', DB: db } as never);
    await (workflow as unknown as { publishReview: (r: unknown, s: unknown) => Promise<void> }).publishReview(input, stub);
    const check = calls.find(call => call.url.includes('/check-runs') && call.method === 'PATCH')?.body as {
      conclusion: string; output: { title: string; summary: string; text: string };
    };
    expect(check.conclusion).toBe('neutral');
    expect(check.output.title).toContain('threads need attention');
    expect(check.output.summary).toContain('still unresolved');
    expect(check.output.text).not.toContain('nada que objetar');
    expect(bindings.find(args => args.length === 7)?.at(-1)).toBe(1); // full scope, but not a clean baseline
    expect(bindings.some(args => args.length === 6)).toBe(false);
    expect(db.batch).toHaveBeenCalledTimes(1);
  });

  describe('resolving addressed threads', () => {
    const priorThread: PreviousComment = {
      id: 9,
      path: 'a.ts',
      line: 20,
      body: 'Prior issue',
      resolved: false,
      threadId: 'PRRT_9',
      originalCommitId: 'oldsha',
      originalLine: 20,
      side: 'RIGHT',
    };

    function setupResolutionMock(hunk: string, resolveOk = true, fileStatus = 'modified') {
      const calls: CapturedCall[] = [];
      mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        calls.push({ url, method, body: init?.body ? JSON.parse(init.body as string) : undefined });
        if (url.endsWith('/graphql')) {
          return resolveOk
            ? { ok: true, json: async () => ({ data: { resolveReviewThread: { thread: { isResolved: true } } } }) }
            : { ok: false, status: 403, text: async () => 'Resource not accessible by integration' };
        }
        if (url.includes('/compare/oldsha...headsha')) {
          return { ok: true, json: async () => ({ status: 'ahead', files: [{ filename: 'a.ts', status: fileStatus, ...(fileStatus === 'removed' ? {} : { patch: hunk }) }] }) };
        }
        if (url.includes('/pulls/42/reviews?') && method === 'GET') {
          return { ok: true, json: async () => [{ id: 500, state: 'CHANGES_REQUESTED', user: { login: 'donmerge[bot]', type: 'Bot' } }] };
        }
        if (url.includes('/pulls/42/comments') && method === 'GET') return { ok: true, json: async () => [] };
        if (url.includes('/repos/owner/repo/pulls/42') && method === 'GET') {
          return { ok: true, json: async () => ({ body: 'PR description', title: 't', head: { sha: 'headsha' }, base: { ref: 'main', sha: 'basesha' } }) };
        }
        return { ok: true, json: async () => ({ id: 1000 }) };
      });
      return calls;
    }

    async function publish(
      retrigger: boolean,
      claimed: number[],
      hunk: string,
      comments: PreviousComment[] = [priorThread],
      options: {
        incrementalSince?: string;
        seedIssues?: TrackedIssue[];
        resolveOk?: boolean;
        fileStatus?: string;
        reviewedFiles?: string[];
        reviewedPatches?: Array<{ filename: string; patch: string }>;
        review?: Partial<ReviewResult>;
      } = {}
    ) {
      const calls = setupResolutionMock(hunk, options.resolveOk ?? true, options.fileStatus);
      const input = llmResult(fullCoverage(), { ...cleanReview(), resolvedComments: claimed, ...options.review });
      if (options.reviewedFiles) {
        input.preparedFiles.filePatches = options.reviewedFiles.map((filename) => ({ filename, patch: '@@ -1 +1 @@\n+ok' }));
      }
      if (options.reviewedPatches) input.preparedFiles.filePatches = options.reviewedPatches;
      input.preparedFiles.prData.retrigger = retrigger;
      input.preparedFiles.activePreviousComments = comments;
      if (options.incrementalSince) {
        (input.preparedFiles as WorkflowPreparedFiles & { incrementalSince?: string }).incrementalSince = options.incrementalSince;
      }
      const { stub, saved } = setupProcessorStub(options.seedIssues ?? []);
      await (makeWorkflow() as unknown as { publishReview: (r: unknown, s: unknown) => Promise<void> }).publishReview(input, stub);
      const review = calls.find((call) => call.url.endsWith('/pulls/42/reviews') && call.method === 'POST')?.body as { event: string };
      return {
        calls,
        event: review?.event,
        resolvedThread: calls.some((call) => call.url.endsWith('/graphql')),
        dismissed: calls.filter((call) => call.url.includes('/dismissals')),
        saved,
      };
    }

    it('resolves a claimed thread whose code changed, posts a clean verdict and dismisses stale change requests', async () => {
      const outcome = await publish(true, [9], '@@ -18,4 +18,5 @@\n a\n b\n-c\n+C\n+D\n d');
      expect(outcome.resolvedThread).toBe(true);
      expect(outcome.event).toBe('COMMENT');
      expect(outcome.dismissed).toHaveLength(1);
      expect(outcome.dismissed[0].url).toContain('/reviews/500/dismissals');
    });

    it('keeps withholding approval when the anchored code did not change', async () => {
      const outcome = await publish(true, [9], '@@ -200,2 +200,3 @@');
      expect(outcome.resolvedThread).toBe(false);
      expect(outcome.event).toBe('REQUEST_CHANGES');
      expect(outcome.dismissed).toHaveLength(0);
    });

    it('does not resolve a thread the model did not claim', async () => {
      const outcome = await publish(true, [], '@@ -18,4 +18,5 @@\n a\n b\n-c\n+C\n+D\n d');
      expect(outcome.resolvedThread).toBe(false);
      expect(outcome.event).toBe('REQUEST_CHANGES');
      expect(outcome.dismissed).toHaveLength(0);
    });

    it('marks the tracked issue behind a resolved thread as fixed', async () => {
      const issue = createTrackedIssue({ filePath: 'a.ts', status: 'open', githubCommentId: 9 });
      const outcome = await publish(true, [9], '@@ -18,4 +18,5 @@\n a\n b\n-c\n+C\n+D\n d', [priorThread], { seedIssues: [issue] });
      expect(outcome.resolvedThread).toBe(true);
      expect(outcome.saved.at(-1)?.find((saved) => saved.id === issue.id)?.status).toBe('fixed');
    });

    it('resolves but does not dismiss change requests on an incremental run', async () => {
      const outcome = await publish(true, [9], '@@ -18,4 +18,5 @@\n a\n b\n-c\n+C\n+D\n d', [priorThread], {
        incrementalSince: 'prev',
        reviewedPatches: [{ filename: 'a.ts', patch: '@@ -19,2 +19,2 @@\n x\n-c\n+C' }],
      });
      expect(outcome.resolvedThread).toBe(true);
      expect(outcome.event).toBe('COMMENT');
      expect(outcome.dismissed).toHaveLength(0);
    });

    it('does not resolve on an incremental run whose own diff is far from the anchor', async () => {
      const outcome = await publish(true, [9], '@@ -18,4 +18,5 @@\n a\n b\n-c\n+C\n+D\n d', [priorThread], {
        incrementalSince: 'prev',
        reviewedPatches: [{ filename: 'a.ts', patch: '@@ -300,2 +300,2 @@\n x\n-c\n+C' }],
      });
      expect(outcome.resolvedThread).toBe(false);
      expect(outcome.event).toBe('REQUEST_CHANGES');
    });

    it('resolves a thread on a file the PR deleted even though it is no longer reviewed', async () => {
      const outcome = await publish(true, [9], '', [priorThread], { reviewedFiles: ['other.ts'], fileStatus: 'removed' });
      expect(outcome.resolvedThread).toBe(true);
      expect(outcome.event).toBe('COMMENT');
    });

    const fixHunk = '@@ -18,4 +18,5 @@\n a\n b\n-c\n+C\n+D\n d';

    it('keeps withholding approval when GitHub refuses to resolve the thread', async () => {
      const outcome = await publish(true, [9], fixHunk, [priorThread], { resolveOk: false });
      expect(outcome.resolvedThread).toBe(true);
      expect(outcome.event).toBe('REQUEST_CHANGES');
      expect(outcome.dismissed).toHaveLength(0);
    });

    it('does not resolve a thread in a file this run did not review', async () => {
      const outcome = await publish(true, [9], fixHunk, [priorThread], { reviewedFiles: ['other.ts'] });
      expect(outcome.resolvedThread).toBe(false);
      expect(outcome.event).toBe('REQUEST_CHANGES');
    });

    it('does not resolve anything while a finding is withheld by verification', async () => {
      const outcome = await publish(true, [9], fixHunk, [priorThread], { review: { verificationPending: true } });
      expect(outcome.resolvedThread).toBe(false);
    });

    it('does not dismiss change requests on a run that never checked prior threads', async () => {
      const outcome = await publish(false, [], '@@ -18,4 +18,5 @@\n a\n b\n-c\n+C\n+D\n d', []);
      expect(outcome.event).toBe('COMMENT');
      expect(outcome.dismissed).toHaveLength(0);
    });
  });

  it.each([
    ['clean review', cleanReview(), true],
    ['standalone blocking summary', blockingReview(), false],
  ] as const)('records a reusable baseline only for a %s', async (_label, review, eligible) => {
    setupGitHubMock();
    const bindings: unknown[][] = [];
    const db = { prepare: vi.fn(() => ({ bind: (...args: unknown[]) => { bindings.push(args); return {}; } })), batch: vi.fn(async () => []) };
    const workflow = new CodeReviewWorkflow({} as never, { MAX_REVIEW_FILES: '50', DB: db } as never);
    const { stub } = setupProcessorStub([]);
    await (workflow as unknown as { publishReview: (r: unknown, s: unknown) => Promise<void> })
      .publishReview(llmResult(fullCoverage(), review), stub);
    expect(bindings.find(args => args.length === 7)?.at(-1)).toBe(1);
    expect(bindings.some(args => args.length === 6)).toBe(eligible);
    expect(db.batch).toHaveBeenCalledTimes(1);
    expect(stub.setIncrementalBaselineUncertain.mock.calls).toEqual([[undefined, true], [undefined, false]]);
  });

  it('keeps the durable baseline uncertain when the review-state write fails', async () => {
    setupGitHubMock();
    const db = { prepare: () => ({ bind: () => ({}) }), batch: vi.fn(async () => { throw new Error('D1 unavailable'); }) };
    const workflow = new CodeReviewWorkflow({} as never, { MAX_REVIEW_FILES: '50', DB: db } as never);
    const { stub } = setupProcessorStub([]);
    await (workflow as unknown as { publishReview: (r: unknown, s: unknown) => Promise<void> })
      .publishReview(llmResult(fullCoverage(), blockingReview()), stub);
    expect(stub.setIncrementalBaselineUncertain.mock.calls).toEqual([[undefined, true]]);
  });

  it('does not publish if the run cannot persist its uncertainty fence', async () => {
    const calls = setupGitHubMock();
    const { stub } = setupProcessorStub([]);
    stub.setIncrementalBaselineUncertain.mockResolvedValue(false);
    await expect((makeWorkflow() as unknown as { publishReview: (r: unknown, s: unknown) => Promise<void> })
      .publishReview(llmResult(fullCoverage(), cleanReview()), stub)).rejects.toThrow('Cannot fence incremental state');
    expect(calls.some(call => call.url.endsWith('/reviews') && call.method === 'POST')).toBe(false);
  });

  it.each(['qualityFilterPending', 'verificationPending'] as const)(
    'does not inherit coverage after a review with %s', async (flag) => {
      const calls = setupGitHubMock();
      const bindings: unknown[][] = [];
      const db = { prepare: vi.fn(() => ({ bind: (...args: unknown[]) => {
        bindings.push(args);
        return { run: async () => ({}) };
      } })), batch: vi.fn(async () => []) };
      const input = llmResult(fullCoverage(), { ...cleanReview(), [flag]: true });
      const { stub } = setupProcessorStub([]);
      const workflow = new CodeReviewWorkflow({} as never, { MAX_REVIEW_FILES: '50', DB: db } as never);
      await (workflow as unknown as { publishReview: (r: unknown, s: unknown) => Promise<void> }).publishReview(input, stub);
      const check = calls.find(call => call.url.includes('/check-runs') && call.method === 'PATCH')?.body as { conclusion: string };
      expect(check.conclusion).toBe('neutral');
      expect(bindings.find(args => args.length === 7)?.at(-1)).toBe(0);
      expect(bindings.some(args => args.length === 6)).toBe(false);
      expect(db.batch).toHaveBeenCalledTimes(1);
      const description = calls.find(call => call.url.includes('/pulls/42') && call.method === 'PATCH')?.body as { body: string };
      expect(description.body).toContain('Review needs further attention');
    }
  );
  it.each([
    ['clean', cleanReview(), 'neutral'],
    ['blocking', blockingReview(), 'failure'],
  ] as const)('reports missing memory provenance for a %s review without seeding incremental coverage',
    async (_label, review, expectedConclusion) => {
      const calls = setupGitHubMock();
      const bindings: unknown[][] = [];
      const db = { prepare: vi.fn(() => ({ bind: (...args: unknown[]) => {
        bindings.push(args);
        return { run: async () => ({}) };
      } })), batch: vi.fn(async () => []) };
      const input = llmResult(fullCoverage(), { ...review, memoryProvenancePending: true });
      const { stub } = setupProcessorStub([]);
      const workflow = new CodeReviewWorkflow({} as never, { MAX_REVIEW_FILES: '50', DB: db } as never);
      await (workflow as unknown as { publishReview: (r: unknown, s: unknown) => Promise<void> }).publishReview(input, stub);

      const check = calls.find(call => call.url.includes('/check-runs') && call.method === 'PATCH')?.body as {
        conclusion: string; output: { text: string };
      };
      expect(check.conclusion).toBe(expectedConclusion);
      expect(check.output.text).toContain('memory provenance could not be recorded');
      const description = calls.find(call => call.url.includes('/pulls/42') && call.method === 'PATCH')?.body as { body: string };
      expect(description.body).toContain('memory provenance could not be recorded');
      expect(bindings.find(args => args.length === 7)?.at(-1)).toBe(0);
      expect(bindings.some(args => args.length === 6)).toBe(false);
    }
  );
  it('publishes a neutral result and disables inherited coverage when policy is missing', async () => {
    const calls = setupGitHubMock();
    const bindings: unknown[][] = [];
    const db = { prepare: vi.fn(() => ({ bind: (...args: unknown[]) => {
      bindings.push(args);
      return { run: async () => ({}) };
    } })), batch: vi.fn(async () => []) };
    const input = llmResult(fullCoverage(), cleanReview());
    input.preparedFiles.donmerge = { config: {}, skills: [], skillErrors: [['RULES.md', 'File not found']] };
    const { stub } = setupProcessorStub([]);
    const workflow = new CodeReviewWorkflow({} as never, { MAX_REVIEW_FILES: '50', DB: db } as never);
    await (workflow as unknown as { publishReview: (r: unknown, s: unknown) => Promise<void> }).publishReview(input, stub);
    const check = calls.find(call => call.url.includes('/check-runs') && call.method === 'PATCH')?.body as { conclusion: string; output: { text: string } };
    expect(check.conclusion).toBe('neutral');
    expect(check.output.text).toContain('RULES.md');
    const description = calls.find(call => call.url.includes('/pulls/42') && call.method === 'PATCH')?.body as { body: string };
    expect(description.body).toContain('incomplete policy');
    expect(bindings.find(args => args.length === 7)?.at(-1)).toBe(0);
    expect(bindings.some(args => args.length === 6)).toBe(false);
    expect(db.batch).toHaveBeenCalledTimes(1);
  });
  it.each(['new', 'anchor', 'same-fingerprint'] as const)('records a published finding after retries (%s)', async (scenario) => {
    const calls = setupGitHubMock();
    const normalFetch = mockFetch.getMockImplementation()!;
    let publishedBody = '';
    let reviewBody = '';
    let commentReads = 0;
    mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/pulls/42/reviews?') && (init?.method ?? 'GET') === 'GET') {
        return { ok: true, json: async () => reviewBody ? [{ id: 1000, body: reviewBody, commit_id: 'headsha' }] : [] };
      }
      if (url.includes('/pulls/42/reviews') && init?.method === 'POST') {
        const body = JSON.parse(init.body as string);
        publishedBody = body.comments[0].body;
        reviewBody = body.body;
      }
      if (url.includes('/pulls/42/comments')) {
        commentReads++;
        return { ok: true, json: async () => publishedBody && commentReads > 1 ? [{ id: 55, path: 'a.ts', line: 1, body: publishedBody, user: { login: 'donmerge[bot]', type: 'Bot' } }] : [] };
      }
      return normalFetch(url, init);
    });
    const bindings: unknown[][] = [];
    const db = {
      prepare: vi.fn(() => ({ bind: (...args: unknown[]) => { bindings.push(args); return {}; } })),
      batch: vi.fn(async () => []).mockRejectedValueOnce(new Error('D1 unavailable')),
    };
    const review = cleanReview();
    review.lineComments = [{ path: 'a.ts', line: 1, side: 'RIGHT', severity: 'suggestion', body: 'A real issue', ruleId: 'missing-guard', entityType: 'function', symbolName: 'save', codeSnippet: 'save()' }];
    const input = llmResult(fullCoverage(), review);
    const [current] = await buildCurrentIssues({ repo: 'repo', prNumber: 42 }, 'headsha', review.lineComments);
    if (scenario === 'same-fingerprint') {
      input.preparedFiles.activePreviousComments = [{ id: 8, path: 'a.ts', line: 1, body: attachFingerprint('Old issue', current.fingerprint), fingerprint: current.fingerprint }];
    }
    const seed = scenario === 'new' ? [] : [{
      ...current.payload,
      fingerprint: scenario === 'anchor' ? 'previous-fingerprint' : current.fingerprint,
      logicalKey: scenario === 'anchor' ? 'previous-logical-key' : current.logicalKey,
      status: 'fixed' as const,
      body: 'Previous issue wording',
      severity: 'critical' as const,
      githubCommentId: 8,
    }];
    const { stub } = setupProcessorStub(seed);
    stub.saveTrackedIssuesRpc.mockRejectedValueOnce(new Error('retry after publication'));
    const fenced = Object.assign(stub, { reservePublication: vi.fn(async () => true) });
    const workflow = new CodeReviewWorkflow({} as never, { MAX_REVIEW_FILES: '50', DB: db } as never);
    const publish = (workflow as unknown as { publishReview: (r: unknown, s: unknown, runId: string, ids: number[]) => Promise<void> }).publishReview.bind(workflow);
    await expect(publish(input, fenced, 'retry-test', [8])).rejects.toThrow('not yet visible');
    expect(db.batch).not.toHaveBeenCalled();
    await expect(publish(input, fenced, 'retry-test', [8])).rejects.toThrow('D1 unavailable');
    await expect(publish(input, fenced, 'retry-test', [8])).rejects.toThrow('retry after publication');
    await publish(input, fenced, 'retry-test', [8]);
    expect(bindings.some((args) => args.includes(55) && typeof args[4] === 'string' && publishedBody.includes(args[4] as string))).toBe(true);
    expect(db.batch).toHaveBeenCalled();
    expect(stub.saveTrackedIssuesRpc).toHaveBeenLastCalledWith(
      expect.arrayContaining([expect.objectContaining({ githubCommentId: 55, fingerprint: current.fingerprint, body: current.payload.body, severity: current.payload.severity })]), 'retry-test'
    );
    // The second attempt discovers the run marker and never submits a second review.
    expect(calls.filter((call) => call.url.endsWith('/reviews') && call.method === 'POST')).toHaveLength(1);
  });
  it.each([false, true])('keeps dropped findings eligible on a later run (reintroduced=%s)', async (reintroduced) => {
    setupGitHubMock();
    const review = cleanReview();
    review.lineComments = [{ path: 'a.ts', line: 99, side: 'RIGHT', severity: 'critical', body: 'Missing authorization allows users to change another account.' }];
    const [current] = await buildCurrentIssues({ repo: 'repo', prNumber: 42 }, 'headsha', review.lineComments);
    const prior = { ...current.payload, status: 'fixed' as const, githubCommentId: 8 };
    const { stub } = setupProcessorStub(reintroduced ? [prior] : []);
    await (makeWorkflow() as unknown as { publishReview: (r: unknown, s: unknown) => Promise<void> })
      .publishReview(llmResult(fullCoverage(), review), stub);
    expect(stub.saveTrackedIssuesRpc).toHaveBeenCalledWith(reintroduced ? [prior] : [], undefined);
  });

  it.each([false, true])('keeps the 41st finding eligible after the publication cap (reintroduced=%s)', async (reintroduced) => {
    setupGitHubMock();
    const normalFetch = mockFetch.getMockImplementation()!;
    let comments: Array<{ id: number; path: string; line: number; body: string; user: { login: string; type: string } }> = [];
    mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/pulls/42/reviews') && init?.method === 'POST') {
        comments = JSON.parse(init.body as string).comments.map((comment: { path: string; line: number; body: string }, index: number) => ({ ...comment, id: index + 100, user: { login: 'donmerge[bot]', type: 'Bot' } }));
      }
      if (url.includes('/pulls/42/comments')) return { ok: true, json: async () => comments };
      return normalFetch(url, init);
    });
    const review = cleanReview();
    review.lineComments = Array.from({ length: 41 }, (_, index) => ({
      path: 'a.ts', line: 1, side: 'RIGHT' as const, severity: 'critical' as const,
      body: `Finding ${index} allows unauthorized requests and must validate the caller.`,
      ruleId: `rule-${index}`, entityType: 'function' as const, symbolName: `save${index}`, codeSnippet: `save${index}()`,
    }));
    const input = llmResult(fullCoverage(), review);
    input.preparedFiles.filePatches = [];
    const current = await buildCurrentIssues({ repo: 'repo', prNumber: 42 }, 'headsha', review.lineComments);
    const last = current[40];
    const prior = { ...last.payload, status: 'fixed' as const, githubCommentId: 8 };
    const { stub } = setupProcessorStub(reintroduced ? [prior] : []);
    const db = { prepare: () => ({ bind: () => ({}) }), batch: vi.fn(async () => []) };
    const workflow = new CodeReviewWorkflow({} as never, { MAX_REVIEW_FILES: '50', DB: db } as never);
    await (workflow as unknown as { publishReview: (r: unknown, s: unknown, runId: undefined, ids: number[]) => Promise<void> })
      .publishReview(input, stub, undefined, [8]);
    expect(comments).toHaveLength(40);
    const saved = stub.saveTrackedIssuesRpc.mock.calls.at(-1)![0];
    expect(saved.filter((issue) => issue.githubCommentId && issue.githubCommentId !== 8)).toHaveLength(40);
    expect(saved.find((issue) => issue.id === last.payload.id)).toEqual(reintroduced ? prior : undefined);
  });

  it('matches only one finding to a fixed issue when two share a logical key', async () => {
    setupGitHubMock();
    const normalFetch = mockFetch.getMockImplementation()!;
    let comments: unknown[] = [];
    mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/pulls/42/reviews') && init?.method === 'POST') {
        comments = JSON.parse(init.body as string).comments.map((comment: object) => ({ ...comment, id: 55, user: { login: 'donmerge[bot]', type: 'Bot' } }));
      }
      if (url.includes('/pulls/42/comments')) return { ok: true, json: async () => comments };
      return normalFetch(url, init);
    });
    const review = cleanReview();
    const common = { path: 'a.ts', side: 'RIGHT' as const, severity: 'critical' as const, ruleId: 'auth-rule', entityType: 'function' as const, symbolName: 'save', body: 'Missing authorization allows unauthorized access to protected resources.' };
    review.lineComments = [{ ...common, line: 99, codeSnippet: 'old input' }, { ...common, line: 1, codeSnippet: 'new input' }];
    const current = await buildCurrentIssues({ repo: 'repo', prNumber: 42 }, 'headsha', review.lineComments);
    const prior = { ...current[0].payload, fingerprint: 'old-fingerprint', status: 'fixed' as const, githubCommentId: 8 };
    const { stub } = setupProcessorStub([prior]);
    const db = { prepare: () => ({ bind: () => ({}) }), batch: vi.fn(async () => []) };
    const workflow = new CodeReviewWorkflow({} as never, { MAX_REVIEW_FILES: '50', DB: db } as never);
    await (workflow as unknown as { publishReview: (r: unknown, s: unknown, runId: undefined, ids: number[]) => Promise<void> })
      .publishReview(llmResult(fullCoverage(), review), stub, undefined, [8]);
    expect(comments).toHaveLength(1);
    const saved = stub.saveTrackedIssuesRpc.mock.calls.at(-1)![0];
    expect(saved).toContainEqual(prior);
    expect(saved).toContainEqual(expect.objectContaining({ fingerprint: current[1].fingerprint, githubCommentId: 55 }));
  });

  it('does not republish an open finding sharing a logical key with a reintroduced one', async () => {
    setupGitHubMock();
    const normalFetch = mockFetch.getMockImplementation()!;
    let comments: unknown[] = [];
    mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/pulls/42/reviews') && init?.method === 'POST') {
        comments = JSON.parse(init.body as string).comments.map((comment: object) => ({ ...comment, id: 55, user: { login: 'donmerge[bot]', type: 'Bot' } }));
      }
      if (url.includes('/pulls/42/comments')) return { ok: true, json: async () => comments };
      return normalFetch(url, init);
    });
    const review = cleanReview();
    const common = { path: 'a.ts', line: 1, side: 'RIGHT' as const, severity: 'critical' as const, ruleId: 'auth-rule', entityType: 'function' as const, symbolName: 'save', body: 'Missing authorization allows unauthorized access to protected resources.' };
    review.lineComments = [
      { ...common, codeSnippet: 'same input' },
      { ...common, line: 2, body: 'Missing validation allows a different unauthorized update.', codeSnippet: 'same input' },
    ];
    const input = llmResult(fullCoverage(), review);
    input.preparedFiles.filePatches = [];
    const current = await buildCurrentIssues({ repo: 'repo', prNumber: 42 }, 'headsha', review.lineComments);
    const fixed = { ...current[0].payload, status: 'fixed' as const, githubCommentId: 8 };
    const open = { ...current[1].payload, status: 'open' as const, githubCommentId: 9 };
    const { stub } = setupProcessorStub([fixed, open]);
    const db = { prepare: () => ({ bind: () => ({}) }), batch: vi.fn(async () => []) };
    const workflow = new CodeReviewWorkflow({} as never, { MAX_REVIEW_FILES: '50', DB: db } as never);
    await (workflow as unknown as { publishReview: (r: unknown, s: unknown, runId: undefined, ids: number[]) => Promise<void> })
      .publishReview(input, stub, undefined, [8, 9]);
    expect(comments).toHaveLength(1);
    const saved = stub.saveTrackedIssuesRpc.mock.calls.at(-1)![0];
    expect(saved).toContainEqual(expect.objectContaining({ id: fixed.id, githubCommentId: 55 }));
    expect(saved).toContainEqual(expect.objectContaining({ id: open.id, githubCommentId: 9 }));
  });

  it('does not persist tracking transitions when marker lookup fails before posting', async () => {
    setupGitHubMock();
    const normalFetch = mockFetch.getMockImplementation()!;
    mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/pulls/42/reviews?') && (init?.method ?? 'GET') === 'GET') {
        throw new Error('marker lookup unavailable');
      }
      return normalFetch(url, init);
    });
    const { stub } = setupProcessorStub([createTrackedIssue({ filePath: 'a.ts', status: 'open' })]);
    await expect((makeWorkflow() as unknown as {
      publishReview: (r: unknown, s: unknown, runId: string) => Promise<void>;
    }).publishReview(llmResult(fullCoverage(), cleanReview()), stub, 'run-1')).rejects.toThrow();
    expect(stub.saveTrackedIssuesRpc).not.toHaveBeenCalled();
  });

  it('clean review + full coverage does not treat an absent finding as fixed', async () => {
    const calls = setupGitHubMock();
    const openIssue = createTrackedIssue({ filePath: 'a.ts', status: 'open' });
    const { stub, saved } = setupProcessorStub([openIssue]);

    const workflow = new CodeReviewWorkflow({} as never, { MAX_REVIEW_FILES: '50', DONMERGE_POST_FIXED_REPLIES: 'true' } as never);
    const fenced = Object.assign(stub, { reservePublication: vi.fn(async () => true) });
    await (workflow as unknown as {
      publishReview: (r: unknown, s: unknown, runId: string) => Promise<void>;
    }).publishReview(llmResult(fullCoverage(), cleanReview()), fenced, 'run-omission');
    expect(calls.some((call) => call.method === 'POST' && call.url.includes('/comments') && JSON.stringify(call.body).includes('Fixed!'))).toBe(false);

    const checkPatch = calls.find(
      (c) => c.url.includes('/check-runs/777') && c.method === 'PATCH'
    );
    expect(checkPatch?.body).toMatchObject({ status: 'completed', conclusion: 'success' });

    const lastSave = saved[saved.length - 1] ?? [];
    const storedOpen = lastSave.find((i) => i.id === openIssue.id);
    expect(storedOpen?.status).toBe('open');
  });

  it('full coverage does NOT auto-resolve issues in files outside the reviewed scope (policy-excluded)', async () => {
    const calls = setupGitHubMock();
    // b.ts is NOT in filePatches (e.g. excluded by .donmerge policy)
    const excludedIssue = createTrackedIssue({ filePath: 'b.ts', status: 'open' });
    const { stub, saved } = setupProcessorStub([excludedIssue]);

    await (makeWorkflow() as unknown as {
      publishReview: (r: unknown, s: unknown, runId?: string) => Promise<void>;
    }).publishReview(llmResult(fullCoverage(), cleanReview()), stub);

    const checkPatch = calls.find(
      (c) => c.url.includes('/check-runs/777') && c.method === 'PATCH'
    );
    expect(checkPatch?.body).toMatchObject({ conclusion: 'success' });

    const lastSave = saved[saved.length - 1] ?? [];
    const stored = lastSave.find((i) => i.id === excludedIssue.id);
    expect(stored?.status).toBe('open'); // never assessed → never auto-fixed
  });

  it('clean review + PARTIAL coverage → neutral check, unmatched open issue stays open', async () => {
    const calls = setupGitHubMock();
    const openIssue = createTrackedIssue({ filePath: 'b.ts', status: 'open' });
    const { stub, saved } = setupProcessorStub([openIssue]);

    await (makeWorkflow() as unknown as {
      publishReview: (r: unknown, s: unknown) => Promise<void>;
    }).publishReview(llmResult(partialCoverage(), cleanReview()), stub);

    const checkPatch = calls.find(
      (c) => c.url.includes('/check-runs/777') && c.method === 'PATCH'
    );
    expect(checkPatch?.body).toMatchObject({ status: 'completed', conclusion: 'neutral' });
    expect((checkPatch?.body as { output: { text: string } }).output.text).toContain(
      'Coverage: partial'
    );

    // Absence of the finding is NOT evidence of a fix on a partial run.
    const lastSave = saved[saved.length - 1] ?? [];
    const storedOpen = lastSave.find((i) => i.id === openIssue.id);
    expect(storedOpen?.status).toBe('open');
  });

  it('blocking findings → failure even with partial coverage', async () => {
    const calls = setupGitHubMock();
    const { stub } = setupProcessorStub([]);

    await (makeWorkflow() as unknown as {
      publishReview: (r: unknown, s: unknown) => Promise<void>;
    }).publishReview(llmResult(partialCoverage(), blockingReview()), stub);

    const checkPatch = calls.find(
      (c) => c.url.includes('/check-runs/777') && c.method === 'PATCH'
    );
    expect(checkPatch?.body).toMatchObject({ status: 'completed', conclusion: 'failure' });
  });

  it('PR description records the partial-scope caveat', async () => {
    const calls = setupGitHubMock();
    const { stub } = setupProcessorStub([]);

    await (makeWorkflow() as unknown as {
      publishReview: (r: unknown, s: unknown) => Promise<void>;
    }).publishReview(llmResult(partialCoverage(), cleanReview()), stub);

    const prPatch = calls.find(
      (c) => c.url.endsWith('/repos/owner/repo/pulls/42') && c.method === 'PATCH'
    );
    const body = (prPatch?.body as { body: string }).body;
    expect(body).toContain('### 📊 Coverage');
    expect(body).toContain('Coverage: partial');
    // The author's own description is preserved ahead of the DonMerge block.
    expect(body.startsWith('PR description')).toBe(true);
  });
});

// ─── prepareFiles: snapshot discovery + no double config load (002-U1/005-U1) ─

describe('prepareFiles', () => {
  it('uses the destination repository policy for a fork while reading head metadata at the fork commit', async () => {
    const calls: string[] = [];
    const forkPr = { title: 'Fork change', changed_files: 2,
      head: { sha: 'forksha', repo: { full_name: 'contributor/repo' } },
      base: { ref: 'develop', sha: 'basesha', repo: { full_name: 'owner/repo' } } };
    mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      calls.push(url);
      if (url.includes('/compare/')) return { ok: true, json: async () => ({ status: 'ahead' }) };
      if (url.endsWith('/check-runs') && init?.method === 'POST') return { ok: true, json: async () => ({ id: 777 }) };
      if (url.includes('/pulls/42/files')) return filesResponse([
        { filename: 'src/keep.ts', patch: '@@ -1 +1 @@\n+kept' },
        { filename: 'src/skip.ts', patch: '@@ -1 +1 @@\n+excluded' },
      ]);
      if (url.includes('/pulls/42')) return { ok: true, json: async () => forkPr };
      const parsed = new URL(url), ref = parsed.searchParams.get('ref');
      let content: string | null = null;
      if (url.includes('/contents/.donmerge')) content = ref === 'basesha'
        ? 'exclude: [src/skip.ts]\nskills:\n  - path: REVIEW.md\n' : 'exclude: [src/keep.ts]\n';
      if (url.includes('/contents/REVIEW.md')) content = ref === 'basesha' ? 'BASE_SKILL_MARKER' : 'FORK_SKILL_MARKER';
      if (url.includes('/contents/AGENTS.md')) content = ref === 'basesha' ? 'BASE_GUIDE_MARKER' : 'FORK_GUIDE_MARKER';
      if (url.includes('/contents/README.md')) content = ref === 'forksha' ? 'HEAD_README_MARKER' : 'BASE_README_MARKER';
      if (content === null) return { ok: false, status: 404, text: async () => 'not found' };
      return { ok: true, json: async () => ({ encoding: 'base64', content: btoa(content) }) };
    });
    const workflow = makeWorkflow() as unknown as {
      fetchPrData: (p: unknown) => Promise<WorkflowPrData>;
      prepareFiles: (p: unknown) => Promise<WorkflowPreparedFiles>;
    };
    const snapshot = await workflow.fetchPrData({ owner: 'owner', repo: 'repo', prNumber: 42, githubToken: 'token', retrigger: false });
    const prepared = await workflow.prepareFiles(snapshot);
    const dto = prepared.donmerge!;
    const prompt = buildReviewPrompt({ owner: 'owner', repo: 'repo', prNumber: 42, retrigger: false,
      diffText: prepared.diffText, repoContext: prepared.repoContext },
      { donmergeResolved: { config: dto.config, skillsContent: new Map(dto.skills), skillsErrors: new Map(dto.skillErrors) } });
    expect(prepared.filePatches.map(file => file.filename)).toEqual(['src/keep.ts']);
    expect(prepared.coverage).toMatchObject({ baseSha: 'basesha', headSha: 'forksha' });
    expect(prompt).toContain('BASE_GUIDE_MARKER');
    expect(prompt).toContain('BASE_SKILL_MARKER');
    expect(prompt).toContain('HEAD_README_MARKER');
    expect(prompt).not.toContain('FORK_GUIDE_MARKER');
    expect(calls.filter(url => url.includes('/contents/')).every(url => url.includes('/repos/owner/repo/'))).toBe(true);
    expect(calls.find(url => url.includes('/contents/.donmerge'))).toContain('ref=basesha');
    expect(calls.find(url => url.includes('/contents/README.md'))).toContain('ref=forksha');
  });

  it('stops after file discovery if the destination advances', async () => {
    const calls: string[] = [];
    mockFetch.mockImplementation(async (url: string) => {
      calls.push(url);
      if (url.includes('/pulls/42/files')) return filesResponse([{ filename: 'a.ts', patch: '+x' }]);
      if (url.includes('/pulls/42')) return { ok: true, json: async () => ({ head: { sha: 'headsha' }, base: { ref: 'main', sha: 'newbase' } }) };
      return { ok: false, status: 404, text: async () => 'not found' };
    });
    await expect((makeWorkflow() as unknown as { prepareFiles: (p: unknown) => Promise<WorkflowPreparedFiles> }).prepareFiles(prData())).rejects.toThrow('PR base changed');
    expect(calls.some(url => url.includes('/contents/'))).toBe(false);
  });

  it('uses a newly merged destination policy on the next snapshot and defaults when .donmerge is absent', async () => {
    let base = 'base-old';
    mockFetch.mockImplementation(async (url: string) => {
      if (url.includes('/pulls/42/files')) return filesResponse([
        { filename: 'a.ts', patch: '@@ -1 +1 @@\n+a' },
        { filename: 'b.ts', patch: '@@ -1 +1 @@\n+b' },
      ]);
      if (url.includes('/pulls/42')) return { ok: true, json: async () => ({ head: { sha: 'headsha' }, base: { ref: 'main', sha: base } }) };
      const ref = new URL(url).searchParams.get('ref');
      let content: string | null = null;
      if (url.includes('/contents/.donmerge') && ref !== 'base-empty') content = ref === 'base-old'
        ? 'exclude: [b.ts]\nskills:\n  - path: REVIEW.md\n'
        : 'exclude: [a.ts]\nskills:\n  - path: REVIEW.md\n';
      if (url.includes('/contents/REVIEW.md')) content = ref === 'base-old' ? 'old rule' : 'new rule';
      if (content === null) return { ok: false, status: 404, text: async () => 'not found' };
      return { ok: true, json: async () => ({ encoding: 'base64', content: btoa(content) }) };
    });
    const workflow = makeWorkflow() as unknown as { prepareFiles: (p: unknown) => Promise<WorkflowPreparedFiles> };
    const before = await workflow.prepareFiles({ ...prData(), baseSha: base, changedFilesCount: 2 });
    base = 'base-new';
    const after = await workflow.prepareFiles({ ...prData(), baseSha: base, changedFilesCount: 2 });
    base = 'base-empty';
    const defaults = await workflow.prepareFiles({ ...prData(), baseSha: base, changedFilesCount: 2 });
    expect(before.filePatches.map(file => file.filename)).toEqual(['a.ts']);
    expect(before.donmerge?.skills).toContainEqual(['REVIEW.md', 'old rule']);
    expect(after.filePatches.map(file => file.filename)).toEqual(['b.ts']);
    expect(after.donmerge?.skills).toContainEqual(['REVIEW.md', 'new rule']);
    expect(defaults.donmerge).toBeUndefined();
    expect(defaults.filePatches.map(file => file.filename)).toEqual(['a.ts', 'b.ts']);
  });
  it('does not inherit prior coverage when a declared policy file is absent', async () => {
    mockFetch.mockImplementation(async (url: string) => {
      if (url.includes('/pulls/42/files')) return filesResponse([{ filename: 'a.ts', patch: '@@ -1 +1 @@\n+new' }]);
      if (url.includes('/pulls/42/comments')) return { ok: true, json: async () => [] };
      if (url.includes('/pulls/42')) return { ok: true, json: async () => ({ head: { sha: 'headsha' }, base: { ref: 'main', sha: 'basesha' } }) };
      if (url.includes('/contents/.donmerge')) return { ok: true, json: async () => ({ encoding: 'base64', content: btoa('skills:\n  - path: RULES.md\n') }) };
      return { ok: false, status: 404, text: async () => 'not found' };
    });
    const db = { prepare: vi.fn() };
    const workflow = new CodeReviewWorkflow({} as never, { MAX_REVIEW_FILES: '50', DB: db } as never);
    const prepared = await (workflow as unknown as { prepareFiles: (p: unknown) => Promise<WorkflowPreparedFiles> })
      .prepareFiles({ ...prData(), retrigger: true, changedFilesCount: 1 });
    expect(prepared.donmerge?.skillErrors).toEqual([['RULES.md', 'File not found']]);
    expect(prepared.filePatches).toHaveLength(1);
    expect(db.prepare).not.toHaveBeenCalled();
  });

  it.each([
    ['legacy full review without clean marker', 0, false, 'ahead', ['a.ts', 'b.ts'], false],
    ['uncertain later publication after D1 failure', 1, true, 'ahead', ['a.ts', 'b.ts'], false],
    ['clean linear advance', 1, false, 'ahead', ['b.ts'], true],
    ['clean baseline followed by divergent force push', 1, false, 'diverged', ['a.ts', 'b.ts'], false],
    ['clean baseline followed by rollback', 1, false, 'behind', ['a.ts', 'b.ts'], false],
  ] as const)('selects the correct files for %s', async (_label, eligible, uncertain, status, expectedFiles, incremental) => {
    const calls: string[] = [];
    mockFetch.mockImplementation(async (url: string) => {
      calls.push(url);
      if (url.includes('/pulls/42/files')) return filesResponse([
        { filename: 'a.ts', patch: '@@ -1 +1 @@\n+a' },
        { filename: 'b.ts', patch: '@@ -1 +1 @@\n+b' },
      ]);
      if (url.includes('/compare/')) return { ok: true, json: async () => ({
        status, merge_base_commit: { sha: status === 'ahead' ? 'previous-head' : 'other-base' },
        files: [{ filename: 'b.ts', patch: '@@ -1 +1 @@\n+b' }],
      }) };
      if (url.includes('/pulls/42/comments')) return { ok: true, json: async () => [] };
      if (url.includes('/pulls/42')) return { ok: true, json: async () => ({ head: { sha: 'headsha' }, base: { ref: 'main', sha: 'basesha' } }) };
      return { ok: false, status: 404, text: async () => 'not found' };
    });
    const db = { prepare: () => ({ bind: () => ({ first: async () => ({
      base_ref: 'main', base_sha: 'basesha', last_reviewed_sha: 'previous-head', full_coverage: 1,
      incremental_eligible: eligible,
    }) }) }) };
    const { owner, repo } = prData();
    const workflow = new CodeReviewWorkflow({} as never, { MAX_REVIEW_FILES: '50', DB: db, DONMERGE_RISK_LABEL_REPOS: `${owner}/${repo}` } as never);
    const processor = { isIncrementalBaselineUncertain: vi.fn(async () => uncertain) };
    const prepared = await (workflow as unknown as { prepareFiles: (p: unknown, s: unknown, id: string) => Promise<WorkflowPreparedFiles & { pathRisk?: PathRisk }> })
      .prepareFiles({ ...prData(), retrigger: true, changedFilesCount: 2 }, processor, 'run');
    expect(prepared.filePatches.map(file => file.filename)).toEqual(expectedFiles);
    expect(Boolean(prepared.coverage.incrementalSince)).toBe(incremental);
    // Reviewing only the new files is not GitHub failing to list the rest.
    expect(decideMergeRisk({ paths: prepared.pathRisk!, review: { approved: true }, coverage: prepared.coverage }).level).toBe(2);
    expect(calls.some(url => url.includes('/compare/'))).toBe(eligible === 1 && !uncertain);
  });

  function makeEnv() {
    return { MAX_REVIEW_FILES: '50' } as never;
  }

  function filesResponse(files: Array<{ filename: string; patch?: string }>) {
    return { ok: true, json: async () => files };
  }

  it('discovers all pages, plans the prompt set and loads .donmerge exactly once', async () => {
    const prFilePages = [
      filesResponse(
        Array.from({ length: 2 }, (_, i) => ({
          filename: `src/f${i}.ts`,
          patch: `@@ -1 +1 @@\n+change ${i}`,
        }))
      ),
    ];
    const calls: string[] = [];
    mockFetch.mockImplementation(async (url: string) => {
      calls.push(url as string);
      if (url.includes('/pulls/42/files')) return prFilePages[0];
      if (url.includes('/repos/owner/repo/pulls/42') && !url.includes('/reviews')) {
        return { ok: true, json: async () => ({ head: { sha: 'headsha' }, base: { ref: 'main', sha: 'basesha' } }) };
      }
      if (url.includes('contents/')) {
        if (url.includes('contents/.donmerge')) {
          return { ok: true, json: async () => ({ encoding: 'base64', content: btoa('exclude: ["dist/**"]\nskills:\n  - path: REVIEW.md\ninstructions: be strict about concurrency') }) };
        }
        if (url.includes('contents/REVIEW.md')) {
          return { ok: true, json: async () => ({ encoding: 'base64', content: btoa('# project review notes') }) };
        }
        return { ok: false, status: 404, text: async () => 'nf' };
      }
      return { ok: true, json: async () => ({}) };
    });

    const dto = {
      config: {
        version: '1',
        exclude: ['dist/**'],
        skills: [{ path: 'REVIEW.md', description: 'notes' }],
        instructions: 'be strict about concurrency',
      },
      skills: [['REVIEW.md', '# project review notes']],
      skillErrors: [],
    };
    const pr = { ...prData(), donmerge: dto };

    const prepared = await (makeWorkflow() as unknown as {
      prepareFiles: (p: unknown) => Promise<WorkflowPreparedFiles>;
    }).prepareFiles(pr);

    // Full scope: both files reviewed, coverage complete
    expect(prepared.coverage.scopeComplete).toBe(true);
    expect(prepared.coverage.reviewedCount).toBe(2);
    expect(prepared.diffText).toContain('src/f0.ts');
    // Skills rehydrated from the DTO — no second .donmerge fetch
    expect(prepared.donmerge?.skills).toContainEqual(['REVIEW.md', '# project review notes']);
    const donmergeFetches = calls.filter((u) => u.includes('contents/.donmerge'));
    expect(donmergeFetches).toHaveLength(1);
    expect(donmergeFetches[0]).toContain('ref=basesha');
    // Policy exclude honored through the plan
    expect(typeof prepared.donmerge?.config.instructions).toBe('string');
  });

  it('throws non-retryable when the PR head moves during discovery', async () => {
    mockFetch.mockImplementation(async (url: string) => {
      if (url.includes('/pulls/42/files')) {
        return filesResponse([{ filename: 'a.ts', patch: '@@ -1 +1 @@\n+x' }]);
      }
      if (url.includes('/repos/owner/repo/pulls/42') && !url.includes('/reviews')) {
        // The PR moved after step 1 cached headSha
        return { ok: true, json: async () => ({ head: { sha: 'NEWHEAD' } }) };
      }
      return { ok: true, json: async () => ({}) };
    });

    await expect(
      (makeWorkflow() as unknown as {
        prepareFiles: (p: unknown) => Promise<WorkflowPreparedFiles>;
      }).prepareFiles({ ...prData() })
    ).rejects.toThrow(/PR head changed/);
  });

  it('stops before publishing if the destination commit changes', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({
      head: { sha: 'headsha' }, base: { ref: 'main', sha: 'newbase' },
    }) });
    const { stub } = setupProcessorStub([]);
    await expect((makeWorkflow() as unknown as {
      publishReview: (r: unknown, s: unknown) => Promise<void>;
    }).publishReview(llmResult(fullCoverage(), cleanReview()), stub)).rejects.toThrow('PR base changed');
    expect(stub.saveTrackedIssuesRpc).not.toHaveBeenCalled();
  });

  it('fails the review when policy cannot be read', async () => {
    mockFetch.mockImplementation(async (url: string) => {
      if (url.includes('/pulls/42/files')) return filesResponse([{ filename: 'a.ts', patch: '+x' }]);
      if (url.includes('/pulls/42')) return { ok: true, json: async () => ({ head: { sha: 'headsha' }, base: { ref: 'main', sha: 'basesha' } }) };
      return { ok: false, status: 403, text: async () => 'forbidden' };
    });
    await expect((makeWorkflow() as unknown as {
      prepareFiles: (p: unknown) => Promise<WorkflowPreparedFiles>;
    }).prepareFiles(prData())).rejects.toThrow('403');
  });

  it('uses destination policy and skills even when the PR changes them', async () => {
    const calls: string[] = [];
    mockFetch.mockImplementation(async (url: string) => {
      calls.push(url);
      if (url.includes('/pulls/42/files')) return filesResponse([
        { filename: 'src/f0.ts', patch: '@@ -1 +1 @@\n+changed' },
        { filename: 'src/f1.ts', patch: '@@ -1 +1 @@\n+excluded' },
      ]);
      if (url.includes('/pulls/42')) return { ok: true, json: async () => ({
        head: { sha: 'headsha' }, base: { ref: 'main', sha: 'basesha' },
      }) };
      const parsed = new URL(url);
      const ref = parsed.searchParams.get('ref');
      let content: string | null = null;
      if (url.includes('/contents/.donmerge')) content = ref === 'basesha'
        ? 'exclude: [src/f1.ts]\nskills:\n  - path: REVIEW.md\n'
        : 'exclude: []\n';
      if (url.includes('/contents/REVIEW.md')) content = ref === 'basesha' ? 'Base skill' : 'Head skill';
      if (url.includes('/contents/AGENTS.md')) content = ref === 'basesha' ? 'Base policy' : 'Head policy';
      if (content === null) return { ok: false, status: 404, text: async () => 'not found' };
      return { ok: true, json: async () => ({ encoding: 'base64', content: btoa(content!) }) };
    });
    const prepared = await (makeWorkflow() as unknown as {
      prepareFiles: (p: unknown) => Promise<WorkflowPreparedFiles>;
    }).prepareFiles({ ...prData(), changedFilesCount: 2 });
    expect(prepared.diffText).toContain('src/f0.ts');
    expect(prepared.diffText).not.toContain('src/f1.ts');
    expect(prepared.donmerge?.skills).toContainEqual(['REVIEW.md', 'Base skill']);
    expect(prepared.repoContext).toMatchObject({ agents: 'Base policy' });
    expect(prepared.coverage).toMatchObject({ baseSha: 'basesha', headSha: 'headsha', excludedPolicyCount: 1 });
    expect(calls.find(url => url.includes('/contents/REVIEW.md'))).toContain('ref=basesha');
  });

  it('partial planning marks coverage partial when the budget drops files', async () => {
    mockFetch.mockImplementation(async (url: string) => {
      if (url.includes('/pulls/42/files')) {
        return filesResponse(
          Array.from({ length: 7 }, (_, i) => ({
            filename: `f${i}.ts`,
            patch: '@@ -1 +1 @@\n+' + 'x'.repeat(200),
          }))
        );
      }
      if (url.includes('/repos/owner/repo/pulls/42') && !url.includes('/reviews')) {
        return { ok: true, json: async () => ({ head: { sha: 'headsha' }, base: { ref: 'main', sha: 'basesha' } }) };
      }
      if (url.includes('contents/')) {
        return { ok: false, status: 404, text: async () => 'nf' };
      }
      return { ok: true, json: async () => ({}) };
    });

    // maxFiles=2 per prompt × 3 default chunks = 6 files; the 7th stays out
    const pr = { ...prData(), maxFiles: 2, changedFilesCount: 7 };
    const prepared = await (makeWorkflow() as unknown as {
      prepareFiles: (p: unknown) => Promise<WorkflowPreparedFiles & { reviewChunks?: string[][] }>;
    }).prepareFiles(pr);

    expect(prepared.coverage.scopeComplete).toBe(false);
    expect(prepared.coverage.reviewedCount).toBe(6);
    expect(prepared.coverage.pendingCount).toBe(1);
    expect(prepared.filePatches).toHaveLength(6);
    expect(prepared.reviewChunks).toEqual([['f0.ts', 'f1.ts'], ['f2.ts', 'f3.ts'], ['f4.ts', 'f5.ts']]);
  });
});
