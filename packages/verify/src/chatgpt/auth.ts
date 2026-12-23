import { createHash, createPublicKey, randomBytes, randomUUID, timingSafeEqual, verify as verifySignature, type JsonWebKey } from 'node:crypto';
import { existsSync } from 'node:fs';
import { link, mkdir, open, readFile, rename, rm, stat, utimes } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { VerifyError, errorMessage } from '../errors.js';
import { privateStateDirectory, writePrivateState } from '../private-state.js';

export const CHATGPT_ISSUER = 'https://auth.openai.com';
export const CHATGPT_API_ROOT = 'https://api.openai.com/v1';
export const CHATGPT_PLAN_SCOPE = 'chatgpt.tokens.use.direct';
export const MANAGE_USAGE_URL = 'https://chatgpt.com/settings/usage';
export const CHATGPT_ALLOW_CI_VARIABLE = 'REVYL_CHATGPT_ALLOW_CI';

const AUTHORIZE_URL = `${CHATGPT_ISSUER}/api/accounts/authorize`;
const TOKEN_URL = `${CHATGPT_ISSUER}/api/accounts/oauth/token`;
const REVOKE_URL = `${CHATGPT_ISSUER}/api/accounts/oauth/revoke`;
const JWKS_URL = `${CHATGPT_ISSUER}/.well-known/jwks.json`;
const SCOPES = ['openid', 'profile', 'email', 'offline_access', 'resource.invoke', CHATGPT_PLAN_SCOPE];
const AGENT_NAME = 'Revyl Verify';
const AUTH_FILE = 'chatgpt-auth.json';
const HOST_FILE = 'chatgpt-host.json';
const LOCK_FILE = '.chatgpt-auth.lock';
const CALLBACK_PATH = '/auth/callback';
const PREFERRED_PORT = 1455;
const SIGN_IN_TIMEOUT_MS = 600_000;
const REFRESH_MARGIN_MS = 5 * 60_000;
const LOCK_WAIT_MS = 120_000;
const LOCK_HEARTBEAT_MS = 5_000;
const STALE_LOCK_MS = 30_000;
const REQUEST_TIMEOUT_MS = 30_000;
const CLOCK_SKEW_S = 120;
const UNUSABLE_REFRESH_CODES = new Set(['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused']);

/** One ChatGPT registration on this computer: the issued client, the verified account and its tokens. Never sent to Revyl. */
export interface ChatGPTAuthRecord {
  issuer: string;
  client_id: string;
  subject?: string;
  email?: string;
  id_token?: string;
  access_token?: string;
  refresh_token?: string;
  token_type?: string;
  expires_at?: string;
  scopes?: string[];
  saved_at?: string;
  plan_notice_shown?: boolean;
}

/** Overrides for tests: the home directory holding ~/.revyl, the HTTP client, and the clock. */
export interface ChatGPTAuthEnvironment {
  home?: string;
  fetch?: typeof fetch;
  now?: () => number;
}

const signInCommand = 'npx @revyl/verify chatgpt login';

export function chatgptAuthPath(home?: string): string {
  return join(privateStateDirectory(home), AUTH_FILE);
}

/** Terms: one person's ChatGPT plan may only serve that person's own requests, so shared CI runners are refused unless the user opts in. */
export function assertChatGPTAllowedHere(env: NodeJS.ProcessEnv = process.env): void {
  const ci = env.CI?.trim().toLowerCase();
  if (!ci || ci === 'false' || ci === '0') return;
  if (env[CHATGPT_ALLOW_CI_VARIABLE]?.trim() === '1') return;
  throw new VerifyError(
    'MODEL_KEY_MISSING',
    `ChatGPT plan models don't run in CI: OpenAI's terms let your plan serve only your own requests, and a shared runner serves other people's changes. Use a model with an API key here, or leave model out to use Revyl's agent. If this runner is yours alone, set ${CHATGPT_ALLOW_CI_VARIABLE}=1.`,
  );
}

/** True when a ChatGPT sign-in file exists, checked before a session starts so a missing sign-in fails fast. */
export function hasChatGPTSignIn(home?: string): boolean {
  return existsSync(chatgptAuthPath(home));
}

