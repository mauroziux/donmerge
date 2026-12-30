# DonMerge

AI-powered code review and Sentry triage as a service. DonMerge runs as a Cloudflare Worker and provides two integration modes for your team.

## Features

- **AI Code Review** — Automatic PR reviews with inline comments, issue tracking, and severity grading
- **Error Triage** — Root cause analysis for production errors (Sentry, Datadog, Rollbar, or any source) with auto-fix PRs and tracker integration
- **Push API** — Trigger reviews and triage from any CI/CD pipeline via simple HTTP calls
- **Sentry Webhook** — Receive Sentry alerts directly via `POST /webhook/sentry` (no bridge or GitHub Actions required)
- **GitHub App (Webhook)** — Zero-config reviews when installed as a GitHub App

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                         DonMerge                            │
│                   (Cloudflare Worker)                        │
│                                                             │
│  ┌──────────┐  ┌──────────┐  ┌──────────┐  ┌──────────┐   │
│  │  GitHub   │  │  Push    │  │  Sentry  │  │ /health  │   │
│  │  Webhook  │  │  API     │  │  Webhook │  │ (ready)  │   │
│  │  /webhook │  │  /api/v1 │  │ /webhook │  │          │   │
│  │  /github  │  │          │  │ /sentry  │  │          │   │
│  └────┬─────┘  └────┬─────┘  └────┬─────┘  └──────────┘   │
│       │              │              │                        │
│       ▼              ▼              ▼                        │
│  ┌───────────────────────────────────────────────────┐      │
│  │              Durable Objects                      │      │
│  │  ┌─────────────┐  ┌──────────────────────┐       │      │
│  │  │ Review      │  │ TriageProcessor      │       │      │
│  │  │ Processor   │  │ (error triage)       │       │      │
│  │  └──────┬──────┘  └──────────────────────┘       │      │
│  │  ┌──────┴──────┐  ┌──────────────────────┐       │      │
│  │  │ RateLimiter │  │ Sandbox (Container)  │       │      │
│  │  └─────────────┘  └──────────────────────┘       │      │
│  └───────────────────────┬───────────────────────────┘      │
│                          │                                  │
│                          ▼                                  │
│  ┌───────────────────────────────────────────────────┐      │
│  │         Cloudflare Workflows                      │      │
│  │  ┌─────────────────────────────────────────────┐  │      │
│  │  │  CodeReviewWorkflow (4-step pipeline)       │  │      │
│  │  │  1. Fetch PR Data    2. Prepare Files       │  │      │
│  │  │  3. Run LLM Review   4. Publish Review      │  │      │
│  │  └──────────────────────┬──────────────────────┘  │      │
│  │                         │                         │      │
│  │                         ▼                         │      │
│  │  ┌─────────────────────────────────────────────┐  │      │
│  │  │  Quality Gate                               │  │      │
│  │  │  Filter → 🔴 Critical (blocks)              │  │      │
│  │  │           🟡 Suggestion (non-blocking)       │  │      │
│  │  │           ❌ Style/noise (dropped)           │  │      │
│  │  └─────────────────────────────────────────────┘  │      │
│  └───────────────────────────────────────────────────┘      │
│       │              │                                      │
│       ▼              ▼                                      │
│  ┌──────────┐   ┌──────────┐                                │
│  │ GitHub   │   │ LLM      │                                │
│  │ API      │   │ Kimi K3  │                                │
│  │          │   │ → OpenAI │                                │
│  └──────────┘   └──────────┘                                │
│       │                                                     │
│       ▼                                                     │
│  ┌──────────┐   ┌──────────┐   ┌──────────┐                │
│  │ GitHub   │   │ Linear   │   │ Jira     │                │
│  │ Issues   │   │          │   │          │                │
│  └──────────┘   └──────────┘   └──────────┘                │
└─────────────────────────────────────────────────────────────┘
```

For detailed architecture diagrams (Mermaid), see [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md).

## Two Integration Modes

### Webhook Mode (GitHub App)

DonMerge installs as a GitHub App and automatically reviews PRs in configured repositories. No CI changes needed.

- Triggered by `pull_request` events and `@donmerge` comments
- Repository allowlist configured in `wrangler.jsonc`
- See [WEBHOOK_SETUP.md](./WEBHOOK_SETUP.md) for setup instructions

#### Cost controls (automatic reviews)

| Behavior | Default | Override |
|----------|---------|----------|
| **Push debounce** — a burst of pushes to an open PR produces ONE review: `synchronize` deliveries wait in the queue and superseded ones are dropped at consume time. `opened`, `reopened`, base retargets and comment triggers are never delayed. | 600s | `REVIEW_PUSH_DEBOUNCE_SECONDS` (`0` disables) |
| **Incremental re-reviews** — after a fully covered, clean review, a push reviews only files changed since that SHA. Falls back to the full diff on force-push, base change, compare failure, an incomplete or blocking prior review, unresolved threads, or uncertain saved state. | on | `DONMERGE_INCREMENTAL_REVIEW=false` |
| **Trivial skip** — PRs made only of docs/metadata/lockfiles complete a neutral check ("Trivial change — review skipped") without an LLM pass. Any high-risk signal (e.g. `.github/webhook-*.yml`) or explicit `@donmerge` request overrides the skip. | on | `DONMERGE_SKIP_TRIVIAL=false` |

#### Repository access

The reviewer and the finding verifier can read and search the whole repository at the reviewed commit, not only the diff, so a finding can be checked against callers, guards and contracts elsewhere. If the download fails, the review runs on the diff and says so.

They can also read the source of the project's Composer packages, at the versions `composer.lock` pins, to check what Laravel or a library really does. Packages come from public GitHub without credentials and are never installed or run. Private packages, packages hosted elsewhere and npm packages are not included.

A critical finding is published only with proof: the verifier must quote the code that makes it fail, and DonMerge looks each quote up in the file it names. The comment shows those quotes under **Evidence**. If a quote is not found, the verifier is asked once more. A critical still without valid proof is withheld and listed in the review's verification notes, and the check stays neutral. This applies when `DONMERGE_VERIFY_FINDINGS` is `true`.

With the same setting, the suggestions listed in the summary are checked against the repository too, and the refuted ones are dropped. This matters most for "there are no tests for this": on a large PR the test files are the first ones left out of the prompt.

The code under review is untrusted, so the model can only read and search files: no shell, no network, no edits, nothing outside the checkout. The GitHub token never enters the sandbox (the Worker passes GitHub's short-lived archive link instead), and only the keys of the models the run can use do. Config, plugins, symlinks and agent instruction files committed in a PR have no effect. `npm run smoke:review` checks this against a real OpenCode server.

#### Merge-risk labels

For repositories in `DONMERGE_RISK_LABEL_REPOS`, every PR gets one label, and the review body says why:

| Label | Meaning | Human approval |
|---|---|---|
| `risk-1` | Only docs, tests, translations, styles, images or purely visual template edits | Not needed |
| `risk-2` | Ordinary code change, reviewed in full with nothing blocking | Not needed |
| `risk-3` | See below | **Needed** |

A PR is `risk-3` when any of these is true:

- **Size**: more than 400 changed lines of code. Docs, tests, translations and visual edits do not count.
- **Money**: payments, billing, invoices, refunds, checkout.
- **Access**: authentication, permissions, policies, security middleware, and any changed line that checks who may do something or which tenant a record belongs to (`authorize()`, `can:`, `hasRole()`, `abort(403)`, `scopeBindings()`…). A missing check is for the review to find, not this rule.
- **Security**: the title says so (`fix(security): …`, `[Security]`) and it changes code. Many access fixes look like ordinary code, so the title is the best signal.
- **Keys**: private keys and service-account files, also when they are removed, because whatever used them stops working.
- **Data**: database migrations, SQL.
- **Deployment**: CI, Docker, deploy scripts, dependencies, `.env` files, session/CORS/database config.
- **The reviewer itself**: `.donmerge`, `AGENTS.md`, `CLAUDE.md` and files listed as `skills`.
- **The review**: it found a blocker, left one unresolved or unconfirmed, failed, or could not read all the code.

A `.vue` or `.blade.php` edit is visual only when what remains after removing classes, styles, layout tags and static text is identical. A new condition, handler, link or field, or a class that hides something, makes it code.

The rules come from 720 PRs merged over ten weeks in a production Laravel/Vue repository, with later fixes traced back to the PR that introduced the bug (77 did):

| | PRs | Caused a later fix |
|---|---|---|
| `risk-1` | 81 | 0 |
| `risk-2` | 262 | 13 (5%) |
| `risk-3` | 377 | 64 (17%) |

PRs over 400 lines were 27% of the total and caused 68% of the traced bugs. Small changes to payments, access or migrations rarely broke; they are `risk-3` because a mistake there is expensive. The access-check rule alone moved 43 PRs from `risk-2` to `risk-3`, 5 of which had caused a later fix. The table scores paths, size and changed lines only, not the review, and tracing is approximate: it misses bugs fixed by adding lines only.

A repository can adjust the rules in `.donmerge`, which is read from the destination branch, so a PR cannot relax its own:

```yaml
risk:
  human:               # always risk 3, e.g. the core of the product
    - "app/Domain/Booking/**"
  low:                 # also risk 1, on top of the built-in list
    - "resources/views/marketing/**"
  max_lines: 400       # changed lines of code before a PR is risk 3
