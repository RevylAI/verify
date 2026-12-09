import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ComputerSession, computerOperationId } from '../src/computer-session.js';
import { validateTarget, type ResolvedComputerTarget } from '../src/config.js';
import { open } from '../src/open.js';
import { openPersistent } from '../src/persistent.js';
import type { Session } from '../src/index.js';
import { FakeRevyl, json, png } from './helpers/fake-revyl.js';

vi.mock('node:timers/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:timers/promises')>();
  return { ...actual, setTimeout: vi.fn(actual.setTimeout) };
});

const sessions: Session[] = [];
const STATE_READ = /\/computer-runs\/[^/]+(?:\/report)?$/;
const contract: {
  active: Record<string, unknown>;
  stopped: Record<string, unknown>;
  operation: Record<string, unknown>;
  exec: Record<string, unknown>;
  nonzero: Record<string, unknown>;
  truncatedExec: Record<string, unknown>;
  uuidV5: { session_id: string; request_id: string; operation_id: string };
} = JSON.parse(readFileSync(new URL('../../../go/testdata/computer-contract.json', import.meta.url), 'utf8'));
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.mocked(delay).mockReset();
  await Promise.allSettled(sessions.splice(0).map((session) => session.close()));
});

function fakeMac(): FakeRevyl {
  return new FakeRevyl()
    .on('POST', /^\/api\/v1\/computer-runs$/, (request) => json({ ...contract.active, computer_session_id: request.body.computer_session_id }))
    .on('POST', /\/computer-runs\/([^/]+)\/stop$/, (_request, match) => json({ ...contract.stopped, computer_session_id: match[1] }));
}

async function start(fake: FakeRevyl, lines: string[] = [], platform: 'mac' | 'linux' = 'mac'): Promise<Session> {
  const session = await ComputerSession.start(fake.client(), validateTarget({ platform }) as ResolvedComputerTarget, { stepTimeout: 1000, log: (line) => lines.push(line) });
  sessions.push(session);
  return session;
}

function result(fake: FakeRevyl, execution: unknown): FakeRevyl {
  return fake.on('POST', /\/operations$/, ({ body }) => json({ ...contract.operation, computer_session_id: body.computer_session_id, operation_id: computerOperationId(body.computer_session_id, body.request_id), execution }));
}

