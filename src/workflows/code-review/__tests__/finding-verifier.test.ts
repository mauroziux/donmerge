/**
 * Tests for finding-verifier.ts (plan 003-U3).
 *
 * Invariants:
 *   - only `supported` criticals survive into the published result
 *   - refuted/undecidable findings are withheld AND reported, never silently dropped
 *   - verifier infrastructure failures fail closed for publishing (withheld)
 *     but stay honest (note explains the failure)
 *   - the second pass merge only ever ADDS findings
 */

import { describe, it, expect, vi } from 'vitest';

import type { ReviewComment, ReviewResult } from '../types';
import {
  buildReverificationPrompt,
  buildVerificationPrompt,
  mergeSecondPass,
  reverifyPriorThreads,
  parseVerifierResponse,
  verifyReviewResult,
  verifySummarySuggestions,
} from '../finding-verifier';
import type { ModelConfig } from '../../../lib/llm-providers';
import { hasBlockingFindings } from '../processor-utils';
import { checkConclusion } from '../review-coverage';

const MODEL: ModelConfig = { providerID: 'kimi', modelID: 'k3' };
const PATCHES = [
  { filename: 'src/api/bookings.ts', patch: '@@ -42 +42 @@\n-oldBooking()\n+createBooking()' },
  { filename: 'src/other.ts', patch: '@@ -9 +9 @@\n-oldOther()\n+newOther()' },
];

function critical(overrides: Partial<ReviewComment> = {}): ReviewComment {
  return {
    path: 'src/api/bookings.ts',
    line: 42,
    side: 'RIGHT',
    severity: 'critical',
    issueKey: 'missing-idempotency-key',
    ruleId: 'idempotency-missing',
    body: '🔴 **Issue:** Missing idempotency key causes duplicate bookings when the webhook retries.',
    ...overrides,
  };
}

function suggestion(): ReviewComment {
  return critical({ severity: 'suggestion', issueKey: 'minor-note', line: 7 });
}

function review(comments: ReviewComment[]): ReviewResult {
  return {
    approved: comments.length === 0,
    summary: 'Base summary.',
    prSummary: {
      overview: 'o',
      keyChanges: ['k'],
      codeQuality: 'q',
      testingNotes: 't',
      riskAssessment: 'r',
    },
    lineComments: comments,
    criticalIssues: comments.filter((c) => c.severity === 'critical').map((c) => c.body.slice(0, 40)),
    suggestions: [],
  };
}

const verifierSupported = JSON.stringify({
  verdict: 'supported',
  explanation: 'The retry path reaches createBooking twice; no guard exists.',
  evidence: [{ path: 'src/api/bookings.ts', quote: 'createBooking()' }],
});
const verifierRefuted = JSON.stringify({
  verdict: 'refuted',
  explanation: 'A unique index on idempotency_key rejects the second insert.',
});

describe('parseVerifierResponse', () => {
  it('parses all three verdicts', () => {
    expect(parseVerifierResponse(verifierSupported)?.verdict).toBe('supported');
    expect(parseVerifierResponse(verifierRefuted)?.verdict).toBe('refuted');
    expect(
      parseVerifierResponse('{"verdict": "insufficient_evidence", "explanation": "callers not shown"}')?.verdict
    ).toBe('insufficient_evidence');
  });

  it('extracts JSON from fenced/markdown-wrapped responses', () => {
    expect(parseVerifierResponse('```json\n' + verifierRefuted + '\n```')?.verdict).toBe('refuted');
  });

  it('rejects unknown verdicts, empty explanations and garbage', () => {
    expect(parseVerifierResponse('{"verdict": "maybe", "explanation": "x"}')).toBeNull();
    expect(parseVerifierResponse('{"verdict": "supported", "explanation": ""}')).toBeNull();
    expect(parseVerifierResponse('not json at all')).toBeNull();
  });
});

