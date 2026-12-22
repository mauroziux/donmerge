# DonMerge Architecture

This document describes the system architecture of DonMerge — an AI-powered code review and Sentry triage service running on Cloudflare Workers.

---

## Table of Contents

- [System Overview](#system-overview)
- [Code Review Pipeline](#code-review-pipeline)
- [Quality Calibration System](#quality-calibration-system)
- [Issue Tracking Lifecycle](#issue-tracking-lifecycle)
- [Publish-Path Guards](#publish-path-guards)
- [Error Handling and Retries](#error-handling-and-retries)
- [Configuration](#configuration)

---

## System Overview

DonMerge is a Cloudflare Worker that receives code review requests via GitHub webhooks or a Push API, processes them through a durable Cloudflare Workflow pipeline, and publishes results back to GitHub as check runs and line comments.

```mermaid
graph TD
    subgraph EntryPoints ["Entry Points"]
        GW["GitHub Webhook<br/>/webhook/github"]
        PA["Push API<br/>POST /api/v1/review"]
        SW["Sentry Webhook<br/>/webhook/sentry"]
    end

    subgraph Worker ["DonMerge Worker"]
        subgraph DurableObjects ["Durable Objects"]
            RP["ReviewProcessor<br/>Status & Concurrency"]
            RL["RateLimiter<br/>API Rate Limiting"]
            TP["TriageProcessor<br/>Error Triage"]
        end

        subgraph Workflows ["Cloudflare Workflows"]
            CRW["CodeReviewWorkflow<br/>4-Step Durable Pipeline"]
        end

        subgraph Sandbox ["Sandbox Container"]
            FLUE["OpenCode Runtime<br/>OpenCode 2 Server"]
        end
    end

    subgraph ExternalServices ["External Services"]
        GH["GitHub API<br/>PR data, check runs, comments"]
        KIMI["Kimi Code API<br/>K3 primary reviews"]
        OAI["OpenAI API<br/>Automatic fallback"]
    end

    subgraph Downstream ["Downstream Integrations"]
        GIH["GitHub Issues"]
        LIN["Linear"]
        JIR["Jira"]
    end

    GW --> RP
    PA --> RP
    SW --> TP
    RP --> CRW
    CRW --> GH
    CRW --> FLUE
    FLUE --> KIMI
    FLUE -. primary failure .-> OAI
    CRW --> RP
    TP --> GH
    TP --> GIH
    TP --> LIN
    TP --> JIR
```

### Component Responsibilities

| Component | Role |
|-----------|------|
| **ReviewProcessor DO** | Stores review context and status, provides RPC methods for workflow. Does NOT execute the review — that's the workflow's job. |
| **CodeReviewWorkflow** | 4-step durable pipeline: fetch PR data → prepare files → run LLM review → publish review. Owns phase orchestration and sandbox/config/prompt setup, while model ordering and output repair live in `review-model-runner.ts`. |
| **review-model-runner** | Runs the quality-preserving model chain. Each model gets one format-repair prompt; provider/output failures fall through to the next model. Exhausted model failures become non-retryable at the Workflow seam. |
| **Sandbox + OpenCode** | Cloudflare container running OpenCode. It registers Kimi Code as an OpenAI-compatible `kimi` provider for primary reviews and retains direct providers for fallback. |
| **RateLimiter DO** | Enforces API rate limits for Push API keys (per-key: 30 req/min for live, 10 req/min for test). |
| **TriageProcessor DO** | Handles Sentry error triage — root cause analysis and auto-fix PR creation. |

---

## Code Review Pipeline

The code review pipeline is a Cloudflare Workflow (`CodeReviewWorkflow`) with 4 durable steps. Each step has configurable retries and timeouts.

```mermaid
sequenceDiagram
    participant GH as GitHub / Push API
    participant DO as ReviewProcessor DO
    participant WF as CodeReviewWorkflow
    participant GA as GitHub API
    participant SB as Sandbox + OpenCode
    participant KIMI as Kimi Code API
    participant OAI as OpenAI API (fallback)

    GH->>DO: startReview(context)
    DO-->>GH: 202 Accepted

    DO->>WF: create WorkflowInstance<br/>(PR ID, or comment-specific ID for @donmerge re-reviews)

    WF->>DO: updateFromWorkflow(state: running)

    rect rgb(240, 248, 255)
        Note over WF,GA: Step 1: fetch-pr-data
        WF->>GA: Resolve GitHub token
        WF->>GA: GET /repos/{owner}/{repo}/pulls/{prNumber}
        WF->>GA: Fetch .donmerge config
        WF->>GA: Add 👀 reaction to trigger comment
        WF->>GA: Resolve .donmerge skills
        WF->>GA: Create check run
        GA-->>WF: PR data + checkRunId
    end

    rect rgb(240, 255, 240)
        Note over WF,GA: Step 2: prepare-files
        WF->>GA: GET /repos/{owner}/{repo}/pulls/{prNumber}/files
        WF->>WF: Apply focus files filter
        WF->>WF: Apply .donmerge exclude/include
        WF->>GA: Fetch repo context (CONTRIBUTING.md, tsconfig, etc.)
        WF->>GA: Fetch previous DonMerge comments (if retrigger)
        GA-->>WF: Diff text + repo context
    end

    rect rgb(255, 248, 240)
        Note over WF,OAI: Step 3: run-llm-review
        WF->>SB: Provision sandbox + OpenCode server
        WF->>SB: Inject KIMI_API_KEY + OPENAI_API_KEY
        WF->>SB: Resolve ordered models
        SB->>KIMI: Prompt primary model (default: kimi/k3)
        KIMI-->>SB: JSON review result
        alt Invalid output
            SB->>KIMI: One format-repair prompt
            KIMI-->>SB: JSON review result
        else Provider or timeout failure
            SB->>SB: Classify model failure
        end
        alt Model still fails
            SB->>OAI: Try next configured model (GLM → fallback)
            OAI-->>SB: JSON review result
        end
        SB-->>WF: Valid normalized review result
        WF->>WF: Apply quality gate (filterLineCommentsByQuality)
        WF->>WF: Apply severity overrides
        WF->>WF: Recompute approval (withBlockingApproval)
    end

    rect rgb(255, 240, 255)
        Note over WF,GA: Step 4: publish-review
        WF->>DO: loadTrackedIssuesRpc()
        DO-->>WF: stored issues
        WF->>WF: Build current issues + match to stored
        WF->>WF: Transition observed issues (new/open/reintroduced)
        Note over WF: Absence alone does not establish a fix
        WF->>GA: Resolve threads the model claimed fixed AND whose anchored code changed
        WF->>DO: saveTrackedIssuesRpc(updated issues)
        WF->>GA: Filter comments (only new + reintroduced)
        WF->>GA: Publish review (summary + line comments)
        WF->>GA: Attach comment IDs to new issues
        WF->>GA: Complete check run (pass/fail)
        WF->>GA: Update PR description
    end

    WF->>DO: updateFromWorkflow(state: complete, result)
    DO->>DO: Redact githubToken from stored context
```

### Step Configuration

| Step | Retries | Timeout | Backoff |
|------|---------|---------|---------|
| `fetch-pr-data` | 3 | 2 minutes | Exponential |
| `prepare-files` | 2 | 2 minutes | Exponential |
| `run-llm-review` | 2 | 20 minutes | Exponential |
| `publish-review` | 2 | 3 minutes | Exponential |

`run-llm-review` handles model quality retries locally: one format-repair attempt per model, then fallback to the next model. If every model fails due to provider or output errors, it throws `NonRetryableError` so Cloudflare does not replay the exhausted model chain. Unclassified sandbox/infrastructure failures remain eligible for the durable step retry.

### Deterministic Workflow IDs

Regular PR events use a stable Workflow ID: `review-{owner}-{repo}-{prNumber}`. A comment-triggered `@donmerge` re-review adds the GitHub comment ID: `review-{owner}-{repo}-{prNumber}-comment-{commentId}`.

This ensures that:
- The ReviewProcessor DO still provides one concurrency/status scope per PR
- Duplicate delivery of the same webhook maps to the same workflow instance
- A later comment re-review runs with its **fresh** webhook payload (installation credentials, focus files, and instructions), rather than restarting stale workflow params
- Status queries retain the stable PR-level job ID

---

## Model Quality and Retry Policy

The model execution seam is intentionally separate from the durable Workflow seam:

1. Resolve the ordered list: AI Gateway route when enabled, then direct GLM (`glm-5.4`) when configured, then `FALLBACK_MODEL`. The Worker's cron calls GLM once per deployed version and once a day; `GET /health/fallback` shows the last result, and the `GLM fallback check` workflow fails when it is bad or out of date.
2. Give each model one initial prompt and one format-repair prompt when the structured result is invalid.
3. Treat provider errors, timeouts, invalid JSON, and schema failures as model failures and move to the next model.
4. After all models fail, fail the Workflow without replaying the already-exhausted model chain.
5. Retry the durable step only for errors outside model execution, such as sandbox setup or other unclassified infrastructure failures.

This concentrates model ordering, parsing, and quality-repair policy in `review-model-runner.ts`; `CodeReviewWorkflow` retains durable orchestration and sandbox lifecycle.

## Quality Calibration System

DonMerge implements a post-LLM quality gate that filters out generic, vague, or style-only findings. This prevents noise from blocking PRs and ensures only concrete, high-confidence issues affect the approval decision.

### Background

An audit of 100 PRs found that approximately 80% of LLM-generated inline findings were generic, vague, or style-related — not true blocking issues. The quality gate was introduced to separate real correctness risks from noise.

### How the Quality Gate Works

```mermaid
flowchart TD
    A["LLM Output<br/>lineComments + criticalIssues"] --> B["filterLineCommentsByQuality"]

    B --> C{"Is it style/noise?"}
    C -->|Yes| D["DROPPED<br/>PHPDoc, imports,<br/>formatting, naming"]
    C -->|No| E{"Is it vague advisory?"<br/>ensure/verify/consider<br/>without mechanism}

    E -->|Yes| F["DROPPED<br/>No concrete failure<br/>mechanism described"]
    E -->|No| G{"Severity = critical?"}

    G -->|Yes| H{"Has concrete<br/>failure mechanism?"}
    H -->|Yes| I["🔴 KEEP as critical<br/>Blocks merge"]
    H -->|No| J["DROPPED<br/>Critical without<br/>concrete mechanism"]

    G -->|No| K{"Has concrete<br/>failure mechanism?"}
    K -->|Yes| L["🟡 LABEL as Suggestion<br/>Non-blocking"]
    K -->|No| M["DROPPED<br/>Non-critical without<br/>mechanism"]

    B --> N["filterCriticalIssuesByQuality"]
    N --> O{"Has concrete<br/>failure mechanism?"}
    O -->|Yes| P["KEEP in criticalIssues"]
    O -->|No| Q["DROPPED"]

    I --> R["withBlockingApproval"]
    L --> R
    P --> R
    R --> S{"Any critical findings<br/>remaining?"}
    S -->|Yes| T["approved = false<br/>Check run FAILS"]
    S -->|No| U["approved = true<br/>Check run PASSES"]
```

### Pattern Detection

The quality gate uses three categories of regex patterns:

| Pattern Category | Examples | Effect |
|-----------------|----------|--------|
| **Style/Noise** | PHPDoc, imports alphabetical, formatting, refactoring, naming convention | Dropped unless critical domain match |
| **Vague Advisory** | "ensure", "verify", "consider", "may", "could" without failure mechanism | Dropped |
| **Concrete Failure** | "leads to", "causes", "results in", "allows", "crashes", "throws" | Required for blocking |
| **Critical Domain** | SQL injection, XSS, auth, data loss, race condition, null dereference | Elevates severity |
| **Vulnerability Mechanism** | "unsanitized", "unescaped", "attacker-controlled", "directly concatenated" | Combined with critical domain |

### What Blocks vs. What Doesn't

| Finding Type | Before Calibration | After Calibration |
|-------------|-------------------|-------------------|
| 🔴 SQL injection with concrete path | Blocks | Blocks |
| 🔴 "Consider adding auth" (no mechanism) | Blocks | **Dropped** |
| 🟡 Race condition in critical section | Non-blocking | **Blocks** (reclassified) |
| 🟡 "Ensure all errors are handled" | Non-blocking | **Dropped** |
| 🔴 PHPDoc missing on public method | Blocks | **Dropped** |
| 🟡 "Import ordering should be alphabetical" | Non-blocking | **Dropped** |

---

## Issue Tracking Lifecycle

DonMerge tracks findings across re-runs using occurrence fingerprints and logical keys. Matching uses exact fingerprints first, then logical and anchor keys; missing findings are not evidence of a fix.

### State Machine

```mermaid
stateDiagram-v2
    [*] --> new: First detection<br/>by LLM

    new --> open: Same PR,<br/>next re-run

    open --> open: Persisting<br/>(still present)

    fixed --> reintroduced: Reappears<br/>in new code

    reintroduced --> open: Persisting<br/>again

    dismissed --> [*]: Manual<br/>dismissal

    note right of new
        First seen in this PR.
        githubCommentId attached
        after publish.
    end note

    note right of fixed
        Legacy state; current workflow
        does not infer a fix from absence
        or post an automatic Fixed reply.
    end note

    note right of reintroduced
        Treated as a new finding
        for publishing purposes.
    end note
```

### Fingerprinting

Each issue is identified by a deterministic fingerprint computed from:

```mermaid
flowchart LR
    A["Review Comment"] --> B["Logical Key"]
    A --> C["Anchor Key"]
    B --> D["Fingerprint<br/>SHA-256(logicalKey|anchorKey)"]
    C --> D

    B --> B1["ruleId | entityType | symbolName"]
    C --> C1["filePath | normalizedCodeSnippet"]
```

| Key | Composition | Purpose |
|-----|-------------|---------|
| **logicalKey** | `{ruleId}\|{entityType}\|{symbolName}` | Identifies the *type* of issue (e.g., "sql-injection\|method\|getUserById") |
| **anchorKey** | `{filePath}\|{normalizedCodeSnippet}` | Identifies the *location* of issue (file + surrounding code) |
| **fingerprint** | `SHA-256(logicalKey\|anchorKey)` | Unique identifier for exact matching |

### Match Strategy

When matching current findings to stored issues:

1. **Exact fingerprint match** — same logical key AND same anchor key
2. **Logical key match** — same rule/entity/symbol (code moved but issue is the same)
3. **Anchor key match** — same file and code snippet (rule wording changed)

### Issue Reconciliation on Re-runs

When a re-trigger occurs, previous DonMerge comments are fetched and used to:
- Reconcile issue keys for stable identity across re-runs
- Sync tracked issues with GitHub comment IDs
- Deduplicate comments (only new + reintroduced issues get published)

---

## Publish-Path Guards

Step 4 (publish) applies a series of mechanical guards before posting a review, so a single malformed comment or a flaky GitHub moment can never sink a review or post garbage to a customer PR. See [docs/PULLFROG-GAP-CLOSURES.md](./PULLFROG-GAP-CLOSURES.md) for the full rationale (adapted from pullfrog).

1. **Anchor validation** (`comment-anchors.ts`): inline comments whose line is outside a diff hunk are dropped before the POST. Dropped comments are listed in the check-run summary and the review body.
2. **Degenerate body guard** (`review-body-guard.ts`): placeholder/empty LLM summaries are replaced with a safe fallback before publishing.
3. **Empty-submission skip**: a non-approving review with no body and no comments is skipped (GitHub 422s an empty `COMMENT`). Empty `APPROVE` is still posted.
4. **Transient 422 retry** (`github-retry.ts`): GitHub's transient "internal error" 422 is retried with bounded backoff; validation 422s fail fast.
5. **Outstanding-threads approval gate** (`approval-gate.ts`): `approved` is forced to `false` if any prior DonMerge-originated thread is unresolved, so a PR is never approved while known issues remain open. Before the gate runs, threads are auto-resolved (`thread-resolution.ts`, GraphQL `resolveReviewThread`) only when the model lists them in `resolvedComments`, does not raise the same finding again, and the compare from the comment's original commit to head changes lines (deletions or insertion points, not context) within ±10 of the anchor, or removes the file. The file must be in this run's reviewed set (or removed), on incremental runs the incremental diff itself must change lines near the comment's current line, and no finding may be withheld by verification or the quality filter. Threads are resolved before the verdict, the gate ignores only threads GitHub confirms resolved, and their tracked issues move to `fixed`. After a complete, clean, non-incremental retrigger review on the current head, DonMerge dismisses its own earlier `CHANGES_REQUESTED` reviews, because a `COMMENT` review does not lift them on GitHub.
6. **Reviewed-SHA metadata**: every review body carries a `<!-- DONMERGE_REVIEW: {headSha, baseRef, reviewedAt} -->` marker so staleness is visible after a push.
7. **Patch cache**: PR file patches thread from step 2 to step 4, avoiding a redundant `listFiles` call.

## Error Handling and Retries

### Workflow Step Retries

Each workflow step has independent retry configuration with exponential backoff:

```mermaid
flowchart TD
    A["Step Execution"] --> B{"Succeeded?"}
    B -->|Yes| C["Proceed to next step"]
    B -->|No| D{"Retries remaining?"}
    D -->|Yes| E["Wait: delay × backoff^attempt"]
    E --> A
    D -->|No| F["Throw error to workflow"]

    F --> G{"checkRunId exists?"}
    G -->|Yes| H["Fail check run<br/>with error code"]
    G -->|No| I["Skip check run"]

    H --> J["Update DO status → failed"]
    I --> J

    J --> K["Redact githubToken"]
    K --> L["Re-throw → Workflows platform<br/>marks instance as failed"]
```

### Check Run Failure on Workflow Error

When any step fails after a check run has been created, the workflow:
1. Calls `failCheckRun()` with a classified error code (DM-E001 through DM-E006)
2. Updates the DO status to `failed`
3. Redacts the GitHub token from stored context
4. Re-throws the error so the Workflows platform records the failure

### DO Status State Machine

```mermaid
stateDiagram-v2
    [*] --> pending: startReview()
    pending --> running: Workflow starts
    running --> complete: All steps succeed
    running --> failed: Any step fails
    pending --> failed: Workflow fails before running

    note right of pending
        Context stored,
        waiting for workflow
    end note

    note right of running
        Workflow is executing
        pipeline steps
    end note

    note right of complete
        Final result stored,
        token redacted
    end note

    note right of failed
        Error recorded,
        token redacted
    end note
```

### Token Redaction

On completion or failure, the DO redacts the GitHub token from stored review context:

```typescript
// processor.ts — updateFromWorkflow()
if (update.state === 'complete' || update.state === 'failed') {
  storedContext.githubToken = undefined;
  await this.state.storage.put(STATE_KEYS.context, storedContext);
}
```

This ensures tokens are not persisted in DO storage after the review lifecycle ends.

### Workflow Output Credential Rule

Cloudflare Workflow step outputs are inspectable through the Workflows API and CLI. Never return a GitHub token or any other credential in a step's serialized return value. Resolve credentials inside the step that uses them, or keep them in internal storage that is not exposed as step output.

---

## Configuration

### Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `KIMI_API_KEY` | Yes | Kimi Code key for the primary `kimi/k3` provider registered in OpenCode |
| `OPENAI_API_KEY` | Yes | OpenAI key for the automatic fallback provider |
| `FALLBACK_MODEL` | No | Fallback model (default: `openai/gpt-4o`) when the primary provider fails |
| `GITHUB_WEBHOOK_SECRET` | Webhook mode | HMAC secret for webhook signature validation |
| `GITHUB_APP_ID` | Webhook mode | GitHub App ID for installation token resolution |
| `GITHUB_APP_PRIVATE_KEY` | Webhook mode | GitHub App private key (PEM format) |
| `CODEX_MODEL` | No | Primary LLM model (default: `kimi/k3`). Format: `provider/model` |
| `MAX_REVIEW_FILES` | No | Maximum files per PR review (default: `50`) |
| `REPO_CONFIGS` | No | Per-repo base branch config: `owner/repo:branch,...` |
| `REVIEW_TRIGGER` | No | Comment trigger tag (default: `@donmerge`) |
| `DONMERGE_POST_FIXED_REPLIES` | No | Legacy setting; fixed replies are disabled until a fix can be verified explicitly. |
| `DONMERGE_PUSH_API_KEYS` | Push API | Comma-separated API keys (`dm_live_*`, `dm_test_*`) |
| `SENTRY_WEBHOOK_SECRET` | Sentry | HMAC secrets for Sentry webhook verification |
| `SENTRY_REPO_MAP` | Sentry | Maps Sentry org slugs to GitHub repos |
| `SENTRY_GITHUB_TOKEN` | Sentry | GitHub token for Sentry-triggered code fetching |
| `TENANT_ENCRYPTION_KEY` | D1 multi-tenant | Base64-encoded 256-bit key for secret encryption |
| `LOG_LEVEL` | No | Logging verbosity: `debug`, `info`, `warn`, `error` |

### LLM Provider Routing

DonMerge supports two LLM routing modes:

**1. Per-provider mode (default).** `CODEX_MODEL` selects the primary model (`kimi/k3` by default, a custom OpenCode provider using Kimi Code's OpenAI-compatible endpoint). `FALLBACK_MODEL` defaults to `openai/gpt-4o` and is attempted if the primary fails. The app-layer fallback list (primary → GLM → OpenAI) is built in code.

**2. AI Gateway mode.** When `CF_AI_GATEWAY_URL` + `CF_AI_GATEWAY_TOKEN` + `CF_AI_GATEWAY_ROUTE` are set, ALL LLM traffic (code review and triage, both the OpenCode sandbox path and the direct-fetch auto-fix path) routes through a single Cloudflare AI Gateway route. The gateway's routing config owns the fallback chain (e.g. DeepSeek v4 Flash → GLM 5.2 → Gemini Flash 3.6), retries, and caching — collapsing the per-provider fallback into one infra-managed endpoint. In this mode a single `aigateway` provider is registered and the app-layer fallback is disabled. See [docs/PULLFROG-GAP-CLOSURES.md](./PULLFROG-GAP-CLOSURES.md) for the invocation format and provisioning reference.

The model provider is independent of DonMerge's review quality gate: every response still passes JSON validation, normalization, quality filtering, severity calibration, and issue matching before publication.

**Operational note:** Gateway-mode reviews take ~5-7 min (gateway routing overhead); direct Kimi reviews took ~60-90s. The gateway adds latency but centralizes fallback/retries/caching and removes the multi-key dependency. Keep `MAX_REVIEW_FILES` conservative for either mode.

### `.donmerge` Configuration File

Placed at the root of reviewed repositories. YAML format, version `"1"`. Missing or invalid files are silently ignored.

```yaml
# .donmerge
version: "1"

# Glob patterns for files to skip
exclude:
  - "*.test.ts"
  - "dist/**"

# Glob patterns that override exclude (include wins)
include:
  - "dist/important-entry.ts"

# Additional context files for the LLM reviewer
# Max 10 files, 20 KB each, 50 KB total
skills:
  - path: "DESIGN.md"
    description: "System architecture"
  - path: "docs/API_CONVENTIONS.md"
    description: "API naming conventions"

# Custom instructions appended to the review prompt
instructions: |
  Focus on:
  - Security vulnerabilities (OWASP Top 10)
  - Performance issues (N+1 queries)

# Per-path severity overrides
severity:
  "src/middleware/**": "critical"
  "**/*.config.ts": "low"
```

### Severity Overrides

The `severity` map in `.donmerge` allows per-path severity reclassification:

- `"critical"` — Finding will block merge (if quality gate passes)
- `"suggestion"` — Non-blocking, labeled 🟡
- `"low"` — Non-blocking, minimal attention

Overrides are applied **after** the LLM produces findings and **before** the quality gate runs. This means a `suggestion`-severity path can elevate a finding to `critical`, or a `critical`-severity path can demote it.

### Error Codes

| Code | Name | Description |
|------|------|-------------|
| `DM-E001` | LLM Failure | Model failed to process the review |
| `DM-E002` | Max Attempts | Exceeded maximum retry attempts |
| `DM-E003` | GitHub API | GitHub API request failed |
| `DM-E004` | Invalid Output | Model produced invalid output after retries |
| `DM-E005` | Internal Error | Unexpected internal error |
| `DM-E006` | Quota Limit | AI model quota or rate limit exceeded |