describe('computer lifecycle', () => {
  it('opens a named Mac through the public entry point and closes idempotently', async () => {
    const fake = fakeMac();
    const dir = await mkdtemp(join(tmpdir(), 'verify-mac-'));
    await writeFile(join(dir, 'verify.config.ts'), `export default {targets:{mac:{platform:'mac'}}}`);
    vi.stubGlobal('fetch', fake.fetch);
    vi.stubEnv('REVYL_API_KEY', 'test-key');
    const session = await open('mac', { config: join(dir, 'verify.config.ts'), log: false });
    sessions.push(session);
    expect(session.viewerUrl).toBe(`https://app.revyl.ai/sessions/${session.id}?kind=computer`);
    expect(fake.requests[0]?.body).toEqual({ computer_session_id: session.id, os: 'macos' });
    expect(fake.requests[0]?.headers.get('x-revyl-client')).toBe('verify');
    await Promise.all([session.close(), session.close()]);
    expect(fake.calls('POST', /\/stop$/)).toHaveLength(1);
    await expect(session.exec(['true'])).rejects.toMatchObject({ code: 'SESSION_ENDED' });
  });

  it('leaves the longest lifetime to Revyl', async () => {
    const fake = fakeMac().on('POST', /\/extend$/, ({ path }) => json({ ...contract.active, computer_session_id: path.split('/')[4], expires_at: '2099-01-01T01:00:00Z' }));
    const session = await ComputerSession.start(fake.client(), validateTarget({ platform: 'mac', timeoutMs: 345_600_000 }) as ResolvedComputerTarget, { stepTimeout: 1000, log: undefined });
    sessions.push(session);
    await session.extend(345_600_000);
    expect(fake.calls('POST', /^\/api\/v1\/computer-runs$/)[0]?.body.timeout_seconds).toBe(345_600);
    expect(fake.calls('POST', /\/extend$/)[0]?.body).toEqual({ timeout_seconds: 345_600 });
  });

  it('refuses a persistent start above Revyl\'s maximum without stopping it', async () => {
    const id = '22222222-3333-4444-8555-666666666666';
    const fake = new FakeRevyl()
      .on('GET', /\/computer-runs\/persistent$/, () => json({ computers: [{ computer_id: id, state: 'stopped', durable: true, created_at: '2026-01-01T00:00:00Z' }], total: 1 }))
      .on('POST', /\/start$/, () => json({ detail: 'lifetime_unsupported', max_timeout_seconds: 86_400 }, 409));
    vi.stubGlobal('fetch', fake.fetch);
    vi.stubEnv('REVYL_API_KEY', 'test-key');
    await expect(openPersistent(id, { timeoutMs: 345_600_000, log: false })).rejects.toMatchObject({ code: 'NOT_AVAILABLE_ON_PLATFORM', reason: 'lifetime_unsupported', message: expect.stringContaining('timeoutMs of at most 86400000') });
    expect(fake.calls('POST', /\/start$/)).toHaveLength(1);
    expect(fake.calls('POST', /\/stop$/)).toHaveLength(0);
  });

  it('refuses a persistent lifetime shorter than 9 minutes before calling Revyl', async () => {
    const fake = new FakeRevyl();
    vi.stubGlobal('fetch', fake.fetch);
    vi.stubEnv('REVYL_API_KEY', 'test-key');
    await expect(openPersistent('notes-mac', { timeoutMs: 539_000, log: false })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('at least 540000') });
    expect(fake.calls('GET', /./)).toHaveLength(0);
    expect(fake.calls('POST', /./)).toHaveLength(0);
  });

  it('names Revyl\'s persistent minimum when Revyl refuses a lifetime as too short', async () => {
    const id = '22222222-3333-4444-8555-666666666666';
    const fake = new FakeRevyl()
      .on('GET', /\/computer-runs\/persistent$/, () => json({ computers: [{ computer_id: id, state: 'stopped', durable: true, created_at: '2026-01-01T00:00:00Z' }], total: 1 }))
      .on('POST', /\/start$/, () => json({ detail: 'invalid_request', min_timeout_seconds: 600 }, 422));
    vi.stubGlobal('fetch', fake.fetch);
    vi.stubEnv('REVYL_API_KEY', 'test-key');
    await expect(openPersistent(id, { timeoutMs: 540_000, log: false })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('timeoutMs of at least 600000') });
  });

  it.each([['starting', true], ['stopped', false]])('follows a run replacing a failed persistent start only while the computer is starting (%s)', async (state, opens) => {
    const id = '22222222-3333-4444-8555-666666666666';
    const computer = (computerState: string) => ({ computer_id: id, state: computerState, durable: true, created_at: '2026-01-01T00:00:00Z' });
    const reports = ['failed', 'active'];
    const fake = new FakeRevyl()
      .on('GET', /\/computer-runs\/persistent$/, () => json({ computers: [computer('stopped')], total: 1 }))
      .on('POST', /\/start$/, () => json(computer('starting'), 202))
      .on('GET', new RegExp(`/computer-runs/${id}$`), () => json({ persistent: computer(state) }))
      .on('GET', /\/report$/, () => json({ computer_session_id: id, state: reports.length > 1 ? reports.shift() : reports[0], release: 'confirmed' }))
      .on('POST', /\/stop$/, () => json({ ...contract.stopped, computer_session_id: id }));
    vi.mocked(delay).mockResolvedValue(undefined);
    vi.stubGlobal('fetch', fake.fetch);
    vi.stubEnv('REVYL_API_KEY', 'test-key');
    const opening = openPersistent(id, { log: false });
    if (opens) {
      const session = await opening;
      sessions.push(session);
      expect(session.id).toBe(id);
    } else {
      await expect(opening).rejects.toMatchObject({ code: 'SESSION_START_FAILED' });
    }
    expect(reports).toEqual(['active']);
  });

  it.each(['inline', 'named'])('opens %s Linux through the public entry point', async (mode) => {
    const fake = fakeMac();
    vi.stubGlobal('fetch', fake.fetch);
    vi.stubEnv('REVYL_API_KEY', 'test-key');
    const dir = await mkdtemp(join(tmpdir(), 'verify-linux-'));
    await writeFile(join(dir, 'verify.config.ts'), `export default {targets:{linux:{platform:'linux'}}}`);
    const session = await open(mode === 'inline' ? { platform: 'linux' } : 'linux', { config: join(dir, 'verify.config.ts'), log: false });
    sessions.push(session);
    expect(session.platform).toBe('linux');
    expect(fake.requests[0]?.body).toEqual({ computer_session_id: session.id, os: 'linux' });
    await expect(session.instruction('hi')).rejects.toMatchObject({ code: 'NOT_AVAILABLE_ON_PLATFORM' });
    await expect(session.validation('hi')).rejects.toMatchObject({ code: 'NOT_AVAILABLE_ON_PLATFORM' });
    expect(fake.requests).toHaveLength(1);
  });

  it('is ready as soon as Revyl answers its waiting read, without submitting a probe operation', async () => {
    vi.useFakeTimers();
    const fake = fakeMac().on('POST', /^\/api\/v1\/computer-runs$/, ({ body }) => json({ computer_session_id: body.computer_session_id, state: 'starting' }))
      .on('GET', /\/computer-runs\/[^/]+$/, () => json({ computer_session_id: fake.requests[0]?.body.computer_session_id, state: 'active' }));
    let ready = false;
    const pending = start(fake).then((session) => { ready = true; return session; });
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).toBe(true);
    await pending;
    expect(fake.calls('GET', STATE_READ).map(({ path, query }) => [path.endsWith('/report'), query.get('wait_seconds')])).toEqual([[false, '10']]);
    expect(fake.calls('POST', /\/operations$/)).toHaveLength(0);
  });

  it('still pauses between reads when Revyl answers a waiting read at once', async () => {
    vi.useFakeTimers();
    vi.mocked(delay).mockResolvedValue(undefined);
    let reads = 0;
    const fake = fakeMac().on('POST', /^\/api\/v1\/computer-runs$/, ({ body }) => json({ computer_session_id: body.computer_session_id, state: 'starting' }))
      .on('GET', /\/computer-runs\/[^/]+$/, () => json({ computer_session_id: fake.requests[0]?.body.computer_session_id, state: reads++ < 2 ? 'starting' : 'active' }));
    await start(fake);
    expect(fake.calls('GET', STATE_READ)).toHaveLength(3);
    expect(vi.mocked(delay).mock.calls.map(([ms]) => ms)).toEqual([2_000, 2_000]);
  });

  it('cleans up a failed startup and sanitizes the server failure reason', async () => {
    const fake = fakeMac().on('POST', /^\/api\/v1\/computer-runs$/, ({ body }) => json({ computer_session_id: body.computer_session_id, state: 'failed', failure_reason: 'private runtime payload' }));
    await expect(start(fake)).rejects.toMatchObject({ code: 'SESSION_START_FAILED', message: expect.not.stringContaining('private runtime payload') });
    expect(fake.calls('POST', /\/stop$/)).toHaveLength(1);
  });

  it.each([
    [403, { detail: 'computer_not_enabled' }],
    [503, { error: 'computer_not_enabled' }],
    [503, { detail: 'runtime_unavailable' }],
    [503, { error: 'runtime_unavailable' }],
  ])('explains definite admission refusal %s without a stop mutation', async (status, body) => {
    const fake = fakeMac().on('POST', /^\/api\/v1\/computer-runs$/, () => json(body, status));
    await expect(start(fake)).rejects.toMatchObject({ code: 'NOT_AVAILABLE_ON_PLATFORM', message: expect.stringContaining('Mac computers need a current paid Revyl plan') });
    expect(fake.requests).toHaveLength(1);
  });

  it('times out startup and stops the run', async () => {
    const timeout = AbortSignal.timeout;
    const controller = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => ms === 600_000 ? controller.signal : timeout(ms));
    const fake = fakeMac().on('POST', /^\/api\/v1\/computer-runs$/, ({ body }) => json({ computer_session_id: body.computer_session_id, state: 'starting' }))
      .on('GET', /\/report$/, () => json({ computer_session_id: fake.requests[0]?.body.computer_session_id, state: 'starting' }));
    const pending = expect(start(fake)).rejects.toMatchObject({ code: 'TIMEOUT', message: expect.stringContaining('no computer could be assigned') });
    await vi.waitFor(() => expect(fake.requests).toHaveLength(1));
    controller.abort();
    await pending;
    expect(fake.calls('POST', /\/stop$/)).toHaveLength(1);
  });

  it.each(['mac', 'linux'] as const)('does not retry or stop definite %s capacity refusal', async (platform) => {
    const fake = fakeMac().on('POST', /^\/api\/v1\/computer-runs$/, () => json({ detail: 'computer_limit' }, 429));
    await expect(start(fake, [], platform)).rejects.toMatchObject({ code: 'COMPUTER_LIMIT', message: expect.stringContaining('queued work (including iOS) or the concurrency limit. Verify will not retry the start.') });
    expect(fake.requests).toHaveLength(1);
  });

  it('surfaces the 120-second no-host transition without shortening the start timeout', async () => {
    vi.useFakeTimers();
    const beganAt = Date.now();
    const fake = fakeMac().on('POST', /^\/api\/v1\/computer-runs$/, ({ body }) => json({ computer_session_id: body.computer_session_id, state: 'starting' }))
      .on('GET', STATE_READ, () => json({ computer_session_id: fake.requests[0]?.body.computer_session_id, state: Date.now() - beganAt < 120_000 ? 'starting' : 'failed', failure_reason: 'no_host' }));
    const pending = expect(start(fake)).rejects.toMatchObject({ code: 'SESSION_START_FAILED', message: expect.stringContaining('No host claimed the start within the 120-second unclaimed-start window.') });
    await vi.advanceTimersByTimeAsync(120_001);
    await pending;
    expect(fake.calls('GET', STATE_READ)).toHaveLength(2);
    expect(fake.calls('POST', /\/stop$/)).toHaveLength(1);
  });

  it('explains device_limit without guessing the capacity cause', async () => {
    const fake = fakeMac().on('POST', /^\/api\/v1\/computer-runs$/, ({ body }) => json({ computer_session_id: body.computer_session_id, state: 'failed', failure_reason: 'device_limit' }));
    await expect(start(fake)).rejects.toMatchObject({ code: 'SESSION_START_FAILED', message: expect.stringContaining('queued work (including iOS) or the concurrency limit') });
  });

  it('still cleans up an admitted start when a readiness read becomes unavailable', async () => {
    vi.useFakeTimers();
    const fake = fakeMac().on('POST', /^\/api\/v1\/computer-runs$/, ({ body }) => json({ computer_session_id: body.computer_session_id, state: 'starting' }))
      .on('GET', STATE_READ, () => json({ detail: 'runtime_unavailable' }, 503));
    const pending = expect(start(fake)).rejects.toMatchObject({ code: 'NOT_AVAILABLE_ON_PLATFORM' });
    await vi.advanceTimersByTimeAsync(10_001);
    await pending;
    expect(fake.calls('POST', /\/stop$/)).toHaveLength(1);
  });

  it('requires terminal state even with confirmed release on close', async () => {
    const fake = fakeMac().on('POST', /\/computer-runs\/([^/]+)\/stop$/, (_request, match) => json({ computer_session_id: match[1], state: 'closing', release: 'confirmed' }));
    await expect((await start(fake)).close()).rejects.toMatchObject({ code: 'API_ERROR' });
  });

  it('does not send unsupported agent steps', async () => {
    const fake = fakeMac().on('POST', /\/steps$/, () => json({ detail: 'step_engine_unavailable' }, 409));
    const session = await start(fake);
    await expect(session.instruction('hi')).rejects.toMatchObject({ code: 'NOT_AVAILABLE_ON_PLATFORM' });
    expect(fake.requests).toHaveLength(1);
    await expect(session.validation('ready', { soft: true })).rejects.toMatchObject({ code: 'NOT_AVAILABLE_ON_PLATFORM' });
  });

  it.each([
    ['stopped', 'unknown'],
    ['starting', 'pending'],
  ])('reports uncertain physical release rather than claiming the computer closed (%s/%s)', async (state, release) => {
    const fake = fakeMac().on('POST', /\/computer-runs\/([^/]+)\/stop$/, (_request, match) => json({ computer_session_id: match[1], state, release }));
    const lines: string[] = [];
    const session = await start(fake, lines);
    await expect(session.close()).rejects.toMatchObject({ code: 'ACTION_UNCERTAIN', message: expect.stringContaining('no computer could be assigned') });
    expect(lines).not.toContain('mac: closed');
    expect(lines.at(-1)).toContain('close failed');
    expect(lines.at(-1)).toContain('Mac computers need a current paid Revyl plan');
    await expect(session.close()).rejects.toMatchObject({ code: 'ACTION_UNCERTAIN' });
    expect(fake.calls('POST', /\/stop$/)).toHaveLength(1);
  });

  it.each([
    ['confirms during the wait', ['unknown', 'unknown', 'confirmed'], undefined],
    ['still settling after the wait', ['unknown'], 'RELEASE_PENDING'],
  ] as const)('waits for a stopped computer whose Mac is still confirming its release (%s)', async (_scenario, releases, code) => {
    let reads = 0;
    const fake = fakeMac()
      .on('POST', /\/computer-runs\/([^/]+)\/stop$/, (_request, match) => json({ computer_session_id: match[1], state: 'stopped', release: 'unknown', expires_at: '2099-01-01T01:00:00Z' }))
      .on('GET', /\/report$/, () => json({ computer_session_id: fake.requests[0]?.body.computer_session_id, state: 'stopped', release: releases[Math.min(reads++, releases.length - 1)], expires_at: '2099-01-01T01:00:00Z' }));
    const lines: string[] = [];
    const session = await start(fake, lines);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.mocked(delay).mockImplementation(async (ms) => { vi.setSystemTime(Date.now() + Number(ms)); });
    const outcome = await session.close().then(() => undefined, (error: unknown) => error);
    if (code === undefined) {
      expect(outcome).toBeUndefined();
      expect(lines).toContain('mac: closed');
      expect(fake.calls('GET', /\/report$/)).toHaveLength(3);
      return;
    }
    expect(outcome).toMatchObject({ code });
    expect(fake.calls('GET', /\/report$/)).toHaveLength(60);
    fake.on('GET', /\/report$/, () => json({ computer_session_id: fake.requests[0]?.body.computer_session_id, state: 'stopped', release: 'confirmed' }))
      .on('POST', /\/computer-runs\/([^/]+)\/stop$/, (_request, match) => json({ ...contract.stopped, computer_session_id: match[1] }));
    await expect(session.close()).resolves.toBeUndefined();
    expect(fake.calls('POST', /\/stop$/)).toHaveLength(2);
  });

  it.each([
    ['confirmed', 'SESSION_ENDED'],
    ['pending', 'ACTION_UNCERTAIN'],
  ] as const)('ends an operation that close() interrupts with release %s as %s', async (release, code) => {
    const fake = fakeMac()
      .on('POST', /\/operations$/, () => json(null, 202))
      .on('GET', /\/operations\/[^/]+$/, () => json(null, 202))
      .on('POST', /\/computer-runs\/([^/]+)\/stop$/, (_request, match) => json({ computer_session_id: match[1], state: 'stopped', release }));
    const session = await start(fake);
    const pending = session.exec(['sleep', '300']).then(() => undefined, (error: unknown) => error);
    await vi.waitFor(() => expect(fake.calls('POST', /\/operations$/)).toHaveLength(1));
    await session.close().catch(() => undefined);
    const error = await pending;
    expect(error).toMatchObject({ code });
    expect((error as Error).message.includes('close()')).toBe(code === 'SESSION_ENDED');
    expect(fake.calls('POST', /\/operations$/)).toHaveLength(1);
  });

  it('reports an unconfirmed release past the computer\'s lifetime as uncertain without waiting', async () => {
    const fake = fakeMac().on('POST', /\/computer-runs\/([^/]+)\/stop$/, (_request, match) => json({ computer_session_id: match[1], state: 'stopped', release: 'unknown', expires_at: '2000-01-01T00:00:00Z' }));
    const session = await start(fake);
    await expect(session.close()).rejects.toMatchObject({ code: 'ACTION_UNCERTAIN' });
    expect(fake.calls('GET', /\/report$/)).toHaveLength(0);
  });

  it.each(['mac', 'linux'] as const)('reads and saves the supported %s screenshot endpoint', async (platform) => {
    const bytes = png(800, 600);
    const fake = fakeMac().on('GET', /\/screen\/screenshot$/, () => json({ width: 800, height: 600, png: Buffer.from(bytes).toString('base64') }));
    const session = await start(fake, [], platform);
    const dir = await mkdtemp(join(tmpdir(), 'verify-shot-'));
    const path = join(dir, 'nested', 'screen.png');
    expect(Buffer.from(await session.screenshot({ path }))).toEqual(Buffer.from(bytes));
    expect(await readFile(path)).toEqual(Buffer.from(bytes));
  });
});

