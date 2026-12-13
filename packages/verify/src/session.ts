import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { domainToUnicode } from 'node:url';
import { inspect } from 'node:util';
import {
  RevylClient,
  apiError,
  edgeBlockedError,
  parseJson,
  responseDetail,
  responseErrorCode,
  responseRefusalReason,
  sessionViewerUrl,
  type RawResponse,
} from './api/client.js';
import type {
  ComputerInferenceReadiness,
  LiveStepResult,
  LiveStepType,
  Platform,
  StartDeviceRequest,
  StartDeviceResponse,
  StepAccepted,
  StepStatus,
  WorkerActionResult,
  WorkerHealth,
} from './api/types.js';
import { trackSession, untrackSession } from './cleanup.js';
import { checkoutDirectory, detectGitMetadata, missingBranchNotice, profileFailedError, profileNotReportedError, reportedSessionProfile, withRepositoryRetry, type ReportedSessionProfile, type SessionBranch, type SessionProfilePlan } from './session-profile.js';
import type { HostedTargetConfig, ResolvedDeviceTarget } from './config.js';
import { VerifyError, errorMessage, isVerifyError } from './errors.js';
import { screenFingerprint } from './screen-readiness.js';
import { WEB_KEYS, checkKey, runLocalStep, type DeviceAction, type Key, type KeyModifier, type LocalAgent, type Location, type ModelRun, type Point, type SwipeDirection } from './agent/loop.js';
import { chooseAgent, type ModelOption } from './agent/providers.js';

const POLL_INTERVAL_MS = 2_000;
const DEVICE_CONNECT_TIMEOUT_MS = 90_000;
const APP_READY_TIMEOUT_MS = 30_000;
const STEP_POLL_BASE_MS = 500;
const STEP_POLL_MAX_MS = 5_000;
// Revyl can briefly answer a just-accepted step's status with 404 "Live step not found" before its run is listed.
const LIVE_STEP_GRACE_MS = 10_000;
const LIVE_STEP_NOT_FOUND = /^live step not found/i;
const STEP_CANCEL_TIMEOUT_MS = 5_000;
const MAX_STEP_TEXT_LENGTH = 4_000;
const ENDED_STATUSES = new Set(['completed', 'failed', 'cancelled', 'timeout', 'stopping']);
export const FINAL_STATUSES: ReadonlySet<string> = new Set(['completed', 'failed', 'cancelled', 'timeout']);
const REPORT_SETTLE_MS = 5_000;
const STEP_TERMINAL_STATUSES = new Set(['completed', 'failed']);
const SESSION_NOT_RUNNING = /session is (not running|not active|stopping)/i;
const UNCERTAIN_ERROR_CODES = new Set(['request_timeout', 'connection_closed', 'protocol_error']);
const CDP_SESSION_NOT_FOUND = 'Session not found';
export const CDP_WEB_ONLY = 'cdp() is available only on web sessions. On iOS and Android, use instruction(), validation(), screenshot() and exact actions such as tap(); a Mac computer has no browser CDP endpoint, so use exec() and screenshot().';
const WEB_TARGET_ERRORS = new Set(['stale_target', 'target_unstable', 'invalid_coordinates', 'target_not_found', 'unsupported_web_element', 'invalid_action', 'grounding_failed', 'password_field_required', 'password_focus_changed']);

export type StepType = LiveStepType;

/** The outcome of one instruction, validation or extract, as Revyl's agent reported it. */
export interface StepResult {
  type: StepType;
  text: string;
  passed: boolean;
  /** What extract() read off the screen. Extract steps only. */
  value?: string;
  /** Revyl's explanation, or your model's when the step ran on a local agent. */
  reason?: string;
  durationMs: number;
  /**
   * Who answered, when Revyl says: 'local' is the vision model on the Revyl computer the step ran on or inside
   * (open({ platform: 'mac', inference: true })), 'hosted' is Revyl's hosted model.
   */
  engine?: 'local' | 'hosted';
  /** Present when the step ran on your model: its name, grounding, turns and token use. */
  model?: ModelRun;
}

export interface ExtractOptions {
  /** Milliseconds before the step is cancelled. Defaults to stepTimeout from the config, or 180000. */
  timeout?: number;
}

export interface StepOptions {
  /** Milliseconds before the step is cancelled. Defaults to stepTimeout from the config, or 180000. */
  timeout?: number;
  /** Runs this step on your model, such as 'anthropic/claude-sonnet-5-5', instead of Revyl's agent. Overrides the model passed to open(). */
  model?: ModelOption;
  /** Runs this step on a custom agent from localAgent(). Overrides the one passed to open(); pass model or agent, not both. */
  agent?: LocalAgent;
}

export interface ValidationOptions extends StepOptions {
  /** Return a failed result instead of throwing VALIDATION_FAILED. */
  soft?: boolean;
}

/** Options every tap, doubleTap, longPress, type, typeFocused, swipe, drag and pressKey takes. */
export interface ActionOptions {
  /**
   * Wait for the screen to settle before the call returns. Defaults to true. On web the runtime otherwise waits up to
   * about 6 seconds after each action for the page to stop changing; false returns as soon as the input is sent, so the
   * screen may not show the result yet. iOS, Android and computers don't wait, so false changes nothing there.
   */
  settle?: boolean;
}

export interface OperationOptions {
  /** Milliseconds Revyl lets the operation run on the computer, up to 300000. Defaults to 30000. */
  timeout?: number;
}

export interface ExecOptions extends OperationOptions {
  /** Throw COMMAND_FAILED when the command exits non-zero. Defaults to true; false returns the result instead. */
  check?: boolean;
  /** Bytes sent to the command's standard input. */
  stdin?: string | Uint8Array;
}

/** The outcome of a command run on a computer. Revyl keeps the first 1 MiB of stdout and stderr together. */
export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** True when Revyl kept only the first 1 MiB of stdout and stderr combined. */
  outputTruncated: boolean;
  /** Bytes the command wrote to stdout, including any Revyl didn't keep, when Revyl says. */
  stdoutByteCount?: number;
  /** Bytes the command wrote to stderr, including any Revyl didn't keep, when Revyl says. */
  stderrByteCount?: number;
}

export interface FileStat {
  kind: 'file' | 'directory';
  size: number;
}

/** A process a command on this computer started. Its id is Revyl's handle, not a PID. */
export interface ComputerProcess {
  id: string;
  state: 'running' | 'exited';
  exitCode?: number;
}

export interface ComputerRecording {
  url: string;
  durationSeconds?: number;
  startedAt?: Date;
}

/**
 * A Chrome DevTools Protocol browser endpoint for a web session, from cdp(). The url is a credential: it works for one
 * connection and expires at expiresAt, 60 seconds after cdp() returned it. Don't log it or store it.
 */
export interface CDPEndpoint {
  /** The CDP browser websocket URL, for chromium.connectOverCDP(url) or puppeteer.connect({ browserWSEndpoint: url }). */
  url: string;
  /** When the url stops accepting a connection. */
  expiresAt: Date;
}

class IssuedCDPEndpoint implements CDPEndpoint {
  constructor(readonly url: string, readonly expiresAt: Date) {}

  [inspect.custom](): string {
    return `CDPEndpoint { url: '[redacted]', expiresAt: ${this.expiresAt.toISOString()} }`;
  }
}

/**
 * One live Revyl session: a cloud browser, an iOS or Android device, or a computer.
 * A call the session's platform does not offer throws NOT_AVAILABLE_ON_PLATFORM.
 */
