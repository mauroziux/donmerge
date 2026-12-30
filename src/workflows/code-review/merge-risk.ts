/**
 * Merge risk: how much does this PR need a human?
 *
 *   1  nothing that runs in production changed, or only its looks
 *   2  ordinary code change, small enough for the review to vouch for
 *   3  a person has to approve it
 *
 * The question asked is "what really needs a human", not "what is provably
 * safe". Level 3 has three sources, taken from ~720 merged PRs of a production
 * repository traced to the fixes they later needed (see README):
 *   - size: PRs over 400 changed code lines were 27% of the total and caused
 *     two thirds of the traced bugs. By far the best predictor.
 *   - impact: money, access, data and deployment. Access is also read from the
 *     changed lines, since those checks live in ordinary code. Small changes there rarely
 *     broke, but a mistake is expensive or cannot be undone.
 *   - the review itself found a blocker, or did not read all the code.
 *
 * This is NOT `review-risk.ts`, which decides how DEEP a review goes and is
 * deliberately jumpy (one matching word escalates).
 */

import type { CoverageManifest } from './review-coverage';
import { globMatch } from './donmerge';
import { isPresentationalPatch, isTemplateFile } from './presentational';
import type { MergeRiskConfig, ReviewResult, WorkerEnv } from './types';

export type RiskLevel = 1 | 2 | 3;

export interface MergeRiskFile {
  filename: string;
  previous_filename?: string;
  status?: string;
  patch?: string;
  /** Added + deleted lines, as GitHub counts them. */
  changes?: number;
}

export interface MergeRisk {
  level: RiskLevel;
  reasons: string[];
}

/** Path half of the decision, taken over the full PR file list. */
export interface PathRisk extends MergeRisk {
  /** Code files the plan could not send to the model (budget, unreadable diff). */
  unreviewedCode: number;
  /** GitHub listed fewer files than the PR has, so some were never assessed. */
  listingIncomplete: boolean;
  /** Pending files known when planning; more later means a review part failed. */
  plannedPending: number;
}

export const DEFAULT_MAX_CODE_LINES = 400;

/** Does not run in production, or only changes how things look or read. */
const INERT = new RegExp(
  [
    String.raw`(^|\/)(docs?|tests?|__tests__|__mocks__|fixtures|lang|locales?|i18n|translations)\/`,
    String.raw`\.(md|mdx|rst|adoc|css|scss|sass|less|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|eot|snap)$`,
    String.raw`\.(test|spec|stories)\.[a-z]+$`,
    String.raw`(^|\/)(phpstan-baseline[^/]*\.neon|LICENSE|\.gitignore|\.editorconfig|\.prettierignore|\.gitattributes)$`,
  ].join('|'),
  'i'
);