describe('buildVerificationPrompt', () => {
  it('frames the task as refutation and carries the candidate + evidence', () => {
    const prompt = buildVerificationPrompt({
      repo: 'acme/rms',
      candidate: critical(),
      diffExcerpt: 'FILE: src/api/bookings.ts\n+await createBooking(payload);',
    });

    expect(prompt).toContain('try to REFUTE');
    expect(prompt).toContain('acme/rms');
    expect(prompt).toContain('src/api/bookings.ts');
    expect(prompt).toContain('Missing idempotency key');
    expect(prompt).toContain('<diff>');
    expect(prompt).toContain('insufficient_evidence');
  });
});

describe('verifyReviewResult', () => {
  it('places a late candidate hunk first even when earlier files exceed the context budget', async () => {
    const promptFn = vi.fn(async (_prompt: string) => verifierSupported);
    const filePatches = [
      { filename: 'src/large.ts', patch: `@@ -0,0 +1 @@\n+${'x'.repeat(21_000)}` },
      ...PATCHES,
    ];
    const output = await verifyReviewResult({ promptFn, model: MODEL, repo: 'acme/rms', filePatches, result: review([critical()]) });
    expect(output.result.lineComments).toHaveLength(1);
    const prompt = promptFn.mock.calls[0][0];
    expect(prompt).toContain('FILE: src/api/bookings.ts\n@@ -42 +42 @@\n-oldBooking()\n+createBooking()');
    expect(prompt).not.toContain('x'.repeat(21_000));
  });

  it('finds the candidate hunk after an oversized earlier hunk in the same file', async () => {
    const promptFn = vi.fn(async (_prompt: string) => verifierSupported);
    const filePatches = [{ filename: 'src/api/bookings.ts', patch:
      `@@ -1 +1 @@\n-old\n+${'x'.repeat(21_000)}\n@@ -42 +42 @@\n-oldBooking()\n+createBooking()` }];
    await verifyReviewResult({ promptFn, model: MODEL, repo: 'acme/rms', filePatches, result: review([critical()]) });
    expect(promptFn).toHaveBeenCalledTimes(1);
    expect(promptFn.mock.calls[0][0]).toContain('@@ -42 +42 @@\n-oldBooking()\n+createBooking()');
  });

  it('prioritizes the candidate file’s other hunks before unrelated files', async () => {
    const promptFn = vi.fn(async (_prompt: string) => verifierSupported);
    const filePatches = [
      { filename: 'src/other.ts', patch: `@@ -1 +1 @@\n-old\n+${'x'.repeat(19_860)}` },
      { filename: 'src/api/bookings.ts', patch:
        '@@ -42 +42 @@\n-oldBooking()\n+createBooking()\n@@ -80 +80 @@\n-oldGuard()\n+newGuard()' },
    ];
    await verifyReviewResult({ promptFn, model: MODEL, repo: 'acme/rms', filePatches, result: review([critical()]) });
    const prompt = promptFn.mock.calls[0][0];
    expect(prompt).toContain('+newGuard()');
    expect(prompt).not.toContain('x'.repeat(19_860));
  });

  it.each([
    ['missing file', [{ filename: 'other.ts', patch: '@@ -42 +42 @@\n-old\n+new' }]],
    ['missing patch', [{ filename: 'src/api/bookings.ts' }]],
    ['wrong side', [{ filename: 'src/api/bookings.ts', patch: '@@ -42 +42,0 @@\n-removed' }]],
    ['truncated hunk', [{ filename: 'src/api/bookings.ts', patch: '@@ -42,2 +42,2 @@\n-old\n+new' }]],
    ['oversized candidate hunk', [{ filename: 'src/api/bookings.ts', patch: `@@ -42 +42 @@\n-old\n+${'x'.repeat(21_000)}` }]],
  ])('keeps the review neutral for %s instead of asking the model to guess', async (_label, filePatches) => {
    const promptFn = vi.fn(async () => verifierRefuted);
    const output = await verifyReviewResult({
      promptFn, model: MODEL, repo: 'acme/rms', filePatches,
      result: { ...review([critical()]), criticalIssues: [] },
    });
    expect(promptFn).not.toHaveBeenCalled();
    expect(output.result.verificationPending).toBe(true);
    expect(output.notes[0]).toContain('insufficient_evidence');
    expect(checkConclusion(hasBlockingFindings(output.result), undefined, output.result.verificationPending)).toBe('neutral');
  });

  it('verifies removed lines on the LEFT side of a complete hunk', async () => {
    const promptFn = vi.fn(async () => verifierSupported);
    const output = await verifyReviewResult({
      promptFn, model: MODEL, repo: 'acme/rms', filePatches: PATCHES,
      result: review([critical({ side: 'LEFT' })]),
    });
    expect(promptFn).toHaveBeenCalledTimes(1);
    expect(output.result.lineComments).toHaveLength(1);
  });

  it('keeps supported criticals with their evidence and passes suggestions through unverified', async () => {
    const promptFn = vi.fn(async () => verifierSupported);
    const input = review([critical(), suggestion()]);

    const output = await verifyReviewResult({ promptFn, model: MODEL, repo: 'acme/rms', filePatches: PATCHES, result: input });

    expect(promptFn).toHaveBeenCalledTimes(1); // only the critical was verified
    expect(output.result.lineComments).toHaveLength(2);
    expect(output.notes).toEqual([]);
  });

  it('withholds refuted criticals and reports them in the summary', async () => {
    const promptFn = vi.fn(async () => verifierRefuted);

    const output = await verifyReviewResult({
      promptFn,
      model: MODEL,
      repo: 'acme/rms',
      filePatches: PATCHES,
      result: { ...review([critical()]), criticalIssues: [] },
    });

    expect(output.result.lineComments).toHaveLength(0);
    expect(output.result.criticalIssues).toHaveLength(0);
    expect(output.notes).toHaveLength(1);
    expect(output.notes[0]).toContain('refuted');
    expect(output.notes[0]).toContain('src/api/bookings.ts:42');
    expect(output.result.summary).toContain('Withheld');
    // A refuted claim is wrong, not pending: no verificationPending flag
    expect(output.result.verificationPending).toBeUndefined();
  });

  it('keeps the check neutral when a refuted inline finding has an unrelated critical summary', async () => {
    const input = {
      ...review([critical()]),
      criticalIssues: ['A separate SQL injection permits an attacker to read another tenant’s data.'],
    };
    const output = await verifyReviewResult({
      promptFn: vi.fn(async () => verifierRefuted), model: MODEL, repo: 'acme/rms', filePatches: PATCHES, result: input,
    });
    expect(output.result.lineComments).toEqual([]);
    expect(output.result.verificationPending).toBe(true);
    expect(output.result.summary).toContain('A separate SQL injection');
    expect(checkConclusion(hasBlockingFindings(output.result), undefined, output.result.verificationPending)).toBe('neutral');
  });

  it('treats a possibly duplicate summary as unresolved without a stable finding ID', async () => {
    const output = await verifyReviewResult({
      promptFn: vi.fn(async () => verifierRefuted), model: MODEL, repo: 'acme/rms', filePatches: PATCHES,
      result: review([critical()]),
    });
    expect(output.result.lineComments).toEqual([]);
    expect(output.result.verificationPending).toBe(true);
    expect(checkConclusion(hasBlockingFindings(output.result), undefined, output.result.verificationPending)).toBe('neutral');
  });

  it('preserves an earlier pending-verification state when a later claim is refuted', async () => {
    const input = { ...review([critical()]), criticalIssues: [], verificationPending: true };
    const output = await verifyReviewResult({
      promptFn: vi.fn(async () => verifierRefuted), model: MODEL, repo: 'acme/rms', filePatches: PATCHES, result: input,
    });
    expect(output.result.verificationPending).toBe(true);
  });

  it('verifier infrastructure failure withholds the finding (never publishes unverified)', async () => {
    const promptFn = vi.fn(async () => {
      throw new Error('gateway exploded');
    });

    const output = await verifyReviewResult({
      promptFn,
      model: MODEL,
      repo: 'acme/rms',
      filePatches: PATCHES,
      result: review([critical()]),
    });

    expect(output.result.lineComments).toHaveLength(0);
    expect(output.notes[0]).toContain('insufficient_evidence');
    expect(output.notes[0]).toContain('gateway exploded');
    // Undecidable ≠ clean: the run must not certify the PR as clean
    expect(output.result.verificationPending).toBe(true);
  });

  it('non-contract verifier output counts as insufficient evidence', async () => {
    const promptFn = vi.fn(async () => 'sure, looks fine to me');

    const output = await verifyReviewResult({
      promptFn,
      model: MODEL,
      repo: 'acme/rms',
      filePatches: PATCHES,
      result: review([critical()]),
    });

    expect(output.result.lineComments).toHaveLength(0);
    expect(output.notes[0]).toContain('expected JSON contract');
  });

  it('verifies each critical independently', async () => {
    const responses = [verifierSupported, verifierRefuted];
    const promptFn = vi.fn(async () => responses.shift() ?? verifierSupported);

    const output = await verifyReviewResult({
      promptFn,
      model: MODEL,
      repo: 'acme/rms',
      filePatches: PATCHES,
      result: review([critical(), critical({ path: 'src/other.ts', line: 9, issueKey: 'second' })]),
    });

    expect(promptFn).toHaveBeenCalledTimes(2);
    expect(output.result.lineComments).toHaveLength(1);
    expect(output.result.lineComments[0].issueKey).toBe('missing-idempotency-key');
    expect(output.notes.filter(note => note.includes('refuted'))).toHaveLength(1);
    // criticalIssues rebuilt from the SURVIVING inline findings
    expect(output.result.criticalIssues).toHaveLength(1);
    expect(output.result.criticalIssues[0]).toContain('idempotency');
    expect(output.result.verificationPending).toBe(true);
  });
});