export async function readChatGPTAuth(env: ChatGPTAuthEnvironment = {}): Promise<ChatGPTAuthRecord | undefined> {
  const path = chatgptAuthPath(env.home);
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new VerifyError('MODEL_KEY_MISSING', `Could not read ${path}. Check ~/.revyl permissions, or run ${signInCommand}.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new VerifyError('MODEL_KEY_MISSING', `${path} is not valid JSON. Run npx @revyl/verify chatgpt logout --forget, then ${signInCommand}.`);
  }
  const record = parsed as Partial<ChatGPTAuthRecord> | null;
  const optionalStrings = ['subject', 'email', 'id_token', 'access_token', 'refresh_token', 'token_type', 'expires_at', 'saved_at'] as const;
  if (
    !record || typeof record !== 'object' || Array.isArray(record)
    || record.issuer !== CHATGPT_ISSUER || typeof record.client_id !== 'string' || !record.client_id || record.client_id === 'dynamic_agent_client'
    || optionalStrings.some((key) => record[key] !== undefined && typeof record[key] !== 'string')
    || (record.scopes !== undefined && (!Array.isArray(record.scopes) || !record.scopes.every((scope) => typeof scope === 'string')))
  ) {
    throw new VerifyError('MODEL_KEY_MISSING', `${path} is not a ChatGPT sign-in Verify wrote. Run npx @revyl/verify chatgpt logout --forget, then ${signInCommand}.`);
  }
  return record as ChatGPTAuthRecord;
}

async function saveChatGPTAuth(record: ChatGPTAuthRecord, env: ChatGPTAuthEnvironment): Promise<void> {
  await writePrivateState(AUTH_FILE, record, { home: env.home, failure: () => new VerifyError('MODEL_KEY_MISSING', 'Could not save the ChatGPT sign-in. Use a writable, owner-only ~/.revyl directory.') });
}

export function planUsageEnabled(record: ChatGPTAuthRecord | undefined): boolean {
  return Boolean(record?.access_token && record.scopes?.includes(CHATGPT_PLAN_SCOPE));
}

/** The opaque ext_agent_host_id for this computer, created once as a urn:uuid and reused across sign-ins. */
async function agentHostId(env: ChatGPTAuthEnvironment): Promise<string> {
  const path = join(privateStateDirectory(env.home), HOST_FILE);
  try {
    const stored: unknown = JSON.parse(await readFile(path, 'utf8'));
    const id = stored && typeof stored === 'object' ? (stored as { ext_agent_host_id?: unknown }).ext_agent_host_id : undefined;
    if (typeof id === 'string' && /^urn:uuid:[0-9a-f-]{36}$/.test(id)) return id;
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw new VerifyError('MODEL_KEY_MISSING', 'Could not read the ChatGPT host id. Check ~/.revyl permissions.');
  }
  const id = `urn:uuid:${randomUUID()}`;
  await writePrivateState(HOST_FILE, { ext_agent_host_id: id }, { home: env.home, failure: () => new VerifyError('MODEL_KEY_MISSING', 'Could not save the ChatGPT host id. Use a writable, owner-only ~/.revyl directory.') });
  return id;
}

export interface SignInOptions {
  /** Asks ChatGPT to show the consent screen again, to grant plan usage after declining it. */
  consent?: boolean;
  /** Where the sign-in link and progress go. */
  print: (line: string) => void;
  openBrowser: (url: string) => void;
  env?: ChatGPTAuthEnvironment;
}

/** Runs the loopback OAuth flow with PKCE, registering a client on first use, and saves the verified account and tokens. */
export async function signInWithChatGPT(options: SignInOptions): Promise<ChatGPTAuthRecord> {
  const env = options.env ?? {};
  const existing = await readChatGPTAuth(env);
  const hostId = await agentHostId(env);
  const state = randomBytes(32).toString('base64url');
  const nonce = randomBytes(32).toString('base64url');
  const verifier = randomBytes(64).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(SIGN_IN_TIMEOUT_MS)]);
  const server = createServer();
  try {
    const port = await listenOnLoopback(server);
    const redirectUri = `http://127.0.0.1:${port}${CALLBACK_PATH}`;
    const url = new URL(AUTHORIZE_URL);
    const params: Record<string, string> = {
      response_type: 'code',
      client_id: existing?.client_id ?? 'dynamic_agent_client',
      redirect_uri: redirectUri,
      scope: SCOPES.join(' '),
      resource: CHATGPT_API_ROOT,
      state,
      nonce,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      ext_agent_host_id: hostId,
      ...(existing ? {} : { agent_name_hint: AGENT_NAME }),
      ...(options.consent ? { prompt: 'consent' } : {}),
    };
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    const callback = waitForCallback(server, state, signal);
    options.print(`Continue with ChatGPT in your browser. If it didn't open, open this link:\n${url.href}\nWaiting for you to sign in (Ctrl+C to cancel)...`);
    options.openBrowser(url.href);
    const result = await callback;
    let clientId: string;
    if (existing) {
      if (result.clientId && result.clientId !== existing.client_id) throw new VerifyError('AUTH_REJECTED', 'ChatGPT returned a different client than the one registered on this computer, so Verify kept the existing sign-in. Run the sign-in again.');
      clientId = existing.client_id;
    } else {
      if (!result.clientId || result.clientId === 'dynamic_agent_client') throw new VerifyError('AUTH_REJECTED', 'ChatGPT did not finish registering Verify (no client id came back). Run the sign-in again.');
      clientId = result.clientId;
      await saveChatGPTAuth({ issuer: CHATGPT_ISSUER, client_id: clientId }, env);
    }
    const signingKeys = await fetchSigningKeys(env);
    const tokens = await tokenRequest({ grant_type: 'authorization_code', client_id: clientId, code: result.code, code_verifier: verifier, redirect_uri: redirectUri, resource: CHATGPT_API_ROOT }, env);
    if (!tokens.id_token) throw new VerifyError('AUTH_REJECTED', 'ChatGPT returned no ID token, so Verify could not confirm the account. Run the sign-in again.');
    const claims = verifyIdToken(tokens.id_token, clientId, nonce, signingKeys, env);
    if (existing?.subject && existing.subject !== claims.sub) {
      throw new VerifyError('AUTH_REJECTED', 'You signed in to a different ChatGPT account than the one registered on this computer, so Verify kept the existing sign-in. To switch accounts, run npx @revyl/verify chatgpt logout --forget first.');
    }
    const record: ChatGPTAuthRecord = {
      issuer: CHATGPT_ISSUER,
      client_id: clientId,
      subject: claims.sub,
      ...(typeof claims.email === 'string' ? { email: claims.email } : {}),
      ...tokenFields(tokens, env, result.scope ? result.scope.split(' ').sort() : undefined),
      id_token: tokens.id_token,
      ...(existing?.plan_notice_shown ? { plan_notice_shown: true } : {}),
    };
    await saveChatGPTAuth(record, env);
    return record;
  } catch (error) {
    if (signal.aborted && !(error instanceof VerifyError)) throw new VerifyError('MODEL_KEY_MISSING', `ChatGPT sign-in was cancelled or timed out. Run ${signInCommand} again.`);
    throw error;
  } finally {
    process.removeListener('SIGINT', cancel);
    process.removeListener('SIGTERM', cancel);
    server.closeAllConnections();
    server.close();
  }
}

