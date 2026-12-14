import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { RevylClient, edgeBlockedError, macUpgradeMessage, responseDetail, responseErrorCode, responseRefusalReason, sessionViewerUrl, type RawResponse } from './api/client.js';
import type { ComputerCommand, ComputerCommandResponse, ComputerFileTransfer, ComputerFileUpload, ComputerInferenceReadiness, ComputerPlatform, ComputerRecordingResponse, ComputerReport, ComputerResult, ComputerScreenshot, ComputerStepResponse } from './api/types.js';
import { trackSession, untrackSession } from './cleanup.js';
import { validateHostedTarget, type HostedTargetConfig, type ResolvedComputerTarget } from './config.js';
import { VerifyError, isVerifyError, type VerifyErrorCode } from './errors.js';
import { missingBranchNotice, profileFailedError, profileNotReportedError, profileRefusalError, reportedSessionProfile, withRepositoryRetry } from './session-profile.js';
import { WEB_KEYS, checkKey, type Key, type KeyModifier, type Location, type Point } from './agent/loop.js';
import { CDP_WEB_ONLY, DeviceSession, checkLocation, checkSettle, pngSize, type ActionOptions, type CDPEndpoint, type ComputerProcess, type ComputerRecording, type ExecOptions, type ExecResult, type ExtractOptions, type FileStat, type OpenedSession, type OperationOptions, type Session, type SessionOptions, type StepResult, type ValidationOptions } from './session.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATES = new Set(['starting', 'active', 'closing', 'stopped', 'failed', 'owner_lost']);
const START_POLL_MS = 2_000;
/** Revyl answers this read of a starting computer once it is active or ends, or after 10 seconds. A backend without it answers at once, so the start loop still waits out START_POLL_MS between reads. */
const START_WAIT_QUERY = '?wait_seconds=10';
const MAX_OUTPUT_BYTES = 1_048_576;
const MAX_WRITE_BYTES = 65_536;
const MAX_TRANSFER_BYTES = 1_073_741_824;
const TRANSFER_WAIT_MS = 600_000;
const TRANSFER_POLL_MS = 2_000;
const TRANSFER_ERRORS: Record<string, [VerifyErrorCode, string]> = {
  not_found: ['NOT_FOUND', "nothing exists at that path in the computer's workspace"],
  access_denied: ['ACCESS_DENIED', 'the computer refused access to that path'],
  not_a_file: ['ACCESS_DENIED', 'that path is not a regular file'],
  write_failed: ['ACCESS_DENIED', 'the computer could not write that path; check the path and free space'],
  too_large: ['INVALID_ARGUMENT', `the file is larger than ${MAX_TRANSFER_BYTES} bytes`],
  transfer_failed: ['API_ERROR', "the computer could not reach Revyl's storage, and the file was left as it was; it is safe to try again"],
  size_mismatch: ['API_ERROR', "the bytes that arrived did not match the file's size, and the file was left as it was; it is safe to try again"],
  timed_out: ['TIMEOUT', 'the copy took longer than 5 minutes inside the computer'],
};
const COMPUTER_AVAILABILITY = 'Mac computers need a current paid Revyl plan, and Linux computers are not generally available. Ask support@revyl.ai about access.';
const COMPUTER_CAPACITY = 'Computer admission was refused because of queued work (including iOS) or the concurrency limit. Verify will not retry the start.';
const ERROR_CODES = new Set(['computer_not_enabled', 'run_closed', 'inaccessible', 'invalid_handle', 'operation_not_found', 'owner_unavailable', 'invalid_request', 'unauthenticated', 'forbidden', 'runtime_unavailable', 'start_failed', 'computer_limit', 'request_conflict', 'run_conflict', 'evidence_conflict', 'evidence_unavailable', 'authentication_unavailable', 'operation_limit', 'screen_starting', 'screen_unavailable', 'screen_control_held', 'screen_control_lost', 'screen_input_unavailable', 'screen_input_uncertain', 'screen_key_unsupported', 'screen_text_unsupported', 'screen_target_not_found', 'screen_target_unavailable', 'step_engine_unavailable', 'step_engine_busy', 'inference_unavailable', 'inference_not_enabled']);
const COMPUTER_KEYS: Record<Key, string> = { enter: 'Return', backspace: 'BackSpace', tab: 'Tab', escape: 'Escape', delete: 'Delete', space: 'space', arrowup: 'Up', arrowdown: 'Down', arrowleft: 'Left', arrowright: 'Right', home: 'Home', end: 'End', pageup: 'Page_Up', pagedown: 'Page_Down' };
const REFUSAL_NEXT_STEPS = {
  AUTH_REJECTED: "Check that REVYL_API_KEY is a current key and that its owner has the Member role or above in this computer's organization.",
  SESSION_ENDED: 'This computer has stopped; start a new computer to continue.',
  NOT_FOUND: 'Check that the id is right and that REVYL_API_KEY belongs to the organization that started this computer.',
  ACTION_UNCERTAIN: "The request may have taken effect. Verify will not repeat it; check the computer's state before you do.",
  INVALID_ARGUMENT: "Check the call's arguments against the docs; if they match, update Verify to the latest version.",
  SESSION_START_FAILED: 'Start a new computer.',
  SESSION_BUSY: 'The computer is busy with other work; try again once it finishes.',
  API_ERROR: 'Try again; if it keeps failing, send this message to support@revyl.ai.',
} satisfies Partial<Record<VerifyErrorCode, string>>;
const RELEASE_SETTLE_MS = 60_000;
const RELEASE_POLL_MS = 1_000;
const RECORDING_WAIT_MS = 900_000;
const RECORDING_POLL_MS = 5_000;
const COMPUTER_CONTROL_CHARACTER = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const SCREEN_CALLS = 'For the screen, use screenshot(), tap({ x, y }) or tap({ target }), type({ target }, text), typeFocused(text, { clear: false }) and pressKey(); for commands, use exec().';
const NO_MODEL = "validation() and extract() on a computer run on the vision model of the Mac it runs on, so open it with open({ platform: 'mac', inference: true }). A persistent computer gets the model only when it is created: openPersistent(newName, { inference: true }).";

export class ComputerSession implements Session {
  readonly platform: ComputerPlatform;
  readonly target: string;
  readonly id: string;
  readonly viewerUrl: string;
  readonly steps: StepResult[] = [];
  protected readonly lifetime = new AbortController();
  private closePromise: Promise<void> | undefined;
  private expiresAtMs: number | undefined;
  private screenReadyUntilMs = 0;
  private readonly children = new Set<Session>();
  private readonly childStarts = new Set<Promise<Session>>();
  private closing = false;
  private inferenceRequested: boolean;
  private inferenceReadiness: ComputerInferenceReadiness | undefined;

  protected constructor(protected readonly client: RevylClient, target: ResolvedComputerTarget, protected readonly options: SessionOptions, id: string = randomUUID(), private readonly stopOnClose = true) {
    this.id = id;
    this.target = target.name;
    this.platform = target.platform;
    this.inferenceRequested = target.inference === true;
    this.viewerUrl = sessionViewerUrl(this.id, 'computer', options.appUrl, client.backendUrl);
    this.startTimeoutMs = target.startTimeout;
  }

  private readonly startTimeoutMs: number;

  static async start(client: RevylClient, target: ResolvedComputerTarget, options: SessionOptions): Promise<ComputerSession> {
    const session = new ComputerSession(client, target, options);
    const signal = AbortSignal.any([AbortSignal.timeout(target.startTimeout), session.lifetime.signal]);
    let createAcknowledged = false;
    trackSession(session);
    try {
      session.log(`starting computer ${session.viewerUrl}`);
      const profileFields = options.profile?.fields;
      const keepsScriptLog = options.profile?.keepsScriptLog && (await client.fetchBackendCapabilities()).includes('session_profile_script_logs');
      const body = { computer_session_id: session.id, os: target.platform === 'mac' ? 'macos' : 'linux', ...(target.timeoutMs !== undefined ? { timeout_seconds: target.timeoutMs / 1_000 } : {}), ...(target.inference ? { inference: true } : {}), ...profileFields, ...(keepsScriptLog && profileFields?.session_profile_files ? { session_profile_files: { ...profileFields.session_profile_files, keeps_script_log: true as const } } : {}) };
      const response = await withRepositoryRetry(() => session.request('POST', '', body, signal));
      createAcknowledged = true;
      const plan = options.profile?.name ? options.profile : undefined;
      const report = session.parseReport(response);
      if (plan) {
        const notice = missingBranchNotice(reportedSessionProfile(report), plan);
        if (notice) session.log(notice);
        session.log(`waiting for session profile ${plan.name}`);
      }
      await session.awaitActive(report, signal);
      return session;
    } catch (error) {
      const timedOut = signal.aborted;
      const refused = !createAcknowledged && isVerifyError(error) && (['AUTH_REJECTED', 'EDGE_BLOCKED', 'NOT_AVAILABLE_ON_PLATFORM', 'INVALID_ARGUMENT', 'COMPUTER_LIMIT', 'CONFIG_INVALID'].includes(error.code) || error.reason === 'repository_unavailable');
      if (refused || (isVerifyError(error) && error.code === 'SESSION_PROFILE_FAILED')) {
        session.lifetime.abort();
        untrackSession(session);
      } else {
        await session.close().catch(() => undefined);
      }
      if (timedOut) throw new VerifyError('TIMEOUT', `The ${session.target} computer was not ready within ${target.startTimeout} ms. A possible cause is that no computer could be assigned. ${COMPUTER_AVAILABILITY} Inspect ${session.viewerUrl}`);
      throw error;
    }
  }

