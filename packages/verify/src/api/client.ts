import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { VerifyError, errorMessage, isVerifyError, type OrganizationRefusalReason, type RefusalReason } from '../errors.js';
import { VERSION } from '../version.js';
import { profileRefusalError, type SessionProfilePlan } from '../session-profile.js';
import type {
  AppResponse,
  BuildPage,
  BuildResponse,
  DeviceSessionDetail,
  DeviceSessionStopResponse,
  StartDeviceRequest,
  StartDeviceResponse,
  WhoAmI,
  WorkerConnection,
} from './types.js';

export const DEFAULT_BACKEND_URL = 'https://backend.revyl.ai';
export const DEFAULT_APP_URL = 'https://app.revyl.ai';

/** Sent on every request so Revyl can attribute sessions that Verify starts. */
export const CLIENT_HEADER_VALUE = 'verify';

const ORGANIZATION_HEADER = 'X-Revyl-Organization-Id';
const ORGANIZATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const RETRY_DELAYS_MS = [500, 1500];
const RETRYABLE_STATUSES = new Set([502, 503, 504]);

export interface RevylClientOptions {
  token: string;
  backendUrl?: string;
  /** The organization requests are for when REVYL_ORG_ID names none. null names none either way, for signing in and out. */
  organizationId?: string | null;
  fetch?: typeof fetch;
  requestTimeoutMs?: number;
}

export interface RequestOptions {
  body?: unknown;
  query?: Record<string, string | string[] | undefined>;
  timeoutMs?: number;
  retry?: boolean;
  signal?: AbortSignal;
  headers?: Record<string, string>;
}

export interface RawResponse {
  status: number;
  headers: Headers;
  body: Uint8Array;
}

export class RevylClient {
  readonly backendUrl: string;
  /** Tells clients for different backends, keys or organizations apart, for per-process caches, without holding the key itself. */
  readonly identity: string;
  private readonly token: string;
  private readonly organizationId: string | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly requestTimeoutMs: number;

