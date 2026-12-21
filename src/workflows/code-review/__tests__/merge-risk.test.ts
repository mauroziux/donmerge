import { describe, it, expect } from 'vitest';
import { assessPathRisk, autoApproveEnabled, decideMergeRisk, formatMergeRisk, riskLabelsEnabled } from '../merge-risk';
import { fetchDonmergeConfig, validateDonmergeConfig } from '../donmerge';
import type { CoverageManifest } from '../review-coverage';
import type { ReviewResult } from '../types';

const file = (filename: string, extra = {}) => ({ filename, patch: '@@ -1 +1 @@\n+x', ...extra });
const eligible = (...names: string[]) => assessPathRisk(names.map((name) => file(name))).eligible;

describe('assessPathRisk', () => {
  it('accepts docs, tests, translations and styles, even when they mention sensitive words', () => {
    expect(eligible('docs/guide.md', 'README.md', 'lang/es/auth.php', 'resources/lang/es/x.php',
      'tests/Feature/Auth/LoginTest.php', 'src/a/__tests__/pay.ts', 'public/css/app.css')).toBe(true);
  });

  it.each([
    'app/Models/Booking.php', 'package.json', 'composer.lock', 'docs/requirements.txt', '.github/README.md',
    'tests/database/migrations/x.php', 'docs/seed.sql', 'docs/config/a.md', 'AGENTS.md', 'docs/CLAUDE.md',
    '.agents/skills/a/notes.md', 'CONTRIBUTING.md', '.donmerge', 'tests/Dockerfile', 'tests/.env.testing',
  ])('needs a human for %s', (name) => expect(eligible(name)).toBe(false));

  it('one risky file is enough', () => expect(eligible('README.md', 'app/helpers.php')).toBe(false));
  it('no files is not low risk', () => expect(assessPathRisk([]).eligible).toBe(false));

  it('judges a rename by its old name too, and distrusts deletions and unreadable diffs', () => {
    expect(assessPathRisk([file('docs/a.md', { previous_filename: 'app/a.php' })]).eligible).toBe(false);
    expect(assessPathRisk([file('docs/a.md', { previous_filename: 'docs/b.md' })]).eligible).toBe(true);
    expect(assessPathRisk([file('tests/a.php', { status: 'removed' })]).eligible).toBe(false);
    expect(assessPathRisk([{ filename: 'docs/a.md' }]).eligible).toBe(false);
  });

  it('lets .donmerge widen or narrow the list, but never past the built-in guards', () => {
    const risk = { low: ['app/**', 'docs/**', '**/*.json'], human: ['docs/legal/**'] };
    const at = (name: string) => assessPathRisk([file(name)], risk).eligible;
    expect(at('app/Views/Card.php')).toBe(true);
    expect(at('app/Http/Middleware/X.php')).toBe(false);
    expect(at('app/Billing/X.php')).toBe(false);
    expect(at('package.json')).toBe(false);
    expect(at('docs/legal/terms.md')).toBe(false);
    expect(at('tests/a.ts')).toBe(false); // `low` replaces the default list
  });

  it('treats files the reviewer is instructed by as policy', () => {
    expect(assessPathRisk([file('docs/TESTING.md')], undefined, ['docs/TESTING.md']).eligible).toBe(false);
  });

  it('keeps hostile filenames inside their code span', () => {
    expect(assessPathRisk([file('a`\n# x')]).reasons[0]).toBe('`a# x`: outside the low-risk paths');
  });
});

describe('decideMergeRisk', () => {
  const coverage = { scopeComplete: true, excludedPolicyCount: 0 } as CoverageManifest;
  const review = { approved: true } as ReviewResult;
  const decide = (over: Partial<Parameters<typeof decideMergeRisk>[0]> = {}) =>
    decideMergeRisk({ paths: { eligible: true, reasons: [] }, review, coverage, missingPolicyFiles: [], openThreads: 0, ...over }).level;

  it('is low only when paths, coverage and review are all clean', () => {
    expect(decide()).toBe('low');
    expect(decide({ paths: { eligible: false, reasons: ['x'] } })).toBe('human');
    expect(decide({ missingPolicyFiles: ['a.md'] })).toBe('human');
    expect(decide({ openThreads: 1 })).toBe('human'); // even a suggestion the approval gate ignores
    for (const bad of [{ approved: false }, { verificationPending: true }, { qualityFilterPending: true },
      { memoryProvenancePending: true }]) {
      expect(decide({ review: { ...review, ...bad } as ReviewResult })).toBe('human');
    }
    for (const bad of [{ scopeComplete: false }, { excludedPolicyCount: 1 }, { incrementalSince: 'sha' }]) {
      expect(decide({ coverage: { ...coverage, ...bad } })).toBe('human');
    }
  });

  it('shows at most three reasons', () => {
    expect(formatMergeRisk({ level: 'human', reasons: ['a', 'b', 'c', 'd', 'e'] }))
      .toContain('a; b; c; and 2 more');
  });
});

describe('configuration', () => {
  it('labels and approvals are separate per-repo opt-ins; approval needs both', () => {
    const labels = { DONMERGE_RISK_LABEL_REPOS: 'o/a, O/B' };
    expect(riskLabelsEnabled({}, 'o', 'a')).toBe(false);
    expect(riskLabelsEnabled(labels, 'o', 'b')).toBe(true);
    expect(autoApproveEnabled(labels, 'o', 'a')).toBe(false);
    expect(autoApproveEnabled({ DONMERGE_AUTO_APPROVE_REPOS: 'o/a' }, 'o', 'a')).toBe(false);
    expect(autoApproveEnabled({ ...labels, DONMERGE_AUTO_APPROVE_REPOS: 'o/a' }, 'o', 'a')).toBe(true);
  });

  it('parses .donmerge risk, and rejects a malformed one instead of loosening it', async () => {
    expect(validateDonmergeConfig({ risk: { low: ['docs/**'], human: ['x'] } }).risk).toEqual({ low: ['docs/**'], human: ['x'] });
    const load = (yaml: string) => fetchDonmergeConfig('o', 'r', 't', async () => yaml, 'sha', true);
    for (const yaml of ['risk: []', 'risk:\n  humans: [a]', 'risk:\n  human: docs']) {
      await expect(load(yaml)).rejects.toThrow('Invalid .donmerge field: risk');
    }
  });
});
