/**
 * Type definitions for the DonMerge code review workflow.
 */

export interface WorkerEnv {
  Sandbox: unknown;
  OPENAI_API_KEY: string;
  /** Kimi K3 API key (Kimi Code, OpenAI-compatible). Primary review model when set. */
  KIMI_API_KEY?: string;
  /** GLM 5.2 API key (Zhipu Coding Plan, OpenAI-compatible). */
  GLM_API_KEY?: string;
  /** Optional Anthropic key (used by triage auto-fix). */
  ANTHROPIC_API_KEY?: string;
  /** Cloudflare AI Gateway — when all three are set, ALL LLM traffic routes through
   *  this gateway route (infra-layer fallback chain). Collapses KIMI/GLM/OPENAI keys. */
  CF_AI_GATEWAY_URL?: string;
  CF_AI_GATEWAY_TOKEN?: string;
  CF_AI_GATEWAY_ROUTE?: string;
  /** CLEF on Workers AI — cheap intent classifier (REST) for reply learning
   *  when no chat LLM is available. Requires a token with Workers AI permission. */
  CF_ACCOUNT_ID?: string;
  CF_AI_API_TOKEN?: string;
  GITHUB_WEBHOOK_SECRET: string;
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_TOKEN_PAT?: string;
  /** Primary model in "provider/model" form (e.g. "kimi/k3"). */
  CODEX_MODEL?: string;
  /** Fallback model used when the primary provider fails (e.g. "openai/gpt-4o"). */
  FALLBACK_MODEL?: string;
  MAX_REVIEW_FILES?: string;
  /** Debounce window (seconds) for `pull_request.synchronize` reviews: pushes
   *  are enqueued with this delay and superseded ones are dropped at consume
   *  time, so a burst of pushes produces one review. 0 disables (default 600). */
  REVIEW_PUSH_DEBOUNCE_SECONDS?: string;
  /** 'false' → never review incrementally (default: incremental re-reviews on
   *  top of a fully-reviewed SHA, cost control). */
  DONMERGE_INCREMENTAL_REVIEW?: string;
  /** Enable the scheduled, bounded GitHub reaction feedback collector. */
  DONMERGE_REACTION_SYNC?: string;
  /** 'false' → review docs/lockfile-only PRs like any other (default: trivial
   *  change sets complete a neutral check without an LLM pass). */
  DONMERGE_SKIP_TRIVIAL?: string;
  /** Set to false to stop injecting scoped learnings. */
  DONMERGE_SCOPED_MEMORY?: string;
  /** Optional comma-separated owner/repo allowlist for scoped-memory rollout. */
  DONMERGE_SCOPED_MEMORY_REPOS?: string;
  /** End-to-end model-chain budget in ms (default 35 min, plan 004-U2). */
  REVIEW_TOTAL_BUDGET_MS?: string;
  /** 'true' → add the adversarial investigation rubric to the prompt (003-U2). */
  DONMERGE_ADVERSARIAL_PROMPT?: string;
  /** 'true' → verify critical findings with an independent refutation pass (003-U3). */
  DONMERGE_VERIFY_FINDINGS?: string;
  /** 'true' → second independent search when a high-risk change reviews clean (003-U4). */
  DONMERGE_SECOND_PASS?: string;
  /** 'true' → inject full reviewed files at head as untrusted context (003-U1). */
  DONMERGE_FILE_CONTEXT?: string;
  /** Comma-separated owner/repo list that gets merge-risk labels. Empty = off. */
  DONMERGE_RISK_LABEL_REPOS?: string;
  /** Subset of the above where risk 1 and 2 PRs are also APPROVED. Empty = off. */
  DONMERGE_AUTO_APPROVE_REPOS?: string;
  /** Max prompts a large PR is split into for review (default 3, max 6). */
  DONMERGE_MAX_REVIEW_CHUNKS?: string;
  REPO_CONFIGS?: string;     // "owner/repo:branch,owner/repo2:branch2" - branch is optional
  REVIEW_TRIGGER?: string;
  DONMERGE_POST_FIXED_REPLIES?: string;
  CODE_REVIEW_WORKFLOW?: Workflow;
  DB?: D1Database;
}