export interface Session {
  readonly platform: Platform;
  /** The target name: its key in verify.config.ts, or the platform for a target passed inline. */
  readonly target: string;
  /** Revyl's session id. */
  readonly id: string;
  /** The live view of the session in Revyl, and its recording and report once it ends. */
  readonly viewerUrl: string;
  /** Every instruction, validation and extract run on this session, in order. */
  readonly steps: StepResult[];
  readonly closed: boolean;
  readonly expiresAt?: Date;
  /** A computer's recording after close(), waiting until Revyl has saved it; null when none was saved within timeoutMs (default 15 minutes). Computers only. */
  recording(options?: { timeoutMs?: number }): Promise<ComputerRecording | null>;
  /** Asks Revyl's agent to do something on the app. Browsers and devices; on a computer, use tap({ target }) or type({ target }, text). */
  instruction(text: string, options?: StepOptions): Promise<StepResult>;
  /** Asks whether something holds on screen. Every platform; a Mac computer needs open({ platform: 'mac', inference: true }). */
  validation(text: string, options?: ValidationOptions): Promise<StepResult>;
  /** Reads a value off the screen, such as "the order number", and returns it as result.value. Every platform; a Mac computer needs open({ platform: 'mac', inference: true }). */
  extract(text: string, options?: ExtractOptions): Promise<StepResult>;
  /** A PNG of the screen right now, also written to path when given. */
  screenshot(options?: { path?: string }): Promise<Uint8Array>;
  /** Runs a program with its arguments, not a shell line. Computers only. */
  exec(argv: string[], options?: ExecOptions): Promise<ExecResult>;
  /** A file's bytes, by a path relative to the computer's workspace; a file over 1 MiB, up to 1 GiB, comes through Revyl's file transfer API. Computers only. */
  readFile(path: string, options?: OperationOptions): Promise<Buffer>;
  /** Writes up to 1 GiB to a file, by a path relative to the computer's workspace; data over 64 KiB goes through Revyl's file transfer API. Computers only. */
  writeFile(path: string, data: string | Uint8Array, options?: OperationOptions): Promise<void>;
  /** Whether a path is a file or a directory, and its size. Computers only. */
  stat(path: string, options?: OperationOptions): Promise<FileStat>;
  /** The processes commands on this computer started. Computers only. */
  processes(options?: OperationOptions): Promise<ComputerProcess[]>;
  /** Stops a process from processes(). Computers only. */
  terminate(processId: string, options?: OperationOptions): Promise<void>;
  /** Stops the session on Revyl. Safe to call more than once. */
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

export interface OpenedSession extends Session {
  /**
   * The session's metadata from Revyl. After close(), waits up to 5 seconds for a final status: completed, failed, cancelled or timeout.
   * To read a session's outcome and steps after this process exits, call report(session.id) from the package.
   */
  report(): Promise<Record<string, unknown>>;
  navigate(url: string): Promise<void>;
  open(target: HostedTargetConfig): Promise<OpenedSession>;
  /**
   * A Chrome DevTools Protocol endpoint for this web session's browser, to attach Playwright, Puppeteer or chromedp while
   * instruction() and validation() keep working. Each connection needs a fresh url: it works once and expires after 60 seconds. Web only.
   */
  cdp(): Promise<CDPEndpoint>;
  /**
   * Computers opened with { inference: true } only: whether the Mac's own vision model answered when Verify last read the
   * computer's report (at open and on each report()): 'ready', 'unavailable' or 'unknown'. Undefined everywhere else.
   */
  readonly inference?: ComputerInferenceReadiness;
  /** Keeps the computer running at least timeoutMs (whole seconds, at least 60000) from now, up to Revyl's maximum lifetime after it started (24 hours today). Never shortens it. Computers only. */
  extend(timeoutMs: number): Promise<void>;
  /**
   * Taps a point in screenshot pixels, or an element Revyl locates from a description. Returns the point tapped, in screenshot pixels.
   * On web, { settle: false } returns without waiting for the page to settle; see ActionOptions.
   */
  tap(at: Location, options?: ActionOptions): Promise<Point>;
  /** The way to type on every platform: taps a text field and types into it, clearing it first unless clear is false. Returns the point tapped. */
  type(at: Location, text: string, options?: { clear?: boolean } & ActionOptions): Promise<Point>;
  /** Types into the field that already has focus, without tapping, replacing its content unless clear is false. Web and computers, where clear must be false; on iOS and Android, use type({ target }, text). */
  typeFocused(text: string, options?: { clear?: boolean } & ActionOptions): Promise<void>;
  /** Double-taps a point in screenshot pixels, or an element Revyl locates from a description. Returns the point, in screenshot pixels. Browsers and devices only. */
  doubleTap(at: Location, options?: ActionOptions): Promise<Point>;
  /** Presses and holds a point or element for duration milliseconds (1 to 5000, default 1500). Returns the point, in screenshot pixels. Browsers and devices only. */
  longPress(at: Location, options?: { duration?: number } & ActionOptions): Promise<Point>;
  /** Swipes from a point or the screen's center. 'up' moves the finger up, which scrolls content down. Browsers and devices only. */
  swipe(direction: SwipeDirection, options?: { from?: Location } & ActionOptions): Promise<void>;
  /** Presses at one point or element, moves to another and releases. Browsers and devices only. */
  drag(from: Location, to: Location, options?: ActionOptions): Promise<void>;
  /** Presses a key on the focused element. iOS and Android take 'enter' and 'backspace'; Web and Mac computers also take the other Key names, and modifiers, with which a lowercase letter or digit also works. On a Mac computer 'meta' is Command. */
  pressKey(key: Key | string, options?: { modifiers?: KeyModifier[] } & ActionOptions): Promise<void>;
  /** Goes back: browser history on Web, the back button on Android. Not on iOS. */
  back(): Promise<void>;
  /** Goes to the home screen on iOS and Android. Not on Web. */
  goHome(): Promise<void>;
  /** Opens a URL or deep link on a device, or loads a URL in a browser. */
  openUrl(url: string): Promise<void>;
  /** Launches an installed app by bundle ID or package name on iOS and Android, including iOS sessions opened inside a cloud Mac with computer.open(), such as launchApp('com.apple.Preferences'). Not on Web. */
  launchApp(bundleId: string): Promise<void>;
  /** Asks Revyl's grounding model where an element is on the current screen, in screenshot pixels. Browsers and devices only. */
  locate(target: string): Promise<Point>;
  /** The screenshot's size in pixels, the space every coordinate uses. */
  screenSize(): Promise<{ width: number; height: number }>;
}

export interface SessionOptions {
  stepTimeout: number;
  log: ((line: string) => void) | undefined;
  appUrl?: string;
  agent?: LocalAgent;
  /** The session profile to send and wait on. */
  profile?: SessionProfilePlan;
  /** The branch the target names, or the Git branch detected once for this open(); Revyl picks the build from it. */
  findBranch?: () => Promise<SessionBranch | undefined>;
  /** The repository's default branch as CI or the checkout reports it, sent with a URL registration. */
  findRepositoryDefaultBranch?: () => Promise<string | undefined>;
}

export interface HostingParent {
  id: string;
  signal: AbortSignal;
  expiresAt?: Date;
  /** Whether the hosting computer was opened with inference. */
  inference: boolean;
  register(session: Session): void;
}

/** A Revyl cloud browser or iOS or Android device. */
export class DeviceSession implements Session {
  readonly platform: Platform;
  /** The target name: its key in verify.config.ts, or the platform for a target passed inline. */
  readonly target: string;
  /** Revyl's session id. */
  readonly id: string;
  /** The live view of the session in Revyl, and its recording and report once it ends. */
  readonly viewerUrl: string;
  /** Every instruction, validation and extract run on this session, in order. */
  readonly steps: StepResult[] = [];
  private workflowRunId: string;
  private readonly appUrl: string | undefined;
  private closePromise: Promise<void> | undefined;
  private stepRunning = false;
  private parent?: HostingParent;
  private readySignal?: AbortSignal;
  private size?: { width: number; height: number };
  private sizeSource?: 'health';
  private screenshotSize?: { width: number; height: number; device: { width: number; height: number } };
  private attribution?: Record<string, string>;

  get expiresAt(): Date | undefined {
    return this.parent?.expiresAt;
  }

  private constructor(
    private readonly client: RevylClient,
    target: ResolvedDeviceTarget,
    id: string,
    workflowRunId: string,
    private readonly options: SessionOptions,
  ) {
    this.platform = target.platform;
    this.target = target.name;
    this.appUrl = target.platform === 'web' ? target.app.url : undefined;
    this.id = id;
    this.workflowRunId = workflowRunId;
    this.viewerUrl = sessionViewerUrl(id, undefined, options.appUrl, client.backendUrl);
  }

  static async start(client: RevylClient, target: ResolvedDeviceTarget, options: SessionOptions, parent?: HostingParent): Promise<DeviceSession> {
    const deadline = Math.min(Date.now() + target.startTimeout, parent?.expiresAt?.getTime() ?? Infinity);
    if (parent) return DeviceSession.startHosted(client, target, options, parent, deadline);
    if (target.platform === 'web') {
      const appId = target.app.appId ?? (await resolveWebAppId(client, target.name, target.app.url as string, target.app.name, options.log));
      const branch = target.app.buildId ? undefined : await options.findBranch?.();
      const buildId = target.app.buildId ?? (target.app.url ? await registerWebUrlBuild(client, appId, target.app.url, branch, await options.findRepositoryDefaultBranch?.(), options.log) : undefined);
      const sessionId = randomUUID();
      const request: StartDeviceRequest = {
        platform: 'web',
        session_id: sessionId,
        app_id: appId,
        ...(buildId ? { build_id: buildId } : branchFields(branch)),
        idle_timeout_seconds: target.idleTimeoutSeconds,
        web: {
          ...(target.viewport
            ? {
                viewport: {
                  width: target.viewport.width,
                  height: target.viewport.height,
                  ...(target.viewport.deviceScaleFactor ? { device_scale_factor: target.viewport.deviceScaleFactor } : {}),
                },
              }
            : {}),
          ...(target.signIn
            ? { sign_in: { path: target.signIn.path, secret_name: target.signIn.secret, ...(target.signIn.persona ? { persona: target.signIn.persona } : {}) } }
            : {}),
        },
        ...options.profile?.fields,
      };
      const response = await withRepositoryRetry(() => client.startDevice(request, undefined, options.profile, buildId ? undefined : (refused) => buildPickRefusal(refused, target, appId, branch)));
      if (response.session_id !== sessionId) {
        throw new VerifyError(
          'SESSION_START_FAILED',
          `Revyl did not start the ${webSessionLabel(target.name)}: ${withoutAppHost(response.error ?? response.message ?? 'the start was not acknowledged', target.app.url)}`,
        );
      }
      const session = new DeviceSession(client, target, sessionId, response.workflow_run_id ?? '', options);
      await session.untilReady(async () => {
        if (!buildId && branch?.detected) await session.noteBranchFallback(branch.name, response);
        session.startProfile(response);
        await session.waitForWebReady(deadline);
      });
      return session;
    }

    const { app } = target;
    const appId = app.appId;
    const branch = appId ? await options.findBranch?.() : undefined;
    const request: StartDeviceRequest = {
      platform: target.platform,
      is_simulation: true,
      idle_timeout_seconds: target.idleTimeoutSeconds,
      ...(appId ? { app_id: appId } : {}),
      ...branchFields(branch),
      ...(app.buildId ? { build_id: app.buildId } : {}),
      ...(app.artifactUrl ? { app_url: app.artifactUrl } : {}),
      ...(target.device?.model ? { device_model: target.device.model } : {}),
      ...(target.device?.osVersion ? { os_version: target.device.osVersion } : {}),
      ...options.profile?.fields,
    };
    const response = await withRepositoryRetry(() => client.startDevice(request, undefined, options.profile, appId ? (refused) => buildPickRefusal(refused, target, appId, branch) : undefined));
    if (!response.workflow_run_id) {
      throw new VerifyError(
        'SESSION_START_FAILED',
        `Revyl did not start the ${target.name} device: ${response.error ?? response.message ?? 'no workflow run was returned'}`,
      );
    }
    const session = new DeviceSession(client, target, response.session_id ?? '', response.workflow_run_id, options);
    await session.untilReady(async () => {
      if (branch?.detected) await session.noteBranchFallback(branch.name, response);
      session.startProfile(response);
      await session.waitForDeviceReady(deadline);
      if (options.profile?.name) await session.waitForProfile(deadline);
      if (app.bundleId) await session.launch(app.bundleId);
      await session.waitForScreenContent(deadline);
    });
    return session;
  }