async function listenOnLoopback(server: Server): Promise<number> {
  const listen = (port: number) => new Promise<number>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once('error', onError);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', onError);
      const address = server.address();
      resolve(typeof address === 'object' && address ? address.port : port);
    });
  });
  try {
    return await listen(PREFERRED_PORT);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    return listen(0);
  }
}

const PAGE = (message: string) => `<!doctype html><meta charset="utf-8"><title>Revyl Verify</title><body style="font-family:system-ui;margin:4rem"><p>${message}</p></body>`;

function waitForCallback(server: Server, state: string, signal: AbortSignal): Promise<{ code: string; clientId?: string; scope?: string }> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new VerifyError('MODEL_KEY_MISSING', `ChatGPT sign-in was cancelled or timed out. Run ${signInCommand} again.`));
    signal.addEventListener('abort', onAbort, { once: true });
    server.on('request', (request, response) => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      if (request.method !== 'GET' || url.pathname !== CALLBACK_PATH) {
        response.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
        return;
      }
      const returnedState = url.searchParams.get('state') ?? '';
      if (!sameText(returnedState, state)) {
        response.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE('This sign-in link is stale. Return to your terminal and run the sign-in again.'));
        return;
      }
      const finish = (status: number, message: string, outcome: () => void) => {
        response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(PAGE(message));
        signal.removeEventListener('abort', onAbort);
        outcome();
      };
      const iss = url.searchParams.get('iss');
      if (iss !== null && iss !== CHATGPT_ISSUER) {
        finish(400, 'Sign-in failed. Return to your terminal.', () => reject(new VerifyError('AUTH_REJECTED', 'The ChatGPT sign-in came back from an unexpected issuer, so Verify ignored it. Run the sign-in again.')));
        return;
      }
      const error = url.searchParams.get('error');
      if (error) {
        const declined = error === 'access_denied';
        finish(200, declined ? 'Sign-in cancelled. You can close this tab.' : 'Sign-in failed. Return to your terminal.', () => reject(new VerifyError(
          declined ? 'MODEL_KEY_MISSING' : 'AUTH_REJECTED',
          declined ? `ChatGPT sign-in was declined. Run ${signInCommand} to try again.` : `ChatGPT sign-in failed (${error.replace(/[^a-z_]/gi, '').slice(0, 60)}). Run ${signInCommand} again.`,
        )));
        return;
      }
      const code = url.searchParams.get('code');
      if (!code) {
        finish(400, 'Sign-in failed. Return to your terminal.', () => reject(new VerifyError('AUTH_REJECTED', `ChatGPT returned no authorization code. Run ${signInCommand} again.`)));
        return;
      }
      const clientId = url.searchParams.get('client_id') ?? undefined;
      const scope = url.searchParams.get('scope') ?? undefined;
      finish(200, 'Signed in to ChatGPT. You can close this tab and return to your terminal.', () => resolve({ code, ...(clientId ? { clientId } : {}), ...(scope ? { scope } : {}) }));
    });
  });
}

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  token_type?: string;
  expires_in?: number;
  scope?: string;
}