describe('computer startup screenshots', () => {
  function useScreenshotTimers(): void {
    vi.useFakeTimers();
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), ms);
      return controller.signal;
    });
    vi.mocked(delay).mockImplementation((ms, value, { signal } = {}) => new Promise((resolve, reject) => {
      const abort = () => { clearTimeout(timer); reject(signal?.reason); };
      const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(value); }, ms);
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });
    }));
  }

  it.each([
    [409, 'screen_starting', 'detail'],
    [409, 'screen_unavailable', 'detail'],
    [503, 'screen_unavailable', 'detail'],
    [503, 'screen_unavailable', 'message'],
    [503, 'screen_unavailable', 'error'],
  ] as const)('retries HTTP %s %s in %s with bounded exponential delays', async (status, code, field) => {
    useScreenshotTimers();
    const times: number[] = [];
    const bytes = png(800, 600);
    const fake = fakeMac().on('GET', /\/screen\/screenshot$/, () => {
      times.push(Date.now());
      return times.length < 5 ? json({ [field]: code }, status) : json({ width: 800, height: 600, png: Buffer.from(bytes).toString('base64') });
    });
    const session = await start(fake);
    const began = Date.now();
    const pending = session.screenshot();
    await vi.advanceTimersByTimeAsync(5_500);
    expect(Buffer.from(await pending)).toEqual(Buffer.from(bytes));
    expect(times.map((time) => time - began)).toEqual([0, 500, 1_500, 3_500, 5_500]);
    expect(fake.calls('POST', /\/computer-runs$/)).toHaveLength(1);
    expect(fake.calls('POST', /\/operations$/)).toHaveLength(0);
  });

  it('exhausts the fixed window from active readiness and never resets it', async () => {
    useScreenshotTimers();
    const times: number[] = [];
    const bytes = png(800, 600);
    const fake = fakeMac().on('GET', /\/screen\/screenshot$/, () => {
      times.push(Date.now());
      return times.length === 1 ? json({ width: 800, height: 600, png: Buffer.from(bytes).toString('base64') }) : json({ detail: 'screen_unavailable' }, 503);
    });
    const session = await start(fake);
    const ready = Date.now();
    await vi.advanceTimersByTimeAsync(20_000);
    await session.screenshot();
    await vi.advanceTimersByTimeAsync(9_000);
    const pending = expect(session.screenshot()).rejects.toMatchObject({ code: 'SESSION_BUSY', message: expect.stringContaining('desktop is not ready') });
    await vi.advanceTimersByTimeAsync(1_000);
    await pending;
    expect(Date.now() - ready).toBe(30_000);
    expect(times.map((time) => time - ready)).toEqual([20_000, 29_000, 29_500]);
    await expect(session.screenshot()).rejects.toMatchObject({ code: 'SESSION_BUSY' });
    expect(times).toHaveLength(4);
    fake.on('GET', /\/screen\/screenshot$/, () => json({ width: 800, height: 600, png: Buffer.from(bytes).toString('base64') }));
    expect(Buffer.from(await session.screenshot())).toEqual(Buffer.from(bytes));
  });

  it('does not clip a healthy first screenshot to the startup window', async () => {
    useScreenshotTimers();
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const bytes = png(800, 600);
    const fake = fakeMac().on('GET', /\/screen\/screenshot$/, async () => {
      await delay(500);
      return json({ width: 800, height: 600, png: Buffer.from(bytes).toString('base64') });
    });
    const session = await start(fake);
    await vi.advanceTimersByTimeAsync(29_999);
    timeout.mockClear();
    const pending = session.screenshot();
    await vi.advanceTimersByTimeAsync(500);
    expect(Buffer.from(await pending)).toEqual(Buffer.from(bytes));
    expect(timeout.mock.calls.flat()).toEqual([30_000, 30_000]);
    expect(fake.calls('GET', /\/screen\/screenshot$/)).toHaveLength(1);
  });

  it('exhausts the startup window at 30 seconds during a pending retry request', async () => {
    useScreenshotTimers();
    const fake = fakeMac().on('GET', /\/screen\/screenshot$/, () => json({ detail: 'screen_unavailable' }, 503));
    const client = fake.client();
    const send = client.send.bind(client);
    let attempts = 0;
    vi.spyOn(client, 'send').mockImplementation((method, path, options) => {
      if (path.endsWith('/screen/screenshot') && ++attempts === 2) {
        return new Promise((_resolve, reject) => options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true }));
      }
      return send(method, path, options);
    });
    const session = await ComputerSession.start(client, validateTarget({ platform: 'linux' }) as ResolvedComputerTarget, { stepTimeout: 1000, log: undefined });
    sessions.push(session);
    const pending = expect(session.screenshot()).rejects.toMatchObject({ code: 'SESSION_BUSY', message: expect.stringContaining('desktop is not ready') });
    await vi.advanceTimersByTimeAsync(30_000);
    await pending;
    expect(attempts).toBe(2);
  });

  it('uses the full retry budget from active readiness, not creation', async () => {
    useScreenshotTimers();
    const fake: FakeRevyl = fakeMac().on('POST', /^\/api\/v1\/computer-runs$/, ({ body }) => json({ computer_session_id: body.computer_session_id, state: 'starting' }))
      .on('GET', STATE_READ, () => json({ computer_session_id: fake.requests[0]?.body.computer_session_id, state: 'active' }))
      .on('GET', /\/screen\/screenshot$/, () => json({ detail: 'screen_unavailable' }, 503));
    const session = await start(fake);
    const readyAt = Date.now();
    const pending = expect(session.screenshot()).rejects.toMatchObject({ code: 'SESSION_BUSY' });
    await vi.advanceTimersByTimeAsync(30_000);
    await pending;
    expect(Date.now() - readyAt).toBe(30_000);
    expect(fake.calls('GET', /\/screen\/screenshot$/)).toHaveLength(17);
  });

  it.each([
    [503, { detail: 'screen_starting' }],
    [502, { detail: 'screen_unavailable' }],
    [500, { detail: 'screen_unavailable' }],
    [503, { detail: 'unrelated' }],
    [409, { detail: 'screen_unavailable later' }],
    [409, { detail: ['screen_unavailable'] }],
    [409, { detail: { code: 'screen_unavailable' } }],
    [503, { code: 'screen_unavailable' }],
    [401, { detail: 'screen_unavailable' }],
    [404, { detail: 'run_closed' }],
  ])('does not retry unrelated HTTP %s structured responses %j', async (status, body) => {
    const fake = fakeMac().on('GET', /\/screen\/screenshot$/, () => json(body, status));
    await expect((await start(fake)).screenshot()).rejects.toMatchObject({ name: 'VerifyError' });
    expect(fake.calls('GET', /\/screen\/screenshot$/)).toHaveLength(1);
  });

  it('does not retry screenshot transport failures', async () => {
    const fake = fakeMac().on('GET', /\/screen\/screenshot$/, () => { throw new Error('private transport error'); });
    await expect((await start(fake)).screenshot()).rejects.toMatchObject({ code: 'API_ERROR', message: expect.not.stringContaining('private transport error') });
    expect(fake.calls('GET', /\/screen\/screenshot$/)).toHaveLength(1);
  });

  it('cancels the retry delay on close without replaying any mutation', async () => {
    useScreenshotTimers();
    const fake = fakeMac().on('GET', /\/screen\/screenshot$/, () => json({ detail: 'screen_starting' }, 409));
    const session = await start(fake);
    const pending = expect(session.screenshot()).rejects.toMatchObject({ code: 'TIMEOUT' });
    await vi.advanceTimersByTimeAsync(100);
    await session.close();
    await pending;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fake.calls('GET', /\/screen\/screenshot$/)).toHaveLength(1);
    expect(fake.calls('POST', /\/stop$/)).toHaveLength(1);
  });

  it('stops retrying at expiry instead of waiting out the startup window', async () => {
    useScreenshotTimers();
    const fake = fakeMac().on('POST', /^\/api\/v1\/computer-runs$/, ({ body }) => json({ ...contract.active, computer_session_id: body.computer_session_id, expires_at: new Date(Date.now() + 750).toISOString() }))
      .on('GET', /\/screen\/screenshot$/, () => json({ detail: 'screen_unavailable' }, 503));
    const session = await start(fake);
    const pending = expect(session.screenshot()).rejects.toMatchObject({ code: 'TIMEOUT' });
    await vi.advanceTimersByTimeAsync(750);
    await pending;
    expect(fake.calls('GET', /\/screen\/screenshot$/)).toHaveLength(2);
    await expect(session.screenshot()).rejects.toMatchObject({ code: 'SESSION_ENDED' });
  });
});