  protected async awaitActive(report: ComputerReport, signal: AbortSignal): Promise<void> {
    const plan = this.options.profile?.name ? this.options.profile : undefined;
    for (;;) {
      const profile = plan ? reportedSessionProfile(report) : undefined;
      if (plan && profile?.status === 'failed') throw profileFailedError(profile, plan, this.viewerUrl);
      if (report.state === 'active') {
        if (!plan) break;
        if (!profile) throw profileNotReportedError(this.platform, this.viewerUrl);
        if (profile.status === 'succeeded') break;
      } else if (report.state !== 'starting' && !(await this.startContinues(signal))) {
        const failure = typeof report.failure_reason === 'string' && /^[a-z0-9_]{1,64}$/.test(report.failure_reason) ? report.failure_reason : undefined;
        const explanation = failure === 'no_host' ? ' No host claimed the start within the 120-second unclaimed-start window.' : failure === 'device_limit' ? ` ${COMPUTER_CAPACITY}` : '';
        const fix = this.startFailureFix(failure);
        throw new VerifyError('SESSION_START_FAILED', `The ${this.target} computer ended before it was ready (${report.state}${failure ? `: ${failure}` : ''}).${explanation}${fix ? ` ${fix}` : ''} See ${this.viewerUrl}`);
      }
      if (report.state !== 'starting') {
        await delay(START_POLL_MS, undefined, { signal });
        report = this.parseReport(await this.request('GET', '/report', undefined, signal));
        continue;
      }
      const askedAt = Date.now();
      report = this.parseReport(await this.request('GET', START_WAIT_QUERY, undefined, signal));
      if (report.state === 'starting') await delay(Math.max(0, START_POLL_MS - (Date.now() - askedAt)), undefined, { signal });
    }
    this.screenReadyUntilMs = Date.now() + 30_000;
    this.log('ready');
  }

  /** What to do after a start failed: for Revyl's reasons other than no_host and device_limit, retry with a new computer. */
  protected startFailureFix(failure: string | undefined): string {
    return failure && failure !== 'no_host' && failure !== 'device_limit' ? 'It is safe to try again: open() starts a new computer.' : '';
  }

  /** Whether a computer whose run ended before it was ready is still starting, on a run Revyl started to replace it. */
  protected async startContinues(_signal: AbortSignal): Promise<boolean> {
    return false;
  }

  get closed(): boolean {
    return this.closePromise !== undefined;
  }

  /**
   * Only on a Mac opened with { inference: true }: whether its own vision model answered when Verify last read the
   * computer's report (at open, and on each report() call). 'ready' answers now, 'unavailable' doesn't, 'unknown'
   * can't be told yet. Undefined on a computer opened without inference.
   */
  get inference(): ComputerInferenceReadiness | undefined {
    return this.inferenceRequested ? (this.inferenceReadiness ?? 'unknown') : undefined;
  }

  static async attach(client: RevylClient, computerId: string, options: SessionOptions & { stopOnClose?: boolean }): Promise<ComputerSession> {
    if (typeof computerId !== 'string' || !UUID.test(computerId)) throw new VerifyError('INVALID_ARGUMENT', 'attach() requires a computer session UUID.');
    const probe = new ComputerSession(client, { name: 'computer', platform: 'mac', startTimeout: 600_000 }, options, computerId);
    const response = await probe.request('GET', '/report', undefined, AbortSignal.timeout(30_000));
    const raw = parseComputerJson<ComputerReport & { os?: string }>(response);
    if (!raw || raw.computer_session_id !== computerId || !['macos', 'linux'].includes(raw.os ?? '') || raw.expires_at == null) throw invalidResponse();
    const session = new ComputerSession(client, { name: raw.os === 'macos' ? 'mac' : 'linux', platform: raw.os === 'macos' ? 'mac' : 'linux', startTimeout: 600_000 }, options, computerId, options.stopOnClose ?? true);
    session.parseReport(response);
    if (raw.state !== 'active' || (session.expiresAtMs !== undefined && Date.now() >= session.expiresAtMs)) throw new VerifyError('SESSION_ENDED', 'The computer is not active or has expired.');
    if (session.stopOnClose) trackSession(session);
    return session;
  }

  async open(target: HostedTargetConfig): Promise<OpenedSession> {
    this.assertOpen();
    if (this.expiresAtMs === undefined) throw new VerifyError('API_ERROR', 'The computer report must include expiry before opening a hosted child.');
    const resolved = validateHostedTarget(target);
    if (resolved.inference === undefined && this.inferenceRequested && resolved.platform !== 'android') resolved.inference = true;
    if ((this.platform === 'mac' && resolved.platform === 'android') || (this.platform === 'linux' && resolved.platform === 'ios')) throw new VerifyError('NOT_AVAILABLE_ON_PLATFORM', 'This computer cannot host the requested platform.', { reason: 'computer_cannot_host_platform' });
    const expiresAt = () => this.expiresAt;
    const pending = DeviceSession.start(this.client, resolved, { ...this.options, profile: undefined }, {
      id: this.id,
      inference: this.inferenceRequested,
      signal: this.lifetime.signal,
      get expiresAt() { return expiresAt(); },
      register: (session) => { this.children.add(session); },
    });
    this.childStarts.add(pending);
    try {
      return await pending;
    } finally {
      this.childStarts.delete(pending);
    }
  }

  async report(): Promise<Record<string, unknown>> {
    const report = this.parseReport(await this.request('GET', '/report', undefined, AbortSignal.timeout(30_000)));
    return { ...report };
  }

  navigate(): Promise<never> {
    return this.unavailable('navigate');
  }

  cdp(): Promise<CDPEndpoint> {
    return Promise.reject(new VerifyError('NOT_AVAILABLE_ON_PLATFORM', CDP_WEB_ONLY));
  }

  /** Clicks a point in screenshot pixels, or an element Revyl finds from a description, with the left button. Returns the point clicked. */
  async tap(at: Location, options: ActionOptions = {}): Promise<Point> {
    if (at && typeof at === 'object' && 'target' in at && ('x' in at || 'y' in at)) throw new VerifyError('INVALID_ARGUMENT', 'tap() takes a point { x, y } or a description { target }, not both.');
    checkSettle(options.settle);
    const location = checkLocation(at);
    if ('target' in location) return this.tapTarget(location.target);
    const { x, y } = location;
    let response: RawResponse;
    try {
      response = await this.act({ action: 'click', x, y });
    } catch (error) {
      if (isVerifyError(error) && error.code === 'INVALID_ARGUMENT' && error.httpStatus === 422) throw new VerifyError('INVALID_ARGUMENT', `Nothing was clicked: the computer refused a click at (${x}, ${y}). That happens when the point is no longer on its screen, for example after its display size changed. Take a new screenshot() and pick the point from it. See ${this.viewerUrl}`, { cause: error, reason: error.reason, httpStatus: 422 });
      throw error;
    }
    if (response.status === 422) {
      const size = await this.screenSize().catch(() => undefined);
      const range = size ? `x is 0 to ${size.width - 1} and y is 0 to ${size.height - 1}, in pixels of the image screenshot() returns.` : 'Use a point inside the image screenshot() returns.';
      throw new VerifyError('INVALID_ARGUMENT', `Nothing was clicked: (${x}, ${y}) is outside the screen. ${range}`);
    }
    return { x, y };
  }

