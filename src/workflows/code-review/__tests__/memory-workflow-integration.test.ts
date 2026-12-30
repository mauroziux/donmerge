import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  exec: vi.fn(async (_command: string, _options: unknown) => ({ success: true, exitCode: 0, stdout: '1', stderr: '' })),
  readFile: vi.fn(async (_path: string): Promise<{ content: string }> => { throw new Error('not found'); }),
  runtimeOptions: [] as unknown[],
  prompt: vi.fn(async (_prompt: string) => ''),
  review: vi.fn(async (_options: { prompt: string }) => ({
    approved: true,
    summary: 'Considered learning #1.',
    prSummary: {
      overview: 'Fixture review.',
      keyChanges: ['Changed code'],
      codeQuality: 'Fine.',
      testingNotes: 'Covered.',
      riskAssessment: 'Low.',
    },
    lineComments: [],
    criticalIssues: [],
    suggestions: [],
  })),
}));

vi.mock('cloudflare:workers', () => ({
  WorkflowEntrypoint: class {
    constructor(readonly state: unknown, readonly env: unknown) {}
  },
}));
vi.mock('cloudflare:workflows', () => ({ NonRetryableError: class extends Error {} }));
vi.mock('@cloudflare/sandbox', () => ({
  getSandbox: () => ({ exec: mocks.exec, readFile: mocks.readFile, destroy: async () => {} }),
}));
vi.mock('../../../lib/opencode-runtime', () => ({
  OpenCodeRuntime: class {
    client = { prompt: mocks.prompt };
    constructor(options: unknown) { mocks.runtimeOptions.push(options); }
    async setup() {}
  },
}));
vi.mock('../review-model-runner', () => ({
  runReviewModels: mocks.review,
  DEFAULT_REVIEW_TOTAL_BUDGET_MS: 60_000,
  AllModelsFailedError: class extends Error {
    hasTransientSandboxFailures() { return false; }
  },
}));

import { CodeReviewWorkflow } from '../code-review-workflow';

const archiveLink = 'https://codeload.github.com/org/repo/legacy.tar.gz/head?token=TEMP';
const githubFetch = vi.fn();
beforeEach(() => {
  githubFetch.mockReset().mockResolvedValue({ status: 302, headers: new Headers({ location: archiveLink }) });
  vi.stubGlobal('fetch', githubFetch);
});
afterEach(() => vi.unstubAllGlobals());

