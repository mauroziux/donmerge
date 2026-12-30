import { afterEach, describe, expect, it, vi } from 'vitest';
import { readCheckedOutFile, resolveArchiveUrl, stripCheckoutPrefix, unpackArchive } from '../repository-checkout';

const target = { owner: 'org', repo: 'app', sha: 'abc123', token: 'ghs_secret' };
const link = 'https://codeload.github.com/org/app/legacy.tar.gz/abc123?token=TEMP';

function stubGitHub(status: number, location?: string) {
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) =>
    ({ status, headers: new Headers(location ? { location } : {}) }) as Response);
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => vi.unstubAllGlobals());

describe('resolveArchiveUrl', () => {
  it('returns the temporary link for the exact commit instead of following it', async () => {
    const fetchMock = stubGitHub(302, link);
    expect(await resolveArchiveUrl(target)).toBe(link);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.github.com/repos/org/app/tarball/abc123',
      expect.objectContaining({ redirect: 'manual' }),
    );
  });

  it.each([
    ['GitHub refuses', 404, undefined, 'HTTP 404'],
    ['the link points elsewhere', 302, 'https://codeload.github.com.evil.test/x', 'unexpected host'],
  ])('fails when %s', async (_name, status, location, message) => {
    stubGitHub(status, location);
    await expect(resolveArchiveUrl(target)).rejects.toThrow(message);
  });
});

describe('unpackArchive', () => {
  it('passes the link to one command only and keeps it out of the error', async () => {
    const exec = vi.fn(async () => ({ success: false, exitCode: 22, stdout: '', stderr: `curl: 404 ${link}` }));
    const error: Error = await unpackArchive({ exec }, '/home/user', link).catch((e) => e);
    expect(exec).toHaveBeenCalledWith(
      expect.not.stringContaining('TEMP'),
      expect.objectContaining({ cwd: '/home/user', env: { ARCHIVE_URL: link } }),
    );
    expect(error.message).toContain('exit 22');
    expect(error.message).not.toContain('TEMP');
  });
});

describe('readCheckedOutFile', () => {
  const files: Record<string, string> = {
    '/home/user/pr-checkout/src/a.ts': 'app',
    '/home/user/pr-dependencies/laravel/framework/src/Lock.php': 'package',
    '/etc/passwd': 'secret',
    '/home/user/.env': 'secret',
  };
  // Like the Cloudflare Sandbox: .php counts as binary unless the caller asks for text.
  const readFile = vi.fn(async (path: string, options?: { encoding?: string }) => {
    if (!(path in files)) throw new Error('not found');
    const binary = path.endsWith('.php') && options?.encoding !== 'utf-8';
    return { content: binary ? Buffer.from(files[path]).toString('base64') : files[path] };
  });
  const read = (path: string) =>
    readCheckedOutFile({ readFile }, '/home/user', ['pr-checkout', 'pr-dependencies'], path);

  it.each([
    ['src/a.ts', 'app'],
    ['pr-checkout/src/a.ts', 'app'],
    ['/home/user/pr-checkout/src/a.ts', 'app'],
    ['pr-dependencies/laravel/framework/src/Lock.php', 'package'],
    ['laravel/framework/src/Lock.php', 'package'],
    ['src/missing.ts', null],
    ['/etc/passwd', null],
    ['../.env', null],
    ['pr-checkout/../../../etc/passwd', null],
  ])('%s → %s', async (path, expected) => expect(await read(path)).toBe(expected));
});

describe('stripCheckoutPrefix', () => {
  it.each([
    ['pr-checkout/src/a.ts', 'src/a.ts'],
    ['/home/user/pr-checkout/src/a.ts', 'src/a.ts'],
    ['./pr-checkout/src/a.ts', 'src/a.ts'],
    ['src/a.ts', 'src/a.ts'],
  ])('%s → %s', (path, expected) => expect(stripCheckoutPrefix(path)).toBe(expected));
});