  private async tapTarget(target: string): Promise<Point> {
    let response: RawResponse;
    try {
      response = await this.act({ action: 'click', target }, 90_000);
    } catch (error) {
      if (isVerifyError(error) && error.code === 'INVALID_ARGUMENT' && error.httpStatus === 422) throw new VerifyError('NOT_AVAILABLE_ON_PLATFORM', `Nothing was clicked: this Revyl backend can't click a described target on a computer yet (invalid_request). Read the point off screenshot() and pass it to tap({ x, y }). See ${this.viewerUrl}`, { cause: error, httpStatus: 422 });
      throw error;
    }
    let point: { x?: unknown; y?: unknown } | undefined;
    try { point = (JSON.parse(new TextDecoder().decode(response.body)) as { point?: { x?: unknown; y?: unknown } } | null)?.point; } catch {}
    const { x, y } = point ?? {};
    if (!Number.isInteger(x) || !Number.isInteger(y) || (x as number) < 0 || (y as number) < 0) throw new VerifyError('ACTION_UNCERTAIN', `Revyl answered the described click without the point it clicked, so where it landed is unknown. Take a screenshot() to check. See ${this.viewerUrl}`);
    return { x: x as number, y: y as number };
  }

  /** Clicks a field, selects its text unless clear is false, and types, so the text replaces what was there. Returns the point clicked. */
  async type(at: Location, text: string, options: { clear?: boolean } & ActionOptions = {}): Promise<Point> {
    checkSettle(options.settle);
    if (typeof text !== 'string' || text.length > 16_384) throw new VerifyError('INVALID_ARGUMENT', 'type() takes text of at most 16384 characters.');
    const control = COMPUTER_CONTROL_CHARACTER.exec(text);
    if (control) throw new VerifyError('INVALID_ARGUMENT', `Nothing was typed: type() on a computer takes newline and tab but no other control characters, and the text has one at index ${control.index}. Use pressKey() for keys such as 'escape'.`);
    const point = await this.tap(at);
    if (options.clear !== false) {
      await this.pressKey('a', { modifiers: [this.platform === 'mac' ? 'meta' : 'ctrl'] });
      if (!text) await this.pressKey('backspace');
    }
    await this.typeFocused(text, { clear: false });
    return point;
  }

  /** Types into whatever has keyboard focus. Computers can't clear a field, so pass { clear: false }. */
  async typeFocused(text: string, options: { clear?: boolean } & ActionOptions = {}): Promise<void> {
    checkSettle(options.settle);
    if (options.clear !== false) throw new VerifyError('INVALID_ARGUMENT', "On a computer, typeFocused() can't clear the field first, so pass { clear: false } to type at the cursor: typeFocused(text, { clear: false }). To replace text, select it first, for example with pressKey('a', { modifiers: ['meta'] }) (Command+A on a Mac computer).");
    if (typeof text !== 'string' || text.length > 16_384) throw new VerifyError('INVALID_ARGUMENT', 'typeFocused() takes text of at most 16384 characters.');
    const control = COMPUTER_CONTROL_CHARACTER.exec(text);
    if (control) throw new VerifyError('INVALID_ARGUMENT', `Nothing was typed: typeFocused() on a computer takes newline and tab but no other control characters, and the text has one at index ${control.index}. Use pressKey() for keys such as 'escape'.`);
    const chunks: string[] = [];
    let chunk = '';
    for (const character of text) {
      if ([...chunk].length === 500 || Buffer.byteLength(chunk + character) > 1_500) {
        chunks.push(chunk);
        chunk = '';
      }
      chunk += character;
    }
    if (chunk) chunks.push(chunk);
    const total = [...text].length;
    let typed = 0;
    for (const part of chunks) {
      const length = [...part].length;
      try {
        await this.act({ action: 'type', text: part });
      } catch (error) {
        if (chunks.length === 1 || !isVerifyError(error)) throw error;
        const uncertain = error.code === 'ACTION_UNCERTAIN';
        const done = typed === 0 ? `typed nothing${uncertain ? ' for certain' : ''}: the first` : `typed the first ${typed} of ${total} characters; the next`;
        throw new VerifyError(error.code, `typeFocused() ${done} ${length}${typed === 0 ? ` of ${total}` : ''} characters ${uncertain ? 'may have been typed' : 'were not typed'}, and nothing after them was. ${error.message}`, { cause: error, reason: error.reason, httpStatus: error.httpStatus });
      }
      typed += length;
    }
  }

  doubleTap(): Promise<never> {
    return this.unavailable('doubleTap');
  }

  longPress(): Promise<never> {
    return this.unavailable('longPress');
  }

  swipe(): Promise<never> {
    return this.unavailable('swipe');
  }

  drag(): Promise<never> {
    return this.unavailable('drag');
  }

  /** Presses a key with modifiers held. 'meta' is the Command key on a Mac computer, and 'alt' is Option. */
  async pressKey(key: Key | string, options: { modifiers?: KeyModifier[] } & ActionOptions = {}): Promise<void> {
    const checked = checkKey('web', key, options.modifiers ?? []);
    checkSettle(options.settle);
    const name = checked.key in WEB_KEYS ? COMPUTER_KEYS[checked.key as Key] : checked.key;
    const modifiers = [...new Set(checked.modifiers)].map((modifier) => (modifier === 'meta' ? 'cmd' : modifier));
    await this.act({ action: 'key', keys: [...modifiers, name].join('+') });
  }

  back(): Promise<never> {
    return this.unavailable('back');
  }

  goHome(): Promise<never> {
    return this.unavailable('goHome');
  }

  openUrl(): Promise<never> {
    return this.unavailable('openUrl');
  }

  launchApp(): Promise<never> {
    return this.unavailable('launchApp');
  }

  locate(): Promise<never> {
    return Promise.reject(new VerifyError('NOT_AVAILABLE_ON_PLATFORM', "locate() isn't available on computers, because Revyl can't find a point there without clicking it. tap({ target }) clicks a description and returns the point it clicked; to choose the point yourself, read it off screenshot() and pass it to tap({ x, y })."));
  }

  /** The screenshot's size in pixels, the space tap() uses. */
  async screenSize(): Promise<{ width: number; height: number }> {
    const { width, height } = pngSize(await this.screenshot())!;
    return { width, height };
  }

  get expiresAt(): Date | undefined {
    return this.expiresAtMs === undefined ? undefined : new Date(this.expiresAtMs);
  }

  async extend(timeoutMs: number): Promise<void> {
    this.assertOpen();
    if (!Number.isInteger(timeoutMs) || timeoutMs % 1_000 !== 0 || timeoutMs < 60_000) throw new VerifyError('INVALID_ARGUMENT', 'extend() takes timeoutMs as whole seconds, at least 60000; Revyl sets the maximum.');
    const report = this.parseReport(await this.request('POST', '/extend', { timeout_seconds: timeoutMs / 1_000 }, AbortSignal.timeout(30_000)));
    if (report.expires_at == null) throw invalidResponse();
    this.log(`lifetime extended to ${report.expires_at}`);
  }