  private static async startHosted(client: RevylClient, target: ResolvedDeviceTarget, options: SessionOptions, parent: HostingParent, deadline: number): Promise<DeviceSession> {
    const id = randomUUID();
    const session = new DeviceSession(client, target, id, '', options);
    session.parent = parent;
    session.readySignal = AbortSignal.any([parent.signal, AbortSignal.timeout(Math.max(0, deadline - Date.now()))]);
    const request: StartDeviceRequest = {
      platform: target.platform,
      session_id: id,
      computer_session_id: parent.id,
      ...(target.app.appId ? { app_id: target.app.appId } : {}),
      ...(target.app.buildId ? { build_id: target.app.buildId } : {}),
      idle_timeout_seconds: target.idleTimeoutSeconds,
      ...(target.platform !== 'web' && target.device?.model ? { device_model: target.device.model } : {}),
      ...(target.platform !== 'web' && target.device?.osVersion ? { os_version: target.device.osVersion } : {}),
      ...(target.platform === 'web' ? { web: {
        ...(target.viewport ? { viewport: { width: target.viewport.width, height: target.viewport.height, device_scale_factor: target.viewport.deviceScaleFactor } } : {}),
        ...(target.signIn ? { sign_in: { path: target.signIn.path, secret_name: target.signIn.secret, persona: target.signIn.persona } } : {}),
      } } : { is_simulation: true }),
      ...(target.inference ? { inference: 'local' as const } : {}),
    };
    let submitted = false;
    let refused = false;
    try {
      session.readySignal.throwIfAborted();
      submitted = true;
      const response = await client.send('POST', '/api/v1/execution/start_device', { body: request, retry: false, signal: session.readySignal, timeoutMs: 120_000 });
      if (response.status < 200 || response.status >= 300) {
        const reason = responseRefusalReason(response);
        refused = [400, 401, 403, 404, 405, 409, 422, 429].includes(response.status) || (response.status === 503 && reason !== undefined && reason !== 'request_timeout' && reason !== 'protocol_error');
        const blocked = edgeBlockedError(response);
        if (blocked) throw blocked;
        if (reason === 'computer_local_inference_unavailable') {
          throw new VerifyError('NOT_AVAILABLE_ON_PLATFORM', `Revyl refused the ${target.platform} session's local inference (computer_local_inference_unavailable): the hosting computer has no vision model answering. ${parent.inference ? "It was opened with { inference: true } but its Mac's model isn't answering now (computer.inference shows it); try again shortly, or" : "Open the computer with open({ platform: 'mac', inference: true }) to use its model, or"} pass { inference: false } to computer.open() to run this session's steps on Revyl's hosted model.`, { reason, httpStatus: response.status });
        }
        const code = response.status === 401 || response.status === 403 ? 'AUTH_REJECTED'
          : reason === 'computer_not_found' || response.status === 404 ? 'NOT_FOUND'
          : reason === 'computer_not_running' ? 'SESSION_ENDED'
          : reason === 'computer_cannot_host_platform' || reason === 'computer_runtime_unavailable' || reason === 'web_runtime_unavailable' || reason === 'web_runtime_not_configured' || reason === 'runtime_unavailable' || reason === 'not_available_on_platform' ? 'NOT_AVAILABLE_ON_PLATFORM'
          : reason === 'computer_at_capacity' || reason === 'computer_platform_at_capacity' || reason === 'computer_limit' ? 'COMPUTER_LIMIT'
          : response.status === 422 || response.status === 400 ? 'INVALID_ARGUMENT'
          : response.status === 409 ? 'SESSION_BUSY'
          : response.status === 408 || response.status >= 500 ? 'ACTION_UNCERTAIN' : 'API_ERROR';
        const explanation = reason === 'not_available_on_platform' ? refusalMessage(response) : undefined;
        throw new VerifyError(code, `Revyl refused the hosted session start (${reason ?? `HTTP ${response.status}`})${explanation ? `: ${sentence(explanation)}` : '.'}`, { reason, httpStatus: response.status });
      }
      const start = parseJson<StartDeviceResponse>(response, 'hosted session start');
      if (!start || typeof start !== 'object' || Array.isArray(start)) throw new VerifyError('API_ERROR', 'Revyl returned an invalid hosted session response.');
      if (start.session_id !== id || typeof start.workflow_run_id !== 'string' || !/^[A-Za-z0-9_-]{1,255}$/.test(start.workflow_run_id) || (start.platform !== undefined && start.platform !== target.platform)) throw new VerifyError('SESSION_START_FAILED', 'Revyl did not acknowledge the hosted session identity.');
      session.workflowRunId = start.workflow_run_id;
      parent.register(session);
      await session.untilReady(async () => {
        if (target.platform === 'web') await session.waitForWebReady(deadline);
        else {
          await session.waitForDeviceReady(deadline);
          if ('bundleId' in target.app && target.app.bundleId) await session.launch(target.app.bundleId);
          await session.waitForAppReady(deadline);
        }
      });
      session.readySignal.throwIfAborted();
      return session;
    } catch (error) {
      if (submitted && !refused) {
        parent.register(session);
        await session.close().catch(() => undefined);
      }
      if (session.readySignal.aborted) throw new VerifyError('TIMEOUT', `Hosted startup was cancelled or exceeded its deadline. See ${session.viewerUrl}`, { cause: error });
      throw error;
    }
  }

  get closed(): boolean {
    return this.closePromise !== undefined;
  }

  /** Asks Revyl's agent to do something on the app, such as "add the first product to the cart". Throws INSTRUCTION_FAILED when it cannot. */
  async instruction(text: string, options: StepOptions = {}): Promise<StepResult> {
    const result = await this.step('instruction', text, options);
    if (!result.passed) {
      throw new VerifyError('INSTRUCTION_FAILED', `Instruction failed: "${result.text}". ${sentence(result.reason)} See ${this.viewerUrl}`, { result });
    }
    return result;
  }

  /**
   * Asks Revyl's agent whether something holds on screen, such as "the cart shows 2 items". Throws VALIDATION_FAILED when it does not,
   * unless soft is set, and STEP_FAILED when Revyl could not reach a verdict.
   */
  async validation(text: string, options: ValidationOptions = {}): Promise<StepResult> {
    const result = await this.step('validation', text, options);
    if (!result.passed && !options.soft) {
      throw new VerifyError('VALIDATION_FAILED', `Validation failed: "${result.text}". ${sentence(result.reason)} See ${this.viewerUrl}`, { result });
    }
    return result;
  }

  /**
   * Reads a value off the screen, such as "the order number", and returns the step with it in value. Throws STEP_FAILED
   * when Revyl could not read it. Runs on Revyl's agent, so a session opened with your own model throws INVALID_ARGUMENT.
   */
  async extract(text: string, options: ExtractOptions = {}): Promise<StepResult> {
    return this.step('extract', text, options);
  }

  /** A PNG of the screen right now, also written to path when given. */
  async screenshot(options: { path?: string } = {}): Promise<Uint8Array> {
    const response = await this.worker('GET', 'screenshot', { retry: true });
    if (!pngSize(response.body)) throw new VerifyError('ACTION_FAILED', 'Revyl returned a screenshot that is not a PNG image.');
    if (options.path) {
      const path = resolve(options.path);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, response.body);
    }
    return response.body;
  }

  async report(): Promise<Record<string, unknown>> {
    if (!this.id) throw new VerifyError('NOT_FOUND', 'Cannot report a session without a known session ID.');
    const closing = this.closePromise;
    await closing?.catch(() => undefined);
    const id = this.id;
    const read = async (signal?: AbortSignal): Promise<Record<string, unknown>> => {
      const report: unknown = await this.client.getDeviceSession(id, signal);
      if (!report || typeof report !== 'object' || Array.isArray(report)) throw new VerifyError('API_ERROR', 'Revyl returned an invalid session report.');
      return report as Record<string, unknown>;
    };
    const settleBy = Date.now() + REPORT_SETTLE_MS;
    let report = await read();
    for (;;) {
      const { status } = report;
      const remaining = settleBy - Date.now();
      if (!closing || typeof status !== 'string' || FINAL_STATUSES.has(status) || remaining <= 0) return report;
      await delay(Math.min(500, remaining));
      try {
        report = await read(AbortSignal.timeout(Math.max(1, settleBy - Date.now())));
      } catch {
        return report;
      }
    }
  }

  navigate(url: string): Promise<void> {
    return this.navigateTo(url);
  }