/** Checked before INERT: these matter wherever they live. */
const CRITICAL_ANYWHERE: Array<[RegExp, string]> = [
  [/(^|\/)(package(-lock)?\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|composer\.(json|lock)|requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|uv\.lock|Pipfile(\.lock)?|Gemfile(\.lock)?|go\.(mod|sum)|Cargo\.(toml|lock)|pom\.xml|build\.gradle(\.kts)?|[^/]+\.csproj)$/i, 'dependencies'],
  [/(^|\/)(\.github|\.circleci|\.husky)\/|(^|\/)(\.gitlab-ci\.yml|Jenkinsfile|Makefile|CODEOWNERS|wrangler\.(jsonc?|toml)|deploy\.[a-z]+)$|(^|\/)(Dockerfile|docker-compose)[^/]*$|(^|\/)docker\/|\.tf$/i, 'CI, build or deployment'],
  [/(^|\/)(AGENTS|CLAUDE|GEMINI|SKILL)\.md$|(^|\/)\.(donmerge|cursorrules)$|(^|\/)\.(agents|claude|cursor|opencode)\//i, 'agent or reviewer instructions'],
  [/(^|\/)\.env(?!\.example$)[^/]*$/i, 'environment configuration'],
];

/** Checked on code only: a test or a translation about payments is inert. */
const CRITICAL_CODE: Array<[RegExp, string]> = [
  [/(^|\/)migrations?\/|\.sql$/i, 'database migration'],
  // Ordinary config files are not here: 0 of 14 traced PRs broke anything.
  [/(^|\/)config\/(session|cors|sanctum|database)\.[a-z]+$/i, 'security or database configuration'],
  [/(^|\/)(policies|guards)\/|(^|\/)middleware\/.*(auth|access|admin|role|secur|tenant|verif|csrf|signature)/i, 'authentication or permissions'],
];

/** Matched against whole words of the path, so `Recharge` is not `charge`. */
const CRITICAL_WORDS: Array<[Set<string>, string]> = [
  [new Set(['payment', 'payments', 'billing', 'stripe', 'invoice', 'invoices', 'invoicing', 'refund', 'refunds', 'checkout', 'payout', 'payouts', 'charge', 'charges', 'wallet']), 'payments'],
  [new Set(['auth', 'oauth', 'sso', 'authentication', 'authorization', 'login', 'password', 'passwords', 'permission', 'permissions', 'impersonate', 'impersonation', 'credentials', 'secrets', 'encryption']), 'authentication or permissions'],
];

/**
 * Lines that decide who may do what, or to which tenant's records. Paths miss
 * these: such checks live in ordinary controllers, routes and components.
 */
const ACCESS_CHECK = new RegExp(
  [
    String.raw`\bauthorize(?:Resource|ForUser)?\s*\(|\bGate::|@can(?:not|any)?\b|(?:->|\.)(?:can|cannot|canAny)\(`,
    String.raw`\bmiddleware\b.*['"](?:can:|auth|role|permission|signed|verified)|['"](?:can|auth|role|permission):[^'"]+['"]`,
    String.raw`\babort(?:_if|_unless)?\s*\(.*\b(?:401|403|404)\b`,
    String.raw`\b(?:has(?:Any)?(?:Role|Permission)\w*|is_?super_?admin|is_?admin|isAuthori[sz]ed|require(?:Auth|Role|Admin|Permission)\w*)\b`,
    String.raw`\bscopeBindings\b|\bwithoutScopedBindings\b|\bwithoutGlobalScopes?\b|\bRule::exists\(.*->where\(`,
  ].join('|'),
  'i'
);
const KEY_FILE = /(^|\/)id_(rsa|dsa|ecdsa|ed25519)$|\.(pem|key|p12|pfx|jks|keystore)$/i;
/** A key committed under any name. Removing one matters too: whatever used it stops working. */
const KEY_MATERIAL = /^[+-].*(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|"private_key"\s*:)/m;
/** Many access fixes look like ordinary code; their title is what gives them away. */
const SECURITY_TITLE = /\b(?:security|vulnerabilit(?:y|ies)|CVE-\d+)\b/i;
const COMMENT_LINE = /^\s*(?:\*|\/[/*]|#(?!\[)|<!--|\{\{--)/;

/** Added, removed or altered, but not merely moved or re-indented. */
function changesAccessCheck(patch: string): boolean {
  const checks = (side: string) =>
    patch
      .split('\n')
      .filter((line) => line[0] === side && !COMMENT_LINE.test(line.slice(1)) && ACCESS_CHECK.test(line))
      .map((line) => line.slice(1).trim())
      .sort()
      .join('\n');
  return checks('+') !== checks('-');
}

const words = (path: string) =>
  path.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/);

/** Filenames are contributor-controlled: keep them inside their code span. */
const code = (path: string) => `\`${path.replace(/[`\r\n]/g, '')}\``;

const matchesAny = (path: string, patterns: string[] = []) => patterns.some((pattern) => globMatch(path, pattern));

function criticalAnywhere(path: string, config: MergeRiskConfig | undefined, policyPaths: string[]): string | undefined {
  return CRITICAL_ANYWHERE.find(([pattern]) => pattern.test(path))?.[1]
    ?? (policyPaths.includes(path) ? 'agent or reviewer instructions' : undefined)
    ?? (matchesAny(path, config?.human) ? 'marked for human review in .donmerge' : undefined);
}

function criticalCode(path: string): string | undefined {
  const pathWords = words(path);
  return CRITICAL_CODE.find(([pattern]) => pattern.test(path))?.[1]
    ?? CRITICAL_WORDS.find(([set]) => pathWords.some((word) => set.has(word)))?.[1];
}

export interface PathRiskOptions {
  config?: MergeRiskConfig;
  /** Written by the author, so it can only raise the level. */
  title?: string;
  /** Files the reviewer is instructed by (`skills` in .donmerge). */
  policyPaths?: string[];
  /** Files the repository told DonMerge not to review (generated, vendored). */
  isExcluded?: (path: string) => boolean;
}

