/**
 * GitHub side of the merge-risk verdict: the two labels, and withdrawing a
 * verdict that no longer describes the PR. Best-effort throughout: a labelling
 * failure must never fail a review that was already published.
 */

import { githubFetch, isDonmergeBotAuthor } from './github-api';
import { GitHubApiError } from './github-retry';
import type { MergeRiskDecision } from './merge-risk';

export const LOW_RISK_LABEL = 'low-risk';
export const HUMAN_REVIEW_LABEL = 'needs-human-review';

const LABELS = {
  low: { name: LOW_RISK_LABEL, color: '0e8a16', description: 'DonMerge: low-risk change, reviewed clean' },
  human: { name: HUMAN_REVIEW_LABEL, color: 'd93f0b', description: 'DonMerge: a person should review this' },
};

interface PrState {
  head?: { sha?: string };
  labels?: Array<{ name: string }>;
}

interface PrRef {
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  token: string;
}

const base = (pr: PrRef) => `https://api.github.com/repos/${pr.owner}/${pr.repo}`;
const statusOf = (error: unknown) => (error instanceof GitHubApiError ? error.status : undefined);
const fetchPr = (pr: PrRef) => githubFetch<PrState>(`${base(pr)}/pulls/${pr.prNumber}`, pr.token);

async function removeLabel(pr: PrRef, name: string): Promise<void> {
  try {
    await githubFetch(`${base(pr)}/issues/${pr.prNumber}/labels/${encodeURIComponent(name)}`, pr.token, 'DELETE');
  } catch (error) {
    if (statusOf(error) !== 404) throw error; // already gone
  }
}

async function ensureLabelExists(pr: PrRef, label: (typeof LABELS)['low']): Promise<void> {
  try {
    await githubFetch(`${base(pr)}/labels/${encodeURIComponent(label.name)}`, pr.token);
  } catch (error) {
    if (statusOf(error) !== 404) throw error;
    try {
      await githubFetch(`${base(pr)}/labels`, pr.token, 'POST', label);
    } catch (createError) {
      if (statusOf(createError) !== 422) throw createError; // created concurrently
    }
  }
}

/**
 * Put the verdict's label on the PR and take the opposite one off. Returns
 * false when nothing was applied because the PR moved on or GitHub refused.
 */
export async function applyRiskLabel(pr: PrRef, level: MergeRiskDecision['level']): Promise<boolean> {
  const wanted = LABELS[level];
  const opposite = LABELS[level === 'low' ? 'human' : 'low'];
  try {
    const current = await fetchPr(pr);
    if (current.head?.sha !== pr.headSha) return false;
    const names = (current.labels ?? []).map((label) => label.name.toLowerCase());
    // Opposite first: a partial failure may leave no label, never both.
    if (names.includes(opposite.name)) await removeLabel(pr, opposite.name);
    if (!names.includes(wanted.name)) {
      await ensureLabelExists(pr, wanted);
      await githubFetch(`${base(pr)}/issues/${pr.prNumber}/labels`, pr.token, 'POST', { labels: [wanted.name] });
    }
    return true;
  } catch (error) {
    console.warn('[merge-risk] failed to label PR', { owner: pr.owner, repo: pr.repo, prNumber: pr.prNumber, level, error });
    return false;
  }
}

/**
 * Withdraw what an earlier run vouched for: the low-risk label and DonMerge's
 * approvals. `needs-human-review` stays, since it is the safe state. When the
 * PR has moved past `headSha`, only approvals of older commits are withdrawn;
 * anything on the newer head belongs to that head's own run.
 */
export async function withdrawRiskVerdict(pr: PrRef): Promise<void> {
  try {
    const current = await fetchPr(pr);
    const isCurrent = current.head?.sha === pr.headSha;
    if (isCurrent && current.labels?.some((label) => label.name.toLowerCase() === LOW_RISK_LABEL)) {
      await removeLabel(pr, LOW_RISK_LABEL);
    }
    for (let page = 1; ; page += 1) {
      const reviews = await githubFetch<
        Array<{ id: number; state: string; commit_id?: string; user: { login?: string; type?: string } | null }>
      >(`${base(pr)}/pulls/${pr.prNumber}/reviews?per_page=100&page=${page}`, pr.token);
      for (const review of reviews) {
        if (review.state !== 'APPROVED' || !isDonmergeBotAuthor(review.user)) continue;
        if (!isCurrent && review.commit_id === current.head?.sha) continue;
        await githubFetch(`${base(pr)}/pulls/${pr.prNumber}/reviews/${review.id}/dismissals`, pr.token, 'PUT', {
          message: 'DonMerge is reviewing this PR again.',
          event: 'DISMISS',
        });
      }
      if (reviews.length < 100) return;
    }
  } catch (error) {
    console.warn('[merge-risk] failed to withdraw earlier verdict', { owner: pr.owner, repo: pr.repo, prNumber: pr.prNumber, error });
  }
}