/** SQLite-backed D1 adapter: bind returns independent statements, as in D1. */
function sqliteD1(sqlite: DatabaseSync): D1Database {
  class Statement {
    constructor(readonly sql: string, readonly values: any[] = []) {}
    bind(...values: any[]) { return new Statement(this.sql, values); }
    async all() { return { results: sqlite.prepare(this.sql).all(...this.values) }; }
    async first() { return sqlite.prepare(this.sql).get(...this.values) ?? null; }
    async run() { return sqlite.prepare(this.sql).run(...this.values); }
  }
  return {
    prepare: (sql: string) => new Statement(sql),
    batch: async (statements: Statement[]) => {
      sqlite.exec('BEGIN');
      try {
        const result = statements.map(statement => sqlite.prepare(statement.sql).run(...statement.values));
        sqlite.exec('COMMIT');
        return result;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as D1Database;
}

describe('memory in the review workflow', () => {
  it('sends only eligible file rules and records exact prompt text and citations per run', async () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      for (const name of ['0004_create_memory_tables.sql', '0007_scoped_review_memory.sql', '0009_link_legacy_review_memory.sql']) {
        sqlite.exec(readFileSync(`migrations/${name}`, 'utf8'));
      }
      const insert = sqlite.prepare(`INSERT INTO scoped_learnings
        (id, owner, repo, learning_text, category, scope_type, scope_path, state, source_pr, source_user)
        VALUES (?, ?, ?, ?, 'focus', 'file', ?, 'active', 1, 'maintainer')`);
      insert.run(1, 'org', 'repo', 'Check the first guard', 'src/a.ts');
      insert.run(2, 'org', 'repo', 'Check the second guard', 'src/a.ts');
      insert.run(3, 'org', 'repo', 'Check the other file', 'src/b.ts');
      insert.run(4, 'other', 'repo', 'Do not cross tenants', 'src/a.ts');
      const env = {
        DB: sqliteD1(sqlite),
        Sandbox: {},
        CODEX_MODEL: 'openai/gpt-4o',
        OPENAI_API_KEY: 'test',
        DONMERGE_SCOPED_MEMORY: 'true',
        DONMERGE_SCOPED_MEMORY_REPOS: 'org/repo',
      };
      const workflow = new CodeReviewWorkflow({} as never, env as never) as unknown as {
        runLlmReview(prepared: unknown, runId: string): Promise<unknown>;
      };
      const prepared = (filename: string) => ({
        prData: {
          owner: 'org', repo: 'repo', prNumber: 42, headSha: 'head',
          checkRunId: 777, githubToken: 'fixture', retrigger: false,
        },
        diffText: `FILE: ${filename}\n+changed`,
        repoContext: {},
        activePreviousComments: [],
        filePatches: [{ filename, patch: '@@ -1 +1 @@\n+changed' }],
      });
      const snapshots = (run: string) => sqlite.prepare(`SELECT learning_id, learning_text, scope_type, scope_path, cited
        FROM review_learning_snapshots WHERE owner = 'org' AND repo = 'repo' AND pr_number = 42 AND run_id = ?
        ORDER BY learning_id`).all(run);

      mocks.review.mockClear();
      await workflow.runLlmReview(prepared('src/a.ts'), 'run-a');
      const promptA = mocks.review.mock.calls.at(-1)![0].prompt;
      expect(promptA).toContain('[learning #1] (scope: file "src/a.ts") Check the first guard');
      expect(promptA).toContain('[learning #2] (scope: file "src/a.ts") Check the second guard');
      expect(promptA).not.toContain('Check the other file');
      expect(promptA).not.toContain('Do not cross tenants');
      expect(snapshots('run-a')).toEqual([
        { learning_id: 1, learning_text: 'Check the first guard', scope_type: 'file', scope_path: 'src/a.ts', cited: 1 },
        { learning_id: 2, learning_text: 'Check the second guard', scope_type: 'file', scope_path: 'src/a.ts', cited: 0 },
      ]);

      await workflow.runLlmReview(prepared('src/b.ts'), 'run-b');
      const promptB = mocks.review.mock.calls.at(-1)![0].prompt;
      expect(promptB).toContain('[learning #3] (scope: file "src/b.ts") Check the other file');
      expect(promptB).not.toContain('Check the first guard');
      expect(snapshots('run-b')).toEqual([
        { learning_id: 3, learning_text: 'Check the other file', scope_type: 'file', scope_path: 'src/b.ts', cited: 0 },
      ]);

      sqlite.exec("UPDATE scoped_learnings SET state = 'revoked' WHERE id = 1");
      await workflow.runLlmReview(prepared('src/a.ts'), 'run-revoked');
      expect(mocks.review.mock.calls.at(-1)![0].prompt).not.toContain('Check the first guard');
      expect(snapshots('run-revoked').map(row => row.learning_id)).toEqual([2]);
      expect(snapshots('run-a').map(row => row.learning_id)).toEqual([1, 2]);

      env.DONMERGE_SCOPED_MEMORY = 'false';
      await workflow.runLlmReview(prepared('src/a.ts'), 'run-disabled');
      expect(mocks.review.mock.calls.at(-1)![0].prompt).not.toContain('Check the second guard');
      expect(snapshots('run-disabled')).toEqual([]);
    } finally {
      sqlite.close();
    }
  });

  it('marks provenance as unavailable when rules reached the model but their snapshot cannot be stored', async () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      for (const name of ['0004_create_memory_tables.sql', '0007_scoped_review_memory.sql', '0009_link_legacy_review_memory.sql']) {
        sqlite.exec(readFileSync(`migrations/${name}`, 'utf8'));
      }
      sqlite.exec(`INSERT INTO scoped_learnings
        (id, owner, repo, learning_text, category, scope_type, scope_path, state, source_pr, source_user)
        VALUES (1, 'org', 'repo', 'Check the guard', 'focus', 'file', 'src/a.ts', 'active', 1, 'maintainer')`);
      const db = sqliteD1(sqlite);
      const originalBatch = db.batch.bind(db);
      db.batch = vi.fn(async () => { throw new Error('D1 snapshot write failed'); });
      const env = {
        DB: db, Sandbox: {}, CODEX_MODEL: 'openai/gpt-4o', OPENAI_API_KEY: 'test',
        DONMERGE_SCOPED_MEMORY: 'true', DONMERGE_SCOPED_MEMORY_REPOS: 'org/repo',
      };
      const workflow = new CodeReviewWorkflow({} as never, env as never) as unknown as {
        runLlmReview(prepared: unknown, runId: string): Promise<{ result: { memoryProvenancePending?: boolean } }>;
      };
      const prepared = (filename: string) => ({
        prData: {
          owner: 'org', repo: 'repo', prNumber: 42, headSha: 'head',
          checkRunId: 777, githubToken: 'fixture', retrigger: false,
        },
        diffText: `FILE: ${filename}\n+changed`, repoContext: {}, activePreviousComments: [],
        filePatches: [{ filename, patch: '@@ -1 +1 @@\n+changed' }],
      });

      mocks.review.mockClear();
      const withRules = await workflow.runLlmReview(prepared('src/a.ts'), 'failed-audit');
      expect(mocks.review.mock.calls.at(-1)![0].prompt).toContain('Check the guard');
      expect(withRules.result.memoryProvenancePending).toBe(true);

      const withoutRules = await workflow.runLlmReview(prepared('src/b.ts'), 'no-rules');
      expect(mocks.review.mock.calls.at(-1)![0].prompt).not.toContain('Check the guard');
      expect(withoutRules.result.memoryProvenancePending).toBeUndefined();

      db.batch = originalBatch;
      const recovered = await workflow.runLlmReview(prepared('src/a.ts'), 'failed-audit');
      expect(recovered.result.memoryProvenancePending).toBeUndefined();
      expect(sqlite.prepare("SELECT learning_id, cited FROM review_learning_snapshots WHERE run_id = 'failed-audit'").all())
        .toEqual([{ learning_id: 1, cited: 1 }]);
    } finally {
      sqlite.close();
    }
  });
});

