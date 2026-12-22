/**
 * GitHub side of the merge-risk verdict: the labels, and withdrawing a verdict
 * that no longer describes the PR. Best-effort throughout: a labelling
 * failure must never fail a review that was already published.
 */

import { githubFetch, isDonmergeBotAuthor } from './github-api';
import { GitHubApiError } from './github-retry';
import type { RiskLevel } from './merge-risk';

interface Label {
  name: string;
  color: string;
  description: string;
}

const LABELS: Record<RiskLevel, Label> = {
  1: { name: 'risk-1', color: '0e8a16', description: 'DonMerge: docs, tests, translations or looks; no human approval needed' },
  2: { name: 'risk-2', color: 'fbca04', description: 'DonMerge: ordinary change; no human approval needed' },
  3: { name: 'risk-3', color: 'd93f0b', description: 'DonMerge: needs human approval' },
};

/** Labels of the earlier two-level scheme, cleaned up as PRs are relabelled. */
const OLD_LOW_LABEL = 'low-risk';
const OLD_HUMAN_LABEL = 'needs-human-review';

const ALL_LABELS = [...Object.values(LABELS).map((label) => label.name), OLD_LOW_LABEL, OLD_HUMAN_LABEL];
/** Labels that say no human is needed. */
const VOUCHING_LABELS = [LABELS[1].name, LABELS[2].name, OLD_LOW_LABEL];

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

async function ensureLabelExists(pr: PrRef, label: Label): Promise<void> {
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
 * Put the verdict's label on the PR and take the others off. Returns
 * false when nothing was applied because the PR moved on or GitHub refused.
 */
export async function applyRiskLabel(pr: PrRef, level: RiskLevel): Promise<boolean> {
  const wanted = LABELS[level];
  try {
    const current = await fetchPr(pr);
    if (current.head?.sha !== pr.headSha) return false;
    const names = (current.labels ?? []).map((label) => label.name.toLowerCase());
    // Removals first: a partial failure may leave no label, never two.
    for (const name of ALL_LABELS) {
      if (name !== wanted.name && names.includes(name)) await removeLabel(pr, name);
    }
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
 * Withdraw what an earlier run vouched for: the risk 1/2 label and
 * DonMerge's approvals. `risk-3` stays, since it is the safe state. When the
 * PR has moved past `headSha`, only approvals of older commits are withdrawn;
 * anything on the newer head belongs to that head's own run.
 */
export async function withdrawRiskVerdict(pr: PrRef): Promise<void> {
  try {
    const current = await fetchPr(pr);
    const isCurrent = current.head?.sha === pr.headSha;
    for (const { name } of isCurrent ? current.labels ?? [] : []) {
      if (VOUCHING_LABELS.includes(name.toLowerCase())) await removeLabel(pr, name);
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