  /** After close(), waits until Revyl has saved the computer's recording, usually seconds, and returns it; null when none was saved within timeoutMs (default 15 minutes). Each check can take up to 30 more seconds, so a late answer isn't lost. */
  async recording(options: { timeoutMs?: number } = {}): Promise<ComputerRecording | null> {
    const timeoutMs = options.timeoutMs ?? RECORDING_WAIT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 3_600_000) throw new VerifyError('INVALID_ARGUMENT', 'recording() timeoutMs is whole milliseconds from 0 to 3600000.');
    const deadline = Date.now() + timeoutMs;
    const report = this.parseReport(await this.request('GET', '/report', undefined, AbortSignal.timeout(30_000)));
    if (!['stopped', 'failed', 'owner_lost'].includes(report.state) || report.release !== 'confirmed') {
      throw new VerifyError('SESSION_BUSY', `The computer is still running, so it has no recording yet. Call close() first, then recording(), which waits until Revyl has saved the video. See ${this.viewerUrl}`);
    }
    let response: RawResponse;
    for (let waited = false; ; waited = true) {
      response = await this.request('GET', '/recording', undefined, AbortSignal.timeout(30_000));
      if (response.status !== 404 || responseErrorCode(response) !== 'recording_unavailable') break;
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        if (waited) this.log(`no recording was saved within ${Math.round(timeoutMs / 1_000)} seconds`);
        return null;
      }
      if (!waited) this.log('waiting for Revyl to save the recording');
      await delay(Math.min(RECORDING_POLL_MS, remainingMs));
    }
    const raw = parseComputerJson<ComputerRecordingResponse>(response);
    if (!raw || typeof raw.url !== 'string' || !/^https:\/\//i.test(raw.url) || /[\x00-\x20\x7f]/.test(raw.url)) throw invalidResponse();
    let url: URL;
    try {
      url = new URL(raw.url);
    } catch {
      throw invalidResponse();
    }
    if (url.protocol !== 'https:' || url.username || url.password || url.hash || (raw.duration_seconds != null && (typeof raw.duration_seconds !== 'number' || !Number.isFinite(raw.duration_seconds) || raw.duration_seconds < 0))) throw invalidResponse();
    const startedAt = raw.started_at == null ? undefined : parseTimestamp(raw.started_at);
    return { url: raw.url, ...(raw.duration_seconds != null ? { durationSeconds: raw.duration_seconds } : {}), ...(startedAt ? { startedAt } : {}) };
  }

  instruction(): Promise<never> {
    return Promise.reject(new VerifyError('NOT_AVAILABLE_ON_PLATFORM', `instruction() is not available on computers. To click one thing by its description, use tap({ target: 'the Save button' }); to type into a field, use type({ target: 'the search field' }, text). validation() and extract() do work on a Mac opened with { inference: true }. See ${this.viewerUrl}`));
  }

  /**
   * Asks the Mac's own vision model whether something holds on screen, such as "the Settings window is open". Throws
   * VALIDATION_FAILED when it does not, unless soft is set, and STEP_FAILED when the model could not reach a verdict.
   * Needs a Mac opened with { inference: true }; otherwise throws NOT_AVAILABLE_ON_PLATFORM.
   */
  async validation(text: string, options: ValidationOptions = {}): Promise<StepResult> {
    const result = await this.runComputerStep('validation', text, options);
    if (!result.passed && !options.soft) throw new VerifyError('VALIDATION_FAILED', `Validation failed: "${result.text}". ${result.reason ? `${result.reason.replace(/[.\s]*$/, '')}. ` : ''}See ${this.viewerUrl}`, { result });
    return result;
  }

  /**
   * Reads a value off the screen with the Mac's own vision model, such as "the build number in the About window", and
   * returns the step with it in value. Throws STEP_FAILED when nothing could be read. Needs a Mac opened with
   * { inference: true }; otherwise throws NOT_AVAILABLE_ON_PLATFORM.
   */
  extract(text: string, options: ExtractOptions = {}): Promise<StepResult> {
    return this.runComputerStep('extract', text, options);
  }

  private async runComputerStep(type: 'validation' | 'extract', text: string, options: { timeout?: number; model?: unknown; agent?: unknown }): Promise<StepResult> {
    this.assertOpen();
    if (typeof text !== 'string' || text.trim() === '' || text.length > 2_000) throw new VerifyError('INVALID_ARGUMENT', `${type}() on a computer takes a description of 1 to 2000 characters.`);
    if (options.model !== undefined || options.agent !== undefined) throw new VerifyError('NOT_AVAILABLE_ON_PLATFORM', `Your own model runs steps on browsers and devices, not on computers. Leave out model and agent; ${type}() on a Mac runs on the Mac's own vision model.`);
    const timeoutMs = options.timeout ?? this.options.stepTimeout;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000) throw new VerifyError('INVALID_ARGUMENT', `${type}() takes a timeout of at least 1000 ms.`);
    if (this.platform !== 'mac') throw new VerifyError('NOT_AVAILABLE_ON_PLATFORM', `${type}() is not available on Linux computers: ${NO_MODEL} ${SCREEN_CALLS}`, { reason: 'step_engine_unavailable' });
    const description = text.trim();
    const startedAt = Date.now();
    const signal = this.observationSignal(timeoutMs);
    let response: RawResponse;
    try {
      response = await this.request('POST', '/steps', { step_type: type, description }, signal, timeoutMs);
    } catch (error) {
      this.log(`✗ ${type} "${description}": ${isVerifyError(error) ? error.code : 'API_ERROR'}`);
      if (signal.aborted && !this.lifetime.signal.aborted) throw new VerifyError('TIMEOUT', `The ${type} did not finish within ${timeoutMs} ms: "${description}". Pass a larger timeout. See ${this.viewerUrl}`, { cause: error });
      throw error;
    }
    const raw = parseComputerJson<ComputerStepResponse>(response);
    if (!raw || raw.step_type !== type || !['passed', 'failed', 'uncertain'].includes(raw.status) || (raw.engine !== 'local' && raw.engine !== 'hosted')) throw invalidResponse();
    const reason = typeof raw.status_reason === 'string' && raw.status_reason ? raw.status_reason : undefined;
    const value = raw.extracted_data?.information;
    if (raw.status === 'uncertain' || (type === 'validation' && typeof raw.validation_result !== 'boolean') || (type === 'extract' && (raw.status !== 'passed' || typeof value !== 'string'))) {
      this.log(`✗ ${type} "${description}": no ${type === 'validation' ? 'verdict' : 'value'}`);
      throw new VerifyError('STEP_FAILED', type === 'validation'
        ? `Validation did not reach a verdict: "${description}". ${reason ? `${reason.replace(/[.\s]*$/, '')}. ` : ''}The Mac's model wasn't sure; describe one thing that is visible on the screen now. See ${this.viewerUrl}`
        : `Extract read nothing: "${description}". ${reason ? `${reason.replace(/[.\s]*$/, '')}. ` : ''}Describe one value that is on the screen now, such as "the version number in the About window". See ${this.viewerUrl}`);
    }
    const passed = type === 'validation' ? raw.validation_result === true : true;
    const result: StepResult = { type, text: description, passed, ...(type === 'extract' ? { value: value as string } : {}), ...(reason ? { reason } : {}), durationMs: Date.now() - startedAt, engine: raw.engine };
    this.steps.push(result);
    this.log(`${passed ? '✓' : '✗'} ${type} "${description}" (${(result.durationMs / 1_000).toFixed(1)} s, ${raw.engine} model)${type === 'extract' ? `: ${value}` : !passed && reason ? `: ${reason}` : ''}`);
    return result;
  }

  async screenshot(options: { path?: string } = {}): Promise<Uint8Array> {
    this.assertOpen();
    const signal = this.observationSignal(30_000);
    let retrySignal = signal;
    let response: RawResponse;
    let transient = false;
    let backoffMs = 500;
    const notReady = () => new VerifyError('SESSION_BUSY', `The computer desktop is not ready for screenshots after its 30-second startup window. Try again later. See ${this.viewerUrl}`);
    try {
      for (;;) {
        this.assertOpen();
        response = await this.request('GET', '/screen/screenshot', undefined, retrySignal);
        if (response.status >= 200 && response.status < 300) break;
        const remainingMs = this.screenReadyUntilMs - Date.now();
        if (remainingMs <= 0) throw notReady();
        if (!transient) retrySignal = AbortSignal.any([signal, AbortSignal.timeout(remainingMs)]);
        transient = true;
        await delay(Math.min(backoffMs, remainingMs), undefined, { signal: retrySignal });
        if (Date.now() >= this.screenReadyUntilMs) throw notReady();
        backoffMs = Math.min(backoffMs * 2, 2_000);
      }
    } catch (error) {
      if (transient && !this.lifetime.signal.aborted && (this.expiresAtMs === undefined || Date.now() < this.expiresAtMs) && retrySignal.aborted && Date.now() >= this.screenReadyUntilMs) throw notReady();
      if (retrySignal.aborted) throw new VerifyError('TIMEOUT', `Computer screenshot observation was cancelled or exceeded its deadline. See ${this.viewerUrl}`);
      throw error;
    }
    this.assertOpen();
    const raw = parseComputerJson<ComputerScreenshot>(response);
    const bytes = decodeBytes(raw?.png, 128 * MAX_OUTPUT_BYTES);
    const size = pngSize(bytes);
    if (!size || size.width > 4095 || size.height > 4095 || size.width !== raw.width || size.height !== raw.height) throw invalidResponse();
    if (options.path) {
      const path = resolve(options.path);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, bytes);
    }
    return bytes;
  }

  async exec(argv: string[], options: ExecOptions = {}): Promise<ExecResult> {
    const stdin = options.stdin === undefined ? Buffer.alloc(0) : inputBytes(options.stdin);
    if (!Array.isArray(argv) || argv.length < 1 || argv.length > 64 || !argv[0] || argv.some((arg) => typeof arg !== 'string' || arg.includes('\0')) || argv.reduce((sum, arg) => sum + Buffer.byteLength(arg), 0) + stdin.length > 16_384) {
      throw new VerifyError('INVALID_ARGUMENT', 'exec() takes 1-64 string arguments without NUL bytes; argv and stdin together must fit in 16384 bytes.');
    }
    const result = await this.operation({ kind: 'exec', argv, stdin: stdin.toString('base64'), timeout_ms: operationTimeout(options) }, options.check === false);
    if (result.kind !== 'exec' || !Number.isInteger(result.exit_code) || result.exit_code < -255 || result.exit_code > 255) throw invalidResponse();
    const stdout = decodeBytes(result.stdout ?? '', MAX_OUTPUT_BYTES);
    const stderr = decodeBytes(result.stderr ?? '', MAX_OUTPUT_BYTES);
    if (stdout.length + stderr.length > MAX_OUTPUT_BYTES) throw invalidResponse();
    const outputTruncated = result.output_truncated ?? stdout.length + stderr.length === MAX_OUTPUT_BYTES;
    const counts = [result.stdout_byte_count, result.stderr_byte_count];
    if (typeof outputTruncated !== 'boolean' || counts.some((count) => count != null && (!Number.isSafeInteger(count) || count < 0))) throw invalidResponse();
    return {
      exitCode: result.exit_code,
      stdout: stdout.toString('utf8'),
      stderr: stderr.toString('utf8'),
      outputTruncated,
      ...(result.stdout_byte_count != null ? { stdoutByteCount: result.stdout_byte_count } : {}),
      ...(result.stderr_byte_count != null ? { stderrByteCount: result.stderr_byte_count } : {}),
    };
  }

  async readFile(path: string, options: OperationOptions = {}): Promise<Buffer> {
    const result = await this.operation({ kind: 'file_read', path: guestPath(path), timeout_ms: operationTimeout(options) });
    if (result.kind !== 'file_read') throw invalidResponse();
    const data = decodeBytes(result.data, MAX_OUTPUT_BYTES);
    if (data.length < MAX_OUTPUT_BYTES) return data;
    const { kind, size } = await this.stat(path, options);
    if (kind !== 'file' || size <= MAX_OUTPUT_BYTES) return data;
    return this.download(path, options);
  }

  async writeFile(path: string, data: string | Uint8Array, options: OperationOptions = {}): Promise<void> {
    const bytes = inputBytes(data);
    if (bytes.length > MAX_WRITE_BYTES) return this.upload(guestPath(path), bytes, options);
    const result = await this.operation({ kind: 'file_write', path: guestPath(path), data: bytes.toString('base64'), timeout_ms: operationTimeout(options) });
    if (result.kind !== 'file_write' || result.byte_count !== bytes.length) throw invalidResponse();
  }

  private async upload(path: string, bytes: Buffer, options: OperationOptions): Promise<void> {
    if (bytes.length > MAX_TRANSFER_BYTES) throw new VerifyError('INVALID_ARGUMENT', `writeFile() takes at most ${MAX_TRANSFER_BYTES} bytes.`);
    const signal = this.transferSignal(options);
    this.assertOpen();
    const upload = parseComputerJson<ComputerFileUpload | null>(await this.request('POST', '/files/uploads', { size_bytes: bytes.length }, signal));
    if (!upload || typeof upload.transfer_id !== 'string' || !UUID.test(upload.transfer_id) || upload.size_bytes !== bytes.length) throw invalidResponse();
    const stored = await this.client.storage('PUT', storageUrl(upload.upload_url), bytes, signal);
    if (stored.status !== 200) throw new VerifyError('API_ERROR', `Revyl's storage refused the upload with HTTP ${stored.status}, so nothing was written; it is safe to try again. See ${this.viewerUrl}`);
    const committed = await this.request('POST', `/files/uploads/${upload.transfer_id}/commit`, { path_b64: encodeWireText(path), append: false }, signal);
    const transfer = await this.awaitTransfer('upload', committed, signal, upload.transfer_id);
    if (transfer.size_bytes != null && transfer.size_bytes !== bytes.length) throw invalidResponse();
  }

  private async download(path: string, options: OperationOptions): Promise<Buffer> {
    const signal = this.transferSignal(options);
    let created: RawResponse;
    try {
      created = await this.request('POST', '/files/downloads', { path_b64: encodeWireText(path) }, signal);
    } catch (error) {
      if (!isVerifyError(error) || error.code !== 'ACTION_UNCERTAIN') throw error;
      throw signal.aborted ? this.readStoppedWaiting(error) : new VerifyError('API_ERROR', `Revyl's answer to starting the download never arrived; reading changes nothing in the computer, so it is safe to try again. See ${this.viewerUrl}`, { cause: error });
    }
    const transfer = await this.awaitTransfer('download', created, signal);
    try {
      if (!Number.isSafeInteger(transfer.size_bytes)) throw invalidResponse();
      const response = await this.client.storage('GET', storageUrl(transfer.download_url), undefined, signal);
      if (response.status !== 200) throw new VerifyError('API_ERROR', `Revyl's storage refused the download with HTTP ${response.status}; it is safe to try again. See ${this.viewerUrl}`);
      if (response.body.length !== transfer.size_bytes) throw new VerifyError('API_ERROR', `The downloaded bytes did not match the file's size in the computer; it is safe to try again. See ${this.viewerUrl}`);
      return Buffer.from(response.body.buffer, response.body.byteOffset, response.body.length);
    } finally {
      await this.request('DELETE', `/files/downloads/${transfer.transfer_id}`, undefined, AbortSignal.timeout(30_000)).catch(() => {
        this.log("the download's staged copy was not deleted; Revyl's storage expires it after about a day");
      });
    }
  }

  private async awaitTransfer(direction: 'upload' | 'download', response: RawResponse, signal: AbortSignal, transferId?: string): Promise<ComputerFileTransfer> {
    let transfer = parseTransfer(response, direction, transferId);
    while (transfer.state === 'pending') {
      try {
        await delay(TRANSFER_POLL_MS, undefined, { signal });
        transfer = parseTransfer(await this.request('GET', `/files/${direction}s/${transfer.transfer_id}`, undefined, signal), direction, transfer.transfer_id);
      } catch (error) {
        if (direction === 'upload') throw new VerifyError('ACTION_UNCERTAIN', `The upload was still being written into the computer when writeFile() lost track of it, so the file may still change. Verify will not repeat it; check the file with stat() before you do. See ${this.viewerUrl}`, { cause: error });
        if (!signal.aborted) throw error;
        throw this.readStoppedWaiting(error);
      }
    }
    if (transfer.state === 'failed') {
      const code = transfer.error_code ?? 'unknown';
      const [verifyCode, why] = TRANSFER_ERRORS[code] ?? (direction === 'upload' ? ['ACTION_UNCERTAIN', "its outcome is unknown; check the file before you try again"] : ['API_ERROR', 'nothing in the computer changed; it is safe to try again']);
      throw new VerifyError(verifyCode, `Computer file ${direction} failed (${code}): ${why}. See ${this.viewerUrl}`);
    }
    return transfer;
  }

  private readStoppedWaiting(cause: unknown): VerifyError {
    return new VerifyError('TIMEOUT', `The file was still being copied out of the computer when readFile() stopped waiting; nothing in the computer changed. Pass a larger timeout. See ${this.viewerUrl}`, { cause });
  }

  private transferSignal(options: OperationOptions): AbortSignal {
    return this.observationSignal(options.timeout === undefined ? TRANSFER_WAIT_MS : operationTimeout(options));
  }

  async stat(path: string, options: OperationOptions = {}): Promise<FileStat> {
    const result = await this.operation({ kind: 'file_stat', path: guestPath(path), timeout_ms: operationTimeout(options) });
    if (result.kind !== 'file_stat' || !['file', 'directory'].includes(result.file_kind) || !Number.isSafeInteger(result.size_bytes) || result.size_bytes < 0) throw invalidResponse();
    return { kind: result.file_kind, size: result.size_bytes };
  }

  async processes(options: OperationOptions = {}): Promise<ComputerProcess[]> {
    const result = await this.operation({ kind: 'process_list', timeout_ms: operationTimeout(options) });
    if (result.kind !== 'process_list' || !Array.isArray(result.processes) || result.processes.length > 64) throw invalidResponse();
    const ids = new Set<string>();
    return result.processes.map((process) => {
      if (!process || process.handle?.computer_session_id !== this.id || !UUID.test(process.handle.handle_id) || !['running', 'exited'].includes(process.state) || (process.exit_code != null && (!Number.isInteger(process.exit_code) || process.exit_code < -255 || process.exit_code > 255)) || (process.state === 'running' && process.exit_code != null) || ids.has(process.handle.handle_id)) throw invalidResponse();
      ids.add(process.handle.handle_id);
      return { id: process.handle.handle_id, state: process.state, ...(process.exit_code != null ? { exitCode: process.exit_code } : {}) };
    });
  }

  async terminate(processId: string, options: OperationOptions = {}): Promise<void> {
    if (typeof processId !== 'string' || !UUID.test(processId)) throw new VerifyError('INVALID_ARGUMENT', 'terminate() takes a process handle id from processes(), not an OS PID.');
    const result = await this.operation({ kind: 'process_terminate', handle: { computer_session_id: this.id, handle_id: processId }, timeout_ms: operationTimeout(options) });
    if (result.kind !== 'process_terminate' || result.termination !== 'confirmed') throw invalidResponse();
  }

  close(): Promise<void> {
    this.closePromise ??= (async () => {
      this.closing = true;
      this.lifetime.abort();
      const childCleanup = (async () => {
        await Promise.allSettled([...this.childStarts]);
        return Promise.allSettled([...this.children].map((child) => child.close()));
      })();
      const childDeadline = new AbortController();
      const childResults = await Promise.race([childCleanup, delay(5_000, undefined, { signal: childDeadline.signal })]);
      childDeadline.abort();
      try {
        if (!this.stopOnClose) {
          if (!childResults || childResults.some((result) => result.status === 'rejected')) throw new VerifyError('ACTION_UNCERTAIN', `Hosted child cleanup is unconfirmed; the attached computer was left running. See ${this.viewerUrl}`);
          this.log('detached; computer left running');
          return;
        }
        let report = this.parseReport(await this.request('POST', '/stop', undefined, AbortSignal.timeout(310_000)));
        const settleDeadline = Date.now() + RELEASE_SETTLE_MS;
        while (this.releaseSettling(report) && Date.now() < settleDeadline) {
          await delay(RELEASE_POLL_MS);
          report = this.parseReport(await this.request('GET', '/report', undefined, AbortSignal.timeout(30_000)));
        }
        if (this.releaseSettling(report)) {
          this.closePromise = undefined;
          throw new VerifyError('RELEASE_PENDING', `The computer is stopped, but its Mac hasn't confirmed the cleanup yet; Revyl keeps retrying it until the computer's lifetime ends. Call close() again to check. See ${this.viewerUrl}`);
        }
        if (report.release !== 'confirmed') {
          throw new VerifyError('ACTION_UNCERTAIN', `Computer stop was requested, but physical release is unconfirmed. Inspect ${this.viewerUrl}`);
        }
        if (!['stopped', 'failed', 'owner_lost'].includes(report.state)) throw invalidResponse();
        if (!childResults || childResults.some((result) => result.status === 'rejected')) this.log('a child stop was unconfirmed before the parent was released');
        this.log('closed');
      } catch (error) {
        if (this.stopOnClose && isVerifyError(error) && error.code === 'ACTION_UNCERTAIN') {
          const message = `${error.message} A possible cause is that no computer could be assigned. ${COMPUTER_AVAILABILITY}`;
          this.log(`close failed (ACTION_UNCERTAIN); ${message}`);
          throw new VerifyError('ACTION_UNCERTAIN', message, { cause: error });
        }
        this.log(`close failed (${isVerifyError(error) ? error.code : 'API_ERROR'}); inspect ${this.viewerUrl}`);
        throw error;
      } finally {
        untrackSession(this);
      }
    })();
    return this.closePromise;
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  private releaseSettling(report: ComputerReport): boolean {
    return report.state === 'stopped' && report.release === 'unknown' && this.expiresAtMs !== undefined && Date.now() < this.expiresAtMs;
  }

  private async operation(command: ComputerCommand, allowNonzero = false): Promise<ComputerResult> {
    this.assertOpen();
    const requestId = randomUUID();
    const operationId = computerOperationId(this.id, requestId);
    let wireCommand: unknown = command;
    if (command.kind === 'exec') {
      const { argv, ...fields } = command;
      wireCommand = { ...fields, argv_b64: argv.map(encodeWireText) };
    } else if (command.kind === 'file_read' || command.kind === 'file_write' || command.kind === 'file_stat') {
      const { path, ...fields } = command;
      wireCommand = { ...fields, path_b64: encodeWireText(path) };
    }
    let response: RawResponse;
    try {
      response = await this.request('POST', '/operations', { computer_session_id: this.id, request_id: requestId, command: wireCommand }, this.observationSignal(310_000));
    } catch (error) {
      throw isVerifyError(error) && error.code === 'ACTION_UNCERTAIN' ? await this.closedByClose(error) : error;
    }
    const signal = this.observationSignal(310_000);
    try {
      for (;;) {
        if (signal.aborted) throw signal.reason;
        if (response.status !== 202) {
          const body = parseComputerJson<ComputerCommandResponse>(response);
          if (body?.computer_session_id !== this.id || body.operation_id !== operationId || !['recorded', 'pending', 'failed'].includes(body.evidence) || !body.execution) throw invalidResponse();
          const execution = body.execution;
          if (execution.outcome === 'succeeded' || (execution.outcome === 'failed' && execution.error_code === 'exec_nonzero' && allowNonzero)) {
            const result = execution.result;
            if (!result || result.kind !== command.kind || (execution.outcome === 'succeeded' && result.kind === 'exec' && result.exit_code !== 0) || (execution.outcome === 'failed' && result.kind === 'exec' && result.exit_code === 0)) throw invalidResponse();
            if (body.evidence !== 'recorded') this.log(`operation ${operationId}: execution observed, report evidence ${body.evidence}`);
            return result;
          }
          if (execution.outcome === 'failed') {
            if (execution.error_code === 'exec_nonzero' && (execution.result?.kind !== 'exec' || !Number.isInteger(execution.result.exit_code) || execution.result.exit_code === 0 || command.kind !== 'exec')) throw invalidResponse();
            const code = { exec_nonzero: 'COMMAND_FAILED', not_found: 'NOT_FOUND', access_denied: 'ACCESS_DENIED' }[execution.error_code] as VerifyErrorCode | undefined;
            if (!code) throw invalidResponse();
            throw new VerifyError(code, `Computer ${command.kind} failed (${execution.error_code}${execution.result ? `, exit code ${execution.result.exit_code}` : ''}). See ${this.viewerUrl}`);
          }
          if (execution.outcome === 'timed_out') {
            if (execution.termination === 'unknown') throw new VerifyError('ACTION_UNCERTAIN', `Computer ${command.kind} timed out; termination is unconfirmed. Verify will not repeat it. See ${this.viewerUrl}`);
            if (execution.termination !== 'confirmed' || (execution.queued != null && typeof execution.queued !== 'boolean')) throw invalidResponse();
            if (execution.queued) throw new VerifyError('NOT_STARTED', `Computer ${command.kind} never started: the computer stayed busy with other operations for its whole timeout, so nothing ran. It is safe to retry, with a longer timeout or after the running command ends. See ${this.viewerUrl}`);
            throw new VerifyError('TIMEOUT', `Computer ${command.kind} timed out; termination was confirmed. See ${this.viewerUrl}`);
          }
          if (execution.outcome !== 'unknown') throw invalidResponse();
          throw new VerifyError('ACTION_UNCERTAIN', `Computer ${command.kind} outcome is unconfirmed. Verify will not repeat it. Inspect operation ${operationId} at ${this.viewerUrl}`);
        }
        if (parseComputerJson<unknown>(response) !== null) throw invalidResponse();
        await delay(2_000, undefined, { signal });
        response = await this.request('GET', `/operations/${operationId}`, undefined, signal);
      }
    } catch (error) {
      if (signal.aborted) throw await this.closedByClose(new VerifyError('ACTION_UNCERTAIN', `Computer operation ${operationId} stopped being observed; its outcome is unconfirmed. See ${this.viewerUrl}`));
      throw error;
    }
  }

  private async closedByClose(interrupted: VerifyError): Promise<VerifyError> {
    const closed = this.closing && this.stopOnClose ? this.closePromise : undefined;
    if (!closed) return interrupted;
    try {
      await closed;
    } catch {
      return interrupted;
    }
    return new VerifyError('SESSION_ENDED', `The computer was closed by close(), so the command was stopped: Revyl confirmed the computer's stop and release. See ${this.viewerUrl}`);
  }

  protected async request(method: 'GET' | 'POST' | 'DELETE', suffix: string, body: unknown, callSignal: AbortSignal, timeoutMs?: number): Promise<RawResponse> {
    let signal = callSignal;
    const path = `/api/v1/computer-runs${suffix === '' ? '' : `/${this.id}${suffix}`}`;
    let response: RawResponse;
    let profileDeadline: number | undefined;
    for (let attempt = 0; ; attempt += 1) {
      try {
        response = await this.client.send(method, path, { body, signal, timeoutMs: timeoutMs ?? (suffix === '/stop' || suffix.startsWith('/operations') || (method === 'POST' && suffix.startsWith('/files/')) ? 310_000 : 30_000), retry: method === 'GET' && suffix !== '/screen/screenshot', headers: suffix === '/operations' ? { Prefer: 'respond-async' } : undefined });
      } catch (error) {
        if (suffix === '/screen/actions') throw new VerifyError('ACTION_UNCERTAIN', `The screen action may have happened: Revyl's answer never arrived. Verify will not repeat it; take a screenshot() to check before you do. See ${this.viewerUrl}`);
        if (method === 'POST' || suffix.startsWith('/operations/')) throw new VerifyError('ACTION_UNCERTAIN', `Computer request outcome is unconfirmed. Verify will not repeat it. See ${this.viewerUrl}`);
        if (isVerifyError(error)) throw new VerifyError(error.code, `Could not read the computer state. See ${this.viewerUrl}`);
        throw error;
      }
      if (!isProfileRunning(response)) break;
      if (profileDeadline === undefined) {
        profileDeadline = Date.now() + this.startTimeoutMs;
        signal = this.observationSignal(this.startTimeoutMs);
      }
      const waitMs = Math.min(1_000 * 2 ** attempt, 5_000);
      const stillRunning = () => new VerifyError('TIMEOUT', `The ${this.target} computer's session profile${this.options.profile?.name ? ` ${this.options.profile.name}` : ''} is still running, so Revyl refused this call without running it (session_profile_running), and Verify stopped waiting at its timeout. Wait for the profile to finish, then try again. See ${this.viewerUrl}`, { httpStatus: 409 });
      if (Date.now() + waitMs > profileDeadline || signal.aborted) throw stillRunning();
      await delay(waitMs, undefined, { signal }).catch(() => {
        throw stillRunning();
      });
    }
    if (response.status >= 200 && response.status < 300) return response;
    const blocked = edgeBlockedError(response);
    if (blocked) throw blocked;
    const profileRefusal = suffix === '' && method === 'POST' && this.options.profile ? profileRefusalError(response, this.options.profile, this.platform) : undefined;
    if (profileRefusal) throw profileRefusal;
    if (suffix === '/recording' && response.status === 404 && responseErrorCode(response) === 'recording_unavailable') return response;
    const detail = responseRefusalReason(response) ?? responseDetail(response);
    if (suffix.startsWith('/files/') && (response.status === 405 || (response.status === 404 && detail === 'Not Found'))) throw new VerifyError('NOT_AVAILABLE_ON_PLATFORM', `This Revyl backend has no file transfer API, so it can't write more than ${MAX_WRITE_BYTES} bytes or read more than ${MAX_OUTPUT_BYTES} bytes of a file in a computer; nothing was transferred. Keep each writeFile() to ${MAX_WRITE_BYTES} bytes or less, or fetch a large file from inside the computer with exec(). See ${this.viewerUrl}`, { reason: 'file_transfer_unsupported', httpStatus: response.status });
    const refusal = { reason: responseRefusalReason(response), httpStatus: response.status };
    const reason = detail && ERROR_CODES.has(detail) ? detail : `HTTP ${response.status}`;
    if (suffix === '/screen/screenshot') {
      let raw: { detail?: unknown; message?: unknown; error?: unknown } | null = null;
      try { raw = JSON.parse(new TextDecoder().decode(response.body)); } catch {}
      const code = raw?.detail ?? raw?.message ?? raw?.error;
      if ((code === 'screen_unavailable' && (response.status === 409 || response.status === 503)) || (code === 'screen_starting' && response.status === 409)) return response;
    }
    const upgrade = detail === 'computer_not_enabled' ? macUpgradeMessage(response) : undefined;
    if (upgrade) throw new VerifyError('NOT_AVAILABLE_ON_PLATFORM', `${upgrade} See ${this.viewerUrl}`, { reason: 'upgrade_required', httpStatus: response.status });
    if (detail === 'computer_not_enabled' || (response.status === 503 && detail === 'runtime_unavailable')) {
      throw new VerifyError('NOT_AVAILABLE_ON_PLATFORM', `Revyl refused the computer request (${detail}). ${COMPUTER_AVAILABILITY} See ${this.viewerUrl}`, refusal);
    }
    if (response.status === 429 && detail === 'computer_limit') throw new VerifyError('COMPUTER_LIMIT', `${COMPUTER_CAPACITY} See ${this.viewerUrl}`, refusal);
    if (response.status === 429 && detail === 'computer_long_limit') throw new VerifyError('COMPUTER_LIMIT', `Revyl refused a lifetime over 2 hours: the organization already has 2 computers running longer than 2 hours (computer_long_limit). Ask for 2 hours or less, or stop one of them. See ${this.viewerUrl}`, refusal);
    if ((suffix === '' || suffix === '/extend') && method === 'POST' && response.status === 409 && detail === 'lifetime_unsupported') throw lifetimeUnsupportedError(response, suffix === '/extend');
    if (suffix === '' && method === 'POST' && detail === 'inference_not_enabled') throw new VerifyError('NOT_AVAILABLE_ON_PLATFORM', `Local inference needs a paid Revyl plan, so this API key's organization can't use it (inference_not_enabled). Upgrade the organization's plan, or open the Mac without inference: open({ platform: 'mac' }).`, { reason: 'inference_not_enabled', httpStatus: response.status });
    if (suffix === '' && method === 'POST' && detail === 'inference_unavailable') throw new VerifyError('NOT_AVAILABLE_ON_PLATFORM', `No Mac with its own vision model is up to take this computer right now (inference_unavailable), so nothing was started. Try again later, or open the Mac without inference: open({ platform: 'mac' }).`, { reason: 'inference_unavailable', httpStatus: response.status });
    if (suffix === '/steps') {
      if (detail === 'step_engine_unavailable') throw new VerifyError('NOT_AVAILABLE_ON_PLATFORM', this.inferenceRequested
        ? `This Mac's own vision model isn't answering right now (step_engine_unavailable), so the step didn't run. computer.inference shows whether it is ready; try again shortly. See ${this.viewerUrl}`
        : `This computer has no vision model of its own (step_engine_unavailable), so the step didn't run. ${NO_MODEL} To click or type by description on any Mac, use tap({ target }) and type({ target }, text). See ${this.viewerUrl}`, { reason: 'step_engine_unavailable', httpStatus: response.status });
      if (detail === 'step_engine_busy') throw new VerifyError('SESSION_BUSY', `This Mac's vision model is busy with another step (step_engine_busy), so the step didn't run. Run one step at a time on a computer, and try again in a few seconds. See ${this.viewerUrl}`, refusal);
      if (detail === 'screen_control_held') throw new VerifyError('SESSION_BUSY', `The step didn't run: someone else is controlling this computer's screen in the viewer (screen_control_held). Try again after they release it; control frees itself after 2 minutes without input. See ${this.viewerUrl}`, refusal);
    }
    if (response.status === 409 && detail === 'extend_unsupported') throw new VerifyError('NOT_AVAILABLE_ON_PLATFORM', `This computer's host can't extend its lifetime (extend_unsupported); its expiry is unchanged. See ${this.viewerUrl}`, refusal);
    if (suffix === '/screen/actions') {
      if (response.status === 422 && detail === 'screen_point_outside') return response;
      if (response.status === 409 && detail === 'screen_starting') return response;
      if (detail === 'screen_target_not_found') throw new VerifyError('ACTION_FAILED', `Nothing was clicked: Revyl could not find the described target on the screen (screen_target_not_found). Take a screenshot() and pass a point to tap({ x, y }). See ${this.viewerUrl}`, refusal);
      if (detail === 'screen_target_unavailable') throw new VerifyError('API_ERROR', `Nothing was clicked: Revyl could not look up the described target just now (screen_target_unavailable). It is safe to try again. See ${this.viewerUrl}`, refusal);
      if (detail === 'screen_control_held') throw new VerifyError('SESSION_BUSY', `Nothing happened: someone else is controlling this computer's screen in the viewer (screen_control_held). Try again after they release it; control frees itself after 2 minutes without input. See ${this.viewerUrl}`, refusal);
      if (detail === 'screen_input_uncertain' || detail === 'screen_unavailable' || detail === 'screen_input_unavailable') throw new VerifyError('ACTION_UNCERTAIN', `The screen action may have happened (${detail}). Verify will not repeat it; take a screenshot() to check before you do. See ${this.viewerUrl}`, refusal);
      if (response.status === 403) throw new VerifyError('AUTH_REJECTED', `Revyl refused the screen action (forbidden). The API key's owner needs the Member role or above in the organization, and CI runner keys can't control the screen yet. See ${this.viewerUrl}`, refusal);
      if (response.status === 503 && detail === 'authentication_unavailable') throw new VerifyError('API_ERROR', `Nothing happened: Revyl could not confirm your access just now (authentication_unavailable). It is safe to try again. See ${this.viewerUrl}`, refusal);
      if (detail === 'screen_text_unsupported') throw new VerifyError('INVALID_ARGUMENT', `Nothing was typed: this computer can't type some of these characters (screen_text_unsupported). See ${this.viewerUrl}`, refusal);
      if (detail === 'screen_control_lost') throw new VerifyError('SESSION_BUSY', `Nothing happened: control of this computer's screen changed hands before the action was sent (screen_control_lost). Try again; if someone is controlling the screen in the viewer, wait until they release it, which happens on its own after 2 minutes without input. See ${this.viewerUrl}`, refusal);
      if (detail === 'screen_key_unsupported') throw new VerifyError('INVALID_ARGUMENT', `Nothing was pressed: this computer can't press that key (screen_key_unsupported). Use a key pressKey() lists in the docs, or typeFocused() for a printable character. See ${this.viewerUrl}`, refusal);
    }
    let code: keyof typeof REFUSAL_NEXT_STEPS = 'API_ERROR';
    if (response.status === 401 || response.status === 403) code = 'AUTH_REJECTED';
    else if (detail === 'run_closed') code = 'SESSION_ENDED';
    else if (detail === 'inaccessible' || detail === 'invalid_handle') code = 'NOT_FOUND';
    else if (detail === 'operation_not_found' || detail === 'owner_unavailable') code = 'ACTION_UNCERTAIN';
    else if (detail === 'invalid_request' || response.status === 422) code = 'INVALID_ARGUMENT';
    else if (detail === 'start_failed') code = 'SESSION_START_FAILED';
    else if (response.status === 409 || detail === 'operation_limit') code = 'SESSION_BUSY';
    else if (suffix.startsWith('/operations/') && response.status >= 500) code = 'ACTION_UNCERTAIN';
    else if (method === 'POST' && (response.status >= 500 || response.status < 400)) code = 'ACTION_UNCERTAIN';
    let next = REFUSAL_NEXT_STEPS[code];
    if (suffix === '/screen/actions' && code === 'ACTION_UNCERTAIN') next = 'The screen action may have happened. Verify will not repeat it; take a screenshot() to check before you do.';
    else if (suffix === '/screen/actions' && code === 'INVALID_ARGUMENT') next = 'Part of the screen action may have run, so take a screenshot() to check the screen before you try again.';
    else if (code === 'ACTION_UNCERTAIN' && method === 'GET' && !suffix.startsWith('/operations/')) next = 'Nothing on the computer changed; it is safe to try again.';
    throw new VerifyError(code, `Revyl refused the computer request (${reason}). ${next} See ${this.viewerUrl}`, refusal);
  }

  private async act(action: Record<string, unknown>, timeoutMs = 30_000): Promise<RawResponse> {
    this.assertOpen();
    const signal = this.observationSignal(timeoutMs);
    const deadlineMs = Date.now() + 30_000;
    for (;;) {
      const response = await this.request('POST', '/screen/actions', { action, screenshot: false }, signal, timeoutMs);
      if (response.status !== 409) return response;
      const retryAfter = Number(response.headers.get('retry-after'));
      const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 60) * 1_000 : 1_000;
      const seconds = Math.ceil(waitMs / 1_000);
      const starting = new VerifyError('SESSION_BUSY', `Nothing happened: the computer's screen is still starting (screen_starting). Try again in ${seconds} second${seconds === 1 ? '' : 's'}. See ${this.viewerUrl}`, { httpStatus: 409 });
      if (Date.now() + waitMs >= deadlineMs) throw starting;
      try {
        await delay(waitMs, undefined, { signal });
      } catch {
        this.assertOpen();
        throw starting;
      }
      this.assertOpen();
    }
  }

  protected parseReport(response: RawResponse): ComputerReport {
    const report = parseComputerJson<ComputerReport>(response);
    if (!report || report.computer_session_id !== this.id || !STATES.has(report.state)) throw invalidResponse();
    if (report.expires_at != null) this.expiresAtMs = Math.max(parseTimestamp(report.expires_at).getTime(), this.expiresAtMs ?? -Infinity);
    if (report.inference === 'ready' || report.inference === 'unavailable' || report.inference === 'unknown') {
      this.inferenceRequested = true;
      this.inferenceReadiness = report.inference;
    }
    return report;
  }

  private assertOpen(): void {
    if (this.closing || this.closed || (this.expiresAtMs !== undefined && Date.now() >= this.expiresAtMs)) throw new VerifyError('SESSION_ENDED', `The ${this.target} computer was closed or expired.`);
  }

  private observationSignal(timeoutMs: number): AbortSignal {
    const remainingMs = this.expiresAtMs === undefined ? timeoutMs : Math.min(timeoutMs, this.expiresAtMs - Date.now());
    return AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(Math.max(0, remainingMs))]);
  }

  private unavailable(method: string): Promise<never> {
    return Promise.reject(new VerifyError('NOT_AVAILABLE_ON_PLATFORM', `${method}() is not available on computers. ${SCREEN_CALLS} See ${this.viewerUrl}`));
  }

  protected log(line: string): void {
    this.options.log?.(`${this.target}: ${line}`);
  }
}

