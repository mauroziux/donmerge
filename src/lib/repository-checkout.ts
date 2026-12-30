/**
 * Puts the repository at the reviewed commit next to the agent, so it can read
 * callers, guards and contracts that the diff does not show.
 *
 * Everything in the checkout comes from the PR author, so:
 *   - No GitHub token enters the sandbox. The Worker trades it for GitHub's
 *     short-lived archive link and only that link is passed, to one command.
 *   - The code sits in a subdirectory of the agent's working directory. OpenCode
 *     looks for config and plugins in the working directory and above, never
 *     below, so the ones a PR adds are not loaded.
 *   - Symlinks are deleted: OpenCode follows them, even out of the directory it
 *     is confined to.
 *   - Agent instruction files get a .txt suffix. OpenCode obeys the nearest
 *     AGENTS.md when it reads a file; review policy comes from the base branch.
 */

/** Checkout directory, relative to the agent's working directory. */
export const CHECKOUT_DIR = 'pr-checkout';

const CHECKOUT_TIMEOUT_MS = 180_000;
const ARCHIVE_ORIGIN = 'https://codeload.github.com/';

/** Drop symlinks and disarm agent instruction files in an unpacked directory. */
export function sanitizeCommand(dir: string): string {
  return [
    `find ${dir} -type l -delete`,
    `find ${dir} -type f \\( -iname AGENTS.md -o -iname CLAUDE.md -o -iname CONTEXT.md \\) -exec mv {} {}.txt \\;`,
  ].join(' && ');
}

const CHECKOUT_COMMAND = [
  `rm -rf ${CHECKOUT_DIR}`,
  `mkdir ${CHECKOUT_DIR}`,
  'curl -fsSL --retry 2 --max-time 120 -o /tmp/pr-checkout.tgz "$ARCHIVE_URL"',
  `tar -xzf /tmp/pr-checkout.tgz --strip-components=1 --no-same-owner -C ${CHECKOUT_DIR}`,
  'rm -f /tmp/pr-checkout.tgz',
  sanitizeCommand(CHECKOUT_DIR),
].join(' && ');

/** The part of a Cloudflare Sandbox a checkout needs. */
export interface CheckoutSandbox {
  exec(
    command: string,
    options: { cwd: string; env: Record<string, string>; timeout: number },
  ): Promise<{ success: boolean; exitCode: number; stdout: string; stderr: string }>;
}

/** The part of a Cloudflare Sandbox needed to read a file back. */
export interface FileSandbox {
  readFile(path: string, options: { encoding: 'utf-8' }): Promise<{ content: string }>;
}

/** Exchange the GitHub token for a link that can only download this archive. */
export async function resolveArchiveUrl(args: {
  owner: string;
  repo: string;
  sha: string;
  token: string;
}): Promise<string> {
  const response = await fetch(`https://api.github.com/repos/${args.owner}/${args.repo}/tarball/${args.sha}`, {
    headers: {
      Authorization: `Bearer ${args.token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'codex-review-worker',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  });
  const location = response.headers.get('location');
  if (response.status !== 302 || !location) {
    throw new Error(`GitHub did not return an archive link (HTTP ${response.status})`);
  }
  if (!location.startsWith(ARCHIVE_ORIGIN)) {
    throw new Error('GitHub returned an archive link on an unexpected host');
  }
  return location;
}

/** Download and unpack the archive into `${workdir}/${CHECKOUT_DIR}`. */
export async function unpackArchive(sandbox: CheckoutSandbox, workdir: string, archiveUrl: string): Promise<void> {
  const result = await sandbox.exec(CHECKOUT_COMMAND, {
    cwd: workdir,
    env: { ARCHIVE_URL: archiveUrl },
    timeout: CHECKOUT_TIMEOUT_MS,
  });
  if (!result.success) {
    // The link carries a temporary credential: keep it out of logs.
    const detail = result.stderr.split(archiveUrl).join('<archive>').slice(-500);
    throw new Error(`Repository checkout failed (exit ${result.exitCode}): ${detail}`);
  }
}

/** Findings must use repository paths, even if the model copied one from a tool result. */
export function stripCheckoutPrefix(path: string): string {
  return path.replace(new RegExp(`^(?:.*/)?${CHECKOUT_DIR}/`), '');
}

/**
 * Read a file the model named, from the first of `dirs` that has it. The path
 * is model output: it never leaves those directories.
 */
export async function readCheckedOutFile(
  sandbox: FileSandbox,
  workdir: string,
  dirs: string[],
  path: string,
): Promise<string | null> {
  const named = dirs.find((dir) => new RegExp(`(?:^|/)${dir}/`).test(path));
  const relative = named ? path.slice(path.lastIndexOf(`${named}/`) + named.length + 1) : path.replace(/^\.\//, '');
  if (!relative || relative.startsWith('/') || relative.split('/').includes('..')) return null;
  for (const dir of named ? [named] : dirs) {
    try {
      // Without an encoding, the Sandbox takes .php files for binary and returns them in base64.
      return (await sandbox.readFile(`${workdir}/${dir}/${relative}`, { encoding: 'utf-8' })).content;
    } catch {
      // Not in this directory.
    }
  }
  return null;
}