  constructor(options: RevylClientOptions) {
    this.token = options.token;
    this.backendUrl = validateBackendUrl(options.backendUrl ?? (process.env.REVYL_BACKEND_URL?.trim() || DEFAULT_BACKEND_URL));
    this.organizationId = options.organizationId === null ? undefined : validateOrganizationId('REVYL_ORG_ID', process.env.REVYL_ORG_ID) ?? validateOrganizationId('The organization `revyl org switch` saved', options.organizationId);
    this.identity = createHash('sha256').update(`${this.backendUrl}\n${options.token}\n${this.organizationId ?? ''}`).digest('hex');
    this.fetchImpl = options.fetch ?? fetch;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  async send(method: 'GET' | 'POST' | 'DELETE', path: string, options: RequestOptions = {}): Promise<RawResponse> {
    const url = new URL(path, this.backendUrl);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value === undefined) continue;
      for (const item of Array.isArray(value) ? value : [value]) url.searchParams.append(key, item);
    }
    const retry = options.retry ?? method === 'GET';
    const attempts = retry ? RETRY_DELAYS_MS.length + 1 : 1;
    for (let attempt = 1; ; attempt += 1) {
      const outcome = await this.sendOnce(method, url, options);
      const retryable = outcome instanceof Error || RETRYABLE_STATUSES.has(outcome.status);
      if (!retryable || attempt >= attempts || options.signal?.aborted) {
        if (outcome instanceof Error) throw outcome;
        const refusal = organizationRefusal(outcome);
        if (refusal) throw refusal;
        return outcome;
      }
      await delay(RETRY_DELAYS_MS[attempt - 1] ?? 1500, undefined, { signal: options.signal }).catch(() => undefined);
    }
  }

  async json<T>(method: 'GET' | 'POST', path: string, options: RequestOptions = {}): Promise<T> {
    const response = await this.send(method, path, options);
    if (response.status < 200 || response.status >= 300) throw apiError(method, path, response);
    return parseJson<T>(response, `${method} ${path}`);
  }

  async startDevice(request: StartDeviceRequest, signal?: AbortSignal, profile?: SessionProfilePlan, headers?: Record<string, string>): Promise<StartDeviceResponse> {
    const path = '/api/v1/execution/start_device';
    const response = await this.send('POST', path, { body: request, retry: false, timeoutMs: 120_000, signal, ...(headers ? { headers } : {}) });
    if (response.status < 200 || response.status >= 300) {
      throw (profile && profileRefusalError(response, profile, request.platform)) || (request.platform !== 'web' && mobileStartRefusal(response)) || apiError('POST', path, response);
    }
    return parseJson<StartDeviceResponse>(response, `POST ${path}`);
  }

  getDeviceSession(sessionId: string, signal?: AbortSignal): Promise<DeviceSessionDetail> {
    return this.json('GET', `/api/v1/execution/device-sessions/${encodeURIComponent(sessionId)}`, { signal });
  }

  getWorkerConnection(workflowRunId: string, signal?: AbortSignal): Promise<WorkerConnection> {
    return this.json('GET', `/api/v1/execution/streaming/worker-connection/${encodeURIComponent(workflowRunId)}`, { signal });
  }

  stopDeviceSession(sessionId: string, retry = true): Promise<DeviceSessionStopResponse> {
    return this.json('POST', `/api/v1/execution/device/sessions/${encodeURIComponent(sessionId)}/stop`, { retry });
  }

  cancelDevice(workflowRunId: string): Promise<unknown> {
    return this.json('POST', `/api/v1/execution/device/status/cancel/${encodeURIComponent(workflowRunId)}`, { retry: true });
  }

  getApp(appId: string, signal?: AbortSignal): Promise<AppResponse> {
    return this.json('GET', `/api/v1/apps/${encodeURIComponent(appId)}`, { signal });
  }

  /**
   * Creates a Revyl web app by name, or finds the one that already has that name in the organization. A retry after a
   * lost response finds the app the first attempt created.
   */
  async createOrFindWebApp(name: string, signal?: AbortSignal): Promise<{ id: string; created: boolean }> {
    const path = '/api/v1/apps/';
    const response = await this.send('POST', path, { body: { name, platform: 'web' }, retry: true, signal });
    const ok = response.status >= 200 && response.status < 300;
    if (ok) {
      const app = parseJson<{ id?: unknown }>(response, `POST ${path}`);
      if (typeof app?.id !== 'string') throw new VerifyError('API_ERROR', `Revyl created Verify's web app for the app URL without returning its id.`);
      return { id: app.id, created: true };
    }
    if (response.status === 409) {
      let conflict: { code?: unknown; existing_app_id?: unknown } | undefined;
      try {
        conflict = JSON.parse(new TextDecoder().decode(response.body)) as typeof conflict;
      } catch {}
      if (conflict?.code === 'app_exists' && typeof conflict.existing_app_id === 'string') return { id: conflict.existing_app_id, created: false };
    }
    if (response.status === 403 && !edgeBlockedError(response)) {
      const detail = responseDetail(response)?.trim();
      throw new VerifyError(
        'AUTH_REJECTED',
        `Revyl refused to create Verify's web app for the app URL (HTTP 403)${detail ? `: ${detail}${/[.!?]$/.test(detail) ? '' : '.'}` : '.'} This API key's role can't create apps. Pass app: { url, appId: '<id>' } with the id of an existing Web app in Revyl instead, or use a key whose role can create apps.`,
        { reason: responseRefusalReason(response), httpStatus: 403 },
      );
    }
    throw apiError('POST', path, response);
  }

  registerWebUrlBuild(
    appId: string,
    request: { url: string; branch_name?: string },
    signal?: AbortSignal,
  ): Promise<BuildResponse> {
    return this.json('POST', `/api/v1/apps/${encodeURIComponent(appId)}/builds/external`, { body: request, retry: true, signal });
  }

  async latestWebBuild(appId: string, branch: { branchId?: string; branchName?: string }, signal?: AbortSignal): Promise<BuildResponse | undefined> {
    const page = await this.json<BuildPage>('GET', `/api/v1/apps/${encodeURIComponent(appId)}/builds`, {
      query: {
        artifact_kinds: ['web_external', 'web_bundle'],
        branch_id: branch.branchId,
        branch_name: branch.branchName,
        include_jobs: 'false',
        page: '1',
        page_size: '1',
      },
      signal,
    });
    return page.items[0];
  }

  whoAmI(signal?: AbortSignal): Promise<WhoAmI> {
    return this.json('GET', '/api/v1/entity/users/get_user_uuid', { signal });
  }

  worker(
    workflowRunId: string,
    action: string,
    options: { method: 'GET' | 'POST'; body?: unknown; timeoutMs?: number; signal?: AbortSignal; retry?: boolean; headers?: Record<string, string> },
  ): Promise<RawResponse> {
    const path = `/api/v1/execution/device-proxy/${encodeURIComponent(workflowRunId)}/${action}`;
    return this.send(options.method, path, {
      body: options.body,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      retry: options.retry ?? false,
      headers: { 'X-Revyl-Agent': 'Verify', ...options.headers },
    });
  }

  /** Sends a request to a presigned storage URL, which is its only authority: no Revyl credentials, no redirects. Errors never carry the URL. */
  async storage(method: 'GET' | 'PUT', url: string, body: Uint8Array | undefined, signal: AbortSignal): Promise<RawResponse> {
    try {
      const response = await this.fetchImpl(url, { method, body, redirect: 'error', signal });
      return { status: response.status, headers: response.headers, body: new Uint8Array(await response.arrayBuffer()) };
    } catch {
      if (signal.aborted) throw new VerifyError('TIMEOUT', `Revyl's storage did not finish the ${method} before the transfer's deadline.`);
      throw new VerifyError('API_ERROR', `Could not reach Revyl's storage for the ${method}; check the network and try again.`);
    }
  }

  private async sendOnce(method: 'GET' | 'POST' | 'DELETE', url: URL, options: RequestOptions): Promise<RawResponse | VerifyError> {
    const timeout = AbortSignal.timeout(options.timeoutMs ?? this.requestTimeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      'User-Agent': `revyl-verify/${VERSION} node/${process.versions.node}`,
      'X-Revyl-Client': CLIENT_HEADER_VALUE,
      Accept: 'application/json',
      ...(this.organizationId ? { [ORGANIZATION_HEADER]: this.organizationId } : {}),
      ...options.headers,
    };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    try {
      const response = await this.fetchImpl(url, {
        method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        redirect: 'error',
        signal,
      });
      return { status: response.status, headers: response.headers, body: new Uint8Array(await response.arrayBuffer()) };
    } catch (error) {
      if (options.signal?.aborted) {
        return new VerifyError('TIMEOUT', `Revyl request ${method} ${url.pathname} ran past its caller's deadline.`, { cause: error });
      }
      if (timeout.aborted) {
        return new VerifyError(
          'TIMEOUT',
          `Revyl request ${method} ${url.pathname} got no response within ${options.timeoutMs ?? this.requestTimeoutMs} ms.`,
          { cause: error },
        );
      }
      return new VerifyError('API_ERROR', `Could not reach Revyl at ${url.origin}: ${errorMessage(error)}`, { cause: error });
    }
  }
}

