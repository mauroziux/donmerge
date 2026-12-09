import { describe, expect, it } from 'vitest';
import { anchorChanged, incrementalDiffTouchesAnchor, isReraised, isVerifiedResolution, selectClaimedResolutions } from '../thread-resolution';
import type { PreviousComment } from '../types';

function previous(overrides: Partial<PreviousComment> = {}): PreviousComment {
  return {
    id: 1,
    path: 'app/Foo.php',
    line: 50,
    body: 'issue',
    fingerprint: 'fp-1',
    issueKey: 'race-condition',
    ruleId: 'check-then-insert',
    symbolName: 'Foo.create',
    resolved: false,
    threadId: 'PRRT_1',
    originalCommitId: 'old',
    originalLine: 50,
    side: 'RIGHT',
    ...overrides,
  };
}

const noFindings = { fingerprints: new Set<string>(), lineComments: [] };

describe('selectClaimedResolutions', () => {
  it('keeps a claimed, resolvable, not re-raised comment', () => {
    expect(selectClaimedResolutions([previous()], [1], noFindings).map((c) => c.id)).toEqual([1]);
  });

  it('ignores comments the model did not claim (absence is not a fix)', () => {
    expect(selectClaimedResolutions([previous()], [], noFindings)).toEqual([]);
    expect(selectClaimedResolutions([previous()], undefined, noFindings)).toEqual([]);
  });

  it.each([
    ['already resolved', { resolved: true }],
    ['no thread id', { threadId: undefined }],
    ['no original commit', { originalCommitId: undefined }],
    ['left-side anchor', { side: 'LEFT' as const }],
  ])('skips %s', (_name, overrides) => {
    expect(selectClaimedResolutions([previous(overrides)], [1], noFindings)).toEqual([]);
  });

  it('skips a claim when the same finding is raised again', () => {
    const current = { fingerprints: new Set(['fp-1']), lineComments: [] };
    expect(selectClaimedResolutions([previous()], [1], current)).toEqual([]);
  });
});

describe('isReraised', () => {
  it('matches by issue key on the same path', () => {
    expect(isReraised(previous(), {
      fingerprints: new Set(),
      lineComments: [{ path: 'app/Foo.php', issueKey: 'race-condition' }],
    })).toBe(true);
  });

  it('matches by rule and symbol on the same path', () => {
    expect(isReraised(previous({ issueKey: undefined }), {
      fingerprints: new Set(),
      lineComments: [{ path: 'app/Foo.php', ruleId: 'check-then-insert', symbolName: 'Foo.create' }],
    })).toBe(true);
  });

  it('does not match a different file', () => {
    expect(isReraised(previous(), {
      fingerprints: new Set(),
      lineComments: [{ path: 'app/Bar.php', issueKey: 'race-condition' }],
    })).toBe(false);
  });
});

describe('anchorChanged', () => {
  it('is true when a hunk touches lines near the anchor', () => {
    const changed = new Map([['app/Foo.php', { status: 'modified', filename: 'app/Foo.php', oldRanges: [[55, 58]] as Array<[number, number]> }]]);
    expect(anchorChanged(previous(), changed)).toBe(true);
  });

  it('is false when the file changed far from the anchor', () => {
    const changed = new Map([['app/Foo.php', { status: 'modified', filename: 'app/Foo.php', oldRanges: [[200, 210]] as Array<[number, number]> }]]);
    expect(anchorChanged(previous(), changed)).toBe(false);
  });

  it('is false when the file did not change', () => {
    expect(anchorChanged(previous(), new Map())).toBe(false);
  });

  it('is true when the file was removed', () => {
    expect(anchorChanged(previous(), new Map([['app/Foo.php', { status: 'removed', filename: 'app/Foo.php', oldRanges: null }]]))).toBe(true);
  });

  it('is false for a pure rename', () => {
    expect(anchorChanged(previous(), new Map([['app/Foo.php', { status: 'renamed', filename: 'app/Bar.php', oldRanges: [] as Array<[number, number]> }]]))).toBe(false);
  });

  it('ignores the current line when the original line is unknown', () => {
    const changed = new Map([['app/Foo.php', { status: 'modified', filename: 'app/Foo.php', oldRanges: [[50, 50]] as Array<[number, number]> }]]);
    expect(anchorChanged(previous({ originalLine: undefined }), changed)).toBe(false);
  });

  it('is false when GitHub omitted the patch for a modified file', () => {
    expect(anchorChanged(previous(), new Map([['app/Foo.php', { status: 'modified', filename: 'app/Foo.php', oldRanges: null }]]))).toBe(false);
  });
});

describe('isVerifiedResolution', () => {
  const renamedWithEdit = new Map([['app/Foo.php', { status: 'renamed', filename: 'app/Bar.php', oldRanges: [[50, 52]] as Array<[number, number]> }]]);

  it('accepts a renamed file edited at the anchor', () => {
    expect(isVerifiedResolution(previous(), renamedWithEdit, noFindings)).toBe(true);
  });

  it('rejects when the finding is raised again under the new path', () => {
    expect(isVerifiedResolution(previous(), renamedWithEdit, {
      fingerprints: new Set(),
      lineComments: [{ path: 'app/Bar.php', issueKey: 'race-condition' }],
    })).toBe(false);
  });
});

describe('incrementalDiffTouchesAnchor', () => {
  it('needs the incremental diff to change code near the current line', () => {
    expect(incrementalDiffTouchesAnchor(previous({ line: 50 }), [[55, 56]])).toBe(true);
    expect(incrementalDiffTouchesAnchor(previous({ line: 50 }), [[200, 201]])).toBe(false);
  });

  it('rejects outdated comments and missing patches', () => {
    expect(incrementalDiffTouchesAnchor(previous({ line: null as unknown as number }), [[50, 50]])).toBe(false);
    expect(incrementalDiffTouchesAnchor(previous(), undefined)).toBe(false);
  });
});