describe('computer expiry', () => {
  it('exposes a copy of expires_at and refuses expired operations while allowing close', async () => {
    vi.useFakeTimers();
    const expiresAt = new Date(Date.now() + 3_600_000);
    const fake = fakeMac().on('POST', /^\/api\/v1\/computer-runs$/, ({ body }) => json({ computer_session_id: body.computer_session_id, state: 'active', expires_at: expiresAt.toISOString() }));
    const session = await start(fake);
    expect(session.expiresAt).toEqual(expiresAt);
    session.expiresAt?.setTime(0);
    expect(session.expiresAt).toEqual(expiresAt);
    await vi.advanceTimersByTimeAsync(3_600_000);
    await expect(session.exec(['true'])).rejects.toMatchObject({ code: 'SESSION_ENDED' });
    await expect(session.screenshot()).rejects.toMatchObject({ code: 'SESSION_ENDED' });
    await session.close();
    expect(fake.calls('POST', /\/operations$/)).toHaveLength(0);
    expect(fake.calls('POST', /\/stop$/)).toHaveLength(1);
  });

  it.each([undefined, null])('allows an older report with expires_at %s', async (expires_at) => {
    const fake = fakeMac().on('POST', /^\/api\/v1\/computer-runs$/, ({ body }) => json({ computer_session_id: body.computer_session_id, state: 'active', expires_at }));
    expect((await start(fake)).expiresAt).toBeUndefined();
  });

  it.each(['not-a-date', '2026-10-26T12:00:00', '2026-02-30T12:00:00Z', '2026-10-26T24:00:00Z', 123])('rejects invalid expires_at %s', async (expires_at) => {
    const fake = fakeMac().on('POST', /^\/api\/v1\/computer-runs$/, ({ body }) => json({ computer_session_id: body.computer_session_id, state: 'active', expires_at }));
    await expect(start(fake)).rejects.toMatchObject({ code: 'API_ERROR', message: 'Revyl returned an invalid computer response.' });
  });

  it('bounds pending operation observation by remaining lifetime without replay', async () => {
    vi.useFakeTimers();
    const nativeTimeout = AbortSignal.timeout;
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => ms === 1000 ? controller.signal : nativeTimeout(ms));
    const fake = fakeMac().on('POST', /^\/api\/v1\/computer-runs$/, ({ body }) => json({ computer_session_id: body.computer_session_id, state: 'active', expires_at: new Date(Date.now() + 1000).toISOString() }))
      .on('POST', /\/operations$/, () => json(null, 202));
    const session = await start(fake);
    const pending = expect(session.exec(['true'])).rejects.toMatchObject({ code: 'ACTION_UNCERTAIN' });
    await vi.advanceTimersByTimeAsync(1000);
    controller.abort();
    await pending;
    expect(timeout).toHaveBeenCalledWith(1000);
    expect(fake.calls('POST', /\/operations$/)).toHaveLength(1);
    expect(fake.calls('GET', /\/operations\//)).toHaveLength(0);
  });

  it('bounds screenshot observation by remaining lifetime', async () => {
    const nativeTimeout = AbortSignal.timeout;
    const controller = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => ms <= 1000 ? controller.signal : nativeTimeout(ms));
    const fake = fakeMac().on('POST', /^\/api\/v1\/computer-runs$/, ({ body }) => json({ computer_session_id: body.computer_session_id, state: 'active', expires_at: new Date(Date.now() + 1000).toISOString() }))
      .on('GET', /\/screen\/screenshot$/, () => new Promise((_resolve, reject) => controller.signal.addEventListener('abort', () => reject(new Error('expired')), { once: true })));
    const session = await start(fake);
    const pending = expect(session.screenshot()).rejects.toMatchObject({ code: 'TIMEOUT' });
    await vi.waitFor(() => expect(fake.calls('GET', /\/screen\/screenshot$/)).toHaveLength(1));
    controller.abort();
    await pending;
  });
});