describe('evidence for critical findings', () => {
  const verify = (evidence: unknown, readFile?: (path: string) => Promise<string | null>) => verifyReviewResult({
    promptFn: async () => JSON.stringify({ verdict: 'supported', explanation: 'It fails.', evidence }),
    model: MODEL, repo: 'acme/rms', filePatches: PATCHES, result: review([critical()]), readFile,
  });
  const dependency = 'pr-dependencies/laravel/framework/src/Lock.php';
  const readFile = async (path: string) =>
    path === dependency ? '<?php\n\nif ($expired) {\n    throw new LockTimeoutException;\n}\n' : null;

  it('publishes the code that proves it, with the line it is on', async () => {
    const { result } = await verify([
      { path: 'pr-checkout/src/api/bookings.ts', quote: 'createBooking()' },
      { path: dependency, quote: 'if ($expired) {\n  throw new LockTimeoutException;' },
    ], readFile);
    expect(result.lineComments[0].body).toContain('📎 **Evidence:**\n- `src/api/bookings.ts`: `createBooking()`');
    expect(result.lineComments[0].body).toContain(`- \`${dependency}:3\`: \`if ($expired) { throw new LockTimeoutException;\``);
  });

  it.each([
    ['no evidence', undefined],
    ['an empty list', []],
    ['code that is not in the file', [{ path: dependency, quote: 'return false; // timed out' }]],
    ['a file that does not exist', [{ path: 'src/missing.ts', quote: 'createBooking()' }]],
    ['a quote too short to prove anything', [{ path: dependency, quote: '}' }]],
    ['one real and one invented quote', [
      { path: 'src/api/bookings.ts', quote: 'createBooking()' },
      { path: dependency, quote: 'return false; // timed out' },
    ]],
  ])('withholds a supported critical with %s', async (_name, evidence) => {
    const { result, notes } = await verify(evidence, readFile);
    expect(result.lineComments).toEqual([]);
    expect(notes[0]).toContain('insufficient_evidence');
    expect(checkConclusion(hasBlockingFindings(result), undefined, result.verificationPending)).toBe('neutral');
  });

  it.each([
    ['line numbers', '3: if ($expired) {\n4:     throw new LockTimeoutException;'],
    ['diff markers', '+if ($expired) {\n+    throw new LockTimeoutException;'],
  ])('accepts a quote copied with %s', async (_name, quote) => {
    const { result } = await verify([{ path: dependency, quote }], readFile);
    expect(result.lineComments[0].body).toContain(`- \`${dependency}:3\`: \`if ($expired) { throw new LockTimeoutException;\``);
  });

  describe('when the first quote is not in the file', () => {
    const bad = JSON.stringify({ verdict: 'supported', explanation: 'It fails.', evidence: [{ path: dependency, quote: 'return false; // timed out' }] });
    const run = async (second: object) => {
      const promptFn = vi.fn().mockResolvedValueOnce(bad).mockResolvedValue(JSON.stringify(second));
      const output = await verifyReviewResult({
        promptFn, model: MODEL, repo: 'acme/rms', filePatches: PATCHES, result: review([critical()]), readFile,
      });
      return { ...output, promptFn };
    };

    it('asks once more, saying which quote was missing', async () => {
      const { result, promptFn } = await run({
        verdict: 'supported', explanation: 'It fails.', evidence: [{ path: dependency, quote: 'throw new LockTimeoutException;' }],
      });
      expect(result.lineComments[0].body).toContain(`${dependency}:4`);
      expect(promptFn).toHaveBeenCalledTimes(2);
      expect(promptFn.mock.calls[1][0]).toContain(`\`return false; // timed out\` is not in \`${dependency}\``);
    });

    it('accepts a refutation the second time', async () => {
      const { result, notes } = await run({ verdict: 'refuted', explanation: 'It throws.' });
      expect(result.lineComments).toEqual([]);
      expect(notes[0]).toContain('(refuted): It throws.');
    });

    it('withholds it if the second quote is missing too, and says why', async () => {
      const { result, notes, promptFn } = await run(JSON.parse(bad));
      expect(result.lineComments).toEqual([]);
      expect(notes[0]).toContain('is not in');
      expect(promptFn).toHaveBeenCalledTimes(2);
    });
  });

  it('does not block on a critical summary that points at no code', async () => {
    const { result } = await verifyReviewResult({
      promptFn: vi.fn(), model: MODEL, repo: 'acme/rms', filePatches: PATCHES,
      result: { ...review([suggestion()]), criticalIssues: ['Payments may be charged twice.'] },
    });
    expect(result.criticalIssues).toEqual([]);
    expect(result.summary).toContain('Payments may be charged twice.');
    expect(checkConclusion(hasBlockingFindings(result), undefined, result.verificationPending)).toBe('neutral');
  });
});

