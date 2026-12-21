/**
 * Merge-risk classification: may this PR go without a human reviewer?
 *
 * This is NOT `review-risk.ts`. That module decides how DEEP a review goes and
 * is deliberately jumpy (one matching word escalates). This one answers the
 * opposite question, so it is an allowlist: a PR is low risk only when every
 * file is on it AND the review itself was complete and clean. Anything unknown,
 * unread or in doubt needs a human.
 */

import type { CoverageManifest } from './review-coverage';
import { globMatch } from './donmerge';
import type { MergeRiskConfig, ReviewResult, WorkerEnv } from './types';

export interface MergeRiskFile {
  filename: string;
  previous_filename?: string;
  status?: string;
  patch?: string;
}

/** Path half of the decision, taken over the full PR file list. */
export interface PathRisk {
  eligible: boolean;
  reasons: string[];
}

export interface MergeRiskDecision {
  level: 'low' | 'human';
  reasons: string[];
}

/** Default allowlist: nothing here runs in production logic. */
export const DEFAULT_LOW_RISK_PATHS = [
  'docs/**',
  '**/*.md',
  '**/*.rst',
  '**/*.adoc',
  'tests/**',
  'test/**',
  '**/__tests__/**',
  '**/*.test.*',
  '**/*.spec.*',
  'lang/**',
  'resources/lang/**',
  '**/locales/**',
  '**/*.css',
  '**/*.scss',
];

/** Never low risk, whatever `.donmerge` says. */
const ALWAYS_HUMAN: Array<[RegExp, string]> = [
  [/(^|\/)(package(-lock)?\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|composer\.(json|lock)|requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|uv\.lock|Pipfile(\.lock)?|Gemfile(\.lock)?|go\.(mod|sum)|Cargo\.(toml|lock)|pom\.xml|build\.gradle(\.kts)?|[^/]+\.csproj)$/i, 'dependencies'],
  [/(^|\/)(\.github|\.circleci|\.husky)\/|(^|\/)(\.gitlab-ci\.yml|Jenkinsfile|Makefile|CODEOWNERS|wrangler\.(jsonc?|toml))$|(^|\/)(Dockerfile|docker-compose)[^/]*$|\.tf$/i, 'CI, build or deployment'],
  [/(^|\/)migrations?\/|\.sql$/i, 'database migration'],
  [/(^|\/)config\/|(^|\/)\.env[^/]*$/i, 'configuration'],
  [/(^|\/)(AGENTS|CLAUDE|GEMINI|SKILL|CONTRIBUTING|DEVELOPMENT)\.md$|(^|\/)\.(donmerge|cursorrules)$|(^|\/)\.(agents|claude|cursor|opencode)\//i, 'agent or reviewer instructions'],
];

/**
 * Extra guard for code a repository adds to the allowlist itself. Not applied
 * to the default paths: a test or translation about login is still inert.
 */
const SENSITIVE_CODE: Array<[RegExp, string]> = [
  [/auth|login|password|permission|polic|middleware|guard|token|secret/i, 'authentication or permissions'],
  [/payment|billing|stripe|invoice|charge|refund|money|wallet/i, 'payments'],
];

const matchesAny = (path: string, patterns: string[]) => patterns.some((pattern) => globMatch(path, pattern));

function pathReason(path: string, lowPaths: string[], humanPaths: string[], policyPaths: string[]): string | null {
  for (const [pattern, reason] of ALWAYS_HUMAN) {
    if (pattern.test(path)) return reason;
  }
  if (policyPaths.includes(path)) return 'agent or reviewer instructions';
  if (matchesAny(path, humanPaths)) return 'marked for human review in .donmerge';
  if (!matchesAny(path, lowPaths)) return 'outside the low-risk paths';
  if (!matchesAny(path, DEFAULT_LOW_RISK_PATHS)) {
    for (const [pattern, reason] of SENSITIVE_CODE) {
      if (pattern.test(path)) return reason;
    }
  }
  return null;
}

/** Filenames are contributor-controlled: keep them inside their code span. */
const code = (path: string) => `\`${path.replace(/[`\r\n]/g, '')}\``;