describe.each(['mac', 'linux'] as const)('%s computer recording', (platform) => {
  function recordingFake(state = 'stopped', release = 'confirmed'): FakeRevyl {
    const fake = fakeMac();
    return fake.on('GET', /\/report$/, () => json({ computer_session_id: fake.requests[0]?.body.computer_session_id, state, release, expires_at: '2000-01-01T00:00:00Z' }));
  }

  it('returns private HTTPS metadata after close, without fetching or logging the signed URL', async () => {
    const url = 'https://recording.test/video.mp4?signature=private';
    const fake = recordingFake().on('GET', /\/recording$/, () => json({ url, duration_seconds: 1.5, started_at: '2026-10-26T12:00:00+01:00' }));
    const lines: string[] = [];
    const session = await start(fake, lines, platform);
    await session.close();
    expect(await session.recording()).toEqual({ url, durationSeconds: 1.5, startedAt: new Date('2026-10-26T11:00:00Z') });
    expect(fake.requests.map((r) => r.path.split('/').at(-1))).toEqual(['computer-runs', 'stop', 'report', 'recording']);
    expect(lines.join('\n')).not.toContain('signature');
  });

  it('omits nullable optional metadata', async () => {
    const fake = recordingFake().on('GET', /\/recording$/, () => json({ url: 'https://recording.test/video', duration_seconds: null, started_at: null }));
    expect(await (await start(fake, [], platform)).recording()).toEqual({ url: 'https://recording.test/video' });
  });

  it('accepts zero duration and an absent start timestamp', async () => {
    const fake = recordingFake().on('GET', /\/recording$/, () => json({ url: 'https://recording.test/video', duration_seconds: 0 }));
    expect(await (await start(fake, [], platform)).recording()).toEqual({ url: 'https://recording.test/video', durationSeconds: 0 });
  });

  it('rejects a nonfinite wire duration without exposing the URL', async () => {
    const fake = recordingFake().on('GET', /\/recording$/, () => new Response('{"url":"https://recording.test/?signature=private","duration_seconds":1e999}'));
    await expect((await start(fake, [], platform)).recording()).rejects.toMatchObject({ code: 'API_ERROR', message: 'Revyl returned an invalid computer response.' });
  });

  it('returns null only for the recording_unavailable error once timeoutMs has passed', async () => {
    const fake = recordingFake().on('GET', /\/recording$/, () => json({ error: 'recording_unavailable' }, 404));
    expect(await (await start(fake, [], platform)).recording({ timeoutMs: 0 })).toBeNull();
    expect(fake.calls('GET', /\/recording$/)).toHaveLength(1);
  });

  it.each([['active', 'confirmed'], ['stopped', 'pending'], ['failed', 'unknown']])('refuses pre-release recording %s/%s without fetching it', async (state, release) => {
    const fake = recordingFake(state, release);
    await expect((await start(fake, [], platform)).recording()).rejects.toMatchObject({ code: 'SESSION_BUSY' });
    expect(fake.calls('GET', /\/recording$/)).toHaveLength(0);
  });

  it.each([
    { url: 'http://recording.test/?signature=private' },
    { url: 'invalid?signature=private' },
    { url: 'https:recording.test/video?signature=private' },
    { url: 'https://recording.test/\n?signature=private' },
    { url: 'https://user:password@recording.test/?signature=private' },
    { url: 'https://recording.test/?signature=private', duration_seconds: -1 },
    { url: 'https://recording.test/?signature=private', duration_seconds: '2' },
    { url: 'https://recording.test/?signature=private', started_at: '2026-10-26T12:00:00' },
    { url: 'https://recording.test/?signature=private', started_at: 'bad' },
    { url: 'https://recording.test/?signature=private', started_at: '2026-02-30T12:00:00Z' },
    null,
  ])('rejects malformed recording metadata privately: %j', async (metadata) => {
    const fake = recordingFake().on('GET', /\/recording$/, () => json(metadata));
    await expect((await start(fake, [], platform)).recording()).rejects.toMatchObject({ code: 'API_ERROR', message: 'Revyl returned an invalid computer response.' });
  });

  it('does not treat an unrelated recording 404 as absence', async () => {
    const fake = recordingFake().on('GET', /\/recording$/, () => json({ error: 'inaccessible' }, 404));
    await expect((await start(fake, [], platform)).recording()).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

const startComputer = start;
describe.each(['mac', 'linux'] as const)('%s computer operations', (platform) => {
  const start = (fake: FakeRevyl, lines: string[] = []) => startComputer(fake, lines, platform);
  it('matches Python UUIDv5 for the operation identity', () => {
    expect(computerOperationId(contract.uuidV5!.session_id, contract.uuidV5!.request_id)).toBe(contract.uuidV5!.operation_id);
  });

  it('executes argv without a shell, sends stdin as base64 and decodes output', async () => {
    const fake = result(fakeMac(), contract.exec);
    const session = await start(fake);
    expect(await session.exec(['printf', '%s', 'a b'], { stdin: 'input', timeout: 300_000 })).toEqual({ exitCode: 0, stdout: 'ok\n', stderr: '', outputTruncated: false });
    const request = fake.calls('POST', /\/operations$/)[0]!;
    expect(request.body.command).toEqual({ kind: 'exec', argv_b64: ['cHJpbnRm', 'JXM=', 'YSBi'], stdin: 'aW5wdXQ=', timeout_ms: 300_000 });
    expect(request.headers.get('prefer')).toBe('respond-async');
  });

  it.each([
    ['Revyl says the output was cut', () => contract.truncatedExec, { outputTruncated: true, stdoutByteCount: 5_242_880, stderrByteCount: 0 }],
    ['an older backend kept exactly 1 MiB', () => ({ outcome: 'succeeded', result: { kind: 'exec', exit_code: 0, stdout: Buffer.alloc(1_048_576, 120).toString('base64'), stderr: '' } }), { outputTruncated: true }],
  ])('reports truncated exec output when %s', async (_name, execution, expected) => {
    const session = await start(result(fakeMac(), execution()));
    const { stdout, stderr, ...rest } = await session.exec(['true']);
    expect(rest).toEqual({ exitCode: 0, ...expected });
  });

  it.each([{ output_truncated: 'yes' }, { stdout_byte_count: -1 }, { stderr_byte_count: 1.5 }])('rejects an exec result with %j', async (fields) => {
    const session = await start(result(fakeMac(), { outcome: 'succeeded', result: { kind: 'exec', exit_code: 0, ...fields } }));
    await expect(session.exec(['true'])).rejects.toMatchObject({ code: 'API_ERROR' });
  });

  it('throws on nonzero exit unless check is false', async () => {
    const fake = result(fakeMac(), contract.nonzero);
    const session = await start(fake);
    await expect(session.exec(['false'])).rejects.toMatchObject({ code: 'COMMAND_FAILED' });
    expect(await session.exec(['false'], { check: false })).toEqual({ exitCode: 7, stdout: '', stderr: 'no', outputTruncated: false });
  });

  it('polls the deterministic operation id after null 202 without resubmitting', async () => {
    vi.useFakeTimers();
    let polls = 0;
    const fake = fakeMac().on('POST', /\/operations$/, () => json(null, 202)).on('GET', /\/operations\/([^/]+)$/, (_request, match) => {
      if (++polls === 1) return json(null, 202);
      return json({ computer_session_id: fake.requests[0]?.body.computer_session_id, operation_id: match[1], execution: { outcome: 'succeeded', result: { kind: 'exec', exit_code: 0 } }, evidence: 'recorded' });
    });
    const session = await start(fake);
    const pending = session.exec(['true']);
    await vi.advanceTimersByTimeAsync(4_001);
    expect(await pending).toEqual({ exitCode: 0, stdout: '', stderr: '', outputTruncated: false });
    expect(fake.calls('POST', /\/operations$/)).toHaveLength(1);
    expect(polls).toBe(2);
  });

  it('keeps the submission alive beyond the owner’s 60-second async hold', async () => {
    const fake = result(fakeMac(), { outcome: 'succeeded', result: { kind: 'exec', exit_code: 0 } });
    const client = fake.client();
    const send = vi.spyOn(client, 'send');
    const session = await ComputerSession.start(client, validateTarget({ platform: 'mac' }) as ResolvedComputerTarget, { stepTimeout: 1000, log: undefined });
    sessions.push(session);
    await session.exec(['true']);
    const options = send.mock.calls.find((call) => call[1].endsWith('/operations'))?.[2];
    expect(options?.timeoutMs).toBeGreaterThan(60_000);
    expect(options?.retry).toBe(false);
  });

  it('refuses malformed pending responses instead of polling an invented contract', async () => {
    const fake = fakeMac().on('POST', /\/operations$/, () => json({ status: 'pending' }, 202));
    const session = await start(fake);
    await expect(session.exec(['true'])).rejects.toMatchObject({ code: 'API_ERROR' });
    expect(fake.calls('GET', /\/operations\//)).toHaveLength(0);
  });

  it('retains a confirmed outcome when report evidence failed and makes the gap visible', async () => {
    const fake = fakeMac().on('POST', /\/operations$/, ({ body }) => json({ computer_session_id: body.computer_session_id, operation_id: computerOperationId(body.computer_session_id, body.request_id), execution: { outcome: 'succeeded', result: { kind: 'exec', exit_code: 0 } }, evidence: 'failed' }));
    const lines: string[] = [];
    const session = await start(fake, lines);
    expect((await session.exec(['true'])).exitCode).toBe(0);
    expect(lines.at(-1)).toContain('report evidence failed');
  });

  it('maps file and process operations one-to-one', async () => {
    const processId = '11111111-2222-4333-8444-555555555555';
    const fake = fakeMac().on('POST', /\/operations$/, ({ body }) => {
      const results = {
        file_read: { kind: 'file_read', data: '_-8=' },
        file_write: { kind: 'file_write', byte_count: 3 },
        file_stat: { kind: 'file_stat', file_kind: 'file', size_bytes: 3 },
        process_list: { kind: 'process_list', processes: [{ handle: { computer_session_id: body.computer_session_id, handle_id: processId }, state: 'running' }] },
        process_terminate: { kind: 'process_terminate', termination: 'confirmed' },
      };
      return json({ computer_session_id: body.computer_session_id, operation_id: computerOperationId(body.computer_session_id, body.request_id), execution: { outcome: 'succeeded', result: results[body.command.kind as keyof typeof results] }, evidence: 'recorded' });
    });
    const session = await start(fake);
    expect(await session.readFile('a')).toEqual(Buffer.from([255, 239]));
    await session.writeFile('a', 'hey');
    expect(await session.stat('a')).toEqual({ kind: 'file', size: 3 });
    expect(await session.processes()).toEqual([{ id: processId, state: 'running' }]);
    await session.terminate(processId);
    expect(fake.calls('POST', /\/operations$/).map((r) => r.body.command.kind)).toEqual(['file_read', 'file_write', 'file_stat', 'process_list', 'process_terminate']);
  });

  it('decodes a maximum-sized file without truncation or a regex stack overflow', async () => {
    const bytes = Buffer.alloc(1_048_576, 255);
    const fake = fakeMac().on('POST', /\/operations$/, ({ body }) => json({ computer_session_id: body.computer_session_id, operation_id: computerOperationId(body.computer_session_id, body.request_id), evidence: 'recorded', execution: { outcome: 'succeeded', result: body.command.kind === 'file_stat' ? { kind: 'file_stat', file_kind: 'file', size_bytes: bytes.length } : { kind: 'file_read', data: bytes.toString('base64url') + '==' } } }));
    const session = await start(fake);
    expect(await session.readFile('large.bin')).toEqual(bytes);
  });

  it.each([
    [{ outcome: 'failed', error_code: 'not_found' }, 'NOT_FOUND'],
    [{ outcome: 'failed', error_code: 'access_denied' }, 'ACCESS_DENIED'],
    [{ outcome: 'timed_out', error_code: 'timed_out', termination: 'confirmed' }, 'TIMEOUT'],
    [{ outcome: 'timed_out', error_code: 'timed_out', termination: 'unknown' }, 'ACTION_UNCERTAIN'],
    [{ outcome: 'timed_out', error_code: 'timed_out', termination: 'confirmed', queued: true }, 'NOT_STARTED'],
    [{ outcome: 'timed_out', error_code: 'timed_out', termination: 'confirmed', queued: false }, 'TIMEOUT'],
    [{ outcome: 'timed_out', error_code: 'timed_out', termination: 'confirmed', queued: 'yes' }, 'API_ERROR'],
    [{ outcome: 'unknown', error_code: 'lost_ack', termination: 'unknown' }, 'ACTION_UNCERTAIN'],
  ])('maps execution %j to %s', async (execution, code) => {
    const fake = result(fakeMac(), execution);
    const session = await start(fake);
    await expect(session.exec(['true'], { check: false })).rejects.toMatchObject({ code });
    expect(fake.calls('POST', /\/operations$/)).toHaveLength(1);
  });

  it.each([
    [403, 'computer_not_enabled', 'NOT_AVAILABLE_ON_PLATFORM'],
    [401, 'unauthenticated', 'AUTH_REJECTED'],
    [403, 'forbidden', 'AUTH_REJECTED'],
    [409, 'run_closed', 'SESSION_ENDED'],
    [404, 'inaccessible', 'NOT_FOUND'],
    [404, 'invalid_handle', 'NOT_FOUND'],
    [404, 'operation_not_found', 'ACTION_UNCERTAIN'],
    [409, 'owner_unavailable', 'ACTION_UNCERTAIN'],
    [409, 'request_conflict', 'SESSION_BUSY'],
    [429, 'operation_limit', 'SESSION_BUSY'],
    [422, 'invalid_request', 'INVALID_ARGUMENT'],
    [503, 'evidence_unavailable', 'ACTION_UNCERTAIN'],
    [503, 'runtime_unavailable', 'NOT_AVAILABLE_ON_PLATFORM'],
    [429, 'computer_limit', 'COMPUTER_LIMIT'],
  ])('maps HTTP %s %s to %s', async (status, detail, code) => {
    const fake = fakeMac().on('POST', /\/operations$/, () => json({ detail }, status));
    const session = await start(fake);
    await expect(session.exec(['true'])).rejects.toMatchObject({ code });
    expect(fake.calls('POST', /\/operations$/)).toHaveLength(1);
  });

  it('does not repeat a mutation after transport failure or echo its raw error', async () => {
    const fake = fakeMac().on('POST', /\/operations$/, () => { throw new Error('private payload'); });
    const session = await start(fake);
    await expect(session.exec(['true'])).rejects.toMatchObject({ code: 'ACTION_UNCERTAIN', message: expect.not.stringContaining('private payload') });
    expect(fake.calls('POST', /\/operations$/)).toHaveLength(1);
  });

  it('rejects invalid inputs before submitting operations', async () => {
    const fake = fakeMac();
    const session = await start(fake);
    for (const path of ['/etc/passwd', '../a', 'a//b', 'a/./b', 'a\\b', 'a\nb']) await expect(session.readFile(path)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(session.exec([])).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(session.exec(['a\0'])).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(session.exec(['a'], { timeout: 300_001 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(session.exec(['a'], { stdin: Buffer.alloc(16_384) })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(session.terminate('123')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(fake.calls('POST', /\/operations$/)).toHaveLength(0);
  });

  it('rejects a response for a different session or result kind', async () => {
    const fake = result(fakeMac(), { outcome: 'succeeded', result: { kind: 'file_write', byte_count: 3 } });
    const session = await start(fake);
    await expect(session.exec(['true'])).rejects.toMatchObject({ code: 'API_ERROR' });
    fake.on('POST', /\/operations$/, () => json({ computer_session_id: 'other', operation_id: 'other', execution: {}, evidence: 'recorded' }));
    await expect(session.readFile('a')).rejects.toMatchObject({ code: 'API_ERROR' });
  });
});

describe('computer file transfers', () => {
  const transferId = '33333333-4444-4555-8666-777777777777';
  const wirePath = (path: string) => Buffer.from(path).toString('base64').replaceAll('+', '-').replaceAll('/', '_');
  const operations = (fake: FakeRevyl, results: Record<string, unknown>) => fake.on('POST', /\/operations$/, ({ body }) => json({ computer_session_id: body.computer_session_id, operation_id: computerOperationId(body.computer_session_id, body.request_id), evidence: 'recorded', execution: { outcome: 'succeeded', result: results[body.command.kind] } }));
  const uploads = (fake: FakeRevyl, settled: Record<string, unknown>) => fake
    .on('POST', /\/files\/uploads$/, ({ body }) => json({ transfer_id: transferId, size_bytes: body.size_bytes, upload_url: 'https://storage.test/upload?X-Amz-Signature=fixture-only', expires_at: '2099-01-01T00:00:00Z' }))
    .on('PUT', /^\/upload$/, () => new Response(null, { status: 200 }))
    .on('POST', /\/files\/uploads\/[^/]+\/commit$/, () => json({ transfer_id: transferId, direction: 'upload', state: 'pending' }))
    .on('GET', /\/files\/uploads\/[^/]+$/, () => json({ transfer_id: transferId, direction: 'upload', ...settled }));
  const downloads = (fake: FakeRevyl, stored: Buffer, settled: Record<string, unknown>) => operations(fake, { file_read: { kind: 'file_read', data: Buffer.alloc(1_048_576, 9).toString('base64') }, file_stat: { kind: 'file_stat', file_kind: 'file', size_bytes: 1_048_586 } })
    .on('POST', /\/files\/downloads$/, () => json({ transfer_id: transferId, direction: 'download', ...settled }))
    .on('GET', /^\/download$/, () => new Response(stored))
    .on('DELETE', /\/files\/downloads\/[^/]+$/, () => new Response(null, { status: 204 }));

  it('writes data over 64 KiB through storage and the guest, and 64 KiB or less as before', async () => {
    vi.mocked(delay).mockResolvedValue(undefined);
    const fake = uploads(operations(fakeMac(), { file_write: { kind: 'file_write', byte_count: 65_536 } }), { state: 'succeeded', size_bytes: 65_537 });
    const session = await start(fake);
    const data = Buffer.alloc(65_537, 7);
    await session.writeFile('dir/big.bin', data);
    const put = fake.calls('PUT', /^\/upload$/);
    expect(put).toHaveLength(1);
    expect(Buffer.from(put[0]!.bytes!)).toEqual(data);
    expect(put[0]!.headers.get('authorization')).toBeNull();
    expect(fake.calls('POST', /\/files\/uploads$/)[0]?.body).toEqual({ size_bytes: 65_537 });
    expect(fake.calls('POST', /\/commit$/)[0]?.body).toEqual({ path_b64: wirePath('dir/big.bin'), append: false });
    expect(fake.calls('POST', /\/operations$/)).toHaveLength(0);
    await session.writeFile('dir/small.bin', Buffer.alloc(65_536));
    expect(fake.calls('POST', /\/operations$/).map((request) => request.body.command.kind)).toEqual(['file_write']);
    expect(fake.calls('POST', /\/files\/uploads$/)).toHaveLength(1);
  });

  it.each([
    ['all of it', 1_048_586, undefined],
    ['fewer bytes than the guest file', 1_048_580, 'API_ERROR'],
  ])('reads a file over 1 MiB through storage when it delivers %s, and deletes the staged copy', async (_name, delivered, code) => {
    const stored = Buffer.alloc(delivered, 9);
    const fake = downloads(fakeMac(), stored, { state: 'succeeded', size_bytes: 1_048_586, download_url: 'https://storage.test/download?X-Amz-Signature=fixture-only' });
    const session = await start(fake);
    if (code) await expect(session.readFile('big.bin')).rejects.toMatchObject({ code, message: expect.not.stringContaining('fixture-only') });
    else expect(await session.readFile('big.bin')).toEqual(stored);
    expect(fake.calls('POST', /\/files\/downloads$/)[0]?.body).toEqual({ path_b64: wirePath('big.bin') });
    expect(fake.calls('GET', /^\/download$/)[0]?.headers.get('authorization')).toBeNull();
    expect(fake.calls('DELETE', new RegExp(`/files/downloads/${transferId}$`))).toHaveLength(1);
  });

  it.each([
    ['write', 'an upload the guest could not write', 'access_denied', 'ACCESS_DENIED', undefined],
    ['write', 'an upload the guest could not fetch', 'transfer_failed', 'API_ERROR', undefined],
    ['read', 'a download of a missing file', 'not_found', 'NOT_FOUND', undefined],
    ['write', 'a backend without the transfer API', 'Not Found', 'NOT_AVAILABLE_ON_PLATFORM', 'file_transfer_unsupported'],
    ['read', 'a backend without the transfer API', 'Not Found', 'NOT_AVAILABLE_ON_PLATFORM', 'file_transfer_unsupported'],
    ['write', 'a status read that keeps failing after the commit', 'unobserved', 'ACTION_UNCERTAIN', undefined],
    ['read', 'a download start whose answer is lost', 'unobserved', 'API_ERROR', undefined],
  ])('maps a large %s with %s (%s) to %s', async (call, _name, failure, code, reason) => {
    vi.mocked(delay).mockResolvedValue(undefined);
    let fake = call === 'write' ? uploads(fakeMac(), { state: 'failed', error_code: failure }) : downloads(fakeMac(), Buffer.alloc(0), { state: 'failed', error_code: failure });
    if (failure === 'Not Found') fake = fake.on('POST', /\/files\/(uploads|downloads)$/, () => json({ detail: 'Not Found' }, 404));
    if (failure === 'unobserved') fake = fake.on('GET', /\/files\/uploads\/[^/]+$/, () => json({ detail: 'evidence_unavailable' }, 503)).on('POST', /\/files\/downloads$/, () => json({ detail: 'evidence_unavailable' }, 503));
    const session = await start(fake);
    const pending = call === 'write' ? session.writeFile('big.bin', Buffer.alloc(65_537)) : session.readFile('big.bin');
    await expect(pending).rejects.toMatchObject({ code, reason });
    expect(fake.calls('PUT', /./)).toHaveLength(failure === 'Not Found' || call === 'read' ? 0 : 1);
    if (failure === 'unobserved') expect(fake.calls('POST', call === 'write' ? /\/commit$/ : /\/files\/downloads$/)).toHaveLength(1);
  });
});