describe('mergeSecondPass', () => {
  it('adds only NEW findings from the second pass', () => {
    const first = review([critical()]);
    const second = review([
      critical(), // duplicate — same issueKey
      critical({ path: 'src/policy.ts', line: 3, issueKey: 'missing-scope-check' }),
    ]);

    const merged = mergeSecondPass(first, second);

    expect(merged.lineComments).toHaveLength(2);
    expect(merged.criticalIssues).toHaveLength(2);
    expect(merged.summary).toContain('second independent pass');
  });

  it('keeps the first verdict when the second pass is clean', () => {
    const first = review([]);
    const merged = mergeSecondPass(first, review([]));

    expect(merged).toBe(first);
  });

  it('retains a withheld critical candidate from the second pass even without new comments', () => {
    const first = review([]);
    const second = { ...review([]), qualityFilterPending: true };
    expect(mergeSecondPass(first, second).qualityFilterPending).toBe(true);
  });

  it('retains a standalone blocking issue from a second pass without inline anchors', () => {
    const first = review([]);
    const second = { ...review([]), criticalIssues: ['Removing the guard allows unbounded SMS abuse.'] };
    const merged = mergeSecondPass(first, second);
    expect(merged.criticalIssues).toContain('Removing the guard allows unbounded SMS abuse.');
  });
});

