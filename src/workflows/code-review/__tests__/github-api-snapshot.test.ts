/**
 * Tests for the snapshot/coverage additions to github-api.ts (plans 002 + 005-U1).
 *
 * - fetchAllPrFiles paginates the whole file list and flags the 3000-file cap
 * - fetchPrHeadSha reads the live PR head
 * - completeCheckRun reports neutral (not green) for partial-scope reviews
 * - fetchRepoContext reads at an explicit ref with deterministic per-key priority
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

import {
  completeCheckRun,
  fetchAllPrFiles,
  fetchPrHeadSha,
  fetchPrFilesBetween,
  fetchRepoContext,
  fetchRepoFile,
  resolveFixedComments,
  withdrawnReplyBody,
  WITHDRAWN_REPLY_MARKER,
  parseOldSideRanges,
  parseNewSideRanges,
  fetchChangedRangesSince,
  dismissStaleChangeRequests,
} from '../github-api';
import type { CoverageManifest } from '../review-coverage';

beforeEach(() => {
  vi.clearAllMocks();
});

function jsonResponse(body: unknown) {
  return { ok: true, json: () => Promise.resolve(body) };
}

function fileEntry(filename: string, patch = '@@ -1 +1 @@\n+x') {
  return { filename, patch };
}

describe('incremental comparisons', () => {
  it.each([
    ['diverged', { status: 'diverged', merge_base_commit: { sha: 'older' }, files: [fileEntry('a.ts')] }],
    ['rewound', { status: 'behind', merge_base_commit: { sha: 'head' }, files: [] }],
    ['missing files', { status: 'ahead', merge_base_commit: { sha: 'base' } }],
    ['missing ancestry', { status: 'ahead', files: [] }],
    ['file limit', { status: 'ahead', merge_base_commit: { sha: 'base' }, files: Array.from({ length: 300 }, (_, i) => fileEntry(`f${i}`)) }],
  ])('rejects %s', async (_name, response) => {
    mockFetch.mockResolvedValueOnce(jsonResponse(response));
    expect((await fetchPrFilesBetween('owner', 'repo', 'base', 'head', 'token')).usable).toBe(false);
  });

  it('accepts a complete linear comparison', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ status: 'ahead', merge_base_commit: { sha: 'base' }, files: [fileEntry('a.ts')] }));
    expect(await fetchPrFilesBetween('owner', 'repo', 'base', 'head', 'token')).toEqual({ files: [fileEntry('a.ts')], usable: true });
  });
});

it('loads review policy from base and project metadata from head', async () => {
  mockFetch.mockImplementation(async (url: string) => {
    const parsed = new URL(url);
    const path = parsed.pathname.split('/').pop();
    const ref = parsed.searchParams.get('ref');
    return jsonResponse({ encoding: 'base64', content: btoa(`${path} at ${ref}`) });
  });
  const context = await fetchRepoContext('owner', 'repo', 'head', 'token', 'base');
  expect(context.agents).toBe('AGENTS.md at base');
  expect(context.claude).toBe('CLAUDE.md at base');
  expect(context.packageJson).toBe('package.json at head');
  expect(context.readme).toBe('README.md at head');
});

describe('resolveFixedComments', () => {
  const comment = { id: 21, path: 'a.ts', line: 1, body: 'issue', resolved: false, threadId: 'PRRT_1' };
  const resolvedThread = () => jsonResponse({ data: { resolveReviewThread: { thread: { isResolved: true } } } });

  it('resolves the thread via GraphQL and replies once with the head commit', async () => {
    mockFetch.mockImplementation(async (url: string) =>
      url.endsWith('/graphql') ? resolvedThread() : jsonResponse({ id: 99 })
    );
    const resolved = await resolveFixedComments('owner', 'repo', 9, [comment], 'abcdef1234', 'token', async () => true);
    expect([...resolved]).toEqual([21]);
    const [mutationUrl, mutationInit] = mockFetch.mock.calls[0];
    expect(mutationUrl).toBe('https://api.github.com/graphql');
    expect(JSON.parse(mutationInit.body).variables).toEqual({ threadId: 'PRRT_1' });
    const [replyUrl, replyInit] = mockFetch.mock.calls[1];
    expect(replyUrl).toContain('/pulls/9/comments');
    expect(JSON.parse(replyInit.body)).toMatchObject({ in_reply_to: 21 });
    expect(JSON.parse(replyInit.body).body).toContain('abcdef1');
  });

  it('uses a custom reply body for withdrawn threads', async () => {
    mockFetch.mockImplementation(async (url: string) =>
      url.endsWith('/graphql') ? resolvedThread() : jsonResponse({ id: 99 })
    );
    await resolveFixedComments('owner', 'repo', 9, [comment], 'abcdef1234', 'token', async () => true,
      () => withdrawnReplyBody('abcdef1234', 'validate() rejects it; ping @mauroziux'));
    const body = JSON.parse(mockFetch.mock.calls[1][1].body).body as string;
    expect(body.startsWith(WITHDRAWN_REPLY_MARKER)).toBe(true);
    expect(body).toContain('abcdef1');
    expect(body).toContain('validate() rejects it');
    // never pings anyone
    expect(body).not.toMatch(/@mauroziux/);
  });

  it('does not report or acknowledge a thread GitHub did not resolve', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ errors: [{ message: 'forbidden' }] }));
    const resolved = await resolveFixedComments('owner', 'repo', 9, [comment], 'head', 'token');
    expect(resolved.size).toBe(0);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('skips comments without a thread id or already resolved', async () => {
    const resolved = await resolveFixedComments('owner', 'repo', 9, [
      { ...comment, threadId: undefined },
      { ...comment, id: 22, resolved: true },
    ], 'head', 'token');
    expect(resolved.size).toBe(0);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('never reposts the acknowledgement after an ambiguous transport failure', async () => {
    mockFetch.mockImplementation(async (url: string) => {
      if (url.endsWith('/graphql')) return resolvedThread();
      throw new Error('response lost');
    });
    const reserved = new Set<number>();
    const reserve = async (id: number) => {
      if (reserved.has(id)) return false;
      reserved.add(id);
      return true;
    };
    await resolveFixedComments('owner', 'repo', 9, [comment], 'head', 'token', reserve);
    await resolveFixedComments('owner', 'repo', 9, [comment], 'head', 'token', reserve);
    const replies = mockFetch.mock.calls.filter(([url]) => String(url).includes('/comments'));
    expect(replies).toHaveLength(1);
  });

  it('still reports a resolved thread when the reply reservation throws', async () => {
    mockFetch.mockResolvedValue(resolvedThread());
    const resolved = await resolveFixedComments('owner', 'repo', 9, [comment], 'head', 'token', async () => {
      throw new Error('DO unavailable');
    });
    expect(resolved.has(21)).toBe(true);
  });

  it('does not reply again when a prior acknowledgement exists', async () => {
    mockFetch.mockResolvedValue(resolvedThread());
    await resolveFixedComments('owner', 'repo', 9, [{ ...comment, resolutionReplyId: 5 }], 'head', 'token', async () => true);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('resolves but does not reply without a reservation', async () => {
    mockFetch.mockResolvedValue(resolvedThread());
    const resolved = await resolveFixedComments('owner', 'repo', 9, [comment], 'head', 'token');
    expect(resolved.has(21)).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

describe('parseOldSideRanges', () => {
  it('collects deleted lines and insertion points, not context', () => {
    const patch = [
      '@@ -10,5 +10,5 @@ fn',
      ' a', // 10
      ' b', // 11
      '-c', // 12
      '+C',
      ' d', // 13
      ' e', // 14
      '@@ -40,3 +40,4 @@',
      ' x', // 40
      '+inserted', // before 41
      ' y', // 41
      ' z', // 42
      '@@ -60,0 +61,2 @@',
      '+p',
      '+q',
      '\\ No newline at end of file',
    ].join('\n');
    expect(parseOldSideRanges(patch)).toEqual([[12, 12], [41, 41], [61, 61]]);
  });
});

describe('parseNewSideRanges', () => {
  it('collects added lines and deletion points, not context', () => {
    const patch = ['@@ -10,4 +10,4 @@', ' a', '-b', '+B', ' c', '@@ -40,3 +40,2 @@', ' x', '-gone', ' y'].join('\n');
    // 11 replaced; deletion of `gone` sits before new line 41.
    expect(parseNewSideRanges(patch)).toEqual([[11, 11], [41, 41]]);
  });
});

describe('fetchChangedRangesSince', () => {
  it('keys files by current and previous name', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({
      status: 'ahead',
      files: [
        { filename: 'a.ts', status: 'modified', patch: '@@ -5,2 +5,3 @@\n x\n-y\n+Y\n+Z' },
        { filename: 'new.ts', previous_filename: 'old.ts', status: 'renamed' },
      ],
    }));
    const changed = await fetchChangedRangesSince('owner', 'repo', 'from', 'head', 'token');
    expect(changed?.get('a.ts')).toEqual({ status: 'modified', filename: 'a.ts', oldRanges: [[6, 6]] });
    expect(changed?.get('old.ts')).toMatchObject({ status: 'renamed', filename: 'new.ts' });
    expect(changed?.get('new.ts')?.oldRanges).toBeNull();
  });

  it.each([
    ['diverged history', { status: 'diverged', files: [] }],
    ['file cap', { status: 'ahead', files: Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}`, status: 'modified' })) }],
  ])('treats %s as no evidence', async (_name, response) => {
    mockFetch.mockResolvedValueOnce(jsonResponse(response));
    expect(await fetchChangedRangesSince('owner', 'repo', 'from', 'head', 'token')).toBeNull();
  });

  it('treats API errors as no evidence', async () => {
    mockFetch.mockRejectedValueOnce(new Error('boom'));
    expect(await fetchChangedRangesSince('owner', 'repo', 'from', 'head', 'token')).toBeNull();
  });
});

describe('dismissStaleChangeRequests', () => {
  it('dismisses only DonMerge CHANGES_REQUESTED reviews', async () => {
    mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/pulls/9')) return jsonResponse({ head: { sha: 'abcdef1234' } });
      if ((init?.method ?? 'GET') === 'GET') {
        return jsonResponse([
          { id: 1, state: 'CHANGES_REQUESTED', user: { login: 'donmerge[bot]', type: 'Bot' } },
          { id: 2, state: 'COMMENTED', user: { login: 'donmerge[bot]', type: 'Bot' } },
          { id: 3, state: 'CHANGES_REQUESTED', user: { login: 'alice', type: 'User' } },
          { id: 4, state: 'CHANGES_REQUESTED', user: { login: 'other[bot]', type: 'Bot' } },
        ]);
      }
      return jsonResponse({});
    });
    expect(await dismissStaleChangeRequests('owner', 'repo', 9, 'abcdef1234', 'token')).toBe(1);
    const puts = mockFetch.mock.calls.filter(([, init]) => init?.method === 'PUT');
    expect(puts).toHaveLength(1);
    expect(puts[0][0]).toContain('/pulls/9/reviews/1/dismissals');
    expect(JSON.parse(puts[0][1].body)).toMatchObject({ event: 'DISMISS' });
  });

  it('is best-effort when a dismissal is refused', async () => {
    mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/pulls/9')) return jsonResponse({ head: { sha: 'head' } });
      if ((init?.method ?? 'GET') === 'GET') {
        return jsonResponse([{ id: 1, state: 'CHANGES_REQUESTED', user: { login: 'donmerge[bot]', type: 'Bot' } }]);
      }
      return { ok: false, status: 403, text: async () => 'forbidden' };
    });
    expect(await dismissStaleChangeRequests('owner', 'repo', 9, 'head', 'token')).toBe(0);
  });

  it('dismisses nothing when the PR head moved past the reviewed commit', async () => {
    mockFetch.mockImplementation(async (url: string) =>
      url.endsWith('/pulls/9')
        ? jsonResponse({ head: { sha: 'newer' } })
        : jsonResponse([{ id: 1, state: 'CHANGES_REQUESTED', user: { login: 'donmerge[bot]', type: 'Bot' } }])
    );
    expect(await dismissStaleChangeRequests('owner', 'repo', 9, 'head', 'token')).toBe(0);
    expect(mockFetch.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
  });
});

describe('fetchAllPrFiles', () => {
  it('paginates until a short page and returns every file', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => fileEntry(`f${i}.ts`));
    const page2 = [fileEntry('last.ts')];
    mockFetch
      .mockResolvedValueOnce(jsonResponse(page1))
      .mockResolvedValueOnce(jsonResponse(page2));

    const discovery = await fetchAllPrFiles('owner', 'repo', 9, 'token', 101);

    expect(discovery.files).toHaveLength(101);
    expect(discovery.files[100].filename).toBe('last.ts');
    expect(discovery.apiFileCapReached).toBe(false);
    expect(discovery.pagesFetched).toBe(2);

    const firstUrl = mockFetch.mock.calls[0][0] as string;
    const secondUrl = mockFetch.mock.calls[1][0] as string;
    expect(firstUrl).toContain('per_page=100&page=1');
    expect(secondUrl).toContain('page=2');
  });

  it('stops when the declared changed-file count is covered', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(Array.from({ length: 100 }, (_, i) => fileEntry(`f${i}.ts`)))
    );

    const discovery = await fetchAllPrFiles('owner', 'repo', 9, 'token', 100);

    expect(discovery.files).toHaveLength(100);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('flags the API hard cap when 3000 files are reached', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(Array.from({ length: 100 }, (_, i) => fileEntry(`f${i}.ts`)))
    );

    const discovery = await fetchAllPrFiles('owner', 'repo', 9, 'token', 5_000);

    expect(discovery.files).toHaveLength(3_000);
    expect(discovery.apiFileCapReached).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(30);
  });
});

describe('fetchPrHeadSha', () => {
  it('returns the live PR head SHA', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse({ head: { sha: 'deadbeef' }, base: { ref: 'main', sha: 'cafe' } })
    );

    const sha = await fetchPrHeadSha('owner', 'repo', 9, 'token');

    expect(sha).toBe('deadbeef');
    expect(mockFetch.mock.calls[0][0] as string).toContain('/repos/owner/repo/pulls/9');
  });
});

describe('completeCheckRun with coverage', () => {
  const cleanReview = {
    approved: true,
    summary: 'Looks good',
    lineComments: [],
    criticalIssues: [],
    suggestions: [],
  };

  function partialManifest(): CoverageManifest {
    return {
      headSha: 'abc',
      changedFilesCount: 10,
      discoveredCount: 10,
      apiFileCapReached: false,
      reviewedCount: 4,
      excludedPolicyCount: 0,
      focusedOutCount: 0,
      pendingCount: 6,
      focused: false,
      focusNoMatch: false,
      diffTruncated: false,
      scopeComplete: false,
      pending: [{ path: 'f4.ts', status: 'pending-budget', reason: 'max file budget (50) reached' }],
    };
  }

  it('reports success for a clean review with complete coverage', async () => {
    mockFetch.mockResolvedValue(jsonResponse({}));

    const complete = { ...partialManifest(), scopeComplete: true, pendingCount: 0, pending: [] };
    await completeCheckRun('owner', 'repo', 1, cleanReview, 'token', [], complete);

    const body = JSON.parse((mockFetch.mock.calls[0][1] as any).body);
    expect(body.conclusion).toBe('success');
    expect(body.output.title).toContain('✅');
    expect(body.output.text).toContain('Coverage: full');
  });

  it('reports NEUTRAL, not success, for a clean review with partial coverage', async () => {
    mockFetch.mockResolvedValue(jsonResponse({}));

    await completeCheckRun('owner', 'repo', 1, cleanReview, 'token', [], partialManifest());

    const body = JSON.parse((mockFetch.mock.calls[0][1] as any).body);
    expect(body.conclusion).toBe('neutral');
    expect(body.output.title).toContain('Partial review');
    expect(body.output.text).toContain('Coverage: partial');
    expect(body.output.text).toContain('`f4.ts`');
    expect(body.output.text).toContain('does not certify the rest of the PR');
  });

  it('still reports failure when blocking findings exist, even with partial coverage', async () => {
    mockFetch.mockResolvedValue(jsonResponse({}));

    await completeCheckRun(
      'owner',
      'repo',
      1,
      {
        ...cleanReview,
        approved: false,
        criticalIssues: ['Missing idempotency key causes duplicate bookings when the webhook retries'],
      },
      'token',
      [],
      partialManifest()
    );

    const body = JSON.parse((mockFetch.mock.calls[0][1] as any).body);
    expect(body.conclusion).toBe('failure');
  });

  it('verificationPending on a full-scope clean review reports NEUTRAL, not green', async () => {
    mockFetch.mockResolvedValue(jsonResponse({}));

    const complete = { ...partialManifest(), scopeComplete: true, pendingCount: 0, pending: [] };
    await completeCheckRun(
      'owner', 'repo', 1,
      { ...cleanReview, verificationPending: true },
      'token', [], complete
    );

    const body = JSON.parse((mockFetch.mock.calls[0][1] as any).body);
    expect(body.conclusion).toBe('neutral');
    expect(body.output.title).toContain('unverified');
  });

  it('a withheld critical candidate reports neutral with an explicit explanation', async () => {
    mockFetch.mockResolvedValue(jsonResponse({}));
    const complete = { ...partialManifest(), scopeComplete: true, pendingCount: 0, pending: [] };
    await completeCheckRun('owner', 'repo', 1, { ...cleanReview, qualityFilterPending: true }, 'token', [], complete);
    const body = JSON.parse((mockFetch.mock.calls[0][1] as any).body);
    expect(body.conclusion).toBe('neutral');
    expect(body.output.title).toContain('critical candidate withheld');
    expect(body.output.text).toContain('does not certify the PR as clean');
  });

  it('keeps the historical success default when no coverage manifest is provided', async () => {
    mockFetch.mockResolvedValue(jsonResponse({}));

    await completeCheckRun('owner', 'repo', 1, cleanReview, 'token');

    const body = JSON.parse((mockFetch.mock.calls[0][1] as any).body);
    expect(body.conclusion).toBe('success');
  });
});

describe('fetchRepoContext (ref + deterministic priority)', () => {
  function contentsResponse(content: string) {
    return jsonResponse({
      content: btoa(content),
      encoding: 'base64',
    });
  }
  function notFound() {
    return { ok: false, status: 404, text: () => Promise.resolve('not found') };
  }

  it('reads context files at the requested ref', async () => {
    mockFetch.mockImplementation((_url: string, init?: RequestInit) => {
      const url = _url as string;
      if (url.includes('contents/AGENTS.md')) {
        expect(url).toContain('ref=deadbeef');
        return Promise.resolve(contentsResponse('# rules'));
      }
      return Promise.resolve(notFound());
    });

    const ctx = await fetchRepoContext('owner', 'repo', 'deadbeef', 'token');

    expect(ctx.agents).toBe('# rules');
  });

  it('prefers the highest-priority existing config per key regardless of response order', async () => {
    // .eslintrc.js responds FIRST — eslint.config.js (higher priority) must still win.
    mockFetch.mockImplementation(async (url: string) => {
      if (url.includes('contents/eslint.config.js')) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return contentsResponse('flat-config');
      }
      if (url.includes('contents/.eslintrc.js')) {
        return contentsResponse('legacy-config');
      }
      return notFound();
    });

    const ctx = await fetchRepoContext('owner', 'repo', 'deadbeef', 'token');

    expect(ctx.eslint).toBe('flat-config');
  });

  it('fetchRepoFile encodes the ref parameter', async () => {
    mockFetch.mockResolvedValue(contentsResponse('x'));

    await fetchRepoFile('owner', 'repo', 'src/a.ts', 'token', 'sha with spaces');

    const url = mockFetch.mock.calls[0][0] as string;
    expect(url).toContain('contents/src/a.ts');
    expect(url).toContain('ref=sha%20with%20spaces');
  });
});

// ─── Idempotent publication (plan 004-U4) ────────────────────────────────────

import {
  findPublishedReviewForRun,
  publishReview,
  parseReviewMarker,
} from '../github-api';
import type { ReviewResult as RR } from '../types';

function cleanReviewResult(): RR {
  return {
    approved: true,
    summary: 'Nothing blocking in the reviewed scope.',
    prSummary: {
      overview: 'o',
      keyChanges: ['k'],
      codeQuality: 'q',
      testingNotes: 't',
      riskAssessment: 'Low.',
    },
    lineComments: [],
    criticalIssues: [],
    suggestions: [],
  };
}

describe('review marker with runId', () => {
  it('marker round-trips runId and stays parseable', () => {
    const marker = parseReviewMarker('<!-- DONMERGE_REVIEW: {"headSha":"abc","runId":"run-1","baseRef":"main"} -->\n\nbody');
    expect(marker).toMatchObject({ headSha: 'abc', runId: 'run-1', baseRef: 'main' });
  });

  it('legacy markers without runId still parse (read back-compat)', () => {
    const marker = parseReviewMarker('<!-- DONMERGE_REVIEW: {"headSha":"abc","baseRef":"main"} -->');
    expect(marker?.headSha).toBe('abc');
    expect(marker?.runId).toBeUndefined();
  });
});

describe('findPublishedReviewForRun', () => {
  it('matches only the same runId AND headSha', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse([
        { body: '<!-- DONMERGE_REVIEW: {"headSha":"abc","runId":"other"} -->' },
        { body: '<!-- DONMERGE_REVIEW: {"headSha":"zzz","runId":"run-1"} -->' },
        { body: '<!-- DONMERGE_REVIEW: {"headSha":"abc","runId":"run-1"} -->' },
      ])
    );

    expect(await findPublishedReviewForRun('o', 'r', 1, 'run-1', 'abc', 't')).toBe('found');
    expect(await findPublishedReviewForRun('o', 'r', 1, 'run-2', 'abc', 't')).toBe('not-found');
    expect(await findPublishedReviewForRun('o', 'r', 1, 'run-1', 'other', 't')).toBe('not-found');
  });

  it('paginates until a short page', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse(Array.from({ length: 100 }, () => ({ body: 'x' }))))
      .mockResolvedValueOnce(jsonResponse([{ body: '<!-- DONMERGE_REVIEW: {"headSha":"abc","runId":"run-1"} -->' }]));

    expect(await findPublishedReviewForRun('o', 'r', 1, 'run-1', 'abc', 't')).toBe('found');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('scans the WHOLE list and only returns unknown past the safety ceiling', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(Array.from({ length: 100 }, () => ({ body: 'no marker here' })))
    );

    expect(await findPublishedReviewForRun('o', 'r', 1, 'run-1', 'abc', 't')).toBe('unknown');
    expect(mockFetch.mock.calls.length).toBeGreaterThanOrEqual(200);
  });

  it('finds a marker deep in the history (beyond the old 500-review hole)', async () => {
    const deepPage = Array.from({ length: 100 }, () => ({ body: 'no marker' }));
    deepPage[42] = { body: '<!-- DONMERGE_REVIEW: {"headSha":"abc","runId":"run-1"} -->' };
    mockFetch
      .mockResolvedValueOnce(jsonResponse(Array.from({ length: 100 }, () => ({ body: 'x' }))))
      .mockResolvedValueOnce(jsonResponse(Array.from({ length: 100 }, () => ({ body: 'x' }))))
      .mockResolvedValueOnce(jsonResponse(deepPage));

    expect(await findPublishedReviewForRun('o', 'r', 1, 'run-1', 'abc', 't')).toBe('found');
  });
});

describe('publishReview idempotency', () => {
  function postUrls() {
    return mockFetch.mock.calls.filter(
      ([url, init]) => (url as string).endsWith('/pulls/1/reviews') && (init as RequestInit)?.method === 'POST'
    );
  }

  it('skips the POST when this run already published (step replay)', async () => {
    mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (url.includes('/pulls/1/reviews?') && method === 'GET') {
        return jsonResponse([
          { body: '<!-- DONMERGE_REVIEW: {"headSha":"abc","runId":"run-1"} -->\n\nearlier' },
        ]);
      }
      return jsonResponse({});
    });

    const dropped = await publishReview(
      'o', 'r', 1, 'abc', cleanReviewResult(), 't',
      undefined, undefined, 'main', 'run-1'
    );

    expect(dropped).toEqual([]);
    expect(postUrls()).toHaveLength(0);
  });

  it('posts when no marker matches, and embeds runId in the body', async () => {
    mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/pulls/1/reviews?')) return jsonResponse([]);
      return jsonResponse({ id: 9 });
    });

    await publishReview(
      'o', 'r', 1, 'abc', { ...cleanReviewResult(), approved: false, criticalIssues: ['x causes y'] },
      't', undefined, undefined, 'main', 'run-1'
    );

    expect(postUrls()).toHaveLength(1);
    const body = JSON.parse((postUrls()[0][1] as RequestInit).body as string);
    expect(body.body).toContain('"runId":"run-1"');
  });

  it('refuses the POST at pre-check when the scan cannot prove absence (safety ceiling)', async () => {
    let postAttempts = 0;
    mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (url.endsWith('/pulls/1/reviews') && method === 'POST') {
        postAttempts += 1;
        return jsonResponse({ id: 1 });
      }
      // >20k reviews without our marker: past the safety ceiling.
      return jsonResponse(Array.from({ length: 100 }, () => ({ body: 'x' })));
    });

    await expect(
      publishReview(
        'o', 'r', 1, 'abc', { ...cleanReviewResult(), approved: false, criticalIssues: ['x causes y'] },
        't', undefined, undefined, 'main', 'run-1'
      )
    ).rejects.toThrow(/refusing POST/);
    expect(postAttempts).toBe(0); // never a blind POST when absence is unproven
  });

  it('reconciles an accepted-but-lost POST instead of duplicating it', async () => {
    let postAttempts = 0;
    let posted = false;
    mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (url.endsWith('/pulls/1/reviews') && method === 'POST') {
        postAttempts += 1;
        if (postAttempts === 1) {
          posted = true; // GitHub accepted it but the response was lost
          return {
            ok: false,
            status: 422,
            text: async () => JSON.stringify({ message: 'An internal error occurred, please try again.' }),
          };
        }
        throw new Error('must not POST a second time');
      }
      if (url.includes('/pulls/1/reviews?') && method === 'GET') {
        // Only AFTER the first (accepted) POST does the review exist.
        return jsonResponse(
          posted
            ? [{ body: '<!-- DONMERGE_REVIEW: {"headSha":"abc","runId":"run-1"} -->\n\nposted' }]
            : []
        );
      }
      return jsonResponse({});
    });

    await publishReview(
      'o', 'r', 1, 'abc', { ...cleanReviewResult(), approved: false, criticalIssues: ['x causes y'] },
      't', undefined, undefined, 'main', 'run-1'
    );

    expect(postAttempts).toBe(1);
  });
});

// ─── Host-side file context (plan 003-U1) ────────────────────────────────────

import { fetchFileContentsAtRef } from '../github-api';

describe('fetchFileContentsAtRef', () => {
  function okBody(content: string) {
    return jsonResponse({ content: btoa(content), encoding: 'base64' });
  }

  it('fetches at the pinned ref within file and char budgets', async () => {
    mockFetch.mockImplementation(async (url: string) => {
      if (url.includes('contents/a.ts')) {
        expect(url).toContain('ref=head1');
        return okBody('const a = 1;');
      }
      if (url.includes('contents/b.ts')) return okBody('const b = 2;');
      return { ok: false, status: 404, text: async () => 'nf' };
    });

    const files = await fetchFileContentsAtRef('o', 'r', ['a.ts', 'b.ts', 'missing.ts'], 'head1', 't', {
      maxFiles: 8,
      maxCharsPerFile: 100,
      maxCharsTotal: 1_000,
    });

    expect(files.map((f) => f.path)).toEqual(['a.ts', 'b.ts']);
  });

  it('drops files that would exceed the total budget (no partial overflow)', async () => {
    mockFetch.mockImplementation(async (url: string) => {
      if (url.includes('big1')) return okBody('x'.repeat(60));
      if (url.includes('big2')) return okBody('y'.repeat(60));
      return { ok: false, status: 404, text: async () => 'nf' };
    });

    const files = await fetchFileContentsAtRef('o', 'r', ['big1.ts', 'big2.ts'], 'head1', 't', {
      maxFiles: 8,
      maxCharsPerFile: 100,
      maxCharsTotal: 100,
    });

    expect(files).toHaveLength(1);
  });

  it('caps the number of files fetched regardless of path count', async () => {
    const requested: string[] = [];
    mockFetch.mockImplementation(async (url: string) => {
      const match = url.match(/contents\/([^?]+)/);
      if (match) requested.push(match[1]);
      return { ok: false, status: 404, text: async () => 'nf' };
    });

    await fetchFileContentsAtRef('o', 'r', ['a', 'b', 'c'], 'head1', 't', {
      maxFiles: 2,
      maxCharsPerFile: 10,
      maxCharsTotal: 100,
    });

    expect(requested).toEqual(['a', 'b']);
  });
});

describe('publishReview — unresolved ambiguous failure never POSTs twice', () => {
  it('does not POST on a durable replay while the marker remains invisible', async () => {
    let posts = 0;
    let reserved = false;
    mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/pulls/1/reviews') && init?.method === 'POST') {
        posts++;
        throw new TypeError('connection reset after acceptance');
      }
      return jsonResponse([]);
    });
    const reserve = async () => {
      if (reserved) return false;
      reserved = true;
      return true;
    };
    const invoke = () => publishReview('o', 'r', 1, 'abc',
      { ...cleanReviewResult(), approved: false, criticalIssues: ['x causes y'] },
      't', undefined, undefined, 'main', 'run-1', { tries: 1, delayMs: 0 }, reserve);
    await expect(invoke()).rejects.toThrow(/publication unresolved/);
    await expect(invoke()).rejects.toThrow(/publication unresolved/);
    expect(posts).toBe(1);
  });
  it('a not-found poll after an ambiguous failure STOPS automation (manual verification, single POST total)', async () => {
    let postAttempts = 0;
    mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (url.endsWith('/pulls/1/reviews') && method === 'POST') {
        postAttempts += 1;
        return Promise.reject(new TypeError('fetch failed: connection reset')); // transport-level loss
      }
      if (url.includes('/pulls/1/reviews?') && method === 'GET') {
        return jsonResponse([]); // marker never becomes visible in the poll window
      }
      return jsonResponse({});
    });

    await expect(
      publishReview(
        'o', 'r', 1, 'abc', { ...cleanReviewResult(), approved: false, criticalIssues: ['x causes y'] },
        't', undefined, undefined, 'main', 'run-1',
        { tries: 2, delayMs: 10 } // fast poll for the test; production default is 5×5s
      )
    ).rejects.toThrow(/manual verification required/);
    expect(postAttempts).toBe(1); // exactly one POST — absence of the marker is not proof of failure
  });
});