  private async navigateTo(url: string, signal?: AbortSignal): Promise<void> {
    if (this.platform !== 'web') throw new VerifyError('NOT_AVAILABLE_ON_PLATFORM', 'navigate() is available only on web sessions; use openUrl() on iOS and Android.');
    if (typeof url !== 'string' || url.length > 2048 || /[\x00-\x20\x7f-\x9f\s\\]/.test(url)) throw new VerifyError('INVALID_ARGUMENT', 'navigate() requires an http(s) URL without credentials, whitespace, or backslashes.');
    let parsed: URL;
    try { parsed = new URL(url); } catch { throw new VerifyError('INVALID_ARGUMENT', 'navigate() requires a valid http(s) URL.'); }
    if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password) throw new VerifyError('INVALID_ARGUMENT', 'navigate() requires an http(s) URL without credentials.');
    signal?.throwIfAborted();
    const response = await this.worker('POST', 'open_url', { body: { url }, retry: false, ...(signal ? { signal } : {}) });
    const result = parseJson<{ success?: boolean; action?: string; status_code?: number }>(response, 'open_url');
    if (!result || typeof result !== 'object' || typeof result.success !== 'boolean' || (result.action !== undefined && result.action !== 'navigate') || (result.status_code !== undefined && (!Number.isInteger(result.status_code) || result.status_code < 100 || result.status_code > 599))) throw new VerifyError('API_ERROR', 'Revyl returned an invalid navigation response.');
    if (!result.success) throw new VerifyError('ACTION_FAILED', `Revyl did not confirm navigation. See ${this.viewerUrl}`);
  }

  /**
   * A Chrome DevTools Protocol endpoint for this web session's browser, to attach Playwright, Puppeteer or chromedp while
   * instruction() and validation() keep working. Each connection needs a fresh url: it works once and expires after 60 seconds. Web only.
   */
  async cdp(): Promise<CDPEndpoint> {
    if (this.platform !== 'web') throw new VerifyError('NOT_AVAILABLE_ON_PLATFORM', CDP_WEB_ONLY);
    const response = await this.worker('POST', 'cdp', { body: {}, retry: true, allow: (response) => [400, 404, 503].includes(response.status) });
    if (response.status === 400 && responseErrorCode(response) === 'not_available_on_platform') {
      throw new VerifyError('NOT_AVAILABLE_ON_PLATFORM', `Revyl does not offer CDP on this session (not_available_on_platform). Use instruction(), validation() and the exact actions instead. See ${this.viewerUrl}`, { reason: 'not_available_on_platform', httpStatus: 400 });
    }
    if (response.status === 404 && responseDetail(response) !== CDP_SESSION_NOT_FOUND) {
      throw new VerifyError('NOT_AVAILABLE_ON_PLATFORM', `The Revyl backend at ${this.client.backendUrl} does not offer CDP yet, so cdp() has no endpoint to return. Use instruction(), validation() and the exact actions until it does.`, { httpStatus: 404 });
    }
    if (response.status === 503) {
      throw new VerifyError('API_ERROR', `Revyl could not hand out a CDP endpoint just then (HTTP 503). It is safe to call cdp() again. See ${this.viewerUrl}`, { reason: responseRefusalReason(response), httpStatus: 503 });
    }
    if (response.status === 400 || response.status === 404) throw this.workerError('POST', 'cdp', response);
    const body = parseJson<{ url?: unknown; expires_at?: unknown } | null>(response, 'cdp');
    const expiresAt = typeof body?.expires_at === 'string' ? new Date(body.expires_at) : undefined;
    if (typeof body?.url !== 'string' || !/^wss?:\/\/\S+$/i.test(body.url) || !expiresAt || !Number.isFinite(expiresAt.getTime())) {
      throw new VerifyError('API_ERROR', 'Revyl returned an invalid CDP endpoint response.');
    }
    return new IssuedCDPEndpoint(body.url, expiresAt);
  }

  exec(): Promise<ExecResult> {
    return this.computerOnly('exec');
  }

  open(): Promise<never> {
    return this.computerOnly('open');
  }

  recording(): Promise<never> {
    return this.computerOnly('recording');
  }

  extend(): Promise<void> {
    return this.computerOnly('extend');
  }

  readFile(): Promise<Buffer> {
    return this.computerOnly('readFile');
  }

  writeFile(): Promise<void> {
    return this.computerOnly('writeFile');
  }

  stat(): Promise<FileStat> {
    return this.computerOnly('stat');
  }

  processes(): Promise<ComputerProcess[]> {
    return this.computerOnly('processes');
  }

  terminate(): Promise<void> {
    return this.computerOnly('terminate');
  }

  /** Stops the session on Revyl. Safe to call more than once. */
  close(): Promise<void> {
    this.closePromise ??= (async () => {
      try {
        if (this.id) await this.client.stopDeviceSession(this.id, this.parent === undefined);
        else await this.client.cancelDevice(this.workflowRunId);
        this.log('closed');
      } finally {
        untrackSession(this);
      }
    })();
    return this.closePromise;
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  private async step(type: StepType, text: string, options: StepOptions): Promise<StepResult> {
    if (typeof text !== 'string' || text.trim() === '' || text.length > MAX_STEP_TEXT_LENGTH) {
      throw new VerifyError('INVALID_ARGUMENT', `${type}() takes a description of 1 to ${MAX_STEP_TEXT_LENGTH} characters.`);
    }
    const agent = chooseAgent(options, `${type}()`) ?? this.options.agent;
    if (type === 'extract' && agent) {
      throw new VerifyError('INVALID_ARGUMENT', "extract() runs on Revyl's agent, and this session runs steps on your model because open() was passed model or agent. Read the value from screenshot() with your model, or open a session without model or agent to use extract().");
    }
    const timeoutMs = options.timeout ?? this.options.stepTimeout;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000) {
      throw new VerifyError('INVALID_ARGUMENT', `${type}() takes a timeout of at least 1000 ms.`);
    }
    if (this.stepRunning) {
      throw new VerifyError('INVALID_ARGUMENT', 'Run one step at a time on a session: await each instruction, validation or extract before starting the next.');
    }
    this.stepRunning = true;
    const description = text.trim();
    const startedAt = Date.now();
    try {
      if (agent && type !== 'extract') {
        const local = await this.runLocal(type, description, timeoutMs, agent);
        const result: StepResult = { type, text: description, passed: local.passed, ...(local.reason ? { reason: local.reason } : {}), durationMs: Date.now() - startedAt, model: local.run };
        this.steps.push(result);
        this.log(`${local.passed ? '✓' : '✗'} ${type} "${description}" (${formatDuration(result.durationMs)}, ${local.run.turns.length} turn${local.run.turns.length === 1 ? '' : 's'} on ${local.run.id}, ${local.run.inputTokens + local.run.outputTokens} tokens)${!local.passed && local.reason ? `: ${local.reason}` : ''}`);
        return result;
      }
      const outcome = await this.runStep(type, description, timeoutMs);
      const output = outcome.step_output ?? {};
      const reason = output.status_reason ?? output.reasoning ?? undefined;
      if (type === 'validation' && (outcome.success !== true || typeof output.validation_result !== 'boolean')) {
        const why = outcome.success === true ? 'Revyl returned no verdict.' : sentence(reason);
        throw new VerifyError('STEP_FAILED', `Validation did not reach a verdict: "${description}". ${why} See ${this.viewerUrl}`);
      }
      const value = output.extracted_data?.information;
      if (type === 'extract' && (outcome.success !== true || output.status === 'failed' || typeof value !== 'string')) {
        const why = outcome.success === true && output.status !== 'failed' ? 'Revyl returned no value.' : sentence(reason);
        throw new VerifyError('STEP_FAILED', `Extract read nothing: "${description}". ${why} Describe one value that is on the screen now, such as "the order number on the confirmation". See ${this.viewerUrl}`);
      }
      const passed = type === 'validation' ? output.validation_result === true : outcome.success === true && output.status !== 'failed';
      const engine = output.engine === 'local' || output.engine === 'hosted' ? output.engine : undefined;
      const result: StepResult = { type, text: description, passed, ...(type === 'extract' ? { value: value as string } : {}), ...(reason ? { reason } : {}), durationMs: Date.now() - startedAt, ...(engine ? { engine } : {}) };
      this.steps.push(result);
      this.log(`${passed ? '✓' : '✗'} ${type} "${description}" (${formatDuration(result.durationMs)}${engine ? `, ${engine} model` : ''})${type === 'extract' ? `: ${value}` : !passed && reason ? `: ${reason}` : ''}`);
      return result;
    } catch (error) {
      this.log(`✗ ${type} "${description}": ${isVerifyError(error) ? error.code : errorMessage(error)}`);
      throw error;
    } finally {
      this.stepRunning = false;
    }
  }

  private async runStep(type: StepType, description: string, timeoutMs: number): Promise<LiveStepResult> {
    const signal = AbortSignal.timeout(timeoutMs);
    let stepId: string | undefined;
    try {
      const response = await this.worker('POST', 'execute_step', {
        body: {
          step_type: type,
          step_description: description,
          ...(this.id ? { session_id: this.id } : {}),
          workflow_run_id: this.workflowRunId,
        },
        signal,
        timeoutMs,
      });
      const body = parseJson<LiveStepResult | StepAccepted>(response, 'execute_step');
      if ('success' in body) return body;
      if (body.status !== 'accepted' || !body.step_id) {
        throw new VerifyError('API_ERROR', 'Revyl answered execute_step without a result or an accepted step id.');
      }
      stepId = body.step_id;
      const acceptedAt = Date.now();
      const liveStepNotFound = (response: RawResponse) => response.status === 404 && LIVE_STEP_NOT_FOUND.test(responseDetail(response) ?? '');
      for (let wait = STEP_POLL_BASE_MS; ; wait = Math.min(wait * 2, STEP_POLL_MAX_MS)) {
        await delay(wait, undefined, { signal });
        const response = await this.worker('GET', `step_status/${encodeURIComponent(stepId)}`, { signal, retry: true, allow: liveStepNotFound });
        if (liveStepNotFound(response)) {
          if (Date.now() - acceptedAt < LIVE_STEP_GRACE_MS) continue;
          throw new VerifyError(
            'STEP_FAILED',
            `Revyl accepted the ${type} but could not find it for ${LIVE_STEP_GRACE_MS / 1000} s: "${description}". The session is still open and the step may still be running, so wait for it to finish before sending another. See ${this.viewerUrl}`,
            { httpStatus: 404 },
          );
        }
        const status = parseJson<StepStatus>(response, 'step_status');
        if (status.status === 'running') continue;
        if (status.status === 'cancelled') {
          throw new VerifyError('STEP_FAILED', `The ${type} was cancelled on Revyl before it finished: "${description}". See ${this.viewerUrl}`);
        }
        if (!STEP_TERMINAL_STATUSES.has(status.status) || !status.result) {
          throw new VerifyError('API_ERROR', `Step ${stepId} reported status ${status.status} without a result Verify can read.`);
        }
        return status.result;
      }
    } catch (error) {
      if (!signal.aborted) throw error;
      if (stepId) {
        await this.client
          .worker(this.workflowRunId, `step_cancel/${encodeURIComponent(stepId)}`, {
            method: 'POST',
            body: {},
            signal: AbortSignal.timeout(STEP_CANCEL_TIMEOUT_MS),
          })
          .catch(() => undefined);
      }
      throw new VerifyError('TIMEOUT', `The ${type} did not finish within ${timeoutMs} ms and was cancelled: "${description}". See ${this.viewerUrl}`);
    }
  }

  private async runLocal(type: 'instruction' | 'validation', description: string, timeoutMs: number, agent: LocalAgent): Promise<{ passed: boolean; reason?: string; run: ModelRun }> {
    const signal = AbortSignal.timeout(timeoutMs);
    this.attribution = {
      'X-Revyl-Agent': `Verify local: ${agent.model.name}`.replace(/[^\x20-\x7e]/g, '?').slice(0, 100),
      'X-Revyl-Agent-Session-Id': randomUUID(),
    };
    try {
      return await runLocalStep(type, description, agent, this.agentControls(), signal, (line) => this.log(line));
    } catch (error) {
      if (signal.aborted && !(isVerifyError(error) && error.code !== 'TIMEOUT')) {
        throw new VerifyError('TIMEOUT', `The ${type} did not finish within ${timeoutMs} ms on ${agent.model.name}: "${description}". See ${this.viewerUrl}`, { cause: error });
      }
      throw error;
    } finally {
      this.attribution = undefined;
    }
  }

  private agentControls() {
    const platform = this.platform;
    if (platform !== 'ios' && platform !== 'android' && platform !== 'web') throw new VerifyError('NOT_AVAILABLE_ON_PLATFORM', `Local agents run on browsers and devices, not on ${platform}.`);
    return {
      platform,
      capture: (signal: AbortSignal) => this.capture(signal),
      screenSize: (signal: AbortSignal) => this.readScreenSize(signal),
      perform: (action: DeviceAction, screenToken: string | undefined, signal: AbortSignal) => this.perform(action, screenToken, signal),
    };
  }

  /** Taps a point in screenshot pixels, or an element Revyl locates from a description. Returns the point tapped, in screenshot pixels. */
  async tap(at: Location, options: ActionOptions = {}): Promise<Point> {
    const settle = checkSettle(options.settle);
    const location = await this.toDevice(checkLocation(at));
    if (this.platform === 'ios') await this.readScreenshotSize();
    return this.toScreenshot((await this.perform({ kind: 'tap', at: location }, undefined, undefined, settle))!);
  }

  /** Taps a text field and types into it, clearing it first unless clear is false. Returns the point tapped. */
  async type(at: Location, text: string, options: { clear?: boolean } & ActionOptions = {}): Promise<Point> {
    if (typeof text !== 'string' || text.length > 16_384) throw new VerifyError('INVALID_ARGUMENT', 'type() takes text of at most 16384 characters.');
    const settle = checkSettle(options.settle);
    const location = await this.toDevice(checkLocation(at));
    if (this.platform === 'ios') await this.readScreenshotSize();
    return this.toScreenshot((await this.perform({ kind: 'type', at: location, text, clear: options.clear !== false }, undefined, undefined, settle))!);
  }

  /** Types into the field that already has focus, without tapping, replacing its content unless clear is false. Throws ACTION_FAILED with reason no_focused_input when nothing has focus. */
  async typeFocused(text: string, options: { clear?: boolean } & ActionOptions = {}): Promise<void> {
    if (typeof text !== 'string' || text.length > 16_384) throw new VerifyError('INVALID_ARGUMENT', 'typeFocused() takes text of at most 16384 characters.');
    const settle = checkSettle(options.settle);
    try {
      await this.perform({ kind: 'type_focused', text, clear: options.clear !== false }, undefined, undefined, settle);
    } catch (error) {
      if (this.platform !== 'web' && isVerifyError(error) && error.httpStatus === 422) throw new VerifyError('NOT_AVAILABLE_ON_PLATFORM', "typeFocused() isn't available on iOS and Android sessions. Use type({ target: 'the email field' }, text), which taps the field and types into it.", { cause: error, httpStatus: 422 });
      throw error;
    }
  }

  /** Double-taps a point in screenshot pixels, or an element Revyl locates from a description. Returns the point, in screenshot pixels. */
  async doubleTap(at: Location, options: ActionOptions = {}): Promise<Point> {
    const settle = checkSettle(options.settle);
    const location = await this.toDevice(checkLocation(at));
    if (this.platform === 'ios') await this.readScreenshotSize();
    return this.toScreenshot((await this.perform({ kind: 'double_tap', at: location }, undefined, undefined, settle))!);
  }

  /** Presses and holds a point or element for duration milliseconds (1 to 5000, default 1500). Returns the point, in screenshot pixels. */
  async longPress(at: Location, options: { duration?: number } & ActionOptions = {}): Promise<Point> {
    const { duration } = options;
    if (duration !== undefined && (!Number.isInteger(duration) || duration < 1 || duration > 5_000)) throw new VerifyError('INVALID_ARGUMENT', 'longPress() duration is whole milliseconds from 1 to 5000.');
    const settle = checkSettle(options.settle);
    const location = await this.toDevice(checkLocation(at));
    if (this.platform === 'ios') await this.readScreenshotSize();
    return this.toScreenshot((await this.perform({ kind: 'long_press', at: location, ...(duration !== undefined ? { durationMs: duration } : {}) }, undefined, undefined, settle))!);
  }

  /** Swipes from a point or the screen's center. 'up' moves the finger up, which scrolls content down. */
  async swipe(direction: SwipeDirection, options: { from?: Location } & ActionOptions = {}): Promise<void> {
    if (!['up', 'down', 'left', 'right'].includes(direction)) throw new VerifyError('INVALID_ARGUMENT', "swipe() takes 'up', 'down', 'left' or 'right'.");
    const settle = checkSettle(options.settle);
    await this.perform({ kind: 'swipe', direction, ...(options.from ? { from: await this.toDevice(checkLocation(options.from)) } : {}) }, undefined, undefined, settle);
  }

  /** Presses at one point or element, moves to another and releases. */
  async drag(from: Location, to: Location, options: ActionOptions = {}): Promise<void> {
    const [start, end] = [checkLocation(from), checkLocation(to)];
    const settle = checkSettle(options.settle);
    await this.perform({ kind: 'drag', from: await this.toDevice(start), to: await this.toDevice(end) }, undefined, undefined, settle);
  }

  /** Presses a key on the focused element, with modifiers held on Web. */
  async pressKey(key: Key | string, options: { modifiers?: KeyModifier[] } & ActionOptions = {}): Promise<void> {
    const checked = checkKey(this.platform, key, options.modifiers ?? []);
    const settle = checkSettle(options.settle);
    await this.perform({ kind: 'key', key: checked.key, ...(checked.modifiers.length ? { modifiers: checked.modifiers } : {}) }, undefined, undefined, settle);
  }

  /** Goes back: browser history on Web, the back button on Android. Not on iOS. */
  async back(): Promise<void> {
    await this.perform({ kind: 'back' });
  }

  /** Goes to the home screen on iOS and Android. */
  async goHome(): Promise<void> {
    if (this.platform === 'web') throw new VerifyError('NOT_AVAILABLE_ON_PLATFORM', 'goHome() is available only on iOS and Android sessions; on web, use openUrl() or navigate() to load a page.');
    await this.perform({ kind: 'go_home' });
  }

  /** Opens a URL or deep link on a device, or loads a URL in a browser. */
  async openUrl(url: string): Promise<void> {
    if (typeof url !== 'string' || url.length === 0 || url.length > 8_192) throw new VerifyError('INVALID_ARGUMENT', 'openUrl() takes a URL of 1 to 8192 characters.');
    await this.perform({ kind: 'open_url', url });
  }

  /** Launches an installed app by bundle ID or package name on iOS and Android, including iOS sessions opened inside a cloud Mac with computer.open(), such as launchApp('com.apple.Preferences'). Not on Web. */
  async launchApp(bundleId: string): Promise<void> {
    if (this.platform === 'web') throw new VerifyError('NOT_AVAILABLE_ON_PLATFORM', 'launchApp() is available only on iOS and Android sessions; on web, use openUrl() or navigate().');
    if (typeof bundleId !== 'string' || !/^[A-Za-z0-9._-]{1,255}$/.test(bundleId)) throw new VerifyError('INVALID_ARGUMENT', 'launchApp() takes a bundle ID or package name.');
    await this.act('launch', { bundle_id: bundleId });
  }

  /** Asks Revyl's grounding model where an element is on the current screen, in screenshot pixels. */
  async locate(target: string): Promise<Point> {
    const { x, y } = await this.resolve(checkLocation({ target }));
    return this.toScreenshot({ x, y });
  }

  /** The screenshot's size in pixels, the space every coordinate uses. */
  async screenSize(): Promise<{ width: number; height: number }> {
    const { width, height } = await this.readScreenshotSize();
    return { width, height };
  }

  /** The screenshot's size and the device size Revyl acts in. They differ on iOS, where Revyl acts in points and a screenshot has more pixels. */
  private async readScreenshotSize(fresh = false): Promise<{ width: number; height: number; device: { width: number; height: number } }> {
    if (fresh) {
      const cached = [this.size, this.sizeSource, this.screenshotSize] as const;
      [this.size, this.sizeSource, this.screenshotSize] = [undefined, undefined, undefined];
      try {
        return await this.readScreenshotSize();
      } catch (error) {
        [this.size, this.sizeSource, this.screenshotSize] = cached;
        throw error;
      }
    }
    if (this.screenshotSize) return this.screenshotSize;
    const device = await this.readScreenSize();
    let size = device;
    if (this.platform === 'ios') {
      if (this.sizeSource !== 'health') throw new VerifyError('ACTION_FAILED', `Revyl did not report this iOS screen's size in points, so Verify cannot map screenshot pixels to it and sent no action. See ${this.viewerUrl}`);
      size = pngSize((await this.capture()).png)!;
    }
    this.screenshotSize = { width: size.width, height: size.height, device };
    return this.screenshotSize;
  }

  private async toDevice(at: Location): Promise<Location> {
    if ('target' in at) return at;
    const read = async (fresh: boolean) => {
      try {
        return await this.readScreenshotSize(fresh);
      } catch (error) {
        if (this.platform === 'ios' || !(error instanceof VerifyError)) throw error;
        return undefined;
      }
    };
    let size = await read(false);
    if (size && (at.x >= size.width || at.y >= size.height)) size = await read(true);
    if (!size) return at;
    if (at.x >= size.width || at.y >= size.height) {
      throw new VerifyError('INVALID_ARGUMENT', `(${at.x}, ${at.y}) is outside the screenshot: x must be 0 to ${size.width - 1} and y 0 to ${size.height - 1}, in screenshot pixels.`);
    }
    return { x: Math.min(size.device.width - 1, Math.round((at.x * size.device.width) / size.width)), y: Math.min(size.device.height - 1, Math.round((at.y * size.device.height) / size.height)) };
  }

  private async toScreenshot(point: Point): Promise<Point> {
    if (this.platform !== 'ios') return point;
    const size = await this.readScreenshotSize();
    return { x: Math.round((point.x * size.width) / size.device.width), y: Math.round((point.y * size.height) / size.device.height) };
  }

  private async readScreenSize(signal?: AbortSignal): Promise<{ width: number; height: number }> {
    if (this.size) return this.size;
    if (this.platform !== 'web') {
      const health = parseJson<WorkerHealth>(await this.worker('GET', 'health', { retry: true, ...(signal ? { signal } : {}) }), 'health');
      if (Number.isInteger(health.screen_width) && Number.isInteger(health.screen_height) && health.screen_width! > 0 && health.screen_height! > 0) {
        this.size = { width: health.screen_width!, height: health.screen_height! };
        this.sizeSource = 'health';
        return this.size;
      }
    }
    const size = pngSize((await this.capture(signal)).png);
    if (!size) throw new VerifyError('ACTION_FAILED', 'Revyl returned a screenshot that is not a PNG image.');
    this.size = size;
    return size;
  }

  private async capture(signal?: AbortSignal): Promise<{ png: Uint8Array; screenToken?: string }> {
    const response = await this.worker('GET', 'screenshot', { retry: true, ...(signal ? { signal } : {}) });
    if (!pngSize(response.body)) throw new VerifyError('ACTION_FAILED', 'Revyl returned a screenshot that is not a PNG image.');
    const screenToken = this.platform === 'web' ? response.headers.get('x-revyl-screen-token') ?? undefined : undefined;
    return { png: response.body, ...(screenToken ? { screenToken } : {}) };
  }

  private async perform(action: DeviceAction, screenToken?: string, signal?: AbortSignal, settle = true): Promise<Point | undefined> {
    switch (action.kind) {
      case 'tap': {
        if ('target' in action.at && this.platform !== 'web') {
          signal?.throwIfAborted();
          const result = parseJson<{ success?: boolean; found?: boolean; x?: number; y?: number; error?: string | null }>(
            await this.worker('POST', 'tap_target', { body: { target: action.at.target, ...(this.id ? { session_id: this.id } : {}) }, ...(signal ? { signal } : {}) }),
            'tap_target',
          );
          if (result.found === false) throw new VerifyError('ACTION_FAILED', `Revyl could not find "${action.at.target}" on the screen.`);
          if (result.success !== true || typeof result.x !== 'number' || typeof result.y !== 'number') throw new VerifyError('ACTION_FAILED', `tap failed: ${result.error ?? 'no reason given'}`);
          return { x: Math.round(result.x), y: Math.round(result.y) };
        }
        const point = await this.resolve(action.at, screenToken, signal);
        await this.act('tap', pointBody(point, action.at), signal, settle);
        return { x: point.x, y: point.y };
      }
      case 'double_tap': {
        const point = await this.resolve(action.at, screenToken, signal);
        await this.act('double_tap', pointBody(point, action.at), signal, settle);
        return { x: point.x, y: point.y };
      }
      case 'long_press': {
        const point = await this.resolve(action.at, screenToken, signal);
        await this.act('longpress', { ...pointBody(point, action.at), ...(action.durationMs !== undefined ? { duration_ms: action.durationMs } : {}) }, signal, settle);
        return { x: point.x, y: point.y };
      }
      case 'type': {
        const point = await this.resolve(action.at, screenToken, signal);
        await this.act('input', { ...pointBody(point, action.at), text: action.text, clear_first: action.clear }, signal, settle);
        return { x: point.x, y: point.y };
      }
      case 'type_focused':
        await this.act('input', { text: action.text, clear_first: action.clear }, signal, settle);
        return undefined;
      case 'drag': {
        const from = await this.resolve(action.from, screenToken, signal);
        const to = await this.resolve(action.to, screenToken, signal);
        await this.act('drag', { start_x: from.x, start_y: from.y, end_x: to.x, end_y: to.y }, signal, settle);
        return undefined;
      }
      case 'swipe': {
        const point = action.from ? await this.resolve(action.from, screenToken, signal) : await this.readScreenSize(signal).then((size) => ({ x: Math.floor(size.width / 2), y: Math.floor(size.height / 2) }));
        const direction = this.platform === 'web' ? ({ up: 'down', down: 'up', left: 'right', right: 'left' } as const)[action.direction] : action.direction;
        await this.act('swipe', { ...pointBody(point, action.from), direction, duration_ms: 500 }, signal, settle);
        return undefined;
      }
      case 'key':
        await this.act('key', { key: this.platform === 'web' ? (WEB_KEYS[action.key as Key] ?? action.key) : action.key.toUpperCase(), ...(action.modifiers?.length ? { modifiers: action.modifiers } : {}) }, signal, settle);
        return undefined;
      case 'go_home':
        await this.act('go_home', undefined, signal);
        return undefined;
      case 'back':
        if (this.platform === 'ios') throw new VerifyError('NOT_AVAILABLE_ON_PLATFORM', 'back() is not available on iOS; tap the on-screen back control.');
        await this.act('back', undefined, signal);
        return undefined;
      case 'open_url':
        signal?.throwIfAborted();
        if (this.platform === 'web' && !/^https?:/i.test(action.url)) throw new VerifyError('INVALID_ARGUMENT', 'On web, openUrl() takes an http(s) URL; deep links such as myapp://orders/42 open only on iOS and Android.');
        if (this.platform === 'web') await this.navigateTo(action.url, signal);
        else await this.act('open_url', { url: action.url }, signal);
        return undefined;
    }
  }

  private async resolve(at: Location, screenToken?: string, signal?: AbortSignal): Promise<Point & { screenToken?: string }> {
    if ('x' in at) return { x: at.x, y: at.y, ...(screenToken ? { screenToken } : {}) };
    const result = parseJson<{ found?: boolean; x?: number | null; y?: number | null; error?: string | null; screen_token?: string | null }>(
      await this.worker('POST', 'resolve_target', { body: { target: at.target, ...(this.id ? { session_id: this.id } : {}), ...(screenToken ? { screen_token: screenToken } : {}) }, ...(signal ? { signal } : {}) }),
      'resolve_target',
    );
    if (result.found !== true || typeof result.x !== 'number' || typeof result.y !== 'number') {
      throw new VerifyError('ACTION_FAILED', `Revyl could not find "${at.target}" on the screen${result.error && this.platform !== 'web' ? `: ${result.error}` : ''}.`);
    }
    return { x: Math.round(result.x), y: Math.round(result.y), ...(result.screen_token ? { screenToken: result.screen_token } : {}) };
  }

  private async act(action: string, body: Record<string, unknown> | undefined, signal?: AbortSignal, settle = true): Promise<void> {
    signal?.throwIfAborted();
    const sent = settle || this.platform !== 'web' ? body ?? {} : { ...body, skip_settle: true };
    const result = parseJson<WorkerActionResult>(await this.worker('POST', action, { body: sent, ...(signal ? { signal } : {}) }), action);
    if (result.success !== true) throw new VerifyError('ACTION_FAILED', `${action} failed on the ${this.target} session: ${result.error ?? 'no reason given'}. See ${this.viewerUrl}`);
  }

  private async launch(bundleId: string): Promise<void> {
    const response = await this.worker('POST', 'launch', { body: { bundle_id: bundleId } });
    const result = parseJson<WorkerActionResult>(response, 'launch');
    if (result.success !== true) {
      throw new VerifyError('SESSION_START_FAILED', `Could not launch ${bundleId} on the ${this.target} device: ${sentence(result.error ?? undefined)} Check that the bundle id names an app installed on the device. See ${this.viewerUrl}`);
    }
  }

  /**
   * Returns once the app's first screen has drawn, for app sessions inside a computer: on Mac hosts that report app_ready
   * on health, when it is true; on older hosts, once the screen has content and holds still across two reads.
   */
  private async waitForAppReady(startDeadline: number): Promise<void> {
    const deadline = Math.min(startDeadline, Date.now() + APP_READY_TIMEOUT_MS);
    for (;;) {
      let ready: boolean | null | undefined;
      try {
        const response = await this.client.worker(this.workflowRunId, 'health', { method: 'GET', timeoutMs: Math.max(1, deadline - Date.now()), signal: this.readySignal });
        ready = response.status === 200 ? parseJson<WorkerHealth>(response, 'health').app_ready : undefined;
      } catch (error) {
        if (this.readySignal?.aborted) throw error;
        this.log('debug: best-effort first-screen wait skipped: the health read failed; continuing');
        return;
      }
      if (ready === true) return;
      if (ready !== false) return this.waitForScreenContent(deadline, true);
      if (Date.now() + 500 >= deadline) {
        this.log('debug: app_ready was still false when the first-screen wait ended; continuing');
        return;
      }
      await delay(500, undefined, this.readySignal ? { signal: this.readySignal } : undefined);
    }
  }

  private async waitForScreenContent(startDeadline: number, settled = false): Promise<void> {
    const deadline = Math.min(startDeadline, Date.now() + (settled ? APP_READY_TIMEOUT_MS : 10_000));
    let previous: string | undefined;
    while (Date.now() < deadline) {
      try {
        const response = await this.client.worker(this.workflowRunId, 'screenshot', {
          method: 'GET', retry: false, signal: AbortSignal.any([AbortSignal.timeout(Math.max(1, deadline - Date.now())), ...(this.readySignal ? [this.readySignal] : [])]),
        });
        if (response.status === 200) {
          const fingerprint = screenFingerprint(response.body);
          if (fingerprint === undefined) break;
          if (fingerprint !== null && (!settled || fingerprint === previous)) return;
          previous = fingerprint ?? undefined;
        } else if (response.status !== 409 && response.status !== 503) {
          break;
        }
      } catch {
        break;
      }
      const remaining = deadline - Date.now();
      if (remaining > 0) await delay(Math.min(500, remaining));
    }
    this.log(`debug: best-effort first-screen wait ended without ${settled ? 'a settled screen' : 'non-blank content'}; the runtime has no rendered-readiness signal`);
  }

  private log(line: string): void {
    this.options.log?.(`${this.target}: ${line}`);
  }

  private computerOnly(call: string): Promise<never> {
    return Promise.reject(
      new VerifyError('NOT_AVAILABLE_ON_PLATFORM', `${call}() runs on computer targets (platform 'mac' or 'linux'), not on ${this.platform} sessions.`),
    );
  }

  private async worker(
    method: 'GET' | 'POST',
    action: string,
    options: { body?: unknown; signal?: AbortSignal; retry?: boolean; timeoutMs?: number; allow?: (response: RawResponse) => boolean },
  ): Promise<RawResponse> {
    if (this.closePromise || this.parent?.signal.aborted || (this.parent?.expiresAt && Date.now() >= this.parent.expiresAt.getTime())) throw new VerifyError('SESSION_ENDED', `The ${this.target} session was closed or its parent expired.`);
    const signal = this.parent ? AbortSignal.any([
      this.parent.signal,
      ...(this.parent.expiresAt ? [AbortSignal.timeout(Math.max(0, this.parent.expiresAt.getTime() - Date.now()))] : []),
      ...(options.signal ? [options.signal] : []),
    ]) : options.signal;
    const { allow, ...request } = options;
    let response: RawResponse;
    try {
      response = await this.client.worker(this.workflowRunId, action, { method, ...request, signal, ...(this.attribution ? { headers: this.attribution } : {}) });
    } catch (error) {
      if (method === 'POST' && action !== 'resolve_target' && options.signal?.aborted && isVerifyError(error) && error.code === 'TIMEOUT') {
        throw new VerifyError('ACTION_UNCERTAIN', `The step deadline passed while ${action} was in flight, so it may have been applied. Verify did not repeat it. See ${this.viewerUrl}`, { cause: error });
      }
      throw error;
    }
    if ((response.status >= 200 && response.status < 300) || allow?.(response)) return response;
    if (action === 'open_url' && this.platform === 'web') {
      const error = this.workerError(method, action, response);
      const reason = responseRefusalReason(response);
      const message = error.code === 'ACTION_UNCERTAIN' && reason === 'request_timeout'
        ? `Web navigation did not confirm within the action budget and may still complete. The session is still open; Verify did not replay the request. See ${this.viewerUrl}`
        : `Web navigation failed (HTTP ${response.status}). See ${this.viewerUrl}`;
      throw new VerifyError(error.code, message, { reason, httpStatus: response.status });
    }
    throw this.workerError(method, action, response);
  }

  private workerError(method: 'GET' | 'POST', action: string, response: RawResponse): VerifyError {
    const baseAction = action.split('/')[0] ?? action;
    const code = responseErrorCode(response);
    const detail = responseDetail(response);
    const reason = detail ?? code ?? `HTTP ${response.status}`;
    if (response.status === 401 || response.status === 403) return apiError(method, `device-proxy/${baseAction}`, response);
    if (response.status === 501 || code === 'not_available_on_platform' || code === 'step_output_not_available') {
      if (baseAction === 'execute_step' || baseAction === 'step_status') {
        return new VerifyError(
          'NOT_AVAILABLE_ON_PLATFORM',
          `The Revyl backend at ${this.client.backendUrl} does not run instruction and validation steps on ${this.platform} sessions (${code ?? 'HTTP 501'}).`,
        );
      }
      return new VerifyError('NOT_AVAILABLE_ON_PLATFORM', `${baseAction} is not available on ${this.platform} sessions (${reason}).`);
    }
    let focusCode = code;
    try {
      focusCode ??= (JSON.parse(new TextDecoder().decode(response.body)) as { code?: string }).code;
    } catch {}
    if (focusCode === 'no_focused_input') {
      return new VerifyError('ACTION_FAILED', `Nothing was typed: no text field has focus (no_focused_input). Use type({ target: 'the email field' }, text), which taps the field and types into it, or tap the field first. See ${this.viewerUrl}`, { reason: 'no_focused_input', httpStatus: response.status });
    }
    if (focusCode === 'focused_input_unavailable') {
      return new VerifyError('NOT_AVAILABLE_ON_PLATFORM', `Nothing was typed: this device can't tell which field has focus (focused_input_unavailable), so typeFocused() can't type on it. Use type({ target: 'the email field' }, text), which taps the field and types into it. See ${this.viewerUrl}`, { reason: 'focused_input_unavailable', httpStatus: response.status });
    }
    if (WEB_TARGET_ERRORS.has(code ?? detail ?? '')) {
      return new VerifyError('ACTION_FAILED', `${baseAction} could not act on the screen (${code ?? detail}). Take a fresh screenshot and try again. See ${this.viewerUrl}`);
    }
    if (response.status === 404 || response.status === 410) {
      return new VerifyError('SESSION_ENDED', `The ${this.target} session is no longer reachable (${reason}). See ${this.viewerUrl}`);
    }
    if (response.status === 409) {
      if (SESSION_NOT_RUNNING.test(reason)) {
        return new VerifyError('SESSION_ENDED', `The ${this.target} session is no longer running (${reason}). See ${this.viewerUrl}`);
      }
      return new VerifyError('SESSION_BUSY', `The ${this.target} session is busy and refused ${baseAction}: ${reason}`);
    }
    if (method === 'POST' && (isExecutionUncertain(response) || (code && UNCERTAIN_ERROR_CODES.has(code)))) {
      return new VerifyError(
        'ACTION_UNCERTAIN',
        `${baseAction} may or may not have been applied (${reason}); Verify does not repeat it. Check the session at ${this.viewerUrl}`,
      );
    }
    return new VerifyError('ACTION_FAILED', `${baseAction} failed on the ${this.target} session (HTTP ${response.status}): ${reason}`, { httpStatus: response.status });
  }

  private async untilReady(waitForReady: () => Promise<void>): Promise<void> {
    trackSession(this);
    this.log(`starting ${this.platform} session ${this.viewerUrl}`);
    try {
      await waitForReady();
    } catch (error) {
      if (isVerifyError(error) && error.code === 'SESSION_PROFILE_FAILED') {
        this.closePromise ??= Promise.resolve();
        untrackSession(this);
      } else {
        await this.close().catch(() => undefined);
      }
      throw error;
    }
    this.log('ready');
  }

  /**
   * Logs that Revyl ran the default branch's build because the detected branch has no build yet, when the start response
   * says so: branch_outcome fell_back, or from a backend before it, branch_source default_branch for the detected branch.
   * A start response with neither (an older backend's Web start) doesn't say why the session ran another branch's build
   * (Git branch detection off, a pin, no build yet, and so on), so then it logs only which branch's build ran.
   */
  private async noteBranchFallback(detected: string, start: StartDeviceResponse): Promise<void> {
    const version = (build: string | null | undefined): string => (build ? ` ${build}` : '');
    const notice = (used: string | null | undefined, build: string | null | undefined): void =>
      this.log(`No build on ${detected} yet: using ${used ? `${used}'s` : "the default branch's"} build${version(build)}.`);
    if (start.branch_outcome) {
      if (start.branch_outcome === 'fell_back') notice(start.branch_name, start.build_version);
      return;
    }
    if (start.branch_source === 'git_branch' || start.branch_source === 'explicit_branch') return;
    if (start.branch_source === 'default_branch' && start.git_branch_name !== detected) return;
    const detail = this.id ? await this.client.getDeviceSession(this.id, this.readySignal).catch(() => undefined) : undefined;
    const used = detail?.branch_name || undefined;
    if (start.branch_source) {
      notice(used, detail?.build_version);
    } else if (used && used !== detected) {
      this.log(`Using ${used}'s build${version(detail?.build_version)}, not ${detected}'s.`);
    }
  }

  /** Logs the profile's missing-branch notice and wait, and fails at once on a profile the start response already reports failed. */
  private startProfile(response: StartDeviceResponse): void {
    const plan = this.options.profile;
    if (!plan?.name) return;
    const profile = reportedSessionProfile(response);
    const notice = missingBranchNotice(profile, plan);
    if (notice) this.log(notice);
    if (profile?.status === 'failed') throw profileFailedError(profile, plan, this.viewerUrl);
    this.log(`waiting for session profile ${plan.name}`);
  }

  /** True once the named profile succeeded; throws when it failed or the active session doesn't report it. */
  private profileDone(profile: ReportedSessionProfile | undefined, active: boolean): boolean {
    const plan = this.options.profile;
    if (!plan?.name) return true;
    if (profile?.status === 'failed') throw profileFailedError(profile, plan, this.viewerUrl);
    if (!active) return false;
    if (!profile) throw profileNotReportedError(this.platform, this.viewerUrl);
    return profile.status === 'succeeded';
  }

  private async waitForProfile(deadline: number): Promise<void> {
    if (!this.id) throw profileNotReportedError(this.platform, this.viewerUrl);
    for (;;) {
      this.readySignal?.throwIfAborted();
      const detail = await this.client.getDeviceSession(this.id, this.readySignal);
      const profile = reportedSessionProfile(detail);
      if (profile?.status !== 'failed' && ENDED_STATUSES.has(detail.status)) {
        throw new VerifyError('SESSION_START_FAILED', `The ${this.target} session ended before session profile ${this.options.profile?.name} finished (${detail.status}): ${sentence(withoutAppHost(detail.error_message ?? 'no reason given', this.appUrl))} See ${this.viewerUrl}`);
      }
      if (this.profileDone(profile, detail.status === 'running')) return;
      await waitBeforeDeadline(deadline, `Session profile ${this.options.profile?.name} did not finish before the ${this.target} session's start timeout. See ${this.viewerUrl}`);
    }
  }

  private async waitForWebReady(deadline: number): Promise<void> {
    for (;;) {
      this.readySignal?.throwIfAborted();
      const detail = await this.client.getDeviceSession(this.id, this.readySignal);
      const profile = reportedSessionProfile(detail);
      if (this.options.profile?.name && profile?.status === 'failed') this.profileDone(profile, false);
      if (ENDED_STATUSES.has(detail.status)) {
        throw new VerifyError(
          'SESSION_START_FAILED',
          `The ${webSessionLabel(this.target)} ended before it was ready (${detail.status}): ${sentence(withoutAppHost(detail.error_message ?? 'no reason given', this.appUrl))} See ${this.viewerUrl}`,
        );
      }
      if (detail.status === 'running' && detail.workflow_run_id) {
        this.workflowRunId = detail.workflow_run_id;
        const response = await this.client.worker(this.workflowRunId, 'screenshot', { method: 'GET', signal: this.readySignal });
        if (response.status === 200 && pngSize(response.body)) {
          if (this.profileDone(profile, true)) return;
        } else if (response.status !== 503 && response.status !== 409 && responseErrorCode(response) !== 'not_ready') {
          throw this.workerError('GET', 'screenshot', response);
        }
      }
      await waitBeforeDeadline(deadline, `The ${webSessionLabel(this.target)} was not ready in time. See ${this.viewerUrl}`);
    }
  }

  private async waitForDeviceReady(deadline: number): Promise<void> {
    for (;;) {
      this.readySignal?.throwIfAborted();
      const connection = await this.client.getWorkerConnection(this.workflowRunId, this.readySignal);
      if (connection.status === 'ready' && connection.worker_ws_url) break;
      if (connection.status === 'cancelled' || connection.status === 'stopped' || connection.status === 'failed') {
        const detail = this.id ? await this.client.getDeviceSession(this.id, this.readySignal).catch(() => undefined) : undefined;
        if (this.options.profile?.name && this.id) this.profileDone(reportedSessionProfile(detail), false);
        const reason = withoutAppHost(detail?.error_message?.trim() || connection.message?.trim() || 'no reason given', this.appUrl);
        throw new VerifyError(
          'SESSION_START_FAILED',
          `The ${this.target} device did not start (${connection.status}): ${sentence(reason)}${this.id ? ` See ${this.viewerUrl}` : ''}`,
        );
      }
      await waitBeforeDeadline(deadline, `The ${this.target} device was not assigned in time.`);
    }
    const connectDeadline = Math.min(deadline, Date.now() + DEVICE_CONNECT_TIMEOUT_MS);
    for (;;) {
      const response = await this.client.worker(this.workflowRunId, 'health', { method: 'GET', retry: true, signal: this.readySignal });
      if (response.status === 200 && parseJson<WorkerHealth>(response, 'health').device_connected) return;
      if (response.status !== 200 && response.status !== 503) throw this.workerError('GET', 'health', response);
      await waitBeforeDeadline(connectDeadline, `The ${this.target} device did not connect in time.`);
    }
  }
}