// ── Full-file context, suggestion verification, prior-thread re-verification ─

describe('verifier with full-file context', () => {
  const fullFile = {
    path: 'src/api/bookings.ts',
    content: 'async fetchEventDates() {\n  try { await fetch(url) } catch (error) { console.error(error) }\n}',
  };

  it('shows the full head file and the callee/docblock refutation routes', () => {
    const prompt = buildVerificationPrompt({ repo: 'rms', candidate: critical(), diffExcerpt: 'FILE: x\n@@', fullFile });
    expect(prompt).toContain('FULL FILE AT HEAD: src/api/bookings.ts');
    expect(prompt).toContain('catch (error)');
    expect(prompt).toMatch(/catches its own errors/);
    expect(prompt).toMatch(/docblock/);
  });

  it('verifies a critical from the full file even without a diff hunk', async () => {
    const promptFn = vi.fn(async () => '{"verdict":"refuted","explanation":"fetchEventDates catches its own errors"}');
    const out = await verifyReviewResult({
      promptFn,
      model: MODEL,
      repo: 'rms',
      filePatches: [],
      result: review([critical()]),
      fileContents: [fullFile],
    });
    expect(promptFn).toHaveBeenCalledTimes(1);
    expect(out.result.lineComments).toEqual([]);
    expect(out.notes[0]).toContain('refuted');
  });

  it('drops refuted suggestions quietly and keeps the rest when verifySuggestions is on', async () => {
    const keep = critical({ severity: 'suggestion', issueKey: 'keep', line: 42 });
    const drop = critical({ severity: 'suggestion', issueKey: 'drop', line: 42, body: 'unhandled rejection' });
    const promptFn = vi.fn(async (prompt: string) =>
      prompt.includes('unhandled rejection')
        ? '{"verdict":"refuted","explanation":"the callee catches"}'
        : '{"verdict":"insufficient_evidence","explanation":"cannot tell"}');
    const base = review([keep, drop]);
    const out = await verifyReviewResult({
      promptFn, model: MODEL, repo: 'rms', filePatches: PATCHES, result: base, verifySuggestions: true,
    });
    expect(out.result.lineComments).toEqual([keep]);
    expect(out.notes).toEqual([]);
    expect(out.result.verificationPending).toBeUndefined();
    expect(out.result.summary).toBe(base.summary);
  });

  it('leaves suggestions alone when verifySuggestions is off', async () => {
    const promptFn = vi.fn();
    const out = await verifyReviewResult({ promptFn, model: MODEL, repo: 'rms', filePatches: PATCHES, result: review([suggestion()]) });
    expect(promptFn).not.toHaveBeenCalled();
    expect(out.result.lineComments).toHaveLength(1);
  });

  it('stops verifying when out of time: criticals stay unverified, never published as supported', async () => {
    const promptFn = vi.fn();
    const out = await verifyReviewResult({
      promptFn, model: MODEL, repo: 'rms', filePatches: PATCHES, result: review([critical()]),
      deadlineMs: 100, now: () => 200,
    });
    expect(promptFn).not.toHaveBeenCalled();
    expect(out.result.lineComments).toEqual([]);
    expect(out.result.verificationPending).toBe(true);
  });
});

