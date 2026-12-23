import { describe, expect, it, vi } from 'vitest';
import { composerArchives, downloadDependencies } from '../dependency-checkout';

const sha = '8a8c4a84852869e13190d89f9da873cd9a70f14c';
const lock = (...packages: unknown[]) => JSON.stringify({ packages, 'packages-dev': [] });
const pkg = (name: unknown, url: unknown) => ({ name, dist: { url } });
const github = (repo: string) => `https://api.github.com/repos/${repo}/zipball/${sha}`;

describe('composerArchives', () => {
  it('points at the exact commit composer.lock pins', () => {
    expect(composerArchives(lock(pkg('laravel/cashier', github('laravel/cashier-stripe'))))).toEqual([
      { name: 'laravel/cashier', url: `https://codeload.github.com/laravel/cashier-stripe/tar.gz/${sha}` },
    ]);
  });

  it.each([
    ['another host', pkg('a/b', `https://evil.test/repos/a/b/zipball/${sha}`)],
    ['a branch instead of a commit', pkg('a/b', 'https://api.github.com/repos/a/b/zipball/main')],
    ['a path traversal in the name', pkg('../../etc', github('a/b'))],
    ['a path traversal in the repository', pkg('a/b', github('../b'))],
    ['shell characters in the name', pkg('a/b;id', github('a/b'))],
    ['no dist', { name: 'a/b', dist: null }],
    ['a name that is not text', pkg(7, github('a/b'))],
  ])('leaves out a package with %s', (_name, entry) => {
    expect(composerArchives(lock(entry))).toEqual([]);
  });

  it('handles a lock file without packages', () => expect(composerArchives('{}')).toEqual([]));
});

describe('downloadDependencies', () => {
  it('runs nothing when there is nothing to download', async () => {
    const exec = vi.fn();
    expect(await downloadDependencies({ exec }, '/home/user', [])).toBe(0);
    expect(exec).not.toHaveBeenCalled();
  });
});
