import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { planSessionProfile, resolveSessionProfileSource, type StoredConfigReader } from '../src/session-profile.js';

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const IOS_APP_ID = '22222222-2222-4222-8222-222222222222';
const ANDROID_APP_ID = '33333333-3333-4333-8333-333333333333';
const SESSION = 'session:\n  default_profile: signed-in\n  profiles:\n    signed-in:\n      script: sign-in\n';

const folders: string[] = [];

function checkout(config: string): string {
  const root = mkdtempSync(join(tmpdir(), 'verify-profile-'));
  folders.push(root);
  mkdirSync(join(root, '.revyl'));
  writeFileSync(join(root, '.revyl', 'config.yaml'), config);
  return root;
}

function storedConfig(status: number, body: unknown, capabilities?: unknown): StoredConfigReader & { requests: unknown[] } {
  const requests: unknown[] = [];
  const reply = (replyStatus: number, replyBody: unknown) => ({ status: replyStatus, headers: new Headers(), body: new TextEncoder().encode(JSON.stringify(replyBody)) });
  return {
    requests,
    send: async (_method, path, options) => {
      if (path === '/api/v1/app-configs/capabilities') return capabilities === undefined ? reply(404, { detail: 'Not Found' }) : reply(200, capabilities);
      requests.push({ path, body: options?.body });
      return reply(status, body);
    },
  };
}

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

describe('session profile source', () => {
  it('sends project.id from a version 1 config without asking Revyl', async () => {
    const plan = await planSessionProfile('signed-in', 'ios', checkout(`project:\n  id: ${PROJECT_ID}\n${SESSION}`));
    const reader = storedConfig(500, {});

    const resolved = await resolveSessionProfileSource(reader, plan);

    expect(resolved?.fields.session_profile_source).toMatchObject({ project_id: PROJECT_ID });
    expect(reader.requests).toEqual([]);
  });

  it('resolves a flat version 2 config through the config Revyl stores for its app', async () => {
    const plan = await planSessionProfile('signed-in', 'ios', checkout(`version: 2\nframework: ios\napp_id: ${IOS_APP_ID}\n${SESSION}`));
    const reader = storedConfig(200, { config_version: 1, document: { project: { id: PROJECT_ID } } });

    const resolved = await resolveSessionProfileSource(reader, plan);

    expect(reader.requests).toEqual([{ path: '/api/v1/app-configs/read', body: { app_ids: [IOS_APP_ID], config_version: 1 } }]);
    expect(resolved?.fields.session_profile_source).toMatchObject({ project_id: PROJECT_ID });
    expect(resolved?.fields.session_profile_files?.script).toBe('sign-in');
  });

  it('reads the app ids of a version 2 config with platform blocks', async () => {
    const plan = await planSessionProfile(undefined, 'android', checkout(`version: 2\nframework: expo\nios:\n  app_id: ${IOS_APP_ID}\nandroid:\n  app_id: ${ANDROID_APP_ID}\n${SESSION}`));

    expect(plan?.appIds).toEqual([IOS_APP_ID, ANDROID_APP_ID]);
    expect(plan?.implicit).toBe(true);
  });

  it('sends the app of a version 2 config to a backend that takes one', async () => {
    const plan = await planSessionProfile('signed-in', 'ios', checkout(`version: 2\nframework: expo\nios:\n  app_id: ${IOS_APP_ID}\nandroid:\n  app_id: ${ANDROID_APP_ID}\n${SESSION}`));
    const reader = storedConfig(500, {}, { supported_config_versions: [1, 2], session_profile_source_accepts_app_id: true });

    const resolved = await resolveSessionProfileSource(reader, plan);

    expect(resolved?.fields.session_profile_source).toEqual({ app_id: IOS_APP_ID });
    expect(reader.requests).toEqual([]);
  });

  it('skips the default profile of a version 2 config Revyl stores no project for', async () => {
    const plan = await planSessionProfile(undefined, 'ios', checkout(`version: 2\nframework: ios\napp_id: ${IOS_APP_ID}\n${SESSION}`));
    const notices: string[] = [];

    const resolved = await resolveSessionProfileSource(storedConfig(404, { detail: 'Not Found' }), plan, (line) => notices.push(line));

    expect(resolved).toBeUndefined();
    expect(notices).toEqual([expect.stringContaining('Skipping default session profile signed-in')]);
  });

  it('fails an explicit profile of a version 2 config Revyl stores no project for', async () => {
    const plan = await planSessionProfile('signed-in', 'ios', checkout(`version: 2\nframework: ios\napp_id: ${IOS_APP_ID}\n${SESSION}`));

    const resolved = resolveSessionProfileSource(storedConfig(200, { config_version: 2, document: {} }), plan);

    await expect(resolved).rejects.toMatchObject({ code: 'CONFIG_INVALID', message: expect.stringContaining('connected repository') });
  });

  it('names app_id when a version 2 config has none', async () => {
    const plan = planSessionProfile('signed-in', 'ios', checkout(`version: 2\nframework: ios\n${SESSION}`));

    await expect(plan).rejects.toMatchObject({ code: 'CONFIG_INVALID', message: expect.stringContaining('app_id') });
  });
});
