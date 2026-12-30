/** Merge-risk labels and approval through the workflow, against a stateful fake GitHub. */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  WorkflowEntrypoint: class {
    constructor(public state: unknown, public env: unknown) {}
  },
}));
vi.mock('cloudflare:workflows', () => ({ NonRetryableError: class extends Error {} }));
vi.mock('@cloudflare/sandbox', () => ({ getSandbox: vi.fn() }));
vi.mock('../../../lib/opencode-runtime', () => ({ OpenCodeRuntime: class {} }));
vi.mock('../github-auth', async (original) => ({ ...(await original<object>()), resolveGitHubToken: async () => 't' }));

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

import { CodeReviewWorkflow } from '../code-review-workflow';
import { withdrawRiskVerdict } from '../risk-labels';

type Review = { id: number; state: string; commit_id: string; user: { login: string; type: string }; body?: string };
const bot = { login: 'donmerge[bot]', type: 'Bot' };
const reply = (body: unknown, status = 200) => ({
  ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body),
});

function fakeGitHub(opts: {
  files?: Array<Record<string, unknown>>; donmerge?: string; labels?: string[]; reviews?: Review[];
  head?: string; refuseApprove?: boolean; refuseLabels?: boolean; moveHeadOnReview?: string;
} = {}) {
  const gh = {
    head: opts.head ?? 'headsha', labels: new Set(opts.labels ?? []), repoLabels: new Set<string>(),
    reviews: opts.reviews ?? [], posted: [] as Array<{ event: string; body: string }>, check: undefined as string | undefined,
  };
  mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const path = new URL(url).pathname.replace('/repos/owner/repo', '');
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    if (opts.refuseLabels && method !== 'GET' && path.includes('/labels')) return reply({}, 403);
    if (path === '/pulls/42/files') return reply(opts.files ?? []);
    if (path === '/pulls/42/reviews' && method === 'GET') return reply(gh.reviews);
    if (path === '/pulls/42/reviews') {
      if (body.event === 'APPROVE' && opts.refuseApprove) return reply({ message: 'Can not approve your own pull request' }, 422);
      gh.posted.push(body);
      gh.reviews.push({ id: 900, state: body.event === 'APPROVE' ? 'APPROVED' : 'COMMENTED', commit_id: body.commit_id, user: bot });
      if (opts.moveHeadOnReview) gh.head = opts.moveHeadOnReview;
      return reply({ id: 900 });
    }
    const dismissal = path.match(/^\/pulls\/42\/reviews\/(\d+)\/dismissals$/);
    if (dismissal) { gh.reviews.find((r) => r.id === Number(dismissal[1]))!.state = 'DISMISSED'; return reply({}); }
    if (path === '/pulls/42/comments') return reply([]);
    if (path === '/pulls/42') return reply({
      title: 't', body: 'b', changed_files: opts.files?.length, head: { sha: gh.head }, base: { ref: 'main', sha: 'basesha' },
      labels: [...gh.labels].map((name) => ({ name })),
    });
    if (path === '/labels') { gh.repoLabels.add(body.name); return reply({}, 201); }
    if (path.startsWith('/labels/')) return gh.repoLabels.has(path.slice(8)) ? reply({}) : reply({}, 404);
    if (path === '/issues/42/labels') { body.labels.forEach((l: string) => gh.labels.add(l)); return reply([]); }
    if (path.startsWith('/issues/42/labels/')) return gh.labels.delete(path.split('/').pop()!) ? reply([]) : reply({}, 404);
    if (path === '/check-runs') return reply({ id: 777 });
    if (path.startsWith('/check-runs/')) { gh.check = body.conclusion; return reply({}); }
    if (path === '/contents/.donmerge' && opts.donmerge) return reply({ encoding: 'base64', content: btoa(opts.donmerge) });
    if (path.startsWith('/contents/')) return reply({}, 404);
    if (path.startsWith('/compare/')) return reply({ status: 'ahead' });
    if (new URL(url).pathname === '/graphql') return reply({ data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } } });
    throw new Error(`unexpected ${method} ${url}`);
  });
  return gh;
}

