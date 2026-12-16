import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createJiti } from 'jiti';
import { VerifyError } from './errors.js';
import type { ComputerPlatform, MobilePlatform } from './api/types.js';
import { PACKAGE_NAME } from './version.js';

export interface WebAppConfig {
  /**
   * A public HTTPS URL to open, such as a preview deployment. Registered as a build each time a session opens. Without
   * appId, Verify finds or creates one Revyl web app for the URL's origin and prints its id.
   */
  url?: string;
  /** The Revyl web app to use, to pin one. Required with buildId, and with branch when there is no url. */
  appId?: string;
  /** An exact Revyl build to open instead of a URL. Needs appId. */
  buildId?: string;
  /**
   * The branch: your Git branch, or a name you choose for a line of builds without Git. With url, the URL build lands on
   * it, even when Git has no such branch. Without url, the session runs its default build (its latest, or the one you
   * pinned), and open() fails when it has none. If you omit branch, Verify detects your Git branch for build selection,
   * not URL registration. Revyl registers the URL on the one open review matching the commit, or on the app's default
   * branch if there is no unique match or detection is off.
   */
  branch?: string;
  /**
   * The name of the Revyl web app Verify finds or creates for url when there is no appId, such as 'Checkout previews':
   * 1 to 100 characters. Defaults to "Verify web <hash>", from a SHA-256 of the URL's host.
   */
  name?: string;
}

export interface WebTargetConfig {
  platform: 'web';
  app: WebAppConfig;
  viewport?: { width: number; height: number; deviceScaleFactor?: number };
  /** A test-only sign-in route Revyl opens before the session starts. See docs/web.md. */
  signIn?: { path: string; secret: string; persona?: string };
  startTimeout?: number;
  idleTimeoutSeconds?: number;
}

export interface MobileAppConfig {
  /** A Revyl app; the session installs its branch's default build: its latest, or the one you pinned. */
  appId?: string;
  /**
   * With appId: the branch whose default build to install, your Git branch or a name you chose for a line of builds.
   * open() fails when it has no build. Left out, Revyl uses the detected Git branch, or the app's default branch
   * when detection is off, no branch is detected or the detected branch has no build.
   */
  branch?: string;
  /** An exact Revyl build to install. */
  buildId?: string;
  /** A downloadable .apk, .app.zip or .ipa to install. */
  artifactUrl?: string;
  /** An app already on the device to launch instead of installing one, such as a system app. */
  bundleId?: string;
}

export interface MobileTargetConfig {
  platform: MobilePlatform;
  app: MobileAppConfig;
  device?: { model?: string; osVersion?: string };
  startTimeout?: number;
  idleTimeoutSeconds?: number;
}

/** A Revyl computer for commands, files and the screen. See docs/computers.md. */
export interface ComputerTargetConfig {
  platform: ComputerPlatform;
  startTimeout?: number;
  /** How long the computer runs from create, in milliseconds: whole seconds, at least 60000. Revyl sets the maximum (24 hours today). Defaults to Revyl's 2 hours. */
  timeoutMs?: number;
  /**
   * Mac only: run the computer on a Mac whose own vision model is loaded, so validation() and extract() work on it and
   * iOS and Web sessions opened inside it use that model too. Comes with paid Revyl plans; see docs/computers.md.
   */
  inference?: boolean;
  /**
   * Mac only: the branch the session profile's setup reads from Git. Left out, Verify uses your checkout's Git branch.
   * Needs a session profile.
   */
  branch?: string;
}

export type TargetConfig = WebTargetConfig | MobileTargetConfig | ComputerTargetConfig;

export type HostedTargetConfig = (Omit<WebTargetConfig, 'app'> | Omit<MobileTargetConfig, 'app'>) & {
  /**
   * An existing Revyl build, { appId, buildId }. iOS also takes { bundleId } of an app already on the simulator, such as
   * { bundleId: 'com.apple.Preferences' }. iOS also takes device: { model, osVersion }; Android's device is fixed by the computer.
   */
  app: { appId: string; buildId: string } | { bundleId: string };
  /**
   * iOS and Web: run this session's steps on the hosting Mac's own vision model first, with Revyl's hosted model as the
   * fallback. Defaults to true inside a computer opened with { inference: true } and false otherwise; pass false to opt out.
   */
  inference?: boolean;
};

