import { describe, it, expect } from 'vitest';
import { assessPathRisk, autoApproveEnabled, decideMergeRisk, formatMergeRisk, riskLabelsEnabled, type PathRisk } from '../merge-risk';
import { fetchDonmergeConfig, validateDonmergeConfig } from '../donmerge';
import type { CoverageManifest } from '../review-coverage';
import type { ReviewResult } from '../types';

const file = (filename: string, extra = {}) => ({ filename, patch: '@@ -1 +1 @@\n+x', changes: 1, ...extra });
const level = (...names: string[]) => assessPathRisk(names.map((name) => file(name))).level;

describe('assessPathRisk', () => {
  it('risk 1: docs, tests, translations and looks, even when they mention sensitive words', () => {
    expect(level('docs/guide.md', 'README.md', 'lang/es/auth.php', 'resources/lang/es/payments.php',
      'tests/Feature/Auth/LoginTest.php', 'src/a/__tests__/pay.ts', 'public/css/checkout.css', 'public/logo.png')).toBe(1);
  });

  it('risk 1: a visual template edit, but not a behavioural one', () => {
    const vue = (after: string) => assessPathRisk([file('resources/js/a.vue', { patch: `@@ -1 +1 @@\n-<p class="a">x</p>\n+${after}` })]).level;
    expect(vue('<p class="b">x</p>')).toBe(1);
    expect(vue('<p v-if="y" class="a">x</p>')).toBe(2);
  });

  it.each([
    'app/Models/Booking.php', 'app/Services/RechargeableService.php', 'config/trials.php', '.env.example',
    'app/Http/Middleware/Language.php', 'src/a.ts',
  ])('risk 2: ordinary code in %s', (name) => expect(level(name)).toBe(2));

  it.each([
    'package.json', 'composer.lock', '.github/workflows/ci.yml', 'deploy.php', 'tests/Dockerfile', '.env.testing',
    'AGENTS.md', 'docs/CLAUDE.md', '.agents/skills/a/notes.md', '.donmerge',
    'database/migrations/2026_x.php', 'app/a.sql', 'config/session.php', 'config/auth.php',
    'app/Domain/Payments/X.php', 'app/Services/BillingRestaurantService.php', 'resources/js/useStripeCheckout.ts',
    'app/Policies/BookingPolicy.php', 'app/Http/Middleware/SecurityHeaders.php', 'app/Http/Controllers/Auth/X.php',
  ])('risk 3: %s', (name) => expect(level('README.md', name)).toBe(3));

  describe('access checks in ordinary code', () => {
    const at = (patch: string, name = 'app/Http/Controllers/TableController.php') =>
      assessPathRisk([file(name, { patch: `@@ -1 +1 @@\n${patch}` })]);

    it.each([
      "+Route::prefix('tables')->scopeBindings()->group(fn () => 1);", // rms#5129
      "+return Rule::exists('restaurant_tables', 'id')->where('restaurant_id', $restaurant->id);", // rms#5129
      '+abort_unless($table->restaurant_id === $restaurant->id, 404);',
      "-$this->authorize('update', $booking);",
      "+Route::get('/x')->middleware('can:access-admin');",
      '+if ($user->can("edit")) {',
      '+@can("edit")',
      '-if ($user->hasRole("owner")) {',
      '+const user = await requireAuth(request);',
    ])('risk 3: %s', (line) => {
      expect(at(line)).toMatchObject({ level: 3, reasons: ['access check changed (`app/Http/Controllers/TableController.php`)'] });
    });

    it.each([
      ['a moved check', "-  $this->authorize('update', $b);\n+    $this->authorize('update', $b);"],
      ['an untouched check', " $this->authorize('update', $b);\n+$x = 1;"],
      ['a comment', '+// we authorize(this) elsewhere\n+ * abort(403) is not used'],
      ['ordinary code', "+$cancel = $this->canvas($x);\n+->where('restaurant_id', $id)\n+abort(500);"],
    ])('risk 2: %s', (_name, patch) => expect(at(patch).level).toBe(2));

    it('ignores checks in tests', () => expect(at('+abort(403);', 'tests/a.php').level).toBe(1));
  });

  it.each([
    ['a key file', 'id_rsa', '-abc'],
    ['a key under an innocent name', 'app/data.txt', '-  -----BEGIN RSA PRIVATE KEY-----'],
    ['a service account', 'booking-api-123.json', '-  "private_key": "x",'],
  ])('risk 3: %s, also when it is removed', (_name, path, line) => {
    expect(assessPathRisk([file(path, { patch: `@@ -1 +0,0 @@\n${line}` })])).toMatchObject({ level: 3, reasons: [`keys or credentials (\`${path}\`)`] });
  });

  it('leaves test keys and code that only names a key alone', () => {
    const at = (name: string, line: string) => assessPathRisk([file(name, { patch: `@@ -0,0 +1 @@\n${line}` })]).level;
    expect(at('tests/fixtures/key.pem', '+-----BEGIN PRIVATE KEY-----')).toBe(1);
    expect(at('config/services.php', "+'private_key' => env('SFTP_PRIVATE_KEY'),")).toBe(2);
  });

  it('trusts a title that says it is a security change, but only to raise the level', () => {
    const at = (title: string, name = 'app/a.php') => assessPathRisk([file(name)], { title });
    expect(at('fix: [TAB-1] [Security] A key can change any booking')).toMatchObject({ level: 3, reasons: ['the title says it is a security change'] });
    expect(at('fix(security): Stop guest pages opening by booking number').level).toBe(3);
    expect(at('fix: rename securityReview flag').level).toBe(2);
    expect(at('docs(security): explain tokens', 'docs/a.md').level).toBe(1);
  });

  it('counts only lines of code towards the size limit', () => {
    const sized = (name: string, changes: number, config = {}) => assessPathRisk([file(name, { changes })], { config });
    expect(sized('app/a.php', 400).level).toBe(2);
    expect(sized('app/a.php', 401)).toMatchObject({ level: 3, reasons: ['large change: 401 lines of code (limit 400)'] });
    expect(sized('tests/a.php', 5000).level).toBe(1);
    expect(sized('app/a.php', 401, { max_lines: 500 }).level).toBe(2);
  });

  it('judges a rename by its old name too', () => {
    expect(assessPathRisk([file('docs/a.md', { previous_filename: 'app/a.php' })]).level).toBe(2);
    expect(assessPathRisk([file('docs/a.md', { previous_filename: 'app/Payments/a.php' })]).level).toBe(3);
  });

  it('applies .donmerge, but never past the guards on dependencies, deployment and policy', () => {
    const at = (name: string) => assessPathRisk([file(name)], {
      config: { low: ['app/Views/**', '**/*.json', '.github/**'], human: ['app/Booking/**', 'docs/legal/**'] },
      policyPaths: ['docs/TESTING.md'],
      isExcluded: (path) => path.startsWith('generated/') || path === 'yarn.lock',
    }).level;
    expect(at('app/Views/Card.php')).toBe(1);
    expect(at('generated/api.ts')).toBe(2); // excluded means unreviewed, not harmless
    expect(at('generated/server.key')).toBe(3);
    expect(at('docs/a.md')).toBe(1); // `low` adds to the built-in list
    for (const name of ['app/Booking/X.php', 'docs/legal/terms.md', 'docs/TESTING.md', 'package.json', 'yarn.lock', '.github/a.yml']) {
      expect(at(name)).toBe(3);
    }
  });

  it('no files is risk 3', () => expect(assessPathRisk([]).level).toBe(3));

  it('groups reasons and keeps hostile filenames inside their code span', () => {
    expect(assessPathRisk([file('payments/a`\n# x.ts'), file('payments/b.ts')]).reasons).toEqual(['payments (`payments/a# x.ts` and 1 more)']);
  });
});