class TokenEndpointError extends Error {
  constructor(readonly status: number, readonly code: string | undefined) {
    super(`ChatGPT's token endpoint refused the request (HTTP ${status}${code ? `, ${code}` : ''})`);
  }
}

async function tokenRequest(form: Record<string, string>, env: ChatGPTAuthEnvironment): Promise<TokenResponse> {
  const fetchImpl = env.fetch ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams(form), redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch {
    throw new VerifyError('MODEL_ERROR', 'Could not reach auth.openai.com to sign in to ChatGPT. Check the network and try again.');
  }
  const body = await response.json().catch(() => undefined) as Record<string, unknown> | undefined;
  if (!response.ok) throw new TokenEndpointError(response.status, typeof body?.error === 'string' ? body.error.slice(0, 80) : undefined);
  if (!body || typeof body.access_token !== 'string' || !body.access_token) throw new VerifyError('MODEL_ERROR', 'auth.openai.com returned a token response without an access token.');
  return {
    access_token: body.access_token,
    ...(typeof body.refresh_token === 'string' ? { refresh_token: body.refresh_token } : {}),
    ...(typeof body.id_token === 'string' ? { id_token: body.id_token } : {}),
    ...(typeof body.token_type === 'string' ? { token_type: body.token_type } : {}),
    ...(typeof body.expires_in === 'number' && Number.isFinite(body.expires_in) ? { expires_in: body.expires_in } : {}),
    ...(typeof body.scope === 'string' ? { scope: body.scope } : {}),
  };
}

