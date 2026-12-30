import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OPENCODE_PORT, type OpenCodeSandbox } from '../src/lib/opencode-runtime';
import type { CheckoutSandbox, FileSandbox } from '../src/lib/repository-checkout';

const CONTAINER = `donmerge-smoke-${process.pid}`;

/**
 * Stand-in for the Cloudflare Sandbox: runs commands in the sandbox image when
 * SMOKE_IMAGE is set (what CI does), or directly on this machine otherwise.
 */
export class LocalSandbox implements OpenCodeSandbox, CheckoutSandbox, FileSandbox {
  private readonly image = process.env.SMOKE_IMAGE;
  private readonly home = mkdtempSync(join(tmpdir(), 'donmerge-smoke-'));
  private child?: ChildProcess;
  private containerStarted = false;

  /** How the server reaches this machine. */
  readonly host = this.image ? 'host.docker.internal' : '127.0.0.1';
  readonly workdir = this.image ? '/home/user' : this.home;

  /** Spawn a command in the sandbox image, or on this machine. */
  private run(command: string, env: Record<string, string>, cwd: string): ChildProcess {
    if (!this.image) {
      return spawn('bash', ['-c', command], { cwd, env: { PATH: process.env.PATH, HOME: this.home, ...env } });
    }
    if (!this.containerStarted) {
      execFileSync('docker', [
        'run', '-d', '--rm', '--name', CONTAINER, '--entrypoint', 'sleep',
        '-p', `${OPENCODE_PORT}:${OPENCODE_PORT}`,
        '--add-host', 'host.docker.internal:host-gateway',
        this.image, 'infinity',
      ], { stdio: 'ignore' });
      this.containerStarted = true;
    }
    return spawn('docker', [
      'exec', '-w', cwd, ...Object.keys(env).flatMap((name) => ['-e', name]), CONTAINER, 'bash', '-c', command,
    ], { env: { ...process.env, ...env } });
  }

  async exec(command: string, options: { cwd: string; env: Record<string, string>; timeout: number }) {
    const child = this.run(command, options.env, options.cwd);
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (data) => (stdout += data));
    child.stderr?.on('data', (data) => (stderr += data));
    const exitCode = await new Promise<number>((resolve) => child.on('close', (code) => resolve(code ?? 1)));
    return { success: exitCode === 0, exitCode, stdout, stderr };
  }

  /** Like the Cloudflare Sandbox, returns .php files in base64 unless the caller asks for text. */
  async readFile(path: string, options?: { encoding?: string }) {
    const result = await this.exec('cat -- "$FILE"', { cwd: this.workdir, env: { FILE: path }, timeout: 10_000 });
    if (!result.success) throw new Error(result.stderr);
    const binary = path.endsWith('.php') && options?.encoding !== 'utf-8';
    return { content: binary ? Buffer.from(result.stdout).toString('base64') : result.stdout };
  }

  async startProcess(command: string, options?: { env?: Record<string, string> }) {
    // `exec` makes the child the server itself, so destroy() stops it.
    this.child = this.run(command.replace('&& ', '&& exec '), options?.env ?? {}, this.workdir);
    let stdout = '';
    let stderr = '';
    this.child.stdout?.on('data', (data) => (stdout += data));
    this.child.stderr?.on('data', (data) => (stderr += data));

    return {
      getLogs: async () => ({ stdout, stderr }),
      waitForPort: async (
        port: number,
        wait: { path: string; status: { min: number; max: number }; timeout: number },
      ) => {
        const deadline = Date.now() + wait.timeout;
        while (Date.now() < deadline) {
          if (this.child?.exitCode != null) throw new Error(`process exited with code ${this.child.exitCode}`);
          const status = await fetch(`http://127.0.0.1:${port}${wait.path}`).then((r) => r.status, () => 0);
          if (status >= wait.status.min && status <= wait.status.max) return;
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
        throw new Error(`port ${port} not ready`);
      },
    };
  }

  containerFetch(request: Request): Promise<Response> {
    return fetch(request);
  }

  async destroy(): Promise<void> {
    if (this.image) {
      if (this.containerStarted) execFileSync('docker', ['rm', '-f', CONTAINER], { stdio: 'ignore' });
      return;
    }
    this.child?.kill('SIGTERM');
  }
}