/** The Revyl web app origin: the explicit one, REVYL_APP_URL, or the app of the Revyl that backendUrl names. */
export function appUrl(explicit?: string, backendUrl?: string): string {
  const origin = explicit ?? (process.env.REVYL_APP_URL?.trim() || appUrlOfBackend(backendUrl));
  validateBackendUrl(origin, 'viewer');
  return origin.replace(/\/+$/, '');
}

function appUrlOfBackend(backendUrl: string | undefined): string {
  const host = backendUrl ? URL.parse(backendUrl)?.hostname : undefined;
  const name = host ? /^backend-([a-z0-9-]+)\.revyl\.ai$/.exec(host)?.[1] : undefined;
  return name ? `https://${name}.revyl.ai` : DEFAULT_APP_URL;
}

export function sessionViewerUrl(sessionId: string, kind: 'computer' | undefined, origin: string | undefined, backendUrl: string): string {
  return `${appUrl(origin, backendUrl)}/sessions/${encodeURIComponent(sessionId)}${kind ? `?kind=${kind}` : ''}`;
}

export function parseJson<T>(response: RawResponse, what: string): T {
  try {
    return JSON.parse(new TextDecoder().decode(response.body)) as T;
  } catch (error) {
    throw new VerifyError('API_ERROR', `Revyl returned a response to ${what} that is not JSON (HTTP ${response.status}).`, {
      cause: error,
    });
  }
}

export function responseDetail(response: RawResponse): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(response.body));
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const record = parsed as Record<string, unknown>;
  const detail = record.detail ?? record.message ?? record.error;
  if (typeof detail === 'string') return detail.slice(0, 500);
  if (Array.isArray(detail)) {
    return detail
      .map((item) => (typeof item === 'object' && item !== null && 'msg' in item ? String((item as { msg: unknown }).msg) : String(item)))
      .join('; ')
      .slice(0, 500);
  }
  return undefined;
}

const MAC_UPGRADE_REFUSAL = 'Mac computers come with Pro, so Revyl refused this computer (computer_not_enabled, upgrade_required).';