const webAppIds = new Map<string, Promise<string>>();

/**
 * The Revyl web app for a URL's origin, found or created once per process and named appName or "Verify web <hash>":
 * the first 10 hex digits of the SHA-256 of the host, so the name in Revyl doesn't show the host.
 */
function resolveWebAppId(
  client: RevylClient,
  targetName: string,
  url: string,
  appName: string | undefined,
  log: SessionOptions['log'],
): Promise<string> {
  const { host, hostname, port, origin } = new URL(url);
  const key = `${client.identity}\n${host}\n${appName ?? ''}`;
  const cached = webAppIds.get(key);
  if (cached) return cached;
  const unicodeHostname = hostname.startsWith('[') ? hostname : domainToUnicode(hostname).toLowerCase();
  const nameHost = port && port !== '443' ? `${unicodeHostname}:${port}` : unicodeHostname;
  const name = appName ?? `Verify web ${createHash('sha256').update(nameHost).digest('hex').slice(0, 10)}`;
  const pending = (async () => {
    const app = await client.createOrFindWebApp(name);
    if (!app.created) {
      const detail = await client.getApp(app.id);
      if (detail.platform && detail.platform.toLowerCase() !== 'web') {
        throw new VerifyError(
          'INVALID_ARGUMENT',
          `Revyl app "${name}" (${app.id}) is for ${detail.platform}, not web, so Verify can't open the URL with it. Pass app: { url, appId: '<id>' } with the id of a Web app in Revyl, or app: { url, name } with another name.`,
        );
      }
    }
    log?.(`${targetName}: Revyl web app ${app.id} for ${origin} (${app.created ? 'created; ' : ''}pin it with app: { appId: '${app.id}' })`);
    return app.id;
  })();
  webAppIds.set(key, pending);
  pending.catch(() => webAppIds.delete(key));
  return pending;
}