export interface VerifyConfig {
  /** Named targets that open() takes by name, such as open('web'). */
  targets: Record<string, TargetConfig>;
  /** Milliseconds one instruction or validation may run. Defaults to 180000. */
  stepTimeout?: number;
}

type Resolved<T> = T & { name: string; startTimeout: number };

export type ResolvedDeviceTarget = Resolved<(WebTargetConfig | MobileTargetConfig) & { idleTimeoutSeconds: number; inference?: boolean }>;
export type ResolvedComputerTarget = Resolved<ComputerTargetConfig & ({ platform: 'mac' } | { platform: 'linux' })>;
export type ResolvedTarget = ResolvedDeviceTarget | ResolvedComputerTarget;

export interface ResolvedConfig {
  configFile: string;
  targets: Record<string, ResolvedTarget>;
  stepTimeout: number;
}

export const CONFIG_FILE_NAMES = ['verify.config.ts', 'verify.config.mts', 'verify.config.js', 'verify.config.mjs'];
export const DEFAULT_STEP_TIMEOUT_MS = 180_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WEB_URL = /^https:\/\/[^/?#@\s]+(\/[^?#\s]*)?$/;
const PRIVATE_HOST = /^(localhost|.+\.localhost|.+\.local|127(\.\d{1,3}){3}|0\.0\.0\.0|\[::1?\]|10(\.\d{1,3}){3}|192\.168(\.\d{1,3}){2}|172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2})$/i;

