import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_APP_URL, RevylClient, appUrl, organizationNotApproved } from './api/client.js';
import { VerifyError } from './errors.js';

export type CredentialSource = 'REVYL_API_KEY' | 'revyl-cli-login';

export interface Credentials {
  token: string;
  source: CredentialSource;
  /** The organization `revyl org switch` saved, which only a saved login follows. */
  organizationId?: string;
}

export interface StoredRevylLogin {
  api_key?: string;
  /** The id of the API key a browser sign-in created, which logout revokes. */
  api_key_id?: string;
  access_token?: string;
  expires_at?: string;
  user_id?: string;
  org_id?: string;
  org_name?: string;
  /** Whether the login works only in org_id. */
  organization_pinned?: boolean;
  /** The origin of the backend that issued the login. */
  origin?: string;
  local_auth_override?: boolean;
}

/** credentials.json: the login in use, and beside it the Revyl CLI's logins for other organizations. */
export interface StoredRevylCredentials extends StoredRevylLogin {
  other_logins?: StoredRevylLogin[];
  switched_organization?: { id?: string };
  /** The organization a sign-in asked for when another was approved and none has been chosen since. */
  requested_organization?: string;
}

const ACCESS_TOKEN_EXPIRY_MARGIN_MS = 60_000;

export function revylCredentialsPath(home: string = homedir()): string {
  return join(home, '.revyl', 'credentials.json');
}

/**
 * Resolves the token Verify sends to Revyl, in the same order as the Revyl CLI:
 * REVYL_API_KEY first, unless a browser login in ~/.revyl/credentials.json was
 * marked to take precedence, then that login's access token or API key.
 */
export async function resolveCredentials(
  options: { env?: NodeJS.ProcessEnv; home?: string; nowMs?: number } = {},
): Promise<Credentials | undefined> {
  const env = options.env ?? process.env;
  const stored = await readStoredCredentials(revylCredentialsPath(options.home));
  const storedToken = stored ? usableStoredToken(stored, options.nowMs ?? Date.now()) : undefined;
  const envKey = env.REVYL_API_KEY?.trim();
  const envKeyUsable = envKey !== undefined && envKey !== '' && !envKey.startsWith('${');

  if (envKeyUsable && !(stored?.local_auth_override && storedToken)) {
    return { token: envKey, source: 'REVYL_API_KEY' };
  }
  if (storedToken) {
    const organizationId = stored?.switched_organization?.id;
    if (stored?.requested_organization && !organizationId && !env.REVYL_ORG_ID?.trim()) {
      throw organizationNotApproved(stored.requested_organization, stored.org_name ?? stored.org_id);
    }
    return { token: storedToken, source: 'revyl-cli-login', organizationId };
  }
  return undefined;
}

/** Every saved login, the one in use first. */
export function storedLogins(stored: StoredRevylCredentials): StoredRevylLogin[] {
  const { other_logins: others, switched_organization: _switched, requested_organization: _requested, ...active } = stored;
  return [active, ...(others ?? [])];
}

/**
 * The saved logins that signing in as login leaves in use, as the Revyl CLI keeps them: not another person's active login,
 * nor one login replaces, whose key Revyl revokes.
 */
export function loginsKeptBeside(login: StoredRevylLogin, stored: StoredRevylCredentials | undefined): StoredRevylLogin[] {
  if (!stored) return [];
  const pin = (of: StoredRevylLogin) => (of.organization_pinned ? (of.org_id ?? '') : '');
  return storedLogins(stored)
    .filter((old, index) => {
      const samePerson = old.user_id === login.user_id;
      const replaced = samePerson && (pin(old) === pin(login) || pin(old) === login.org_id);
      return usableStoredToken(old, Date.now()) !== undefined && (index > 0 || samePerson) && !replaced;
    })
    .map(({ local_auth_override: _override, ...old }) => old);
}

export function missingCredentialsMessage(options: { backendUrl?: string; appUrl?: string } = {}): string {
  return [
    'No Revyl credentials found.',
    "Sign in through your browser with 'npx @revyl/verify login' in a terminal,",
    `or set REVYL_API_KEY to an API key from ${apiKeysOrigin(options)} (Settings → API keys).`,
  ].join(' ');
}

function apiKeysOrigin(options: { backendUrl?: string; appUrl?: string }): string {
  try {
    return appUrl(options.appUrl, new RevylClient({ token: '', backendUrl: options.backendUrl, organizationId: null }).backendUrl);
  } catch {
    return DEFAULT_APP_URL;
  }
}

export async function readStoredCredentials(path: string): Promise<StoredRevylCredentials | undefined> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new VerifyError('AUTH_MISSING', `Could not read ${path}: ${(error as Error).message}`, { cause: error });
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object');
    const others = (parsed as { other_logins?: unknown }).other_logins;
    if (others != null && !(Array.isArray(others) && others.every((login) => typeof login === 'object' && login !== null))) throw new Error('other_logins is not a list of logins');
    return parsed as StoredRevylCredentials;
  } catch (error) {
    throw new VerifyError(
      'AUTH_MISSING',
      `${path} is not valid JSON. Run 'revyl auth login' again or set REVYL_API_KEY.`,
      { cause: error },
    );
  }
}

function usableStoredToken(stored: StoredRevylLogin, nowMs: number): string | undefined {
  if (stored.access_token && !isExpired(stored.expires_at, nowMs)) return stored.access_token;
  return stored.api_key || undefined;
}

function isExpired(expiresAt: string | undefined, nowMs: number): boolean {
  if (!expiresAt) return false;
  const expiresAtMs = Date.parse(expiresAt);
  return Number.isNaN(expiresAtMs) || nowMs + ACCESS_TOKEN_EXPIRY_MARGIN_MS > expiresAtMs;
}