function tokenFields(tokens: TokenResponse, env: ChatGPTAuthEnvironment, previousScopes: string[] | undefined): Pick<ChatGPTAuthRecord, 'access_token' | 'refresh_token' | 'token_type' | 'expires_at' | 'scopes' | 'saved_at'> {
  const now = env.now?.() ?? Date.now();
  const scopes = tokens.scope ? tokens.scope.split(/\s+/).filter(Boolean).sort() : previousScopes;
  return {
    access_token: tokens.access_token,
    ...(tokens.refresh_token ? { refresh_token: tokens.refresh_token } : {}),
    token_type: tokens.token_type ?? 'Bearer',
    expires_at: new Date(now + (tokens.expires_in ?? 3600) * 1000).toISOString(),
    ...(scopes ? { scopes } : {}),
    saved_at: new Date(now).toISOString(),
  };
}

interface IdTokenClaims {
  sub: string;
  email?: unknown;
}

type SigningKey = JsonWebKey & { kid?: string };

/** OpenAI's ID token signing keys, read before a code exchange or refresh so an outage never strands a consumed refresh token. */
async function fetchSigningKeys(env: ChatGPTAuthEnvironment): Promise<SigningKey[]> {
  const fetchImpl = env.fetch ?? fetch;
  try {
    const response = await fetchImpl(JWKS_URL, { headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    const body = await response.json() as { keys?: unknown };
    if (!response.ok || !Array.isArray(body.keys)) throw new Error();
    return body.keys as SigningKey[];
  } catch {
    throw new VerifyError('MODEL_ERROR', "Could not read OpenAI's signing keys to check the ChatGPT sign-in. Check the network and try again; your sign-in is kept.");
  }
}

function verifyIdToken(idToken: string, clientId: string, nonce: string | undefined, keys: SigningKey[], env: ChatGPTAuthEnvironment): IdTokenClaims {
  const invalid = (why: string) => new VerifyError('AUTH_REJECTED', `ChatGPT's ID token failed validation (${why}), so Verify did not save the sign-in. Run ${signInCommand} again.`);
  const parts = idToken.split('.');
  if (parts.length !== 3) throw invalid('malformed');
  const [encodedHeader, encodedPayload, encodedSignature] = parts as [string, string, string];
  let header: { alg?: unknown; kid?: unknown };
  let claims: Record<string, unknown>;
  try {
    header = JSON.parse(Buffer.from(encodedHeader, 'base64url').toString('utf8'));
    claims = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
  } catch {
    throw invalid('malformed');
  }
  if (header.alg !== 'RS256') throw invalid('unexpected algorithm');
  const jwk = keys.find((key) => key.kid === header.kid && key.kty === 'RSA');
  if (!jwk) throw invalid('unknown signing key');
  const signed = verifySignature('RSA-SHA256', Buffer.from(`${encodedHeader}.${encodedPayload}`), createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(encodedSignature, 'base64url'));
  if (!signed) throw invalid('bad signature');
  const nowS = Math.floor((env.now?.() ?? Date.now()) / 1000);
  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== CHATGPT_ISSUER) throw invalid('issuer');
  if (!audience.includes(clientId)) throw invalid('audience');
  if (typeof claims.exp !== 'number' || claims.exp + CLOCK_SKEW_S < nowS) throw invalid('expired');
  if ((typeof claims.iat === 'number' && claims.iat - CLOCK_SKEW_S > nowS) || (typeof claims.nbf === 'number' && claims.nbf - CLOCK_SKEW_S > nowS)) throw invalid('issued in the future');
  if (claims.azp !== undefined && claims.azp !== clientId) throw invalid('authorized party');
  if (nonce !== undefined && (typeof claims.nonce !== 'string' || !sameText(claims.nonce, nonce))) throw invalid('nonce');
  if (typeof claims.sub !== 'string' || !claims.sub) throw invalid('subject');
  return claims as unknown as IdTokenClaims;
}

/**
 * Returns a usable access token for ChatGPT plan inference, refreshing it near expiry.
 * Refreshes are serialized across processes with a lock file, since each refresh rotates the refresh token.
 */
export async function chatgptAccessToken(env: ChatGPTAuthEnvironment = {}, options: { forceRefresh?: boolean } = {}): Promise<{ token: string; record: ChatGPTAuthRecord }> {
  const now = () => env.now?.() ?? Date.now();
  const fresh = (record: ChatGPTAuthRecord | undefined, rejected?: string) =>
    record?.access_token && record.access_token !== rejected && record.expires_at && Date.parse(record.expires_at) - REFRESH_MARGIN_MS > now();
  const initial = usableRecord(await readChatGPTAuth(env));
  if (!options.forceRefresh && fresh(initial)) return { token: initial.access_token!, record: initial };
  const rejected = options.forceRefresh ? initial.access_token : undefined;
  return withRefreshLock(env, async () => {
    const current = usableRecord(await readChatGPTAuth(env));
    if (fresh(current, rejected)) return { token: current.access_token!, record: current };
    if (!current.refresh_token) throw signInAgain('has no refresh token');
    const signingKeys = await fetchSigningKeys(env);
    let tokens: TokenResponse;
    try {
      tokens = await tokenRequest({ grant_type: 'refresh_token', client_id: current.client_id, refresh_token: current.refresh_token, resource: CHATGPT_API_ROOT }, env);
    } catch (error) {
      if (error instanceof TokenEndpointError && (UNUSABLE_REFRESH_CODES.has(error.code ?? '') || error.status === 401)) {
        await saveChatGPTAuth(withoutTokens(current), env);
        throw signInAgain(`was revoked or expired (${error.code ?? `HTTP ${error.status}`})`);
      }
      if (error instanceof TokenEndpointError) throw new VerifyError('MODEL_ERROR', `${error.message}. Your ChatGPT sign-in is kept; try again later${error.code === 'invalid_client' ? `, or run npx @revyl/verify chatgpt logout --forget and ${signInCommand}` : ''}.`);
      throw error;
    }
    if (tokens.id_token) {
      const claims = verifyIdToken(tokens.id_token, current.client_id, undefined, signingKeys, env);
      if (current.subject && claims.sub !== current.subject) throw new VerifyError('AUTH_REJECTED', `ChatGPT refreshed the sign-in for a different account, so Verify did not use it. Run ${signInCommand} again.`);
    }
    const record: ChatGPTAuthRecord = { ...current, ...tokenFields(tokens, env, current.scopes), ...(tokens.id_token ? { id_token: tokens.id_token } : {}) };
    await saveChatGPTAuth(record, env);
    return { token: record.access_token!, record };
  });
}

function usableRecord(record: ChatGPTAuthRecord | undefined): ChatGPTAuthRecord {
  if (!record) throw new VerifyError('MODEL_KEY_MISSING', `ChatGPT plan models need a ChatGPT sign-in on this computer. Run ${signInCommand} in a terminal.`);
  if (!record.access_token && !record.refresh_token) throw signInAgain('is signed out');
  if (!record.scopes?.includes(CHATGPT_PLAN_SCOPE)) {
    throw new VerifyError('MODEL_KEY_MISSING', `Your ChatGPT sign-in doesn't allow using your ChatGPT plan (the ${CHATGPT_PLAN_SCOPE} permission wasn't granted). Run ${signInCommand} --consent and allow plan usage, or use a model with an API key.`);
  }
  return record;
}

function signInAgain(why: string): VerifyError {
  return new VerifyError('MODEL_KEY_MISSING', `Your ChatGPT sign-in ${why}. Run ${signInCommand} again.`);
}

function withoutTokens(record: ChatGPTAuthRecord): ChatGPTAuthRecord {
  const { access_token: _access, refresh_token: _refresh, id_token: _id, expires_at: _expires, token_type: _type, ...kept } = record;
  return kept;
}

async function withRefreshLock<T>(env: ChatGPTAuthEnvironment, run: () => Promise<T>): Promise<T> {
  const directory = privateStateDirectory(env.home);
  const path = join(directory, LOCK_FILE);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const owner = randomBytes(16).toString('hex');
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const handle = await open(path, 'wx', 0o600);
      await handle.writeFile(owner);
      await handle.close();
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw new VerifyError('MODEL_ERROR', `Could not lock the ChatGPT sign-in for a token refresh: ${errorMessage(error)}`);
      const holder = await readFile(path, 'utf8').catch(() => undefined);
      const held = await stat(path).catch(() => undefined);
      if (held && Date.now() - held.mtimeMs > STALE_LOCK_MS && holder !== undefined) {
        await reclaimStaleLock(path, holder);
        continue;
      }
      if (Date.now() > deadline) throw new VerifyError('MODEL_ERROR', `Another Verify process has held the ChatGPT refresh lock for over ${LOCK_WAIT_MS / 1000} s. If none is running, delete ${path}.`);
      await delay(50 + Math.floor(Math.random() * 100));
    }
  }
  const heartbeat = setInterval(() => {
    const now = new Date();
    utimes(path, now, now).catch(() => undefined);
  }, LOCK_HEARTBEAT_MS);
  heartbeat.unref();
  try {
    return await run();
  } finally {
    clearInterval(heartbeat);
    if ((await readFile(path, 'utf8').catch(() => undefined)) === owner) await rm(path, { force: true });
  }
}