export function assessPathRisk(
  files: MergeRiskFile[],
  config?: MergeRiskConfig,
  policyPaths: string[] = []
): PathRisk {
  if (files.length === 0) return { eligible: false, reasons: ['no files to assess'] };
  const lowPaths = config?.low ?? DEFAULT_LOW_RISK_PATHS;
  const humanPaths = config?.human ?? [];
  const reasons: string[] = [];
  for (const file of files) {
    // A rename is judged by both names, so moving code into docs/ stays visible.
    const names = file.previous_filename ? [file.filename, file.previous_filename] : [file.filename];
    const reason = names.map((name) => pathReason(name, lowPaths, humanPaths, policyPaths)).find(Boolean)
      ?? (file.status === 'removed' ? 'file deleted' : null)
      ?? (file.patch ? null : 'diff not readable');
    if (reason) reasons.push(`${code(file.filename)}: ${reason}`);
  }
  return { eligible: reasons.length === 0, reasons };
}

export function decideMergeRisk(input: {
  paths: PathRisk;
  review: ReviewResult;
  coverage: CoverageManifest;
  missingPolicyFiles: string[];
  /**
   * Every open DonMerge thread, suggestions included. The approval gate lets
   * non-blocking ones through; going without a human does not.
   */
  openThreads: number;
}): MergeRiskDecision {
  const { paths, review, coverage, missingPolicyFiles } = input;
  const reasons = [...paths.reasons];
  if (input.openThreads > 0) reasons.push('earlier DonMerge threads are still open');
  else if (!review.approved) reasons.push('blocking findings');
  // `incrementalSince` runs only vouch for the last commits, not the whole PR.
  if (!coverage.scopeComplete || coverage.excludedPolicyCount > 0 || coverage.incrementalSince) {
    reasons.push('not every changed file was reviewed in this run');
  }
  if (missingPolicyFiles.length > 0) reasons.push('the review policy is incomplete');
  if (review.verificationPending || review.qualityFilterPending || review.memoryProvenancePending) {
    reasons.push('the review left unconfirmed points');
  }
  return paths.eligible && reasons.length === 0
    ? { level: 'low', reasons: ['only low-risk paths, fully reviewed, no blocking findings'] }
    : { level: 'human', reasons };
}

export function formatMergeRisk(decision: MergeRiskDecision): string {
  const shown = decision.reasons.slice(0, 3).join('; ');
  const more = decision.reasons.length > 3 ? `; and ${decision.reasons.length - 3} more` : '';
  return decision.level === 'low'
    ? `🟢 **Low risk** — ${shown}.`
    : `🧑‍⚖️ **Needs human review** — ${shown}${more}.`;
}

function listed(list: string | undefined, owner: string, repo: string): boolean {
  const fullName = `${owner}/${repo}`.toLowerCase();
  return (list ?? '').split(',').some((entry) => entry.trim().toLowerCase() === fullName);
}

/** Labels are an explicit, per-repository opt-in. */
export function riskLabelsEnabled(env: Pick<WorkerEnv, 'DONMERGE_RISK_LABEL_REPOS'>, owner: string, repo: string): boolean {
  return listed(env.DONMERGE_RISK_LABEL_REPOS, owner, repo);
}

/** Approving is a second opt-in and requires the labels to be on as well. */
export function autoApproveEnabled(
  env: Pick<WorkerEnv, 'DONMERGE_RISK_LABEL_REPOS' | 'DONMERGE_AUTO_APPROVE_REPOS'>,
  owner: string,
  repo: string
): boolean {
  return riskLabelsEnabled(env, owner, repo) && listed(env.DONMERGE_AUTO_APPROVE_REPOS, owner, repo);
}