export function assessPathRisk(files: MergeRiskFile[], options: PathRiskOptions = {}): MergeRisk & { codeFiles: string[] } {
  const { config, title = '', policyPaths = [], isExcluded = () => false } = options;
  if (files.length === 0) return { level: 3, reasons: ['no files to assess'], codeFiles: [] };

  const critical = new Map<string, string[]>();
  const codeFiles: string[] = [];
  let lines = 0;
  let excluded = 0;
  for (const file of files) {
    // A rename is judged by both names, so moving code into docs/ stays visible.
    const names = file.previous_filename ? [file.filename, file.previous_filename] : [file.filename];
    const flag = (reason: string) => critical.set(reason, [...(critical.get(reason) ?? []), code(file.filename)]);

    const anywhere = names.map((name) => criticalAnywhere(name, config, policyPaths)).find(Boolean);
    if (anywhere) {
      flag(anywhere);
      continue;
    }
    if (names.every((name) => INERT.test(name) || matchesAny(name, config?.low))) continue;
    if (names.some((name) => KEY_FILE.test(name)) || (file.patch && KEY_MATERIAL.test(file.patch))) {
      codeFiles.push(file.filename);
      flag('keys or credentials');
      continue;
    }
    // Not reviewed, yet it may run in production (compiled assets): nobody can vouch for it.
    if (names.every((name) => INERT.test(name) || matchesAny(name, config?.low) || isExcluded(name))) {
      excluded += 1;
      continue;
    }
    if (names.length === 1 && isTemplateFile(file.filename) && file.patch && isPresentationalPatch(file.patch)) continue;

    codeFiles.push(file.filename);
    lines += file.changes ?? (file.patch ?? '').split('\n').filter((line) => /^[+-]/.test(line)).length;
    const reason = names.map(criticalCode).find(Boolean);
    if (reason) flag(reason);
    else if (file.patch && changesAccessCheck(file.patch)) flag('access check changed');
  }

  const reasons = [...critical].map(([reason, paths]) =>
    `${reason} (${paths[0]}${paths.length > 1 ? ` and ${paths.length - 1} more` : ''})`);
  const maxLines = config?.max_lines ?? DEFAULT_MAX_CODE_LINES;
  if (lines > maxLines) reasons.push(`large change: ${lines} lines of code (limit ${maxLines})`);

  if (codeFiles.length > 0 && SECURITY_TITLE.test(title)) reasons.push('the title says it is a security change');

  if (reasons.length > 0) return { level: 3, reasons, codeFiles };
  if (codeFiles.length === 0) {
    return excluded > 0
      ? { level: 2, reasons: ['files excluded in .donmerge were not reviewed'], codeFiles }
      : { level: 1, reasons: ['only docs, tests, translations or visual changes'], codeFiles };
  }
  return { level: 2, reasons: [`${lines} lines of code outside critical areas`], codeFiles };
}

/** Path level plus what the review adds. The review can only raise it. */
export function decideMergeRisk(input: {
  paths: PathRisk;
  review: Pick<ReviewResult, 'approved' | 'verificationPending' | 'qualityFilterPending' | 'unresolvedReviewThreads'>;
  coverage: CoverageManifest;
}): MergeRisk {
  const { paths, review, coverage } = input;
  const raised: string[] = [];
  if ((review.unresolvedReviewThreads ?? 0) > 0) raised.push('earlier blocking DonMerge threads are still open');
  else if (!review.approved) raised.push('the review found blocking problems');
  if (review.verificationPending || review.qualityFilterPending) raised.push('a possible critical problem could not be confirmed');
  // Not from `coverage`: an incremental run only discovers what changed since the last review.
  if (paths.listingIncomplete) {
    raised.push('GitHub did not list every changed file');
  } else if (paths.level !== 1 && (paths.unreviewedCode > 0 || coverage.pendingCount > paths.plannedPending)) {
    raised.push('not all of the code was reviewed');
  }
  return raised.length > 0
    ? { level: 3, reasons: [...raised, ...(paths.level === 3 ? paths.reasons : [])] }
    : { level: paths.level, reasons: paths.reasons };
}

const HEADLINE: Record<RiskLevel, string> = {
  1: '🟢 **Risk 1**: no human approval needed',
  2: '🟡 **Risk 2**: no human approval needed',
  3: '🔴 **Risk 3**: needs human approval',
};

export function formatMergeRisk(risk: MergeRisk): string {
  const more = risk.reasons.length > 3 ? `; and ${risk.reasons.length - 3} more` : '';
  return `${HEADLINE[risk.level]}. ${risk.reasons.slice(0, 3).join('; ')}${more}.`;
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