/** Moves a stale lock aside atomically, and puts it back if another waiter had already replaced it with a live one. */
async function reclaimStaleLock(path: string, staleHolder: string): Promise<void> {
  const aside = `${path}.${randomBytes(8).toString('hex')}`;
  try {
    await rename(path, aside);
  } catch {
    return;
  }
  if ((await readFile(aside, 'utf8').catch(() => undefined)) !== staleHolder) await link(aside, path).catch(() => undefined);
  await rm(aside, { force: true });
}

export type SignOutOutcome = 'revoked' | 'unconfirmed' | 'not-signed-in';

/** Revokes the refresh token at OpenAI, then clears the tokens locally. forget also removes the client registration. */
export async function signOutOfChatGPT(options: { forget?: boolean; env?: ChatGPTAuthEnvironment } = {}): Promise<SignOutOutcome> {
  const env = options.env ?? {};
  let record: ChatGPTAuthRecord | undefined;
  try {
    record = await readChatGPTAuth(env);
  } catch (error) {
    if (!options.forget) throw error;
    await rm(chatgptAuthPath(env.home), { force: true });
    return 'unconfirmed';
  }
  if (!record) return 'not-signed-in';
  return withRefreshLock(env, async () => {
    const current = (await readChatGPTAuth(env)) ?? record;
    let outcome: SignOutOutcome = current.refresh_token ? 'unconfirmed' : 'not-signed-in';
    if (current.refresh_token) {
      const fetchImpl = env.fetch ?? fetch;
      for (let attempt = 0; attempt < 3 && outcome === 'unconfirmed'; attempt += 1) {
        if (attempt > 0) await delay(1_000 * 2 ** attempt);
        try {
          const response = await fetchImpl(REVOKE_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ token: current.refresh_token, token_type_hint: 'refresh_token', client_id: current.client_id }),
            redirect: 'error',
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          });
          if (response.ok) outcome = 'revoked';
          else if (response.status < 500) break;
        } catch {}
      }
    }
    if (options.forget) await rm(chatgptAuthPath(env.home), { force: true });
    else await saveChatGPTAuth(withoutTokens(current), env);
    return outcome;
  });
}

export async function markPlanNoticeShown(env: ChatGPTAuthEnvironment = {}): Promise<void> {
  await withRefreshLock(env, async () => {
    const record = await readChatGPTAuth(env);
    if (record && !record.plan_notice_shown) await saveChatGPTAuth({ ...record, plan_notice_shown: true }, env);
  });
}

/** Masks an email for display, such as k•••@•••.com, so terminal output and screenshots don't carry it. */
export function maskedEmail(email: string | undefined): string | undefined {
  if (!email || !email.includes('@')) return undefined;
  const [local, domain] = email.split('@') as [string, string];
  const tld = domain.includes('.') ? domain.slice(domain.lastIndexOf('.')) : '';
  return `${local.slice(0, 1)}•••@•••${tld}`;
}