const clean = {
  approved: true, summary: 'No blocking findings in this change.', lineComments: [], criticalIssues: [], suggestions: [], resolvedComments: [],
  prSummary: { overview: 'o', keyChanges: [], codeQuality: 'c', testingNotes: 't', riskAssessment: 'r' },
};
const LABELS_ON = { DONMERGE_RISK_LABEL_REPOS: 'owner/repo' };
const APPROVE_ON = { ...LABELS_ON, DONMERGE_AUTO_APPROVE_REPOS: 'owner/repo' };
const doc = { filename: 'docs/a.md', patch: '@@ -1 +1 @@\n+x' };
const src = { filename: 'src/a.ts', patch: '@@ -1 +1 @@\n+x' };
const pay = { filename: 'src/payments/a.ts', patch: '@@ -1 +1 @@\n+x' };

/** Runs the real workflow; only the model step is replaced. */
async function run(env: Record<string, string>, params: Record<string, unknown> = {}, result: unknown = clean) {
  const stub = {
    updateFromWorkflow: vi.fn(async () => true), loadTrackedIssuesRpc: async () => [], saveTrackedIssuesRpc: async () => {},
    setIncrementalBaselineUncertain: async () => true, isIncrementalBaselineUncertain: async () => false,
  };
  const workflow = new CodeReviewWorkflow({} as never, {
    MAX_REVIEW_FILES: '50', ReviewProcessor: { idFromName: () => 'id', get: () => stub }, ...env,
  } as never);
  const review = vi.fn(async (preparedFiles: unknown) => {
    if (result instanceof Error) throw result;
    return { preparedFiles, result };
  });
  Object.assign(workflow, { runLlmReview: review });
  const step = { do: async (_n: string, a: unknown, b?: unknown) => ((b ?? a) as () => Promise<unknown>)() };
  const done = workflow.run({ payload: { owner: 'owner', repo: 'repo', prNumber: 42, retrigger: false, githubToken: 't', ...params } } as never, step as never);
  await (result instanceof Error ? expect(done).rejects.toThrow() : done);
  return review;
}

beforeEach(() => vi.clearAllMocks());

describe('merge-risk labels', () => {
  it('labels an ordinary change risk 2, says why, and does not approve while approval is off', async () => {
    const gh = fakeGitHub({ files: [doc, src], labels: ['risk-3', 'needs-human-review', 'bug'] });
    await run(LABELS_ON);
    expect([...gh.labels].sort()).toEqual(['bug', 'risk-2']);
    expect(gh.posted).toHaveLength(1);
    expect(gh.posted[0].event).toBe('COMMENT');
    expect(gh.posted[0].body).toContain('**Risk 2**: no human approval needed');
  });

  it('labels a critical area risk 3, replaces the old labels and never approves', async () => {
    const gh = fakeGitHub({ files: [src, pay], labels: ['low-risk', 'risk-1'] });
    await run(APPROVE_ON);
    expect([...gh.labels]).toEqual(['risk-3']);
    expect(gh.posted[0].event).toBe('COMMENT');
    expect(gh.posted[0].body).toContain('**Risk 3**: needs human approval. payments (`src/payments/a.ts`)');
  });

  it('blocking findings on a docs PR need a human', async () => {
    const gh = fakeGitHub({ files: [doc] });
    await run(APPROVE_ON, {}, { ...clean, approved: false, criticalIssues: ['Leaks the production password in the published guide because it is printed verbatim'] });
    expect([...gh.labels]).toEqual(['risk-3']);
    expect(gh.posted[0].event).toBe('REQUEST_CHANGES');
  });

  it('touches no label and no review state when the repo is not listed', async () => {
    const gh = fakeGitHub({ files: [src], labels: ['risk-1'] });
    await run({ DONMERGE_RISK_LABEL_REPOS: 'owner/other' });
    expect([...gh.labels]).toEqual(['risk-1']);
    expect(gh.posted[0].body).not.toContain('Risk ');
    expect(mockFetch.mock.calls.some(([url]) => String(url).includes('/labels'))).toBe(false);
  });

  it('labels a skipped docs-only PR risk 1 without spending a model call', async () => {
    const gh = fakeGitHub({ files: [doc], labels: ['risk-3'] });
    const review = await run(APPROVE_ON, { githubToken: undefined });
    expect(review).not.toHaveBeenCalled();
    expect([...gh.labels]).toEqual(['risk-1']);
    expect(gh.posted).toEqual([]);
  });

  it('is risk 3 when a code file had no readable diff, but not for an image', async () => {
    const unread = fakeGitHub({ files: [src, { filename: 'src/b.ts' }] });
    await run(APPROVE_ON);
    expect([...unread.labels]).toEqual(['risk-3']);
    expect(unread.posted[0].body).toContain('not all of the code was reviewed');
    const image = fakeGitHub({ files: [src, { filename: 'public/a.png' }] });
    await run(APPROVE_ON);
    expect([...image.labels]).toEqual(['risk-2']);
  });

  it('a failed review needs a human', async () => {
    const gh = fakeGitHub({ files: [doc], labels: ['risk-1'] });
    await run(LABELS_ON, {}, new Error('model down'));
    expect([...gh.labels]).toEqual(['risk-3']);
  });

  it('a clean focused question leaves the whole-PR verdict alone', async () => {
    const reviews: Review[] = [{ id: 1, state: 'APPROVED', commit_id: 'headsha', user: bot }];
    const gh = fakeGitHub({ files: [doc, { ...doc, filename: 'docs/b.md' }], labels: ['risk-1'], reviews });
    await run(APPROVE_ON, { focusFiles: ['docs/a.md'] });
    expect([...gh.labels]).toEqual(['risk-1']);
    expect(gh.posted[0].event).toBe('COMMENT');
    expect(reviews[0].state).toBe('APPROVED');
  });

  it('a labelling failure does not fail the published review', async () => {
    const gh = fakeGitHub({ files: [src], refuseLabels: true });
    await run(LABELS_ON);
    expect(gh.posted).toHaveLength(1);
    expect(gh.check).toBe('success');
  });
});