// ── Memory system types ─────────────────────────────────────────────────────

export interface ReviewOutcome {
  id?: number;
  owner: string;
  repo: string;
  pr_number: number;
  head_sha: string;
  fingerprint: string;
  logical_key: string;
  rule_id: string;
  file_path: string;
  line: number;
  severity: 'critical' | 'suggestion' | 'low';
  body: string;
  status: 'new' | 'open' | 'fixed' | 'reintroduced' | 'dismissed';
  outcome: 'new' | 'dismissed' | 'accepted' | 'fixed' | 'ignored' | 'overridden';
  outcome_source?: 'reaction' | 'reply' | 'command' | 'implicit';
  previous_severity?: 'critical' | 'suggestion' | 'low';
  new_severity?: 'critical' | 'suggestion' | 'low';
  github_comment_id?: number;
  reviewer_type: 'human' | 'ai';
  created_at?: string;
  updated_at?: string;
}

export interface Feedback {
  id?: number;
  owner: string;
  repo: string;
  pr_number: number;
  fingerprint: string;
  feedback_type: 'dismiss' | 'accept' | 'override' | 'preference';
  feedback_source: 'reaction' | 'reply' | 'command' | 'api';
  feedback_text?: string;
  previous_severity?: 'critical' | 'suggestion' | 'low';
  new_severity?: 'critical' | 'suggestion' | 'low';
  github_user: string;
  github_comment_id?: number;
  created_at?: string;
}

export interface Learning {
  id?: number;
  owner: string;
  repo: string;
  learning_text: string;
  source: 'feedback' | 'inferred' | 'manual';
  category: 'scope' | 'focus' | 'ignore' | 'style' | 'severity';
  confidence: number;
  sample_size: number;
  last_applied_at?: string;
  created_at?: string;
  updated_at?: string;
}

export interface PatternWeight {
  id?: number;
  owner: string;
  repo: string;
  rule_id: string;
  pattern_type: 'style' | 'advisory' | 'critical' | 'vulnerability';
  confidence: number;
  total_findings: number;
  dismissed_count: number;
  accepted_count: number;
  fixed_count: number;
  ignored_count: number;
  last_calculation_at?: string;
  created_at?: string;
  updated_at?: string;
}

export interface MemoryContext {
  ignorePatterns: string[];
  focusAreas: string[];
  highConfidenceRules: { ruleId: string; confidence: number }[];
  preferences: string[];
  scopedLearnings?: Array<{ id: number; learning_text: string; scope_type: string; scope_path: string }>;
}

/**
 * Per-repository configuration
 */
export interface RepoConfig {
  owner: string;
  repo: string;
  /** Allowed PR base branches. Unset = review PRs against any base. */
  baseBranches?: string[];
}

export interface GitHubRepository {
  owner: { login: string };
  name: string;
}

export interface PullRequestPayload {
  number: number;
  /** Present on pull_request events: the head commit the review targets. */
  head?: { sha?: string };
}

export interface CheckRunPayload {
  id: number;
  name: string;
  pull_requests: Array<PullRequestPayload>;
}

export interface WebhookPayload {
  action?: string;
  /** Present on pull_request.edited: base/title/body before the edit. */
  changes?: { base?: { ref?: { from?: string } } };
  installation?: { id: number };
  repository?: GitHubRepository;
  pull_request?: PullRequestPayload;
  issue?: {
    number: number;
    pull_request?: Record<string, unknown>;
  };
  comment?: {
    body?: string;
    id?: number;
    in_reply_to_id?: number;
    user?: { login: string; type?: string };
  };
  check_run?: CheckRunPayload;
  reaction?: { id?: number; content: string };
  sender?: { login: string; type?: string };
}

export interface ReviewComment {
  path: string;
  line: number;
  side: 'LEFT' | 'RIGHT';
  body: string;
  severity: 'critical' | 'suggestion' | 'low';
  issueKey?: string;
  ruleId?: string;
  entityType?: 'method' | 'function' | 'class' | 'variable' | 'module';
  symbolName?: string;
  codeSnippet?: string;
}

