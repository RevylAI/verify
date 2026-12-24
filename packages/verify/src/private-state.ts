import { randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, open, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { VerifyError } from './errors.js';

export function privateStateDirectory(home: string = homedir()): string {
  return join(home, '.revyl');
}

/** Atomically writes ~/.revyl/<name> as an owner-only (0600) file in an owner-only (0700) directory, refusing symlinks and non-files. */
export async function writePrivateState(
  name: string,
  value: object,
  options: { home?: string; failure?: () => VerifyError } = {},
): Promise<void> {
  const directory = privateStateDirectory(options.home);
  const destination = join(directory, name);
  const temporary = join(directory, `.${name}.${randomBytes(16).toString('hex')}`);
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (!(await lstat(directory)).isDirectory() || (await lstat(directory)).isSymbolicLink()) throw new Error();
    if (process.platform !== 'win32') await chmod(directory, 0o700);
    try {
      if (!(await lstat(destination)).isFile()) throw new Error();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const file = await open(temporary, 'wx', 0o600);
    try {
      await file.writeFile(`${JSON.stringify(value, null, 2)}\n`);
      await file.sync();
    } finally { await file.close(); }
    await rename(temporary, destination);
  } catch {
    throw options.failure?.() ?? new VerifyError('AUTH_MISSING', 'Could not save Revyl sign-in state. Use a writable, owner-only ~/.revyl directory.');
  } finally { await rm(temporary, { force: true }); }
}