describe('decideMergeRisk', () => {
  const coverage = { discoveredCount: 2, changedFilesCount: 2, pendingCount: 0 } as CoverageManifest;
  const paths: PathRisk = { level: 2, reasons: ['r'], unreviewedCode: 0, listingIncomplete: false, plannedPending: 0 };
  const decide = (over: { paths?: Partial<PathRisk>; review?: Partial<ReviewResult>; coverage?: Partial<CoverageManifest> } = {}) =>
    decideMergeRisk({
      paths: { ...paths, ...over.paths },
      review: { approved: true, ...over.review } as ReviewResult,
      coverage: { ...coverage, ...over.coverage },
    }).level;

  it('keeps the path level when the review is clean', () => {
    for (const l of [1, 2, 3] as const) expect(decide({ paths: { level: l } })).toBe(l);
  });

  it('is raised to 3 by the review', () => {
    for (const review of [{ approved: false }, { approved: false, unresolvedReviewThreads: 1 }, { verificationPending: true }, { qualityFilterPending: true }]) {
      expect(decide({ paths: { level: 1 }, review })).toBe(3);
    }
    expect(decide({ paths: { level: 1, listingIncomplete: true } })).toBe(3);
  });

  it('needs every code file reviewed, but not every translation or image', () => {
    expect(decide({ paths: { unreviewedCode: 1, plannedPending: 1 }, coverage: { pendingCount: 1 } })).toBe(3);
    expect(decide({ paths: { plannedPending: 1 }, coverage: { pendingCount: 1 } })).toBe(2);
    expect(decide({ paths: { plannedPending: 1 }, coverage: { pendingCount: 2 } })).toBe(3); // a review part failed later
    expect(decide({ paths: { level: 1, plannedPending: 1 }, coverage: { pendingCount: 2 } })).toBe(1);
  });

  it('shows at most three reasons', () => {
    expect(formatMergeRisk({ level: 3, reasons: ['a', 'b', 'c', 'd', 'e'] })).toBe('🔴 **Risk 3**: needs human approval. a; b; c; and 2 more.');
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
    const risk = { low: ['docs/**'], human: ['x'], max_lines: 200 };
    expect(validateDonmergeConfig({ risk }).risk).toEqual(risk);
    const load = (yaml: string) => fetchDonmergeConfig('o', 'r', 't', async () => yaml, 'sha', true);
    for (const yaml of ['risk: []', 'risk:\n  humans: [a]', 'risk:\n  human: docs', 'risk:\n  max_lines: many', 'risk:\n  max_lines: 0']) {
      await expect(load(yaml)).rejects.toThrow('Invalid .donmerge field: risk');
    }
  });
});