/** A PR file with its unified-diff patch, threaded from prepare-files to publish-review. */
export interface FilePatch {
  filename: string;
  patch?: string;
}

/** A review comment that was dropped because its anchor was invalid. */
export interface DroppedComment {
  path: string;
  line: number;
  startLine?: number;
  side: 'LEFT' | 'RIGHT';
  reason: string;
}

export interface PreviousComment {
  id: number;
  path: string;
  line: number;
  body: string;
  inReplyToId?: number;
  fingerprint?: string;
  issueKey?: string;
  ruleId?: string;
  entityType?: 'method' | 'function' | 'class' | 'variable' | 'module';
  symbolName?: string;
  codeSnippet?: string;
  resolved?: boolean;
  resolutionReplyId?: number;
  /** Replies humans left in this thread (oldest first). */
  humanReplies?: string[];
  /** GraphQL node id of the review thread this comment opened (for resolveReviewThread). */
  threadId?: string;
  /** Commit the comment was originally anchored to. */
  originalCommitId?: string;
  /** Line in `originalCommitId` the comment was originally anchored to. */
  originalLine?: number;
  /** Diff side the comment was anchored to. */
  side?: 'LEFT' | 'RIGHT';
}

export type IssueStatus = 'new' | 'open' | 'fixed' | 'reintroduced' | 'dismissed';

export interface TrackedIssue {
  id: string;
  fingerprint: string;
  logicalKey: string;
  anchorKey: string;
  repo: string;
  prNumber: number;
  ruleId: string;
  entityType: 'method' | 'function' | 'class' | 'variable' | 'module';
  symbolName: string;
  filePath: string;
  line: number;
  side: 'LEFT' | 'RIGHT';
  snippetHash: string;
  severity: 'critical' | 'suggestion' | 'low';
  body: string;
  status: IssueStatus;
  githubCommentId?: number;
  resolutionReplyId?: number;
  firstSeenCommit: string;
  lastSeenCommit: string;
  fixedCommit?: string;
  createdAt: string;
  updatedAt: string;
}

export interface FileSummary {
  path: string;
  changeType: 'added' | 'modified' | 'deleted' | 'renamed';
  summary: string;
}

/**
 * Structured PR summary for rich review output
 */
export interface PRSummary {
  overview: string;           // 1-2 sentence high-level description
  keyChanges: string[];       // List of main changes
  codeQuality: string;        // Assessment of code quality
  testingNotes: string;       // Testing coverage/observations
  riskAssessment: string;     // Risk level and concerns
}

export interface ReviewResult {
  approved: boolean;
  summary: string;            // Fallback simple summary
  prSummary?: PRSummary;      // Structured summary (preferred)
  lineComments: ReviewComment[];
  criticalIssues: string[];
  suggestions: string[];
  resolvedComments?: number[];
  fileSummaries?: FileSummary[];
  /** True when verification withheld criticals for insufficient evidence: a
   * full-coverage run must report neutral, never a green clean (plan 003-U3). */
  verificationPending?: boolean;
  /** A potentially substantive critical candidate was withheld by the quality filter. */
  qualityFilterPending?: boolean;
  /** Memory reached the model but the record of its provenance could not be saved. */
  memoryProvenancePending?: boolean;
  /** Previous DonMerge review threads still need a human resolution. */
  unresolvedReviewThreads?: number;
}

/**
 * Parsed feedback command (matches feedback-handler ParsedCommand shape).
 * Defined here to avoid circular dependency with feedback-handler.ts.
 */
export interface FeedbackCommand {
  type: 'dismiss' | 'accept' | 'override' | 'preference' | 'memory_approve' | 'memory_revoke' | 'memory_list' | 'memory_scope';
  fingerprint?: string;
  text?: string;
  newSeverity?: 'critical' | 'suggestion' | 'low';
}