/** The branch a start sends: by name with where it came from, and again in the older field a backend before branch names reads. */
function branchFields(branch: SessionBranch | undefined): Pick<StartDeviceRequest, 'branch' | 'branch_source' | 'branch_name' | 'git_branch_name'> {
  if (!branch) return {};
  return {
    ...registrationBranchFields(branch),
    ...(branch.detected ? { git_branch_name: branch.name } : { branch_name: branch.name }),
  };
}

/** The branch a URL registration sends: by name with where it came from. */
function registrationBranchFields(branch: SessionBranch | undefined): Pick<StartDeviceRequest, 'branch' | 'branch_source'> {
  if (!branch) return {};
  return { branch: branch.name, branch_source: branch.detected ? 'git_branch' : 'explicit_branch' };
}

/** Registers the URL's build, with the repository's default branch for an app with no connected repository to adopt. */
async function registerWebUrlBuild(client: RevylClient, appId: string, url: string, branch: SessionBranch | undefined, repositoryDefaultBranch: string | undefined, log: SessionOptions['log']): Promise<string> {
  const git = await detectGitMetadata(checkoutDirectory(process.cwd()));
  const build = await client.registerWebUrlBuild(appId, {
    url,
    ...registrationBranchFields(branch),
    ...(repositoryDefaultBranch ? { repository_default_branch: repositoryDefaultBranch } : {}),
    ...(git ? { metadata: { git } } : {}),
  });
  if (!build.id) throw new VerifyError('API_ERROR', 'Revyl registered the app URL without returning a build id.');
  if (build.branch_source === 'open_review' && build.branch_name && Number.isSafeInteger(build.review_number) && (build.review_number ?? 0) > 0) {
    log?.(`web: Build registered on ${build.branch_name}, the open PR/MR ${build.review_number} for this commit.`);
  }
  return build.id;
}