export function macUpgradeMessage(response: RawResponse): string | undefined {
  let body: { unlocks_with_card?: unknown; offer?: { message?: unknown; billing_url?: unknown } | null } | null;
  try {
    body = JSON.parse(new TextDecoder().decode(response.body));
  } catch {
    return undefined;
  }
  if (body?.unlocks_with_card !== true) return undefined;
  const message = body.offer?.message;
  const url = body.offer?.billing_url;
  if (typeof message === 'string' && message.trim() !== '' && /^[^\x00-\x1f\x7f\x85\u2028\u2029]{1,160}$/u.test(message) && typeof url === 'string' && /^https:\/\/[!-~]+$/.test(url)) return `${MAC_UPGRADE_REFUSAL} ${message}: ${url}`;
  return `${MAC_UPGRADE_REFUSAL} Add a card in Revyl's billing settings to unlock them.`;
}

export function responseErrorCode(response: RawResponse): string | undefined {
  try {
    const parsed = JSON.parse(new TextDecoder().decode(response.body)) as { error?: unknown };
    return typeof parsed.error === 'string' ? parsed.error : undefined;
  } catch {
    return undefined;
  }
}

export function apiError(method: string, path: string, response: RawResponse): VerifyError {
  const blocked = edgeBlockedError(response);
  if (blocked) return blocked;
  const detail = path === '/api/v1/execution/start_device' ? responseKnownDetail(response, START_ERROR_DETAILS) : responseDetail(response);
  const suffix = detail ? `: ${detail}` : '';
  if (response.status === 401 || response.status === 403) {
    return new VerifyError(
      'AUTH_REJECTED',
      `Revyl rejected the request ${method} ${path} (HTTP ${response.status})${suffix}. Check REVYL_API_KEY or run 'revyl auth login'.`,
      { reason: responseRefusalReason(response), httpStatus: response.status },
    );
  }
  return new VerifyError('API_ERROR', `Revyl request ${method} ${path} failed with HTTP ${response.status}${suffix}`, { reason: responseRefusalReason(response), httpStatus: response.status });
}

export function edgeBlockedError(response: RawResponse): VerifyError | undefined {
  if (response.status !== 403 || response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'text/html' || !response.headers.get('cf-ray')?.trim()) return undefined;
  try {
    JSON.parse(new TextDecoder().decode(response.body));
    return undefined;
  } catch {}
  return new VerifyError('EDGE_BLOCKED', 'Revyl request was blocked at the network edge (HTTP 403). Check network access or contact support. Verify will not retry this request.', { httpStatus: response.status });
}

const CHOOSE_ORGANIZATION = "In Verify, set REVYL_ORG_ID to that organization's id, use an API key created for one organization, or, with a saved Revyl login, run `revyl org switch`; REVYL_API_KEY doesn't follow the switch.";
const CHANGE_ORGANIZATION = 'Set REVYL_ORG_ID to the id of an organization this API key works in, or unset it. With a saved Revyl login, run `revyl org switch` instead.';
const ORGANIZATION_REFUSALS: Record<OrganizationRefusalReason, string> = {
  organization_required: CHOOSE_ORGANIZATION,
  organization_not_member: CHANGE_ORGANIZATION,
  organization_mismatch: CHANGE_ORGANIZATION,
  organization_header_malformed: CHANGE_ORGANIZATION,
  organization_header_not_allowed: CHANGE_ORGANIZATION,
  api_key_organization_mismatch: CHANGE_ORGANIZATION,
  api_key_organization_not_member: 'Use an API key whose owner is a member of the organization.',
};

/** A saved login approved for another organization than its sign-in asked for, with none chosen since. */
export function organizationNotApproved(requested: string, approved: string | undefined): VerifyError {
  return new VerifyError('AUTH_REJECTED', `The last Revyl sign-in asked for the organization "${requested}", but the login you approved is for ${approved ?? 'another one'}, so Verify sent nothing. Choose an organization. ${CHOOSE_ORGANIZATION}`, { reason: 'organization_required' });
}

/** Revyl's refusal of the organization a request is for, which it answers before doing anything. */
function organizationRefusal(response: RawResponse): VerifyError | undefined {
  if (![400, 403, 409].includes(response.status)) return undefined;
  let detail: { code?: unknown; message?: unknown } | null | undefined;
  try {
    detail = (JSON.parse(new TextDecoder().decode(response.body)) as { detail?: typeof detail } | null)?.detail;
  } catch {
    return undefined;
  }
  const reason = detail?.code;
  if (typeof reason !== 'string' || !Object.hasOwn(ORGANIZATION_REFUSALS, reason)) return undefined;
  const message = typeof detail?.message === 'string' ? ` ${detail.message.trim()}` : '';
  return new VerifyError('AUTH_REJECTED', `Revyl refused this request's organization (HTTP ${response.status}, ${reason}).${message} ${ORGANIZATION_REFUSALS[reason as OrganizationRefusalReason]}`, { reason: reason as OrganizationRefusalReason, httpStatus: response.status });
}