describe('repository access in the review workflow', () => {
  const review = (extraEnv = {}, extraFiles = {}) => {
    const env = {
      Sandbox: {},
      CODEX_MODEL: 'aigateway/dynamic/route',
      CF_AI_GATEWAY_URL: 'https://gateway.test',
      CF_AI_GATEWAY_TOKEN: 'gateway-key',
      CF_AI_GATEWAY_ROUTE: 'route',
      GLM_API_KEY: 'glm-key',
      OPENAI_API_KEY: 'openai-key',
      KIMI_API_KEY: 'kimi-key',
      ...extraEnv,
    };
    const workflow = new CodeReviewWorkflow({} as never, env as never) as unknown as {
      runLlmReview(prepared: unknown): Promise<{ withoutRepository?: boolean; result: { suggestions: string[] } }>;
    };
    mocks.review.mockClear();
    mocks.exec.mockClear();
    mocks.runtimeOptions.length = 0;
    return workflow.runLlmReview({
      prData: {
        owner: 'org', repo: 'repo', prNumber: 42, headSha: 'head',
        checkRunId: 777, githubToken: 'github-token', retrigger: false,
      },
      diffText: 'FILE: src/a.ts\n+changed',
      repoContext: {},
      activePreviousComments: [],
      filePatches: [{ filename: 'src/a.ts', patch: '@@ -1 +1 @@\n+changed' }],
      ...extraFiles,
    });
  };

  it('checks out the repository and gives the sandbox only the keys it needs', async () => {
    expect((await review()).withoutRepository).toBe(false);
    expect(mocks.review.mock.calls[0][0].prompt).toContain('FULL REPOSITORY ACCESS');

    const received = JSON.stringify([mocks.exec.mock.calls, mocks.runtimeOptions]);
    for (const key of ['gateway-key', 'glm-key', 'openai-key']) expect(received).toContain(key);
    for (const key of ['github-token', 'kimi-key']) expect(received).not.toContain(key);
  });

  it('adds the packages the project uses when it has a composer.lock', async () => {
    mocks.readFile.mockResolvedValueOnce({ content: JSON.stringify({ packages: [{
      name: 'laravel/framework',
      dist: { url: `https://api.github.com/repos/laravel/framework/zipball/${'a'.repeat(40)}` },
    }] }) });
    await review();
    expect(mocks.readFile).toHaveBeenCalledWith('/home/user/pr-checkout/composer.lock', { encoding: 'utf-8' });
    expect(mocks.review.mock.calls[0][0].prompt).toContain('pr-dependencies/laravel/framework/');
  });

  it('reviews with the repository alone when the packages cannot be downloaded', async () => {
    mocks.readFile.mockResolvedValueOnce({ content: 'not json' });
    expect((await review()).withoutRepository).toBe(false);
    expect(mocks.review.mock.calls[0][0].prompt).not.toContain('pr-dependencies');
  });

  it('still reviews the diff, and reports it, when the repository cannot be downloaded', async () => {
    githubFetch.mockResolvedValue({ status: 404, headers: new Headers() });
    expect((await review()).withoutRepository).toBe(true);
    expect(mocks.exec).not.toHaveBeenCalled();
    expect(mocks.review.mock.calls[0][0].prompt).not.toContain('FULL REPOSITORY ACCESS');
  });

  it('drops a suggestion that asks for tests the repository already has', async () => {
    const clean = await mocks.review({ prompt: '' });
    mocks.review.mockClear();
    mocks.review.mockResolvedValueOnce({ ...clean, suggestions: ['No tests for a.ts.'] as never[] });
    mocks.prompt.mockResolvedValueOnce(JSON.stringify({
      verdicts: [{ id: 1, verdict: 'refuted', explanation: 'tests/a.test.ts covers it.' }],
    }));

    const { result } = await review({ DONMERGE_VERIFY_FINDINGS: 'true' }, { testFiles: ['tests/a.test.ts'] });

    expect(result.suggestions).toEqual([]);
    expect(mocks.review.mock.calls.at(-1)![0].prompt).toContain('- tests/a.test.ts');
    expect(mocks.prompt.mock.calls.at(-1)![0]).toContain('- tests/a.test.ts');
  });
});