/** The error for a start whose build Revyl was asked to pick and couldn't, or undefined when the refusal is about something else. */
function buildPickRefusal(response: RawResponse, target: ResolvedDeviceTarget, appId: string, branch: SessionBranch | undefined): VerifyError | undefined {
  if (![400, 404, 422].includes(response.status)) return undefined;
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(response.body));
  } catch {
    return undefined;
  }
  const record = body !== null && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const detail = record.detail !== null && typeof record.detail === 'object' && !Array.isArray(record.detail) ? (record.detail as Record<string, unknown>) : undefined;
  const said = typeof record.detail === 'string' ? record.detail : typeof detail?.message === 'string' ? detail.message : undefined;
  const code = typeof detail?.error === 'string' ? detail.error : typeof record.code === 'string' ? record.code : undefined;
  const web = target.platform === 'web';
  const namedRefused = code === 'branch_not_found' || code === 'branch_has_no_build' || (code !== 'repository_branch_not_found' && said?.includes(`"${branch?.name}"`));
  if (branch && !branch.detected && namedRefused) {
    return new VerifyError(
      'NOT_FOUND',
      `Branch "${branch.name}" has no build of Revyl app ${appId}, so no session was started. Upload one to it with 'revyl build upload --app ${appId} --branch "${branch.name}"'${web ? ', or register a URL on it with app: { url, appId, branch }' : ''}, or leave out branch to use your checkout's Git branch, else the app's default branch.`,
      { httpStatus: response.status },
    );
  }
  if (web && code === 'web_build_not_found') {
    return new VerifyError(
      'SESSION_START_FAILED',
      `Target ${target.name}: Revyl app ${appId} has no web build${branch ? ` on ${branch.name} or the app's default branch` : ''}. Set app.url to a deployed HTTPS URL, or build one with 'revyl build --platform web'.`,
      { httpStatus: response.status },
    );
  }
  if (web && code === 'web_app_not_found') {
    return new VerifyError('CONFIG_INVALID', `Target ${target.name}: Revyl has no web app ${appId} in this API key's organization. Check app.appId: it must be a Web app's id.`, { httpStatus: response.status });
  }
  return undefined;
}

