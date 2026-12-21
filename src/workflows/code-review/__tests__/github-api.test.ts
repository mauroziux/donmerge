/**
 * Tests for github-api.ts
 *
 * Tests the pure logic parts (attachCommentMeta, parseCommentMeta) and
 * the public functions using mocked fetch.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock fetch globally
const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

import {
  githubFetch,
  createCheckRun,
  completeCheckRun,
  failCheckRun,
  updatePRDescription,
  publishReview,
  findInheritedCommitRefs,
  parseReviewMarker,
  buildSupersededBody,
  supersedeBaseChangedReviews,
  fetchReviewComments,
  findDonmergeReviewComment,
  fetchPreviousDonMergeComments,
} from '../github-api';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('githubFetch', () => {
  it('should make GET request with correct headers', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ data: 'test' }),
    });

    const result = await githubFetch<{ data: string }>(
      'https://api.github.com/repos/owner/repo/pulls/1',
      'ghp_token'
    );

    expect(mockFetch).toHaveBeenCalledWith('https://api.github.com/repos/owner/repo/pulls/1', {
      method: 'GET',
      headers: {
        Authorization: 'Bearer ghp_token',
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'codex-review-worker',
      },
      body: undefined,
    });
    expect(result).toEqual({ data: 'test' });
  });

  it('should make POST request with JSON body', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ id: 42 }),
    });

    const result = await githubFetch<{ id: number }>(
      'https://api.github.com/repos/owner/repo/check-runs',
      'token',
      'POST',
      { name: 'test' }
    );

    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.github.com/repos/owner/repo/check-runs',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ name: 'test' }),
      })
    );
    expect(result).toEqual({ id: 42 });
  });

  it('should throw on non-ok response', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 404,
      text: () => Promise.resolve('Not Found'),
    });

    await expect(
      githubFetch('https://api.github.com/test', 'token')
    ).rejects.toThrow('GitHub API error 404: Not Found');
  });

  it('should make PATCH request', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({}),
    });

    await githubFetch('https://api.github.com/test', 'token', 'PATCH', { body: 'update' });

    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.github.com/test',
      expect.objectContaining({ method: 'PATCH' })
    );
  });
});

describe('createCheckRun', () => {
  it('should POST to check-runs endpoint with correct payload', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ id: 12345 }),
    });

    const result = await createCheckRun('owner', 'repo', 'abc123sha', 'token');

    expect(result).toEqual({ id: 12345 });
    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.github.com/repos/owner/repo/check-runs',
      expect.objectContaining({
        method: 'POST',
      })
    );

    // Verify the body payload
    const call = mockFetch.mock.calls[0][1] as any;
    const body = JSON.parse(call.body);
    expect(body.name).toBe('DonMerge 🤠 Review');
    expect(body.head_sha).toBe('abc123sha');
    expect(body.status).toBe('in_progress');
  });
});

describe('completeCheckRun', () => {
  it('reports missing destination policy as neutral without hiding blocking findings', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
    const clean = { approved: true, summary: 'Reviewed', lineComments: [], criticalIssues: [], suggestions: [] };
    await completeCheckRun('owner', 'repo', 123, clean, 'token', [], undefined, ['RULES.md']);
    let body = JSON.parse(mockFetch.mock.calls[0][1].body as string);
    expect(body.conclusion).toBe('neutral');
    expect(body.output.text).toContain('RULES.md');
    expect(body.output.title).toContain('incomplete policy');
    await completeCheckRun('owner', 'repo', 123, { ...clean, approved: false, criticalIssues: ['SQL injection allows attackers to bypass authentication and read user data'] }, 'token', [], undefined, ['RULES.md']);
    body = JSON.parse(mockFetch.mock.calls[1][1].body as string);
    expect(body.conclusion).toBe('failure');
    expect(body.output.text).toContain('RULES.md');
  });

  it('does not label a review with missing policy as all good in the PR description', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ body: 'Original', title: 'Title' }) });
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({}) });
    await updatePRDescription('owner', 'repo', 42, { approved: true, summary: 'Reviewed', lineComments: [], criticalIssues: [], suggestions: [] }, 'token', undefined, ['RULES.md']);
    const body = JSON.parse(mockFetch.mock.calls[1][1].body as string).body;
    expect(body).toContain('Review completed with incomplete policy');
    expect(body).toContain('RULES.md');
    expect(body).not.toContain('All good, compadre!');
  });
  it('should PATCH check run with success conclusion when approved', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });

    await completeCheckRun(
      'owner', 'repo', 123, {
        approved: true,
        summary: 'Looks great!',
        lineComments: [],
        criticalIssues: [],
        suggestions: [],
      },
      'token'
    );

    const call = mockFetch.mock.calls[0][1] as any;
    const body = JSON.parse(call.body);
    expect(body.status).toBe('completed');
    expect(body.conclusion).toBe('success');
    expect(body.output.title).toContain('✅');
  });

  it('should PATCH check run with failure conclusion when not approved', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });

    await completeCheckRun(
      'owner', 'repo', 123, {
        approved: false,
        summary: 'Issues found',
        lineComments: [],
        criticalIssues: ['SQL injection allows attackers to bypass authentication and read user data'],
        suggestions: ['Add tests'],
      },
      'token'
    );

    const call = mockFetch.mock.calls[0][1] as any;
    const body = JSON.parse(call.body);
    expect(body.conclusion).toBe('failure');
    expect(body.output.title).toContain('⚠️');
    expect(body.output.text).toContain('SQL injection allows attackers');
    expect(body.output.text).toContain('Add tests');
  });

  it('should not fail with no visible or validated critical findings', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });

    await completeCheckRun(
      'owner', 'repo', 123, {
        approved: false,
        summary: 'Duplicate issues were filtered out',
        lineComments: [],
        criticalIssues: [],
        suggestions: [],
      },
      'token'
    );

    const call = mockFetch.mock.calls[0][1] as any;
    const body = JSON.parse(call.body);
    expect(body.conclusion).toBe('success');
    expect(body.output.title).toContain('✅');
    expect(body.output.text).toContain('- None, ¡nada que objetar!');
  });

  it('should not fail for vague criticalIssues with only domain keywords', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });

    await completeCheckRun(
      'owner', 'repo', 123, {
        approved: false,
        summary: 'Vague domain-only issue',
        lineComments: [],
        criticalIssues: ['Verify token handling'],
        suggestions: [],
      },
      'token'
    );

    const call = mockFetch.mock.calls[0][1] as any;
    const body = JSON.parse(call.body);
    expect(body.conclusion).toBe('success');
    expect(body.output.text).toContain('- None, ¡nada que objetar!');
    expect(body.output.text).not.toContain('Verify token handling');
  });

  it('should not fail for vague critical line comments with only domain keywords', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });

    await completeCheckRun(
      'owner', 'repo', 123, {
        approved: false,
        summary: 'Vague duplicate issue',
        lineComments: [
          {
            path: 'src/auth.ts',
            line: 12,
            side: 'RIGHT',
            severity: 'critical',
            issueKey: 'verify-token-handling',
            body: '🔴 **Issue:** Verify token handling.',
          },
        ],
        criticalIssues: [],
        suggestions: [],
      },
      'token'
    );

    const call = mockFetch.mock.calls[0][1] as any;
    const body = JSON.parse(call.body);
    expect(body.conclusion).toBe('success');
    expect(body.output.text).toContain('- None, ¡nada que objetar!');
    expect(body.output.text).not.toContain('Verify token handling');
  });

  it('should list critical line comments when criticalIssues is empty', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });

    await completeCheckRun(
      'owner', 'repo', 123, {
        approved: false,
        summary: 'Issues found',
        lineComments: [
          {
            path: 'src/auth.ts',
            line: 12,
            side: 'RIGHT',
            severity: 'critical',
            issueKey: 'token-logged',
            body: '🔴 **Issue:** Token is logged when authentication fails, exposing credentials.',
          },
        ],
        criticalIssues: [],
        suggestions: [],
      },
      'token'
    );

    const call = mockFetch.mock.calls[0][1] as any;
    const body = JSON.parse(call.body);
    expect(body.conclusion).toBe('failure');
    expect(body.output.text).toContain('Token is logged when authentication fails');
  });
});

describe('failCheckRun', () => {
  it('tells maintainers which migration is missing', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({}) });
    await failCheckRun('owner', 'repo', 123, 'DM-E011', 'internal detail', 'token');
    const body = JSON.parse(mockFetch.mock.calls[0][1].body as string);
    expect(body.conclusion).toBe('failure');
    expect(body.output.text).toContain('0009_link_legacy_review_memory.sql');
    expect(body.output.summary).toContain('memory schema');
    expect(body.output.text).not.toContain('internal detail');
  });

  it('explains destination policy failures in the check', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({}) });
    await failCheckRun('owner', 'repo', 123, 'DM-E010', '[POLICY_UNAVAILABLE] GitHub returned HTTP 403 while reading the destination policy.', 'token');
    const body = JSON.parse(mockFetch.mock.calls[0][1].body as string);
    expect(body.conclusion).toBe('failure');
    expect(body.output.summary).toContain('destination policy');
    expect(body.output.text).toContain('HTTP 403');
  });
  it('should PATCH check run with failure and error code', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });

    await failCheckRun('owner', 'repo', 123, 'DM-E001', 'Flue prompt failed for model openai/gpt-4o', 'token');

    const call = mockFetch.mock.calls[0][1] as any;
    const body = JSON.parse(call.body);
    expect(body.status).toBe('completed');
    expect(body.conclusion).toBe('failure');
    expect(body.output.title).toBe('🤠 DonMerge hit a snag [DM-E001]');
    expect(body.output.summary).toBe('Something went wrong during the review.');
    expect(body.output.text).toContain('DM-E001');
    // The text should NOT contain the raw error detail
    expect(body.output.text).not.toContain('Flue prompt failed');
  });
});

describe('publishReview (integration of guards)', () => {
  // A patch with one added line (new 11) and a context line (10/10).
  const PATCH = `@@ -10,2 +10,3 @@
 context-line
+added-line`;
  const FILES = [{ filename: 'src/a.ts', patch: PATCH }];

  it('drops bad-anchor comments, keeps valid ones, and prepends SHA metadata', async () => {
    // first call: supersede GET reviews (empty list) · second: the review POST
    mockFetch
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve([]) })
      .mockResolvedValue({ ok: true, json: () => Promise.resolve({ id: 99 }) });

    const dropped = await publishReview(
      'owner', 'repo', 1, 'abc123HEAD',
      {
        approved: true,
        summary: 'Looks good overall. The new auth check is sound.',
        lineComments: [
          { path: 'src/a.ts', line: 11, side: 'RIGHT', severity: 'suggestion', body: 'nit' }, // valid
          { path: 'src/a.ts', line: 999, side: 'RIGHT', severity: 'critical', body: 'bad' }, // dropped (not in hunk)
        ],
        criticalIssues: [],
        suggestions: [],
      },
      'token',
      [], // no previous comments
      FILES,
      'main'
    );

    // exactly one POST happened (plus the supersede GET before it)
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch.mock.calls[0][1]?.method).toBe('GET');
    const [, opts] = mockFetch.mock.calls[1] as [string, any];
    const body = JSON.parse(opts.body);

    // only the valid comment survived
    expect(body.comments).toHaveLength(1);
    expect(body.comments[0].line).toBe(11);

    // the dropped one is reported back
    expect(dropped).toHaveLength(1);
    expect(dropped[0].line).toBe(999);

    // SHA metadata is prepended to the body
    expect(body.body.startsWith('<!-- DONMERGE_REVIEW:')).toBe(true);
    expect(body.body).toContain('abc123HEAD');
    expect(body.body).toContain('main');
    // and the real summary follows the metadata
    expect(body.body).toContain('Looks good overall');
  });

  it('substitutes a degenerate summary with the fallback', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({ id: 1 }) });

    await publishReview(
      'owner', 'repo', 1, 'sha',
      {
        approved: true,
        summary: 'test', // degenerate
        lineComments: [],
        criticalIssues: [],
        suggestions: [],
      },
      'token', [], FILES
    );

    const [, opts] = mockFetch.mock.calls[0] as [string, any];
    const body = JSON.parse(opts.body);
    expect(body.body).not.toContain('"test"');
    expect(body.body).toContain('DonMerge completed the review but produced limited output');
  });

  it('skips the POST entirely on an empty non-approve review', async () => {
    const dropped = await publishReview(
      'owner', 'repo', 1, 'sha',
      {
        approved: false,
        summary: '',
        lineComments: [],
        criticalIssues: [],
        suggestions: [],
      },
      'token', [], FILES
    );

    // no POST made
    expect(mockFetch).not.toHaveBeenCalled();
    expect(dropped).toEqual([]);
  });

  it('still posts an empty APPROVE (approved=true, no body, no comments)', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({ id: 1 }) });

    await publishReview(
      'owner', 'repo', 1, 'sha',
      {
        approved: true,
        summary: '',
        lineComments: [],
        criticalIssues: [],
        suggestions: [],
      },
      'token', [], FILES
    );

    // degenerate summary -> fallback; empty approve is NOT skipped
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [, opts] = mockFetch.mock.calls[0] as [string, any];
    const body = JSON.parse(opts.body);
    expect(body.event).toBe('COMMENT'); // approved -> COMMENT
    expect(body.body).toContain('DonMerge completed the review but produced limited output');
  });
});

describe('findInheritedCommitRefs', () => {
  it('detects squash-merge and merge-commit subjects from other PRs', () => {
    const subjects = [
      'fix(gbp): list every Business Profile location in the RWG picker (#3976)',
      'Merge pull request #3979 from tableoltd/hotfix/manual-verify',
      'fix: use tableo as sender alias for sms',
    ];
    expect(findInheritedCommitRefs(subjects, 3992)).toEqual(['#3976', '#3979']);
  });

  it('excludes the current PR number', () => {
    const subjects = ['fix: real change (#3992)', 'fix: other (#3991)'];
    expect(findInheritedCommitRefs(subjects, 3992)).toEqual(['#3991']);
  });

  it('does not match issue references that are not merge suffixes', () => {
    const subjects = [
      'fix: handle #3162 sender alias',
      'chore: sync with develop (#3162 later)',
    ];
    expect(findInheritedCommitRefs(subjects, 3992)).toEqual([]);
  });
});

describe('parseReviewMarker', () => {
  it('parses the DONMERGE_REVIEW marker', () => {
    const body = '<!-- DONMERGE_REVIEW: {"headSha":"abc","baseRef":"develop","reviewedAt":"2026-09-10T19:49:55.401Z"} -->\n\nLooks fine.';
    expect(parseReviewMarker(body)).toEqual({
      headSha: 'abc',
      baseRef: 'develop',
      reviewedAt: '2026-09-10T19:49:55.401Z',
    });
  });

  it('returns null for bodies without a marker or with broken JSON', () => {
    expect(parseReviewMarker('plain body')).toBeNull();
    expect(parseReviewMarker('<!-- DONMERGE_REVIEW: {broken -->')).toBeNull();
  });
});

describe('buildSupersededBody', () => {
  const body = '<!-- DONMERGE_REVIEW: {"headSha":"abc","baseRef":"develop"} -->\n\nOriginal verdict.';

  it('inserts the note after the marker', () => {
    const out = buildSupersededBody(body, 'develop', 'master');
    expect(out).toContain('OUTDATED — superseded');
    expect(out.indexOf('-->')).toBeLessThan(out.indexOf('OUTDATED'));
    expect(out).toContain('`develop`');
    expect(out).toContain('`master`');
    expect(out.endsWith('Original verdict.')).toBe(true);
  });

  it('is idempotent', () => {
    const once = buildSupersededBody(body, 'develop', 'master');
    expect(buildSupersededBody(once, 'develop', 'master')).toBe(once);
  });
});

describe('supersedeBaseChangedReviews', () => {
  const botOld = {
    id: 1,
    user: { type: 'Bot' },
    body: '<!-- DONMERGE_REVIEW: {"headSha":"abc","baseRef":"develop"} -->\n\nOld verdict.',
  };
  const botSameBase = {
    id: 2,
    user: { type: 'Bot' },
    body: '<!-- DONMERGE_REVIEW: {"headSha":"abc","baseRef":"master"} -->\n\nSame-base verdict.',
  };
  const human = { id: 3, user: { type: 'User' }, body: '<!-- DONMERGE_REVIEW: {"headSha":"abc","baseRef":"develop"} -->\n\nHuman.' };

  it('edits only bot reviews whose baseRef differs from the current base', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve([botOld, botSameBase, human]) });

    const count = await supersedeBaseChangedReviews('owner', 'repo', 5, 'master', 'token');

    expect(count).toBe(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    const [url, opts] = mockFetch.mock.calls[1] as [string, any];
    expect(url).toContain('/pulls/5/reviews/1');
    expect(opts.method).toBe('PUT');
    expect(JSON.parse(opts.body).body).toContain('OUTDATED — superseded');
  });

  it('is a no-op without a current baseRef', async () => {
    const count = await supersedeBaseChangedReviews('owner', 'repo', 5, undefined, 'token');
    expect(count).toBe(0);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('fails open when listing reviews errors', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 500, text: () => Promise.resolve('boom') });
    const count = await supersedeBaseChangedReviews('owner', 'repo', 5, 'master', 'token');
    expect(count).toBe(0);
  });
});

// ─── Review comment pagination and authenticated ID matching ────────

describe('fetchReviewComments', () => {
  it('fetches all pages and preserves author identity for trusted matching', async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => ({
      id: index + 1, path: 'src/a.ts', line: index + 1, body: 'finding',
      user: { login: 'donmerge[bot]', type: 'Bot' },
    }));
    mockFetch
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(firstPage) })
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve([
        { id: 101, path: 'src/a.ts', line: 101, body: '<!-- DONMERGE: {"fingerprint":"fp-1","version":1} -->\n\nfinding', user: { login: 'donmerge[bot]', type: 'Bot' } },
      ]) });

    const comments = await fetchReviewComments('owner', 'repo', 1, 'token');

    expect(comments).toHaveLength(101);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch.mock.calls[0][0]).toContain('?per_page=100&page=1');
    expect(mockFetch.mock.calls[1][0]).toContain('?per_page=100&page=2');
    expect(findDonmergeReviewComment(comments, 'src/a.ts', 'fp-1')?.id).toBe(101);
  });
  it('ignores copied markers from humans and unrelated bots', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => [
      { id: 1, path: 'src/a.ts', line: 1, body: 'finding', user: { login: 'fake-donmerge[bot]', type: 'Bot' } },
      { id: 2, path: 'src/a.ts', line: 1, body: 'finding', user: { login: 'donmerge-user', type: 'User' } },
    ] });
    expect(await fetchPreviousDonMergeComments('owner', 'repo', 1, 'token')).toEqual([]);
  });

  it('does not treat an unavailable comments listing as an empty review', async () => {
    mockFetch.mockRejectedValueOnce(new Error('GitHub unavailable'));
    await expect(fetchPreviousDonMergeComments('owner', 'repo', 1, 'token')).rejects.toThrow('GitHub unavailable');
  });

  it('uses actual GitHub thread state rather than the bot reply marker', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => [
      { id: 1, path: 'a.ts', line: 1, body: 'first', user: { login: 'donmerge[bot]', type: 'Bot' } },
      { id: 2, path: 'a.ts', line: 2, body: 'second mentions ✅ **Fixed!** as text', user: { login: 'donmerge[bot]', type: 'Bot' } },
      { id: 3, in_reply_to_id: 2, path: 'a.ts', line: 2, body: '✅ **Fixed!**', user: { login: 'donmerge[bot]', type: 'Bot' } },
    ] }).mockResolvedValueOnce({ ok: true, json: async () => ({ data: { repository: { pullRequest: { reviewThreads: {
      nodes: [
        { isResolved: true, comments: { nodes: [{ databaseId: 1 }] } },
        { isResolved: false, comments: { nodes: [{ databaseId: 2 }] } },
      ], pageInfo: { hasNextPage: false, endCursor: null },
    } } } } }) });
    const comments = await fetchPreviousDonMergeComments('owner', 'repo', 1, 'token');
    expect(comments.map((comment) => [comment.id, comment.resolved])).toEqual([[1, true], [2, false]]);
  });

  it('reads thread state beyond the first GraphQL page', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => [
      { id: 1, path: 'a.ts', line: 1, body: 'finding', user: { login: 'donmerge[bot]', type: 'Bot' } },
    ] }).mockResolvedValueOnce({ ok: true, json: async () => ({ data: { repository: { pullRequest: { reviewThreads: {
      nodes: [], pageInfo: { hasNextPage: true, endCursor: 'next' },
    } } } } }) }).mockResolvedValueOnce({ ok: true, json: async () => ({ data: { repository: { pullRequest: { reviewThreads: {
      nodes: [{ isResolved: true, comments: { nodes: [{ databaseId: 1 }] } }], pageInfo: { hasNextPage: false, endCursor: null },
    } } } } }) });
    const comments = await fetchPreviousDonMergeComments('owner', 'repo', 1, 'token');
    expect(comments[0].resolved).toBe(true);
    expect(JSON.parse(mockFetch.mock.calls[2][1].body).variables.cursor).toBe('next');
  });

  it('collects human replies and recognizes a withdrawal reply', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => [
      { id: 1, path: 'a.ts', line: 1, body: 'finding', user: { login: 'donmerge[bot]', type: 'Bot' } },
      { id: 2, in_reply_to_id: 1, path: 'a.ts', line: 1, body: 'validate() already refuses this', user: { login: 'dev', type: 'User' } },
      { id: 3, in_reply_to_id: 1, path: 'a.ts', line: 1, body: 'linked', user: { login: 'linear[bot]', type: 'Bot' } },
      { id: 4, path: 'a.ts', line: 5, body: 'other finding', user: { login: 'donmerge[bot]', type: 'Bot' } },
      { id: 5, in_reply_to_id: 4, path: 'a.ts', line: 5, body: '↩️ **Withdrawn** Re-checked', user: { login: 'donmerge[bot]', type: 'Bot' } },
    ] }).mockResolvedValueOnce({ ok: true, json: async () => ({ data: { repository: { pullRequest: { reviewThreads: {
      nodes: [], pageInfo: { hasNextPage: false, endCursor: null },
    } } } } }) });
    const comments = await fetchPreviousDonMergeComments('owner', 'repo', 1, 'token');
    expect(comments.map((c) => c.id)).toEqual([1, 4]);
    expect(comments[0].humanReplies).toEqual(['validate() already refuses this']);
    expect(comments[1].humanReplies).toBeUndefined();
    expect(comments[1].resolutionReplyId).toBe(5);
  });

  it('keeps a thread unresolved if GitHub thread lookup fails', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => [
      { id: 1, path: 'a.ts', line: 1, body: 'finding', user: { login: 'donmerge[bot]', type: 'Bot' } },
      { id: 2, in_reply_to_id: 1, path: 'a.ts', line: 1, body: '✅ **Fixed!**', user: { login: 'donmerge[bot]', type: 'Bot' } },
    ] }).mockResolvedValueOnce({ ok: true, json: async () => ({ errors: [{ message: 'unavailable' }] }) });
    const comments = await fetchPreviousDonMergeComments('owner', 'repo', 1, 'token');
    expect(comments[0].resolved).toBe(false);
  });

  it('finds previous DonMerge comments beyond the first page', async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => ({
      id: index + 1, path: 'src/other.ts', line: index + 1, body: 'human comment',
      user: { login: 'developer', type: 'User' },
    }));
    mockFetch
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(firstPage) })
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve([{
        id: 101, path: 'src/a.ts', line: 7,
        body: '<!-- DONMERGE: {"fingerprint":"fp-101","version":1} -->\\n\\n🔴 **Issue:** Finding',
        user: { login: 'donmerge[bot]', type: 'Bot' },
      }]) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } }) });

    const comments = await fetchPreviousDonMergeComments('owner', 'repo', 1, 'token');

    expect(comments).toHaveLength(1);
    expect(comments[0].id).toBe(101);
    expect(comments[0].resolved).toBe(false);
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });
});

describe('findDonmergeReviewComment', () => {
  it('does not trust a copied fingerprint marker from a human comment', () => {
    const comments = [{
      id: 1, path: 'src/a.ts', line: 1, body: '<!-- DONMERGE: {"fingerprint":"fp-1","version":1} --> copied',
      userLogin: 'contributor', userType: 'User',
    }];
    expect(findDonmergeReviewComment(comments, 'src/a.ts', 'fp-1')).toBeUndefined();
  });

  it('requires a DonMerge bot author and matching path/fingerprint', () => {
    const comments = [{
      id: 2, path: 'src/a.ts', line: 1,
      body: '<!-- DONMERGE: {"fingerprint":"fp-1","version":1} --> finding',
      userLogin: 'donmerge[bot]', userType: 'Bot',
    }];
    expect(findDonmergeReviewComment(comments, 'src/a.ts', 'fp-1')?.id).toBe(2);
    expect(findDonmergeReviewComment(comments, 'src/a.ts', 'fp-')).toBeUndefined();
    expect(findDonmergeReviewComment(comments, 'src/b.ts', 'fp-1')).toBeUndefined();
    expect(findDonmergeReviewComment([
      { ...comments[0], userLogin: 'other-donmerge[bot]' },
    ], 'src/a.ts', 'fp-1')).toBeUndefined();
  });
});

// ─── postReplyComment / addCommentReaction (ack surface) ────────────

import { postReplyComment, addCommentReaction } from '../github-api';

describe('postReplyComment', () => {
  it('posts a review-thread reply to the replies endpoint', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ id: 999 }),
    });

    const id = await postReplyComment('owner', 'repo', 42, 200, 'review', '🤖 Learned.', 'tok');

    expect(id).toBe(999);
    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.github.com/repos/owner/repo/pulls/42/comments/200/replies',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ body: '🤖 Learned.' }),
      })
    );
  });

  it('posts a plain issue comment for issue commentType', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ id: 1000 }),
    });

    await postReplyComment('owner', 'repo', 42, 300, 'issue', 'ack', 'tok');

    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.github.com/repos/owner/repo/issues/42/comments',
      expect.objectContaining({ method: 'POST' })
    );
  });

  it('returns null instead of throwing when GitHub rejects the reply', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 422,
      text: () => Promise.resolve('validation failed'),
    });

    const id = await postReplyComment('owner', 'repo', 42, 200, 'review', 'x', 'tok');
    expect(id).toBeNull();
  });
});

describe('addCommentReaction', () => {
  it.each([['thumbsdown', '-1'], ['tada', 'hooray'], ['eyes', 'eyes']] as const)(
    'maps %s to GitHub content %s', async (input, expected) => {
      mockFetch.mockResolvedValue({ ok: true, json: async () => ({ id: 1 }) });
      await addCommentReaction('owner', 'repo', 200, 'review', 'tok', input);
      expect(mockFetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ body: JSON.stringify({ content: expected }) }));
    }
  );

  it('supports configurable reaction content', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ id: 1 }),
    });

    await addCommentReaction('owner', 'repo', 200, 'review', 'tok', 'thumbsup');

    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.github.com/repos/owner/repo/pulls/comments/200/reactions',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ content: '+1' }),
      })
    );
  });
});