export function isOrganizationRefusal(error: unknown): error is VerifyError {
  return isVerifyError(error) && error.reason !== undefined && Object.hasOwn(ORGANIZATION_REFUSALS, error.reason);
}

const REFUSAL_REASONS = new Set<RefusalReason>([
  'web_runtime_unavailable', 'web_runtime_not_configured', 'computer_limit', 'runtime_unavailable', 'computer_runtime_unavailable',
  'computer_at_capacity', 'computer_platform_at_capacity', 'computer_not_running', 'computer_cannot_host_platform', 'computer_not_found',
  'web_build_required', 'web_build_not_supported', 'ios_build_required', 'ios_build_not_supported',
  'android_build_required', 'android_build_not_supported', 'web_session_conflict', 'ios_session_conflict',
  'android_session_conflict', 'not_available_on_platform', 'request_timeout', 'protocol_error', 'computer_local_inference_unavailable',
]);

const START_ERROR_DETAILS = new Set<string>([
  ...REFUSAL_REASONS,
  'web_start_actor_invalid', 'web_app_required', 'web_app_not_found', 'web_idle_timeout_invalid',
  'web_preview_overrides_unsupported', 'web_env_override_invalid', 'web_env_override_secret',
  'web_sign_in_config_invalid', 'web_sign_in_override_not_secret', 'web_env_overrides_not_supported',
  'web_build_selection_invalid', 'web_build_not_found', 'web_build_invalid', 'web_billing_not_configured',
  'web_concurrency_unavailable', 'web_worker_unavailable', 'web_session_fence_conflict',
  'web_callback_conflict', 'web_start_in_progress', 'web_start_unconfirmed', 'web_session_inputs_unavailable',
  'sign_in_secret_not_found', 'sign_in_secret_unavailable', 'proof_sign_in_not_configured',
]);

export function responseRefusalReason(response: RawResponse): RefusalReason | undefined {
  return responseKnownDetail(response, REFUSAL_REASONS);
}

function mobileStartRefusal(response: RawResponse): VerifyError | undefined {
  if (![400, 404, 422].includes(response.status) || edgeBlockedError(response)) return undefined;
  let detail: unknown;
  try {
    detail = (JSON.parse(new TextDecoder().decode(response.body)) as { detail?: unknown } | null)?.detail;
  } catch {
    return undefined;
  }
  if (typeof detail !== 'string' || /^[a-z0-9_]*$/.test(detail.trim()) || (response.status === 404 && detail.trim().toLowerCase() === 'not found')) return undefined;
  const message = detail.trim().slice(0, 500);
  const fix = response.status === 404
    ? "Check app.appId and app.buildId: copy them from the app's page in Revyl, use an API key from the same organization, and upload a build if the app has none. No session was started."
    : 'Change the target to a value Revyl accepts and run again.';
  return new VerifyError(
    'INVALID_ARGUMENT',
    `Revyl refused to start the session (HTTP ${response.status}): ${/[.!?]$/.test(message) ? message : `${message}.`} ${fix}`,
    { httpStatus: response.status },
  );
}

function responseKnownDetail<T extends string>(response: RawResponse, codes: ReadonlySet<T>): T | undefined {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(response.body));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    const values: unknown[] = [record.detail];
    if (record.detail && typeof record.detail === 'object') values.push((record.detail as Record<string, unknown>).error);
    values.push(record.error);
    return values.find((value): value is T => typeof value === 'string' && codes.has(value as T));
  } catch {
    return undefined;
  }
}

function validateOrganizationId(source: string, raw: string | undefined): string | undefined {
  const id = raw?.trim().toLowerCase();
  if (!id) return undefined;
  if (!ORGANIZATION_ID.test(id)) throw new VerifyError('CONFIG_INVALID', `${source} must be an organization's id (a UUID), not its name.`);
  return id;
}

function validateBackendUrl(raw: string, label = 'backend'): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new VerifyError('CONFIG_INVALID', `The ${label} URL is not a valid URL.`);
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) {
    throw new VerifyError('CONFIG_INVALID', `The ${label} URL must use HTTPS (plain HTTP is allowed only on loopback).`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new VerifyError('CONFIG_INVALID', `The ${label} URL must be an origin without credentials, query, or fragment.`);
  }
  return url.origin;
}
