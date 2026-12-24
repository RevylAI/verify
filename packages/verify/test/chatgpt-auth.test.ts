import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { chatgptAccessToken } from '../src/chatgpt/auth.js';

describe('chatgptAccessToken', () => {
  it('refreshes an expiring token once for concurrent callers and saves the rotated refresh token', async () => {
    const home = await mkdtemp(join(tmpdir(), 'verify-chatgpt-'));
    await mkdir(join(home, '.revyl'));
    await writeFile(join(home, '.revyl', 'chatgpt-auth.json'), JSON.stringify({
      issuer: 'https://auth.openai.com',
      client_id: 'oaiapp_test',
      subject: 'user-1',
      access_token: 'old-access',
      refresh_token: 'refresh-1',
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      scopes: ['chatgpt.tokens.use.direct', 'offline_access'],
    }));
    const forms: URLSearchParams[] = [];
    const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
      if (String(url) === 'https://auth.openai.com/.well-known/jwks.json') return Response.json({ keys: [] });
      expect(String(url)).toBe('https://auth.openai.com/api/accounts/oauth/token');
      forms.push(new URLSearchParams(String(init?.body)));
      return Response.json({ access_token: 'new-access', refresh_token: 'refresh-2', expires_in: 3600, scope: 'chatgpt.tokens.use.direct offline_access' });
    }) as typeof fetch;

    const results = await Promise.all([1, 2, 3].map(() => chatgptAccessToken({ home, fetch: fakeFetch })));

    expect(results.map((result) => result.token)).toEqual(['new-access', 'new-access', 'new-access']);
    expect(forms).toHaveLength(1);
    expect(Object.fromEntries(forms[0]!)).toEqual({ grant_type: 'refresh_token', client_id: 'oaiapp_test', refresh_token: 'refresh-1', resource: 'https://api.openai.com/v1' });
    expect(JSON.parse(await readFile(join(home, '.revyl', 'chatgpt-auth.json'), 'utf8'))).toMatchObject({ access_token: 'new-access', refresh_token: 'refresh-2', subject: 'user-1' });
  });
});