describe('reverifyPriorThreads', () => {
  const thread = {
    id: 4584168125,
    path: 'app/Domain/CRM/WhatsAppMessage.php',
    line: 59,
    body: '🔴 **Issue:** The body is truncated to MAX_BODY_LENGTH + 100, so Meta rejects it.',
    humanReplies: ['validate() refuses anything over 1024 before it reaches Meta'],
  };
  const file = { path: thread.path, content: '/** validate() refuses it before anything reaches Meta */\nmb_substr($body, 0, self::MAX_BODY_LENGTH + 100)' };

  it('includes the claim, the human replies and the current file', () => {
    const prompt = buildReverificationPrompt({ repo: 'rms', thread, fullFile: file });
    expect(prompt).toContain('MAX_BODY_LENGTH + 100, so Meta rejects it');
    expect(prompt).toContain('HUMAN REPLIES IN THE THREAD');
    expect(prompt).toContain('validate() refuses anything over 1024');
    expect(prompt).toContain('FULL FILE AT HEAD');
  });

  it('withdraws only threads that are refuted', async () => {
    const other = { ...thread, id: 2, body: 'real bug' };
    const promptFn = vi.fn(async (prompt: string) =>
      prompt.includes('real bug')
        ? '{"verdict":"supported","explanation":"still broken"}'
        : '{"verdict":"refuted","explanation":"validate() rejects bodies over 1024"}');
    const withdrawn = await reverifyPriorThreads({ promptFn, model: MODEL, repo: 'rms', threads: [thread, other], fileContents: [file] });
    expect(withdrawn).toEqual([{ commentId: thread.id, explanation: 'validate() rejects bodies over 1024' }]);
  });

  it('keeps threads open on errors, bad JSON, missing files or no time', async () => {
    const failing = vi.fn(async () => { throw new Error('timeout'); });
    expect(await reverifyPriorThreads({ promptFn: failing, model: MODEL, repo: 'rms', threads: [thread], fileContents: [file] })).toEqual([]);

    const junk = vi.fn(async () => 'not json');
    expect(await reverifyPriorThreads({ promptFn: junk, model: MODEL, repo: 'rms', threads: [thread], fileContents: [file] })).toEqual([]);

    const never = vi.fn();
    expect(await reverifyPriorThreads({ promptFn: never, model: MODEL, repo: 'rms', threads: [thread], fileContents: [] })).toEqual([]);
    expect(await reverifyPriorThreads({ promptFn: never, model: MODEL, repo: 'rms', threads: [thread], fileContents: [file], deadlineMs: 1, now: () => 2 })).toEqual([]);
    expect(never).not.toHaveBeenCalled();
  });
});

