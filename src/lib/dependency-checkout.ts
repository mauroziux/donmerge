/**
 * Puts the source of the project's Composer packages next to the checkout, at
 * the versions its composer.lock pins, so a claim about what a framework or
 * library does can be checked instead of remembered.
 *
 * composer.lock comes from the PR author, so it only chooses which public
 * GitHub commits are downloaded: the URL is rebuilt here, no credential is
 * sent, and nothing is installed or run. Private packages are left out.
 */

import { sanitizeCommand, type CheckoutSandbox } from './repository-checkout';

/** Dependencies directory, relative to the agent's working directory. */
export const DEPENDENCIES_DIR = 'pr-dependencies';

export interface DependencyArchive {
  name: string;
  url: string;
}

const MAX_PACKAGES = 400;
const DOWNLOAD_SECONDS = 60;
const PACKAGE_NAME = /^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/;
const GITHUB_DIST = /^https:\/\/api\.github\.com\/repos\/([\w-][\w.-]*)\/([\w-][\w.-]*)\/zipball\/([0-9a-f]{40})$/;

// Each package appears under its name only once it is complete: a half
// unpacked one would make existing code look missing.
const FETCH_ONE = [
  `dir="${DEPENDENCIES_DIR}/$1"`,
  `tmp="${DEPENDENCIES_DIR}/.partial/$1"`,
  'mkdir -p "$tmp" "${dir%/*}"',
  'curl -fsSL --max-time 30 --max-filesize 20000000 -o "$tmp.tgz" "$2"',
  'tar -xzf "$tmp.tgz" --strip-components=1 --no-same-owner -C "$tmp"',
  'mv "$tmp" "$dir"',
].join(' && ');

const DOWNLOAD_COMMAND = [
  `rm -rf ${DEPENDENCIES_DIR}`,
  `mkdir ${DEPENDENCIES_DIR}`,
  // A package that cannot be downloaded is left out, not an error.
  `(printf '%s' "$DEPENDENCY_ARCHIVES" | timeout ${DOWNLOAD_SECONDS} xargs -n 2 -P 12 sh -c '${FETCH_ONE}' _ || true)`,
  `rm -rf ${DEPENDENCIES_DIR}/.partial`,
  sanitizeCommand(DEPENDENCIES_DIR),
  `find ${DEPENDENCIES_DIR} -mindepth 2 -maxdepth 2 -type d | wc -l`,
].join(' && ');

/** The packages in a composer.lock that can be downloaded without credentials. */
export function composerArchives(lockFile: string): DependencyArchive[] {
  const { packages } = JSON.parse(lockFile) as { packages?: Array<{ name?: unknown; dist?: { url?: unknown } | null }> };
  if (!Array.isArray(packages)) return [];
  return packages.flatMap(({ name, dist }) => {
    const source = typeof dist?.url === 'string' ? dist.url.match(GITHUB_DIST) : null;
    if (!source || typeof name !== 'string' || !PACKAGE_NAME.test(name)) return [];
    const [, owner, repo, sha] = source;
    return [{ name, url: `https://codeload.github.com/${owner}/${repo}/tar.gz/${sha}` }];
  }).slice(0, MAX_PACKAGES);
}

/** Download the packages into `${workdir}/${DEPENDENCIES_DIR}`; returns how many are ready. */
export async function downloadDependencies(
  sandbox: CheckoutSandbox,
  workdir: string,
  archives: DependencyArchive[],
): Promise<number> {
  if (archives.length === 0) return 0;
  const result = await sandbox.exec(DOWNLOAD_COMMAND, {
    cwd: workdir,
    env: { DEPENDENCY_ARCHIVES: archives.map(({ name, url }) => `${name} ${url}`).join(' ') },
    timeout: (DOWNLOAD_SECONDS + 30) * 1000,
  });
  if (!result.success) {
    throw new Error(`Dependency download failed (exit ${result.exitCode}): ${result.stderr.slice(-500)}`);
  }
  return Number.parseInt(result.stdout.trim(), 10) || 0;
}