/** Revyl's 409 lifetime_unsupported refusal, naming the longest timeoutMs it accepts when it says. */
export function lifetimeUnsupportedError(response: RawResponse, extend = false): VerifyError {
  let max: unknown;
  try { max = (JSON.parse(new TextDecoder().decode(response.body)) as { max_timeout_seconds?: unknown } | null)?.max_timeout_seconds; } catch {}
  const fix = typeof max === 'number' && Number.isInteger(max) && max > 0 ? `timeoutMs of at most ${max * 1_000}` : 'a shorter timeoutMs';
  const message = extend ? `Revyl can't extend this computer that long (lifetime_unsupported); pass ${fix} to extend().` : `No host can keep this computer running that long (lifetime_unsupported); pass ${fix}.`;
  return new VerifyError('NOT_AVAILABLE_ON_PLATFORM', message, { reason: 'lifetime_unsupported', httpStatus: response.status });
}

export function computerOperationId(sessionId: string, requestId: string): string {
  const hash = createHash('sha1').update(Buffer.from(sessionId.replaceAll('-', ''), 'hex')).update(requestId).digest();
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function operationTimeout(options: OperationOptions): number {
  const timeout = options.timeout ?? 30_000;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 300_000) throw new VerifyError('INVALID_ARGUMENT', 'Computer operation timeout must be an integer from 1 to 300000 ms.');
  return timeout;
}