describe('verifySummarySuggestions', () => {
  const MISSING_TESTS = 'TrustProxies has no tests in this diff.';
  const UNUSED_KEY = '.env.example still carries the unused TINY_MCE_API_KEY.';
  const check = (promptFn: (prompt: string) => Promise<string>, overrides = {}) => verifySummarySuggestions({
    promptFn, model: MODEL, repo: 'acme/rms', checkoutDir: 'pr-checkout',
    testFiles: ['tests/Feature/ForwardedHeadersTest.php'],
    result: { ...review([]), suggestions: [MISSING_TESTS, UNUSED_KEY] },
    ...overrides,
  });
  const verdicts = (...list: Array<[number, string]>) =>
    JSON.stringify({ verdicts: list.map(([id, verdict]) => ({ id, verdict, explanation: 'ForwardedHeadersTest covers it.' })) });

  it('drops the refuted ones and keeps the rest', async () => {
    const promptFn = vi.fn(async (_prompt: string) => verdicts([1, 'refuted'], [2, 'supported']));
    const output = await check(promptFn);
    expect(output.suggestions).toEqual([UNUSED_KEY]);
    expect(output.approved).toBe(true);

    const prompt = promptFn.mock.calls[0][0];
    expect(prompt).toContain(`1. ${MISSING_TESTS}`);
    expect(prompt).toContain('- tests/Feature/ForwardedHeadersTest.php');
    expect(prompt).toContain('pr-checkout/');
  });

  it('keeps what it cannot decide or was not answered', async () => {
    expect((await check(async () => verdicts([1, 'insufficient_evidence'], [9, 'refuted']))).suggestions)
      .toEqual([MISSING_TESTS, UNUSED_KEY]);
  });

  it.each([
    ['the model fails', async () => { throw new Error('gateway down'); }],
    ['the answer is not valid', async () => 'All good!'],
  ])('keeps them all when %s', async (_name, promptFn) => {
    expect((await check(promptFn)).suggestions).toEqual([MISSING_TESTS, UNUSED_KEY]);
  });

  it('does not call the model with nothing to check or no time left', async () => {
    const promptFn = vi.fn(async () => verdicts([1, 'refuted']));
    await check(promptFn, { result: review([]) });
    await check(promptFn, { deadlineMs: 1, now: () => 2 });
    expect(promptFn).not.toHaveBeenCalled();
  });
});