```

Files matched by `exclude` are not reviewed, so a PR that changes them (a compiled asset, say) is at least risk 2, and risk 3 if they are dependencies, deployment files, keys or reviewer instructions. A new push removes `risk-1` and `risk-2` immediately, before the debounced review runs. DonMerge owns these labels and recalculates them on each run, so a label changed by hand does not stick.

With `DONMERGE_AUTO_APPROVE_REPOS` set, a reviewed `risk-1` PR also gets an approving review, dismissed on the next push. `risk-2` is never approved: in the first week of real labels, 6 of 14 were access or security fixes that a person should have seen. It is off by default. GitHub only counts reviews from accounts with write access towards required approvals; reports suggest an App needs `Contents: write` for that, so verify it on your repository first.

#### Incremental review state

Incremental state lives in D1 (`review_state` and `review_incremental_baselines`, migrations 0005–0006 and 0011). The clean-baseline marker is created only after an eligible review; pre-0011 states require a fresh full review before incremental reuse. The per-PR Durable Object preserves uncertainty across interrupted or failed state writes. Coverage notes identify incremental runs. If earlier review threads remain unresolved, an otherwise clean check is neutral and the review requests changes; repository protection settings determine whether that prevents merging.

Scoped review memory is disabled by default until its quality has been evaluated. For a controlled pilot, set `DONMERGE_SCOPED_MEMORY=true` and `DONMERGE_SCOPED_MEMORY_REPOS` to a comma-separated list of exact `owner/repo` names. Matching is case-insensitive; a missing or empty switch or list enables no repositories. Set `DONMERGE_SCOPED_MEMORY=false` to stop injecting new scoped memory everywhere, regardless of the list. Previously active repository-wide legacy preferences remain eligible, but their revocations and scope changes are honored even after rollback. These settings do not change stored rules or their revocation state.

Maintainers can use `@donmerge memory list` on a PR to inspect rules and the rules recorded for its runs, then use `@donmerge memory approve <id>`, `@donmerge memory revoke <id>`, or `@donmerge memory scope <id> <file|directory|repo> [path]`. Explicit preferences are recorded with their source; exceptions remain pending until approved. Apply D1 migration `0009` before deploying the code that uses it; production and staging CI deployments check the migration and links table before publishing, and a review fails explicitly if a manual deployment lacks that table. Transient D1 read failures still fall back to the base policy. The migration is additive and can be run again to link legacy rows created while the old Worker was still active. Production and staging currently share the same D1 database.

GitHub does not deliver review-comment reaction webhooks. Production instead polls
reactions on recorded DonMerge review comments every 15 minutes, up to eight
comments per run in rotation, prioritizing recent comments while reserving
capacity for older ones. Each human thumbs-up or thumbs-down is recorded
once by reaction ID; a reaction does not create an exception or silence a
finding. Poll latency grows with the number of tracked comments. Removing a
reaction does not erase the historical feedback record. Apply additive D1
migration `0010` before deploying this collector; staging does not run the cron
because it shares production's database. Set `DONMERGE_REACTION_SYNC=false` to
stop polling without deleting feedback or cursors.

### Push API

Trigger reviews and Sentry triage from any CI/CD pipeline via HTTP POST calls.

- **Code Review:** `POST /api/v1/review`
- **Sentry Triage:** `POST /api/v1/triage`
- **Job Status:** `GET /api/v1/status/{job_id}`
- Auth via `Authorization: Bearer dm_live_*` or `dm_test_*` API keys

See the full API reference at [docs/push-api.md](./docs/push-api.md).

## Quick Start

### 1. Code Review (GitHub Actions)

Add the workflow to your repo:

```bash
mkdir -p .github/workflows
cp templates/donmerge-review.yml .github/workflows/
```

Add your API key as a repository secret:

```
Settings → Secrets → DONMERGE_API_KEY = dm_live_your_key_here
```

Open a PR — the review appears as a comment automatically.

### 2. Sentry Triage (GitHub Actions)

Add the workflow and configure Sentry:

```bash
cp templates/donmerge-sentry-triage.yml .github/workflows/
```

Add secrets: `DONMERGE_API_KEY` and `SENTRY_AUTH_TOKEN`.

For direct Sentry integration, configure the `POST /webhook/sentry` endpoint (see [docs/setup-guide.md](./docs/setup-guide.md)).

## Documentation

| Document | Description |
|----------|-------------|
| [Push API Reference](./docs/push-api.md) | Full endpoint documentation, request/response schemas, error codes |
| [Setup Guide](./docs/setup-guide.md) | Step-by-step onboarding for new teams |
| [External Repository Onboarding](./docs/external-repository-onboarding.md) | Connect repositories outside Tableo through the Push API |
| [Webhook Setup](./WEBHOOK_SETUP.md) | GitHub App / webhook mode configuration |
| [Code Review Process](./README-CODE-REVIEW.md) | Detailed code review workflow and configuration |

## CI/CD Templates

| Template | Description |
|----------|-------------|
| [`templates/donmerge-review.yml`](./templates/donmerge-review.yml) | PR-triggered code review |
| [`templates/donmerge-sentry-triage.yml`](./templates/donmerge-sentry-triage.yml) | Sentry-triggered triage with GitHub Issue creation |

## Development

### Prerequisites

- Node.js 20+
- Wrangler CLI (`npm install -g wrangler`)

### Setup

```bash
npm install
cp .env.example .env
# Fill in .env with your values
```

### Type check

```bash
npm run typecheck
```

### Run tests

```bash
npm test
```

### Deploy

```bash
wrangler deploy                # production
wrangler deploy --env staging  # staging
```

CI applies a temporary, bounded readback retry workaround to the exact pinned
Wrangler 4.105.0 bundle for [Cloudflare issue 16717](https://github.com/cloudflare/workers-sdk/issues/16717).
It retries only error 100146 for the same uploaded version, and fails closed if
the bundle changes. It does not skip container deployment; direct manual
Wrangler commands do not apply the workaround. Remove or reassess it when
upgrading Wrangler or when the upstream issue is fixed.

### Configure LLM secrets

Kimi K3 is the primary model and OpenAI is the automatic fallback. Configure
both secrets before deploying; never put them in `wrangler.jsonc`:

```bash
wrangler secret put KIMI_API_KEY
wrangler secret put OPENAI_API_KEY