function encodeWireText(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64').replaceAll('+', '-').replaceAll('/', '_');
}

function guestPath(path: string): string {
  if (typeof path !== 'string' || !path || Buffer.byteLength(path) > 1024 || path.split('/').some((part) => ['', '.', '..'].includes(part)) || /[\x00-\x1f\x7f\\:]/.test(path)) throw new VerifyError('INVALID_ARGUMENT', 'Computer paths must be workspace-relative, without empty, dot, parent, backslash, colon, or control-character components.');
  return path;
}

function inputBytes(value: string | Uint8Array): Buffer {
  if (typeof value !== 'string' && !(value instanceof Uint8Array)) throw new VerifyError('INVALID_ARGUMENT', 'Computer input must be a string or Uint8Array.');
  return Buffer.from(value);
}

function decodeBytes(value: unknown, maxBytes: number): Buffer {
  if (typeof value !== 'string' || value.length > Math.ceil(maxBytes / 3) * 4 || value.length % 4 !== 0 || !/^[a-zA-Z0-9+/_-]*={0,2}$/.test(value)) throw invalidResponse();
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length > maxBytes || bytes.toString('base64') !== value.replaceAll('-', '+').replaceAll('_', '/')) throw invalidResponse();
  return bytes;
}

function parseTransfer(response: RawResponse, direction: 'upload' | 'download', transferId?: string): ComputerFileTransfer {
  const raw = parseComputerJson<ComputerFileTransfer | null>(response);
  if (!raw || raw.direction !== direction || typeof raw.transfer_id !== 'string' || !UUID.test(raw.transfer_id) || (transferId !== undefined && raw.transfer_id !== transferId) || !['pending', 'succeeded', 'failed'].includes(raw.state) || (raw.size_bytes != null && (!Number.isSafeInteger(raw.size_bytes) || raw.size_bytes < 0))) throw invalidResponse();
  return raw;
}

function storageUrl(value: unknown): string {
  let url: URL;
  try {
    url = new URL(String(value));
  } catch {
    throw invalidResponse();
  }
  if (typeof value !== 'string' || url.username || url.password || !(url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) throw invalidResponse();
  return value;
}

function isProfileRunning(response: RawResponse): boolean {
  if (response.status !== 409) return false;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(response.body)) as { code?: unknown; detail?: unknown } | null;
    return parsed?.code === 'session_profile_running' || parsed?.detail === 'session_profile_running';
  } catch {
    return false;
  }
}

function invalidResponse(): VerifyError {
  return new VerifyError('API_ERROR', 'Revyl returned an invalid computer response.');
}

function parseTimestamp(value: unknown): Date {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(Date.parse(value))) throw invalidResponse();
  const calendarTime = new Date(`${value.slice(0, 19)}Z`);
  if (!Number.isFinite(calendarTime.getTime()) || calendarTime.toISOString().slice(0, 19) !== value.slice(0, 19)) throw invalidResponse();
  return new Date(value);
}

function parseComputerJson<T>(response: RawResponse): T {
  try {
    return JSON.parse(new TextDecoder().decode(response.body)) as T;
  } catch {
    throw invalidResponse();
  }
}