export interface WebhookContext {
  owner: string;
  repo: string;
  prNumber: number;
  retrigger: boolean;
  commentId?: number;
  reactionId?: number;
  commentType?: 'issue' | 'review';
  installationId?: number;
  instruction?: string;
  focusFiles?: string[];
  feedback?: FeedbackCommand;
  githubUser?: string;
  inReplyToId?: number;
  /** Head SHA when the triggering event carries it (pull_request events). */
  headSha?: string;
  /** Only withdraw the previous merge-risk verdict; never starts a review. */
  withdrawRiskOnly?: boolean;
  /** GitHub `action` of the triggering event (e.g. opened/synchronize) — set
   *  only for review triggers on pull_request events. The queue consumer uses
   *  it to drop debounced pushes superseded by a newer head. */
  triggerAction?: string;
  /** Natural-language reply to a review comment — candidate for reply learning. */
  naturalReply?: boolean;
  /** Reply/comment body as received in the webhook (queue consumers can't refetch it). */
  commentBody?: string;
}

export interface FastValidationResult {
  shouldProcess: boolean;
  status: number;
  body: Record<string, unknown>;
  context?: WebhookContext;
}

export interface TriggerResult {
  shouldRun: boolean;
  prNumber: number;
  retrigger: boolean;
  commentId?: number;
  reactionId?: number;
  commentType?: 'issue' | 'review';
  instruction?: string;
  focusFiles?: string[];
  reason?: string;
  feedback?: FeedbackCommand;
  githubUser?: string;
  inReplyToId?: number;
  /** Head SHA when the triggering event carries it (pull_request events). */
  headSha?: string;
  /** True when this is a natural-language reply that may teach something (not a review trigger). */
  naturalReply?: boolean;
  commentBody?: string;
}

export interface ModelConfig {
  providerID: string;
  modelID: string;
}

/**
 * Repository context files for better code review
 */
export interface RepoContext {
  // Standards/Instructions files
  agents?: string;         // AGENTS.md
  cursorrules?: string;    // .cursorrules
  claude?: string;         // CLAUDE.md
  contributing?: string;   // CONTRIBUTING.md
  development?: string;    // DEVELOPMENT.md

  // Config files
  packageJson?: string;    // package.json
  tsconfig?: string;       // tsconfig.json
  eslint?: string;         // eslint.config.js or .eslintrc.*
  prettier?: string;       // .prettierrc or .prettierrc.json
  biome?: string;          // biome.json

  // Documentation
  readme?: string;         // README.md
}

/**
 * A skill entry from .donmerge — a repo file used as LLM context.
 */
export interface DonmergeSkill {
  /** Path to the file in the repo (e.g., "DESIGN.md", "docs/API_CONVENTIONS.md") */
  path: string;
  /** Human-readable description of what this file provides to the reviewer */
  description: string;
}

/**
 * Parsed .donmerge configuration file.
 * All fields are optional — an empty file or missing file is valid.
 */
export interface DonmergeConfig {
  /** Schema version. Must be "1". */
  version?: string;
  /** Glob patterns for files to exclude from review. */
  exclude?: string[];
  /** Glob patterns for files to always include (overrides exclude). */
  include?: string[];
  /** Additional context files for the LLM reviewer. */
  skills?: DonmergeSkill[];
  /** Custom instructions appended to the review prompt. */
  instructions?: string;
  /** Path-specific severity overrides. Map of glob pattern → severity. */
  severity?: Record<string, 'critical' | 'suggestion' | 'low'>;
  /** What needs a human reviewer (merge-risk labels). */
  risk?: MergeRiskConfig;
}

export interface MergeRiskConfig {
  /** Globs that count as risk 1, on top of the built-in ones. */
  low?: string[];
  /** Globs that always need a human (risk 3), on top of the built-in ones. */
  human?: string[];
  /** Changed code lines above which a PR needs a human (default 400). */
  max_lines?: number;
}

/**
 * Resolved .donmerge config with skills content fetched.
 * This is the runtime object passed through the pipeline.
 */
export interface DonmergeResolved {
  /** Original parsed config (may be partial/empty). */
  config: DonmergeConfig;
  /** Fetched skills content: path → content. */
  skillsContent: Map<string, string>;
  /** Skills that failed to fetch: path → error. */
  skillsErrors: Map<string, string>;
}