/** Why a web target URL can't be opened, worded as the fix, or undefined when it can. */
export function webUrlProblem(url: string, example = (fixed: string) => `url: '${fixed}'`): string | undefined {
  if (url.length <= 2048 && WEB_URL.test(url)) return undefined;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(url)?.[1]?.toLowerCase();
  const rest = scheme === undefined ? url : url.slice(scheme.length + 3);
  const host = (rest.split(/[/?#]/)[0] ?? '').replace(/^.*@/, '').replace(/:\d*$/, '');
  if (PRIVATE_HOST.test(host)) return 'points at this machine or a private network, and Revyl cannot reach localhost. Open a public HTTPS URL, such as a preview deployment.';
  const fixed = `https://${rest}`;
  if ((scheme === undefined || scheme === 'http') && rest.length + 8 <= 2048 && WEB_URL.test(fixed)) {
    return `${scheme === undefined ? 'has no scheme; add https://' : 'must use https://, not http://'}, as in ${example(fixed)}.`;
  }
  return 'must be a public HTTPS URL without credentials, query, or fragment, such as https://example.com/path.';
}
const TARGET_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const PLATFORMS = ['web', 'ios', 'android', 'mac', 'linux'] as const;

export function defineConfig(config: VerifyConfig): VerifyConfig {
  return config;
}

export function findRevylConfigFile(startDir: string): string | undefined {
  return findConfigFile(startDir, ['.revyl/config.yaml']);
}

export function findConfigFile(startDir: string, fileNames = CONFIG_FILE_NAMES): string | undefined {
  for (let dir = resolve(startDir); ; dir = dirname(dir)) {
    for (const name of fileNames) {
      const candidate = resolve(dir, name);
      if (existsSync(candidate)) return candidate;
    }
    if (dirname(dir) === dir) return undefined;
  }
}

export async function loadConfig(cwd: string, explicitPath?: string): Promise<ResolvedConfig> {
  const configFile = explicitPath ? resolve(cwd, explicitPath) : findConfigFile(cwd);
  if (!configFile || !existsSync(configFile)) {
    throw new VerifyError(
      'CONFIG_NOT_FOUND',
      explicitPath
        ? `Config file not found: ${explicitPath}`
        : `No verify.config.ts in ${cwd} or any folder above it. Run 'npx ${PACKAGE_NAME} init' to create one, or pass a target object to open().`,
    );
  }
  const jiti = createJiti(import.meta.url, { moduleCache: false, interopDefault: true });
  let loaded: unknown;
  try {
    loaded = await jiti.import(configFile, { default: true });
  } catch (error) {
    throw new VerifyError('CONFIG_INVALID', `Could not load ${configFile}: ${(error as Error).message}`, { cause: error });
  }
  return validateConfig(loaded, configFile);
}

export function validateConfig(raw: unknown, configFile: string): ResolvedConfig {
  const fail: Fail = (path, problem) => {
    throw new VerifyError('CONFIG_INVALID', `${configFile}: ${path} ${problem}`);
  };
  const config = asRecord(raw, 'the default export', fail);
  rejectUnknownKeys(config, ['targets', 'stepTimeout'], '', fail);
  const rawTargets = asRecord(config.targets, 'targets', fail);
  const names = Object.keys(rawTargets);
  if (names.length === 0) fail('targets', 'must name at least one target, such as { web: { platform: \'web\', ... } }.');
  const targets: Record<string, ResolvedTarget> = {};
  for (const name of names) {
    if (!TARGET_NAME.test(name)) fail(`targets.${name}`, 'must be named with 1-64 letters, digits, dots, dashes, or underscores.');
    targets[name] = parseTarget(rawTargets[name], name, `targets.${name}`, fail);
  }
  return {
    configFile,
    targets,
    stepTimeout: integer(config.stepTimeout, 'stepTimeout', 1_000, 3_600_000, DEFAULT_STEP_TIMEOUT_MS, fail),
  };
}

/** Validates a target passed straight to open(); it is named after its platform. */
export function validateTarget(raw: unknown): ResolvedTarget {
  const fail: Fail = (path, problem) => {
    throw new VerifyError('INVALID_ARGUMENT', `open(): ${path} ${problem}`);
  };
  const platform = asRecord(raw, 'target', fail).platform;
  return parseTarget(raw, typeof platform === 'string' ? platform : 'target', 'target', fail);
}

export function validateHostedTarget(raw: HostedTargetConfig): ResolvedDeviceTarget {
  const fail: Fail = (path, problem) => { throw new VerifyError('INVALID_ARGUMENT', `computer.open(): ${path} ${problem}`); };
  const target = parseTarget(raw, raw?.platform ?? 'target', 'target', fail, true);
  if (target.platform === 'mac' || target.platform === 'linux') fail('target.platform', 'must be web, ios, or android.');
  return target as ResolvedDeviceTarget;
}

type Fail = (path: string, problem: string) => never;

function parseTarget(raw: unknown, name: string, path: string, fail: Fail, hosted = false): ResolvedTarget {
  let target = asRecord(raw, path, fail);
  const platform = target.platform;
  if (typeof platform !== 'string' || !(PLATFORMS as readonly string[]).includes(platform)) {
    fail(`${path}.platform`, "must be 'web', 'ios', 'android', 'mac', or 'linux'.");
  }
  const startTimeout = integer(target.startTimeout, `${path}.startTimeout`, 10_000, 1_800_000, 600_000, fail);
  if (platform === 'mac' || platform === 'linux') {
    rejectUnknownKeys(target, platform === 'mac' ? ['platform', 'startTimeout', 'timeoutMs', 'inference', 'branch'] : ['platform', 'startTimeout', 'timeoutMs', 'inference'], path, fail, platform);
    if (target.inference !== undefined && typeof target.inference !== 'boolean') fail(`${path}.inference`, 'must be true or false.');
    if (target.inference === true && platform === 'linux') fail(`${path}.inference`, "is for Mac computers only; use { platform: 'mac', inference: true }.");
    optionalBranch(target.branch, `${path}.branch`, fail);
    const inference = target.inference === true ? { inference: true } : {};
    const branch = target.branch !== undefined ? { branch: target.branch as string } : {};
    if (target.timeoutMs === undefined) return { name, startTimeout, platform, ...inference, ...branch };
    const timeoutMs = target.timeoutMs;
    if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < 60_000 || timeoutMs % 1_000 !== 0) fail(`${path}.timeoutMs`, 'must be whole seconds in milliseconds, at least 60000; Revyl sets the maximum.');
    return { name, startTimeout, platform, timeoutMs, ...inference, ...branch };
  }
  const common = {
    name,
    startTimeout,
    idleTimeoutSeconds: integer(target.idleTimeoutSeconds, `${path}.idleTimeoutSeconds`, 60, 3_600, 600, fail),
  };
  let inference: { inference?: boolean } = {};
  if (hosted) {
    if (target.inference !== undefined && typeof target.inference !== 'boolean') fail(`${path}.inference`, 'must be true or false.');
    if (target.inference === true && platform === 'android') fail(`${path}.inference`, 'runs only for iOS and Web sessions inside a Mac computer; leave it out for Android.');
    if (target.inference !== undefined) inference = { inference: target.inference as boolean };
    const { inference: _ignored, ...rest } = target;
    target = rest;
    if (target.device !== undefined && platform !== 'ios') fail(`${path}.device`, `is fixed by the hosting computer${platform === 'android' ? '; only iOS sessions inside a Mac take device: { model, osVersion }' : ''}.`);
  }
  rejectUnknownKeys(target, platform === 'web' ? ['platform', 'app', 'viewport', 'signIn', 'startTimeout', 'idleTimeoutSeconds'] : ['platform', 'app', 'device', 'startTimeout', 'idleTimeoutSeconds'], path, fail, platform);
  if (!isMapping(target.app)) {
    fail(
      `${path}.app`,
      hosted
        ? `is required: computer.open() takes app: { appId: '<Revyl app id>', buildId: '<Revyl build id>' } of an existing Revyl build${platform === 'ios' ? ", or app: { bundleId: 'com.apple.Preferences' } for an app already on the simulator" : ''}.`
        : platform === 'web'
        ? `is required: ${WEB_APP_RULE}`
        : `is required and ${mobileAppProblem(platform)}`,
    );
  }
  const app = target.app;
  if (hosted && platform === 'ios' && app.bundleId !== undefined) {
    if (app.appId !== undefined || app.buildId !== undefined) fail(`${path}.app`, 'takes appId and buildId of an existing Revyl build, or bundleId of an app already on the simulator, not both.');
    rejectUnknownKeys(app, ['bundleId'], `${path}.app`, fail, 'hosted app');
  } else if (hosted) {
    if (app.bundleId !== undefined) fail(`${path}.app.bundleId`, "works inside a computer only for iOS sessions for now; open this one with app: { appId, buildId } of an existing Revyl build.");
    if (platform === 'ios' && app.appId === undefined && app.buildId === undefined) {
      fail(`${path}.app`, "takes appId and buildId of an existing Revyl build, or bundleId of an app already on the simulator, such as app: { bundleId: 'com.apple.Preferences' }.");
    }
    uuid(app.appId, `${path}.app.appId`, true, fail);
    uuid(app.buildId, `${path}.app.buildId`, true, fail);
    rejectUnknownKeys(app, ['appId', 'buildId'], `${path}.app`, fail, 'hosted app');
  }

  if (platform === 'web') {
    rejectUnknownKeys(app, ['url', 'appId', 'buildId', 'branch', 'name'], `${path}.app`, fail, 'web app');
    if (app.appId === undefined) {
      if (app.buildId !== undefined) fail(`${path}.app.buildId`, "needs appId, the Revyl web app the build belongs to: pass app: { appId: '<Revyl web app id>', buildId: ... }, or app: { url } alone to open a URL.");
      if (app.url === undefined && app.branch !== undefined) fail(`${path}.app.branch`, "needs url or appId: pass app: { url, branch } to register the URL on the branch, or app: { appId: '<Revyl web app id>', branch } to open the branch's default build.");
      if (app.url === undefined) fail(`${path}.app`, `is missing url: ${WEB_APP_RULE}`);
    }
    uuid(app.appId, `${path}.app.appId`, false, fail);
    uuid(app.buildId, `${path}.app.buildId`, false, fail);
    if (app.url !== undefined) {
      const problem = typeof app.url === 'string' ? webUrlProblem(app.url) : 'must be a public HTTPS URL, such as https://example.com/path.';
      if (problem) fail(`${path}.app.url`, problem);
    }
    if (app.url !== undefined && app.buildId !== undefined) fail(`${path}.app`, 'takes url or buildId, not both.');
    optionalBranch(app.branch, `${path}.app.branch`, fail);
    if (app.branch !== undefined && app.buildId !== undefined) fail(`${path}.app`, 'takes branch or buildId, not both.');
    if (app.name !== undefined) {
      if (app.appId !== undefined) fail(`${path}.app.name`, 'names the web app Verify creates for app.url; with appId the app already exists, so pass appId or name, not both.');
      if (typeof app.name !== 'string' || /[\x00-\x1f\x7f-\x9f]/.test(app.name) || app.name.trim() === '' || app.name.trim().length > 100) {
        fail(`${path}.app.name`, "must be 1 to 100 characters after trimming, with no control characters, such as app: { url, name: 'Checkout previews' }.");
      }
    }
    let viewport: WebTargetConfig['viewport'];
    if (target.viewport !== undefined) {
      const raw = asRecord(target.viewport, `${path}.viewport`, fail);
      rejectUnknownKeys(raw, ['width', 'height', 'deviceScaleFactor'], `${path}.viewport`, fail);
      viewport = {
        width: integer(raw.width, `${path}.viewport.width`, 320, 3840, undefined, fail),
        height: integer(raw.height, `${path}.viewport.height`, 240, 2160, undefined, fail),
      };
      if (raw.deviceScaleFactor !== undefined) {
        const factor = raw.deviceScaleFactor;
        if (typeof factor !== 'number' || !(factor >= 1 && factor <= 3)) fail(`${path}.viewport.deviceScaleFactor`, 'must be from 1 to 3.');
        viewport.deviceScaleFactor = factor as number;
      }
    }
    let signIn: WebTargetConfig['signIn'];
    if (target.signIn !== undefined) {
      const raw = asRecord(target.signIn, `${path}.signIn`, fail);
      rejectUnknownKeys(raw, ['path', 'secret', 'persona'], `${path}.signIn`, fail);
      if (typeof raw.path !== 'string' || !/^\/(?!\/)[^?#\\\s]{0,511}$/.test(raw.path)) {
        fail(`${path}.signIn.path`, 'must be a path starting with one / and no query, fragment, or whitespace.');
      }
      if (typeof raw.secret !== 'string' || raw.secret.trim() === '') {
        fail(`${path}.signIn.secret`, 'must name an organization secret launch variable (its name, never its value).');
      }
      if (raw.persona !== undefined && (typeof raw.persona !== 'string' || !/^[a-z0-9_-]{1,32}$/.test(raw.persona))) {
        fail(`${path}.signIn.persona`, 'must match [a-z0-9_-]{1,32}.');
      }
      signIn = { path: raw.path as string, secret: raw.secret as string, ...(raw.persona ? { persona: raw.persona as string } : {}) };
    }
    return {
      ...common,
      platform: 'web',
      app: {
        ...(app.url !== undefined ? { url: app.url as string } : {}),
        ...(app.appId !== undefined ? { appId: app.appId as string } : {}),
        ...(app.buildId !== undefined ? { buildId: app.buildId as string } : {}),
        ...(app.branch !== undefined ? { branch: app.branch as string } : {}),
        ...(app.name !== undefined ? { name: (app.name as string).trim() } : {}),
      },
      ...(viewport ? { viewport } : {}),
      ...(signIn ? { signIn } : {}),
      ...inference,
    };
  }

  rejectUnknownKeys(app, ['appId', 'buildId', 'artifactUrl', 'bundleId', 'branch'], `${path}.app`, fail, 'mobile app');
  uuid(app.appId, `${path}.app.appId`, false, fail);
  uuid(app.buildId, `${path}.app.buildId`, false, fail);
  optionalString(app.bundleId, `${path}.app.bundleId`, 255, fail);
  optionalBranch(app.branch, `${path}.app.branch`, fail);
  if (app.branch !== undefined && (app.appId === undefined || app.buildId !== undefined || app.artifactUrl !== undefined || app.bundleId !== undefined)) {
    fail(`${path}.app.branch`, "picks the build of app.appId: pass app: { appId: '<Revyl app id>', branch }. With buildId, artifactUrl or bundleId there is no build to pick.");
  }
  if (app.artifactUrl !== undefined && (typeof app.artifactUrl !== 'string' || !/^https:\/\//.test(app.artifactUrl))) {
    fail(`${path}.app.artifactUrl`, 'must be an HTTPS URL.');
  }
  const sources = [app.appId, app.buildId, app.artifactUrl, app.bundleId].filter((value) => value !== undefined).length;
  if (!hosted && sources !== 1) {
    fail(`${path}.app`, mobileAppProblem(platform));
  }
  let device: MobileTargetConfig['device'];
  if (target.device !== undefined) {
    const raw = asRecord(target.device, `${path}.device`, fail);
    rejectUnknownKeys(raw, ['model', 'osVersion'], `${path}.device`, fail);
    optionalString(raw.model, `${path}.device.model`, 128, fail);
    optionalString(raw.osVersion, `${path}.device.osVersion`, 64, fail);
    device = {
      ...(raw.model !== undefined ? { model: raw.model as string } : {}),
      ...(raw.osVersion !== undefined ? { osVersion: raw.osVersion as string } : {}),
    };
  }
  return {
    ...common,
    platform: platform as MobilePlatform,
    app: {
      ...(app.appId !== undefined ? { appId: app.appId as string } : {}),
      ...(app.buildId !== undefined ? { buildId: app.buildId as string } : {}),
      ...(app.artifactUrl !== undefined ? { artifactUrl: app.artifactUrl as string } : {}),
      ...(app.bundleId !== undefined ? { bundleId: app.bundleId as string } : {}),
      ...(app.branch !== undefined ? { branch: app.branch as string } : {}),
    },
    ...(device ? { device } : {}),
    ...inference,
  };
}

export function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(raw: unknown, path: string, fail: Fail): Record<string, unknown> {
  if (!isMapping(raw)) fail(path, 'must be an object.');
  return raw;
}

function mobileAppProblem(platform: unknown): string {
  return `takes exactly one of appId, buildId, or artifactUrl to install an app, or bundleId to open one already on the device, such as app: { bundleId: '${platform === 'android' ? 'com.android.settings' : 'com.apple.Preferences'}' }.`;
}

const WEB_APP_RULE = "web needs app: { url: 'https://example.com' }, a public HTTPS URL; add appId to pin a Revyl web app.";

const COMPUTER_INSTEAD = "a computer runs commands with exec() and opens iOS and Web sessions inside a Mac with computer.open()";

/** Where an option of another platform belongs, and what to use on this one instead. */
const OTHER_PLATFORM_OPTIONS: Record<string, Record<string, string>> = {
  web: {
    device: 'device applies only to iOS and Android targets; size the browser with viewport: { width, height }',
    timeoutMs: 'timeoutMs applies only to mac and linux targets; a web session stops after idleTimeoutSeconds without a step or a CDP command, or at close()',
    inference: 'inference applies only to mac targets and to iOS and Web targets passed to computer.open()',
  },
  mobile: {
    viewport: 'viewport applies only to web targets; pick the device with device: { model, osVersion }',
    signIn: 'signIn applies only to web targets; on iOS and Android, sign in with instruction() steps or a session profile (the profile option)',
    timeoutMs: 'timeoutMs applies only to mac and linux targets; a mobile session stops after idleTimeoutSeconds without a step, or at close()',
    inference: 'inference applies only to mac targets and to iOS and Web targets passed to computer.open()',
  },
  computer: {
    app: `app applies only to web, iOS and Android targets; ${COMPUTER_INSTEAD}`,
    device: `device applies only to iOS and Android targets; ${COMPUTER_INSTEAD}`,
    viewport: `viewport applies only to web targets; ${COMPUTER_INSTEAD}`,
    signIn: `signIn applies only to web targets; ${COMPUTER_INSTEAD}`,
    idleTimeoutSeconds: 'idleTimeoutSeconds applies only to web, iOS and Android targets; a computer runs for timeoutMs from create',
  },
  'web app': {
    artifactUrl: "artifactUrl applies only to iOS and Android apps; a web app opens a url or a buildId",
    bundleId: "bundleId applies only to iOS and Android apps; a web app opens a url or a buildId",
  },
  'hosted app': Object.fromEntries(['url', 'branch', 'artifactUrl', 'name'].map((key) => [key, `${key} isn't available inside a computer yet; pass app: { appId, buildId } of an existing Revyl build, or for iOS app: { bundleId } of an app already on the simulator`])),
  'mobile app': {
    url: 'url applies only to web apps; on iOS and Android, open a link with session.openUrl(url) after open()',
    name: 'name applies only to web apps, to name the Revyl web app Verify creates for url; on iOS and Android, pass appId of an existing Revyl app',
  },
};

function rejectUnknownKeys(record: Record<string, unknown>, allowed: string[], path: string, fail: Fail, kind?: unknown): void {
  const group = kind === 'mac' || kind === 'linux' ? 'computer' : kind === 'ios' || kind === 'android' ? 'mobile' : String(kind);
  const label = kind === 'hosted app' ? 'apps inside a computer' : kind === 'web app' || kind === 'mobile app' ? `${kind}s` : `${({ ios: 'iOS', android: 'Android' } as Record<string, string>)[String(kind)] ?? String(kind)} targets`;
  for (const key of Object.keys(record)) {
    if (allowed.includes(key)) continue;
    const elsewhere = OTHER_PLATFORM_OPTIONS[group]?.[key];
    fail(path ? `${path}.${key}` : key, `is not a known option${elsewhere ? ` on ${label}: ${elsewhere}` : ''}. Known: ${allowed.join(', ')}.`);
  }
}

function integer(raw: unknown, path: string, min: number, max: number, fallback: number | undefined, fail: Fail): number {
  if (raw === undefined && fallback !== undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max) fail(path, `must be an integer from ${min} to ${max}.`);
  return raw as number;
}

function uuid(raw: unknown, path: string, required: boolean, fail: Fail): void {
  if (raw === undefined && !required) return;
  if (typeof raw !== 'string' || !UUID.test(raw)) {
    fail(path, `${required ? 'is required and ' : ''}must be a Revyl id (a UUID); copy it from the app's page in Revyl.`);
  }
}

export function isBuildBranchName(name: unknown): name is string {
  return typeof name === 'string' && name !== '' && [...name].length <= 255 && !/^\p{White_Space}|\p{White_Space}$|[\p{Cc}\p{Cs}]/u.test(name);
}

function optionalBranch(raw: unknown, path: string, fail: Fail): void {
  if (raw !== undefined && !isBuildBranchName(raw)) fail(path, 'must be a string of 1-255 characters without surrounding whitespace or control characters.');
}

function optionalString(raw: unknown, path: string, maxLength: number, fail: Fail): void {
  if (raw === undefined) return;
  if (typeof raw !== 'string' || raw.trim() === '' || raw.length > maxLength) fail(path, `must be a non-empty string of at most ${maxLength} characters.`);
}
