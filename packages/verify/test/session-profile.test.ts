import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { planSessionProfile, resolveSessionProfileSource, type CapabilitiesReader } from '../src/session-profile.js';

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const IOS_APP_ID = '22222222-2222-4222-8222-222222222222';
const ANDROID_APP_ID = '33333333-3333-4333-8333-333333333333';
const SESSION = 'session:\n  default_profile: signed-in\n  profiles:\n    signed-in:\n      script: sign-in\n';
const BLOCKS = `framework: expo\nios:\n  app_id: ${IOS_APP_ID}\nandroid:\n  app_id: ${ANDROID_APP_ID}\n${SESSION}`;
const TAKES_APP = { supported_config_versions: [1, 2], session_profile_source_accepts_app_id: true };

const folders: string[] = [];

function checkout(config: string): string {
  const root = mkdtempSync(join(tmpdir(), 'verify-profile-'));
  folders.push(root);
  mkdirSync(join(root, '.revyl'));
  writeFileSync(join(root, '.revyl', 'config.yaml'), config);
  return root;
}

/** A fake Revyl whose capabilities route answers 200 with the given body, or the given status with no capabilities. */
function revyl(capabilities: unknown, status = 200): CapabilitiesReader & { requests: string[] } {
  const requests: string[] = [];
  return {
    requests,
    send: async (method, path) => {
      requests.push(`${method} ${path}`);
      return { status, headers: new Headers(), body: new TextEncoder().encode(JSON.stringify(status === 200 ? capabilities : { detail: 'Not Found' })) };
    },
  };
}

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

describe('session profile source', () => {
  it('sends project.id from a current-format config without asking Revyl, whatever it supports', async () => {
    const plan = await planSessionProfile('signed-in', 'ios', checkout(`project:\n  id: ${PROJECT_ID}\n${SESSION}`));
    const reader = revyl(TAKES_APP);

    const resolved = await resolveSessionProfileSource(reader, plan);

    expect(resolved?.fields.session_profile_source).toMatchObject({ project_id: PROJECT_ID });
    expect(reader.requests).toEqual([]);
  });

  it('keeps the project.id error for a current-format config that has build.framework and no project', async () => {
    const plan = planSessionProfile('signed-in', 'ios', checkout(`build:\n  framework: expo\n${SESSION}`));

    await expect(plan).rejects.toMatchObject({ code: 'CONFIG_INVALID', message: expect.stringContaining('project.id') });
  });

  it('sends the app of a flat config in the new format', async () => {
    const plan = await planSessionProfile('signed-in', 'ios', checkout(`framework: ios\napp_id: ${IOS_APP_ID}\n${SESSION}`));
    const reader = revyl(TAKES_APP);

    const resolved = await resolveSessionProfileSource(reader, plan);

    expect(reader.requests).toEqual(['GET /api/v1/app-configs/capabilities']);
    expect(resolved?.fields.session_profile_source).toMatchObject({ app_id: IOS_APP_ID });
    expect(resolved?.fields.session_profile_source).not.toHaveProperty('project_id');
    expect(resolved?.fields.session_profile_files?.script).toBe('sign-in');
    expect(resolved).not.toHaveProperty('appId');
  });

  it('sends the app of the platform being started from a config with platform blocks', async () => {
    const root = checkout(BLOCKS);

    const android = await resolveSessionProfileSource(revyl(TAKES_APP), await planSessionProfile(undefined, 'android', root));
    const ios = await resolveSessionProfileSource(revyl(TAKES_APP), await planSessionProfile('signed-in', 'ios', root));

    expect(android?.implicit).toBe(true);
    expect(android?.fields.session_profile_source).toMatchObject({ app_id: ANDROID_APP_ID });
    expect(ios?.fields.session_profile_source).toMatchObject({ app_id: IOS_APP_ID });
  });

  it.each([
    ['its first app, iOS before Android, from a config with two apps', BLOCKS, IOS_APP_ID],
    ['the one app of a flat config', `framework: android\napp_id: ${ANDROID_APP_ID}\n${SESSION}`, ANDROID_APP_ID],
  ])('sends %s for a Mac start, which has no app of its own', async (_case, config, appId) => {
    const root = checkout(config);

    const explicit = await resolveSessionProfileSource(revyl(TAKES_APP), await planSessionProfile('signed-in', 'mac', root));
    const implicit = await resolveSessionProfileSource(revyl(TAKES_APP), await planSessionProfile(undefined, 'mac', root));

    expect(explicit?.fields.session_profile_source).toMatchObject({ app_id: appId });
    expect(implicit?.fields.session_profile_source).toMatchObject({ app_id: appId });
  });

  it('accepts a version key in a new-format config and ignores it', async () => {
    const plan = await planSessionProfile('signed-in', 'android', checkout(`version: 2\n${BLOCKS}`));

    expect(plan?.appId).toBe(ANDROID_APP_ID);
  });

  it.each([
    ['a config with only an iOS block, started on Android', `framework: expo\nios:\n  app_id: ${IOS_APP_ID}\n${SESSION}`, 'android', 'Android'],
    ['a flat iOS config started on Android', `framework: ios\napp_id: ${IOS_APP_ID}\n${SESSION}`, 'android', 'Android'],
    ['a config that names no app', SESSION, 'ios', 'iOS'],
    ['a config that names no app, started on a Mac', SESSION, 'mac', undefined],
  ] as const)('refuses a session profile for %s', async (_case, config, platform, named) => {
    const root = checkout(config);
    const message = expect.stringContaining(`this config has no app${named ? ` for ${named}` : ''}, so session profile "signed-in" cannot be used. Run 'revyl init' to create one`);

    await expect(planSessionProfile('signed-in', platform, root)).rejects.toMatchObject({ code: 'CONFIG_INVALID', message });
    await expect(planSessionProfile(undefined, platform, root)).rejects.toMatchObject({ code: 'CONFIG_INVALID', message });
  });

  it("starts without a profile from a config that names no app when profile is 'none' or no default is set", async () => {
    expect(await planSessionProfile('none', 'ios', checkout(SESSION))).toBeUndefined();
    expect(await planSessionProfile(undefined, 'ios', checkout('framework: ios\n'))).toBeUndefined();
  });

  it.each([
    ['has no capabilities route', revyl(undefined, 404)],
    ["doesn't report the capability", revyl({ supported_config_versions: [1, 2] })],
    ['reports the capability as false', revyl({ session_profile_source_accepts_app_id: false })],
  ])('refuses a new-format config on a backend that %s', async (_case, reader) => {
    const root = checkout(BLOCKS);
    const refusal = { code: 'CONFIG_INVALID', message: expect.stringContaining("this Revyl backend doesn't take an app as a session profile's source yet") };

    await expect(resolveSessionProfileSource(reader, await planSessionProfile('signed-in', 'ios', root))).rejects.toMatchObject(refusal);
    await expect(resolveSessionProfileSource(reader, await planSessionProfile(undefined, 'ios', root))).rejects.toMatchObject(refusal);
  });

  it('reports a failed capabilities request as an API error', async () => {
    const plan = await planSessionProfile('signed-in', 'ios', checkout(BLOCKS));

    await expect(resolveSessionProfileSource(revyl(undefined, 500), plan)).rejects.toMatchObject({ code: 'API_ERROR', httpStatus: 500 });
  });
});
