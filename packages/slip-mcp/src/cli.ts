import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface SlipCliOptions {
  binPath?: string;
  dataDir?: string;
}

export class SlipCliError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'SlipCliError';
  }
}

export function resolveSlipBin(override?: string): string {
  if (override && fs.existsSync(override)) return override;
  if (process.env.SLIP_BIN && fs.existsSync(process.env.SLIP_BIN)) {
    return process.env.SLIP_BIN;
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../../../target/release/slip.exe'),
    path.resolve(here, '../../../target/debug/slip.exe'),
    path.resolve(here, '../../../target/release/slip'),
    path.resolve(here, '../../../target/debug/slip'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return process.platform === 'win32' ? 'slip.exe' : 'slip';
}

export async function runSlipCli<T = unknown>(
  args: string[],
  stdinPayload?: unknown,
  opts?: SlipCliOptions,
): Promise<T> {
  const bin = resolveSlipBin(opts?.binPath);
  const fullArgs = [...args];
  const dataDir = opts?.dataDir ?? process.env.SLIP_DATA_DIR;
  if (dataDir) {
    fullArgs.unshift('--data-dir', dataDir);
  }

  return new Promise<T>((resolve, reject) => {
    const child = spawn(bin, fullArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    child.on('error', (err) => {
      reject(new SlipCliError('SPAWN_ERROR', `Failed to launch slip CLI (${bin}): ${err.message}`));
    });

    child.on('close', (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8').trim();
      const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
      if (code !== 0) {
        try {
          const parsed = JSON.parse(stderr) as { error?: { code?: string; message?: string } };
          if (parsed.error) {
            reject(
              new SlipCliError(
                parsed.error.code ?? 'CLI_ERROR',
                parsed.error.message ?? stderr,
              ),
            );
            return;
          }
        } catch {
          // fall through to raw stderr
        }
        reject(new SlipCliError('CLI_ERROR', stderr || `slip exited with code ${code}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout) as T);
      } catch (err) {
        reject(
          new SlipCliError(
            'INVALID_JSON',
            `Invalid JSON from slip CLI: ${(err as Error).message}`,
          ),
        );
      }
    });

    if (stdinPayload !== undefined) {
      child.stdin.write(JSON.stringify(stdinPayload), 'utf8');
    }
    child.stdin.end();
  });
}