async function waitBeforeDeadline(deadline: number, timeoutMessage: string): Promise<void> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new VerifyError('TIMEOUT', timeoutMessage);
  await delay(Math.min(POLL_INTERVAL_MS, remaining));
}

function webSessionLabel(targetName: string): string {
  return targetName === 'web' ? 'web session' : `${targetName} web session`;
}

/** Replaces the app URL's host, as parsed and as written, in any letter case. */
function withoutAppHost(reason: string, appUrl: string | undefined): string {
  if (!appUrl) return reason;
  const written = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/?#]*@)?(\[[^\]]*\]|[^:/?#]*)/i.exec(appUrl)?.[1];
  const hosts = [URL.parse(appUrl)?.hostname, written].filter((host): host is string => !!host);
  return hosts.reduce((text, host) => text.replace(new RegExp(host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), 'the app URL'), reason);
}

function isExecutionUncertain(response: RawResponse): boolean {
  try {
    return (JSON.parse(new TextDecoder().decode(response.body)) as { execution_uncertain?: unknown }).execution_uncertain === true;
  } catch {
    return false;
  }
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export function pngSize(bytes: Uint8Array): { width: number; height: number } | undefined {
  if (bytes.length < 24 || PNG_SIGNATURE.some((value, index) => bytes[index] !== value)) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  return width > 0 && height > 0 ? { width, height } : undefined;
}

export function checkSettle(settle: unknown): boolean {
  if (settle !== undefined && typeof settle !== 'boolean') throw new VerifyError('INVALID_ARGUMENT', 'settle takes true or false, such as pressKey(key, { settle: false }). Leave it out to wait for the screen to settle.');
  return settle !== false;
}

export function checkLocation(at: Location): Location {
  if (at && typeof at === 'object' && 'target' in at) {
    if (typeof at.target !== 'string' || at.target.trim() === '' || at.target.length > 500) throw new VerifyError('INVALID_ARGUMENT', 'A target is a description of 1 to 500 characters.');
    return { target: at.target.trim() };
  }
  if (!at || typeof at !== 'object' || !Number.isInteger(at.x) || !Number.isInteger(at.y) || at.x < 0 || at.y < 0) {
    throw new VerifyError('INVALID_ARGUMENT', 'A location is { x, y } in non-negative whole screenshot pixels, or { target: "description" }.');
  }
  return { x: at.x, y: at.y };
}

function pointBody(point: Point & { screenToken?: string }, at: Location | undefined): Record<string, unknown> {
  return { x: point.x, y: point.y, ...(point.screenToken ? { screen_token: point.screenToken } : {}), ...(at && 'target' in at ? { target: at.target } : {}) };
}

function formatDuration(ms: number): string {
  return ms < 60_000 ? `${(ms / 1_000).toFixed(1)}s` : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1_000)}s`;
}

/** The human message Revyl sends with a refusal, such as an unsupported device model and OS version, when it has one. */
function refusalMessage(response: RawResponse): string | undefined {
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(response.body));
  } catch {
    return undefined;
  }
  if (!body || typeof body !== 'object') return undefined;
  const record = body as Record<string, unknown>;
  const detail = record.detail && typeof record.detail === 'object' ? (record.detail as Record<string, unknown>) : {};
  const message = [detail.message, record.message].find((value): value is string => typeof value === 'string' && value.trim() !== '');
  return message?.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 500);
}

function sentence(reason: string | undefined): string {
  if (!reason) return 'Revyl gave no reason.';
  return /[.!?]$/.test(reason.trim()) ? reason.trim() : `${reason.trim()}.`;
}