wrangler secret put KIMI_API_KEY --env staging
wrangler secret put OPENAI_API_KEY --env staging
```

After a deploy that rebuilds the Sandbox container, wait for the Cloudflare
Containers rollout to settle before triggering a review. A review started
mid-rollout can be reset before OpenCode starts.

## Environment Variables

See [.env.example](./.env.example) for the full list with documentation.

Key variables:

| Variable | Required | Description |
|----------|----------|-------------|
| `CF_AI_GATEWAY_URL` | Gateway mode | CF AI Gateway base (`https://gateway.ai.cloudflare.com/v1/{acct}/{gw}`). When set with the two below, ALL LLM traffic routes through the gateway (DeepSeek→GLM→Gemini). See [docs/PULLFROG-GAP-CLOSURES.md](./docs/PULLFROG-GAP-CLOSURES.md). |
| `CF_AI_GATEWAY_TOKEN` | Gateway mode | CF API token for gateway invocation |
| `CF_AI_GATEWAY_ROUTE` | Gateway mode | Gateway route **name** (e.g. `donmerge-text-fallback`) |
| `KIMI_API_KEY` | Non-gateway | Kimi Code API key for the primary `kimi/k3` reviewer (unused when gateway mode is on) |
| `OPENAI_API_KEY` | Non-gateway | OpenAI API key for automatic fallback (`openai/gpt-4o` by default) |
| `CODEX_MODEL` | No | Primary model in `provider/model` format (default: `kimi/k3`) |
| `FALLBACK_MODEL` | No | Fallback model attempted if the primary provider fails (default: `openai/gpt-4o`) |
| `ANTHROPIC_API_KEY` | No | Anthropic API key (enables Claude models for auto-fix V2) |
| `DONMERGE_PUSH_API_KEYS` | Push API | Comma-separated API keys (`dm_live_*`, `dm_test_*`) |
| `REVIEW_PUSH_DEBOUNCE_SECONDS` | No | Push-debounce window in seconds for `synchronize` reviews (default `600`, `0` disables). See [Cost controls](#cost-controls-automatic-reviews). |
| `DONMERGE_INCREMENTAL_REVIEW` | No | `false` disables incremental re-reviews (default on). See [Cost controls](#cost-controls-automatic-reviews). |
| `DONMERGE_SKIP_TRIVIAL` | No | `false` reviews docs/lockfile-only PRs like any other (default: skip with a neutral check). See [Cost controls](#cost-controls-automatic-reviews). |
| `DONMERGE_RISK_LABEL_REPOS` | No | Comma-separated `owner/repo` list that gets merge-risk labels (default: none). See [Merge-risk labels](#merge-risk-labels). |
| `DONMERGE_AUTO_APPROVE_REPOS` | No | Subset of the above where risk 1 PRs are also approved (default: none). |
| `GITHUB_WEBHOOK_SECRET` | Webhook mode | Webhook signature validation |
| `GITHUB_APP_ID` | Webhook mode | GitHub App ID |
| `GITHUB_APP_PRIVATE_KEY` | Webhook mode | GitHub App private key (PEM) |
| `SENTRY_WEBHOOK_SECRET` | Sentry webhook | Comma-separated HMAC secrets for verifying Sentry webhook signatures |
| `SENTRY_REPO_MAP` | Sentry webhook | Maps Sentry org slugs to GitHub repos (e.g. `"org:owner/repo:branch"`) |
| `SENTRY_GITHUB_TOKEN` | Sentry webhook | GitHub token for fetching repo code during Sentry-triggered triage |

## License

Private — All rights reserved.