describe('auto-approval', () => {
  it('approves a clean risk 1 PR once the repo is opted in', async () => {
    const gh = fakeGitHub({ files: [doc] });
    await run(APPROVE_ON);
    expect(gh.posted.map((r) => r.event)).toEqual(['APPROVE']);
    expect([...gh.labels]).toEqual(['risk-1']);
  });

  it('never approves risk 2', async () => {
    const gh = fakeGitHub({ files: [doc, src] });
    await run(APPROVE_ON);
    expect(gh.posted.map((r) => r.event)).toEqual(['COMMENT']);
    expect([...gh.labels]).toEqual(['risk-2']);
  });

  it('falls back to a comment when GitHub refuses the approval', async () => {
    const gh = fakeGitHub({ files: [doc], refuseApprove: true });
    await run(APPROVE_ON);
    expect(gh.posted.map((r) => r.event)).toEqual(['COMMENT']);
  });

  it('withdraws the approval if a push lands while it is being posted', async () => {
    const gh = fakeGitHub({ files: [doc], moveHeadOnReview: 'newer' });
    await run(APPROVE_ON);
    expect(gh.reviews.map((r) => r.state)).toEqual(['DISMISSED']);
    expect([...gh.labels]).toEqual([]);
  });
});

describe('withdrawRiskVerdict', () => {
  const pr = { owner: 'owner', repo: 'repo', prNumber: 42, headSha: 'headsha', token: 't' };
  const reviews = (): Review[] => [
    { id: 1, state: 'APPROVED', commit_id: 'old', user: bot },
    { id: 2, state: 'APPROVED', commit_id: 'old', user: { login: 'mauroziux', type: 'User' } },
    { id: 3, state: 'APPROVED', commit_id: 'newer', user: bot },
  ];

  it('dismisses only DonMerge approvals and keeps risk-3', async () => {
    const gh = fakeGitHub({ labels: ['low-risk', 'risk-1', 'risk-2', 'risk-3'], reviews: reviews() });
    await withdrawRiskVerdict(pr);
    expect([...gh.labels]).toEqual(['risk-3']);
    expect(gh.reviews.map((r) => r.state)).toEqual(['DISMISSED', 'APPROVED', 'DISMISSED']);
  });

  it('does not touch the verdict of a newer head', async () => {
    const gh = fakeGitHub({ labels: ['risk-1'], reviews: reviews(), head: 'newer' });
    await withdrawRiskVerdict(pr);
    expect([...gh.labels]).toEqual(['risk-1']);
    expect(gh.reviews.map((r) => r.state)).toEqual(['DISMISSED', 'APPROVED', 'APPROVED']);
  });
});
