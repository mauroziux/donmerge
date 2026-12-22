import { describe, expect, it, vi } from 'vitest';
import type { OpenCodeRuntime } from '../../../lib/opencode-runtime';

import {
  AllModelsFailedError,
  runReviewModels,
} from '../review-model-runner';

const validReview = JSON.stringify({
  approved: true,
  summary: 'Review completed.',
  prSummary: {
    overview: 'The change is coherent.',
    keyChanges: ['Updated the implementation'],
    codeQuality: 'Good',
    testingNotes: 'Tests are covered.',
    riskAssessment: 'Low risk.',
  },
  lineComments: [],
  criticalIssues: [],
  suggestions: [],
});

function runnerInput(prompt: OpenCodeRuntime['client']['prompt']): {
  agent: OpenCodeRuntime;
  prompt: string;
  promptErrorHint: string;
  models: Array<{ providerID: string; modelID: string }>;
  activePreviousComments: never[];
  deadlineMs?: number;
} {
  return {
    agent: { client: { prompt } } as unknown as OpenCodeRuntime,
    prompt: 'Review this diff.',
    promptErrorHint: 'Return valid JSON.',
    models: [
      { providerID: 'kimi', modelID: 'k3' },
      { providerID: 'openai', modelID: 'gpt-4o' },
    ],
    activePreviousComments: [],
  };
}

describe('review-model-runner', () => {
  it('uses one format repair before accepting a quality-valid result', async () => {
    const prompt = vi.fn()
      .mockResolvedValueOnce('{}')
      .mockResolvedValueOnce(validReview);

    const result = await runReviewModels(runnerInput(prompt));

    expect(result.summary).toBe('Review completed.');
    expect(prompt).toHaveBeenCalledTimes(2);
    expect(prompt.mock.calls[1]?.[0]).toContain('Return valid JSON.');
  });

  it('falls back from a gateway/provider failure to the next model', async () => {
    const prompt = vi.fn()
      .mockRejectedValueOnce(new Error('gateway timeout'))
      .mockResolvedValueOnce(validReview);
    const input = runnerInput(prompt);
    input.models = [
      { providerID: 'aigateway', modelID: 'dynamic/review' },
      { providerID: 'glm', modelID: '5.2' },
    ];

    const result = await runReviewModels(input);

    expect(result.summary).toBe('Review completed.');
    expect(prompt).toHaveBeenCalledTimes(2);
  });

  it('does not replay exhausted models after the repair attempt', async () => {
    const prompt = vi.fn()
      .mockResolvedValueOnce('{}')
      .mockResolvedValueOnce('{}')
      .mockRejectedValueOnce(new Error('provider timeout'));

    await expect(runReviewModels(runnerInput(prompt))).rejects.toBeInstanceOf(AllModelsFailedError);

    // First model: initial + one repair. Second model: one provider failure.
    expect(prompt).toHaveBeenCalledTimes(3);
  });

  it('marks sandbox-infrastructure failures as transient (retryable)', async () => {
    // Real messages from workflow instance review-tableoltd-rms-4008 / -4039.
    const prompt = vi.fn()
      .mockRejectedValueOnce(
        new Error(
          'Connection closed: this Durable Object instance is no longer active. Reconnect or retry the request.',
        ),
      )
      .mockRejectedValueOnce(
        new Error(
          'produced no output after 306s and 20 empty polls. The agent may have failed to start — check model ID and API key.',
        ),
      );

    const error = await runReviewModels(runnerInput(prompt)).then(
      () => {
        throw new Error('expected runReviewModels to fail');
      },
      (e) => e as AllModelsFailedError,
    );

    expect(error).toBeInstanceOf(AllModelsFailedError);
    expect(error.hasTransientSandboxFailures()).toBe(true);
  });

  it('leaves pure model failures non-transient', async () => {
    const prompt = vi.fn()
      .mockRejectedValueOnce(new Error('No ---RESULT_START--- / ---RESULT_END--- block found in the assistant response.'))
      .mockRejectedValueOnce(new Error('LLM prompt timed out after 360s (openai/gpt-4o)'));

    const error = await runReviewModels(runnerInput(prompt)).then(
      () => {
        throw new Error('expected runReviewModels to fail');
      },
      (e) => e as AllModelsFailedError,
    );

    expect(error).toBeInstanceOf(AllModelsFailedError);
    expect(error.hasTransientSandboxFailures()).toBe(false);
  });
});

// ─── End-to-end run budget (plan 004-U2) ────────────────────────────────────

describe('review-model-runner — run budget', () => {
  it('skips models once the deadline leaves less than the minimum prompt budget', async () => {
    // Deadline 30s in the future: below MIN_PROMPT_BUDGET_MS + cleanup reserve
    // → every model is skipped with a budget error, no prompt is issued.
    const prompt = vi.fn();
    const input = runnerInput(prompt);
    input.deadlineMs = Date.now() + 30_000;

    await expect(runReviewModels(input)).rejects.toBeInstanceOf(AllModelsFailedError);
    expect(prompt).not.toHaveBeenCalled();
  });

  it('clamps the per-call timeout to the remaining budget', async () => {
    // Remaining budget 5 min (minus 30s reserve) < the 10-min per-prompt cap.
    // withTimeout races with a shorter fuse: a mock that never resolves must
    // reject before the default 10 minutes.
    vi.useFakeTimers();
    try {
      const prompt = vi.fn((_p: string) => new Promise<string>(() => {}));
      const input = runnerInput(prompt);
      input.deadlineMs = Date.now() + 5 * 60_000;

      const expectation = expect(runReviewModels(input)).rejects.toThrow(/timed out/i);

      // 4.5 min < clamped timeout (4.5 min = 5 min − 30s reserve): fire the fuse
      await vi.advanceTimersByTimeAsync(4.5 * 60_000 + 1_000);
      await expectation;
      expect(prompt).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a budget skip falls through to the next provider without prompting it', async () => {
    const prompt = vi.fn()
      .mockRejectedValueOnce(new Error('provider A down'))
      .mockResolvedValueOnce(validReview);
    const input = runnerInput(prompt);
    // Tight but viable budget: first call fails fast, second still fits.
    input.deadlineMs = Date.now() + 2 * 60_000;

    const result = await runReviewModels(input);
    expect(result.summary).toBe('Review completed.');
    expect(prompt).toHaveBeenCalledTimes(2);
  });
});
