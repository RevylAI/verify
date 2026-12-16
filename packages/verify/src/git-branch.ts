import { spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { BuildGitMetadata } from './api/types.js';
import { findRevylConfigFile, isBuildBranchName, isMapping } from './config.js';

/** The branch the target names or Verify detects, not necessarily the branch whose build runs. */
export interface SessionBranch {
  name: string;
  detected: boolean;
}

export interface SessionGit {
  branch?: SessionBranch;
  repositoryDefaultBranch?: string;
  metadata?: BuildGitMetadata;
}

const GIT_TIMEOUT_MS = 5_000;
const GIT_OUTPUT_LIMIT = 64 * 1024;
const GITHUB_EVENT_LIMIT = 1024 * 1024;
const BRANCH_NAME_LIMIT = 4096;
const INVALID_UTF8_BRANCH = 'invalid-utf8'.repeat(24);
const GIT_ENV_DROPPED = new Set(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_TERMINAL_PROMPT', 'GCM_INTERACTIVE', 'GIT_ASKPASS', 'SSH_ASKPASS', 'GIT_OPTIONAL_LOCKS', 'GIT_SSH', 'GIT_SSH_COMMAND']);
const GIT_ENV = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: '', SSH_ASKPASS: '', GIT_OPTIONAL_LOCKS: '0', GIT_SSH_COMMAND: 'ssh -oBatchMode=yes -oConnectTimeout=3 -oConnectionAttempts=1' };

/** The project root of the nearest .revyl/config.yaml, or cwd if there is none. */
export function checkoutDirectory(cwd: string): string {
  const configPath = findRevylConfigFile(cwd);
  return configPath ? dirname(dirname(configPath)) : resolve(cwd);
}

export async function readSessionGit(directory: string, namedBranch: string | undefined, needIdentity: boolean): Promise<SessionGit> {
  const session: SessionGit = {};
  if (namedBranch) {
    session.branch = { name: namedBranch, detected: false };
    if (!needIdentity) return session;
  }
  const deadline = Date.now() + GIT_TIMEOUT_MS;
  const git = (...args: string[]) => runGit(directory, deadline, args);
  const checkout = await readCheckout(git, needIdentity);
  if (!checkout && Date.now() >= deadline) return session;
  const ci = detectCIBranch(checkout);
  if (!session.branch) {
    let detected = ci.branch;
    if (!detected && checkout?.branch && !syntheticGitHubBranch(checkout.branch)) detected = branchCandidate(checkout.branch);
    if (detected?.name) session.branch = { name: detected.name, detected: true };
  }
  if (!needIdentity) return session;
  if (checkout?.head) session.metadata = { commit: checkout.head, remote: checkout.remote || undefined };
  if (isBuildBranchName(ci.repositoryDefaultBranch)) {
    session.repositoryDefaultBranch = ci.repositoryDefaultBranch;
  } else if (checkout) {
    const head = await git('symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD');
    const ref = head.stdout.toString('utf8').replace(/[\r\n]+$/, '');
    const name = ref.startsWith('refs/remotes/origin/') ? ref.slice('refs/remotes/origin/'.length) : '';
    if (head.ok && isBuildBranchName(name)) session.repositoryDefaultBranch = name;
  }
  return session;
}

interface Checkout {
  branch: string;
  head: string;
  repository: string;
  remote: string;
  parents: string[];
}

const env = (key: string): string => process.env[key] ?? '';

function runGit(dir: string, deadline: number, args: string[]): Promise<{ ok: boolean; stdout: Buffer }> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return Promise.resolve({ ok: false, stdout: Buffer.alloc(0) });
  const childEnv: NodeJS.ProcessEnv = { ...GIT_ENV };
  for (const [key, value] of Object.entries(process.env)) if (!GIT_ENV_DROPPED.has(key) && !(key in childEnv)) childEnv[key] = value;
  return new Promise((resolvePromise) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const done = (ok: boolean) => resolvePromise({ ok, stdout: Buffer.concat(chunks) });
    try {
      const child = spawn('git', ['-C', dir, ...args], { env: childEnv, stdio: ['ignore', 'pipe', 'ignore'], timeout: remaining, windowsHide: true });
      child.stdout.on('data', (chunk: Buffer) => {
        const kept = chunk.subarray(0, GIT_OUTPUT_LIMIT - size);
        if (kept.length) chunks.push(kept);
        size += kept.length;
      });
      child.on('error', () => done(false));
      child.on('close', (code) => done(code === 0));
    } catch {
      done(false);
    }
  });
}

async function readCheckout(git: (...args: string[]) => Promise<{ ok: boolean; stdout: Buffer }>, needIdentity: boolean): Promise<Checkout | undefined> {
  const inside = await git('rev-parse', '--is-inside-work-tree');
  if (!inside.ok || inside.stdout.toString('utf8').trim() !== 'true') return undefined;
  const checkout: Checkout = { branch: '', head: '', repository: '', remote: '', parents: [] };
  const ref = await git('symbolic-ref', '--quiet', 'HEAD');
  const heads = Buffer.from('refs/heads/');
  if (ref.ok && ref.stdout.subarray(0, heads.length).equals(heads)) {
    let end = ref.stdout.length;
    while (end > heads.length && (ref.stdout[end - 1] === 0x0a || ref.stdout[end - 1] === 0x0d)) end -= 1;
    try {
      checkout.branch = new TextDecoder('utf-8', { fatal: true }).decode(ref.stdout.subarray(heads.length, end));
    } catch {
      checkout.branch = INVALID_UTF8_BRANCH;
    }
  }
  if (!needIdentity && checkout.branch && env('GITHUB_ACTIONS') !== 'true' && env('BUILDKITE') !== 'true') return checkout;
  const head = await git('rev-parse', '--verify', 'HEAD');
  const commit = head.stdout.toString('utf8').trim();
  if (head.ok && isFullCommitSha(commit)) checkout.head = commit.toLowerCase();
  const origin = await git('remote', 'get-url', 'origin');
  if (origin.ok) {
    let remote = origin.stdout.toString('utf8').trim();
    if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(remote)) {
      remote = remote.replace(/^([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/?#]*@/, '$1').split(/[?#]/, 1)[0] ?? '';
    }
    checkout.remote = remote;
    checkout.repository = normalizeRepository(remote);
  }
  if (checkout.head && env('GITHUB_ACTIONS') === 'true' && env('GITHUB_REF').startsWith('refs/pull/')) {
    for (const line of (await git('cat-file', '-p', checkout.head)).stdout.toString('utf8').split('\n')) {
      if (line === '') break;
      if (line.startsWith('parent ')) checkout.parents.push(line.slice('parent '.length));
    }
  }
  return checkout;
}

function syntheticGitHubBranch(branch: string): boolean {
  if (env('GITHUB_ACTIONS') !== 'true' || !env('GITHUB_REF').startsWith('refs/pull/')) return false;
  return branch === env('GITHUB_REF_NAME') || branch === env('GITHUB_REF');
}

interface CIBranches {
  branch?: { name: string };
  repositoryDefaultBranch?: string;
}

function detectCIBranch(checkout: Checkout | undefined): CIBranches {
  if (env('GITHUB_ACTIONS') === 'true') return detectGitHubBranch(checkout);
  if (env('GITLAB_CI') === 'true') return detectGitLabBranch(checkout);
  if (env('BUILDKITE') === 'true') return detectBuildkiteBranch(checkout);
  return {};
}

function detectGitHubBranch(checkout: Checkout | undefined): CIBranches {
  const event = readBranchEvent(env('GITHUB_EVENT_PATH'));
  const { repositoryDefaultBranch } = event;
  const repository = normalizeRepository(env('GITHUB_REPOSITORY'));
  if (!repository) return checkout ? {} : { repositoryDefaultBranch };
  const pr = event.pullRequest;
  if (pr.headRef && pr.headSha) {
    const baseRepository = normalizeRepository(pr.baseRepository);
    const headRepository = normalizeRepository(pr.headRepository);
    if (baseRepository !== repository || !headRepository) return checkout ? {} : { repositoryDefaultBranch };
    if (checkout) {
      if (checkout.repository !== baseRepository && checkout.repository !== headRepository) return {};
      const ref = env('GITHUB_REF');
      const mergeCheckout = ref.startsWith('refs/pull/') && ref.endsWith('/merge') && sameCommit(checkout.head, env('GITHUB_SHA')) && checkout.parents.some((parent) => sameCommit(parent, pr.headSha));
      if (!sameCommit(checkout.head, pr.headSha) && !mergeCheckout) return {};
      if (checkout.branch && checkout.branch !== pr.headRef && !syntheticGitHubBranch(checkout.branch)) return { repositoryDefaultBranch };
    }
    return { branch: pullRequestHeadBranch(pr.headRef, pr.headRepository, headRepository !== baseRepository), repositoryDefaultBranch };
  }
  if (checkout && (checkout.repository !== repository || !sameCommit(checkout.head, env('GITHUB_SHA')))) return {};
  const ref = env('GITHUB_REF');
  if (checkout && ref.startsWith('refs/pull/')) return {};
  if (checkout?.branch || env('GITHUB_HEAD_REF') || env('GITHUB_REF_TYPE') === 'tag' || !ref.startsWith('refs/heads/')) return { repositoryDefaultBranch };
  return { branch: branchCandidate(ref.slice('refs/heads/'.length)), repositoryDefaultBranch };
}

function detectGitLabBranch(checkout: Checkout | undefined): CIBranches {
  if (checkout && !sameCommit(checkout.head, env('CI_COMMIT_SHA'))) return {};
  const repositoryDefaultBranch = env('CI_DEFAULT_BRANCH');
  if (!checkout) return { repositoryDefaultBranch };
  const mergeRequest = env('CI_MERGE_REQUEST_IID');
  const server = (env('CI_SERVER_URL') || 'https://gitlab.com').replace(/\/$/, '');
  const sourceProject = mergeRequest ? env('CI_MERGE_REQUEST_SOURCE_PROJECT_PATH') : '';
  const targetProject = mergeRequest ? env('CI_MERGE_REQUEST_PROJECT_PATH') : '';
  const sourceRepository = sourceProject ? `${server}/${sourceProject}` : '';
  const targetRepository = targetProject ? `${server}/${targetProject}` : '';
  const project = env('CI_PROJECT_URL') || (env('CI_PROJECT_PATH') ? `${server}/${env('CI_PROJECT_PATH')}` : '');
  const repositories = [project, sourceRepository, targetRepository].filter(Boolean);
  if (repositories.length && (!checkout.repository || !repositories.some((remote) => normalizeRepository(remote) === checkout.repository))) return {};
  if (checkout.branch || env('CI_COMMIT_TAG')) return { repositoryDefaultBranch };
  if (mergeRequest) {
    const fork = sourceProject !== '' && targetProject !== '' && sourceProject !== targetProject;
    return { branch: pullRequestHeadBranch(env('CI_MERGE_REQUEST_SOURCE_BRANCH_NAME'), sourceRepository, fork), repositoryDefaultBranch };
  }
  return { branch: branchCandidate(env('CI_COMMIT_BRANCH')), repositoryDefaultBranch };
}

function detectBuildkiteBranch(checkout: Checkout | undefined): CIBranches {
  const repositoryDefaultBranch = env('BUILDKITE_PIPELINE_DEFAULT_BRANCH');
  let repositoryUrl = env('BUILDKITE_REPO');
  const pipelineRepository = normalizeRepository(repositoryUrl);
  if (!pipelineRepository) return checkout ? {} : { repositoryDefaultBranch };
  let repository = pipelineRepository;
  const review = env('BUILDKITE_PULL_REQUEST');
  const reviewed = /^[+-]?[0-9]+$/.test(review) && BigInt(review) > 0n && BigInt(review) <= 9223372036854775807n;
  if (reviewed && env('BUILDKITE_PULL_REQUEST_REPO')) {
    repositoryUrl = env('BUILDKITE_PULL_REQUEST_REPO');
    repository = normalizeRepository(repositoryUrl);
    if (!repository) return checkout ? {} : { repositoryDefaultBranch };
  }
  const fork = repository !== pipelineRepository;
  const commit = env('BUILDKITE_PULL_REQUEST_HEAD_COMMIT') || env('BUILDKITE_COMMIT');
  let branch = env('BUILDKITE_BRANCH');
  if (fork && branch.includes(':')) branch = branch.slice(branch.indexOf(':') + 1);
  if (checkout) {
    if (checkout.repository !== repository || !sameCommit(checkout.head, commit)) return {};
    if (checkout.branch && checkout.branch !== branch) return { repositoryDefaultBranch };
  }
  if (env('BUILDKITE_TAG')) return { repositoryDefaultBranch };
  if (reviewed) return { branch: pullRequestHeadBranch(branch, repositoryUrl, fork), repositoryDefaultBranch };
  if (checkout?.branch) return { repositoryDefaultBranch };
  return { branch: branchCandidate(branch), repositoryDefaultBranch };
}

/** A pull request's own branch, as owner:branch for a fork. A verified pull request without a usable name still answers. */
function pullRequestHeadBranch(branch: string, headRepository: string, fork: boolean): { name: string } {
  if (!branch) return { name: '' };
  if (!fork) return branchCandidate(branch) ?? { name: '' };
  const owner = repositoryNamespace(headRepository);
  return owner ? (branchCandidate(owner + ':' + branch) ?? { name: '' }) : { name: '' };
}

function branchCandidate(name: string): { name: string } | undefined {
  if (!name) return undefined;
  const codePoints = [...name];
  return { name: codePoints.length <= BRANCH_NAME_LIMIT ? name : codePoints.slice(0, BRANCH_NAME_LIMIT).join('') };
}

interface BranchEvent {
  pullRequest: { headRef: string; headSha: string; headRepository: string; baseRepository: string };
  repositoryDefaultBranch: string;
}

const EVENT_SHAPE = {
  number: 'int',
  ref: 'string',
  after: 'string',
  repository: { full_name: 'string' },
  pull_request: { number: 'int', head: { sha: 'string', ref: 'string', repo: { full_name: 'string' } }, base: { repo: { full_name: 'string' } } },
} as const;
type EventShape = 'int' | 'string' | { readonly [key: string]: EventShape };

/**
 * The GitHub event, or an empty one when it's missing, over 1 MiB, or any field branch detection reads has the wrong JSON
 * type. A repository.default_branch that isn't a string reads as ''.
 */
function readBranchEvent(path: string): BranchEvent {
  const empty: BranchEvent = { pullRequest: { headRef: '', headSha: '', headRepository: '', baseRepository: '' }, repositoryDefaultBranch: '' };
  let event: unknown;
  try {
    const info = statSync(path);
    if (!info.isFile() || info.size > GITHUB_EVENT_LIMIT) return empty;
    const data = readFileSync(path);
    if (data.length > GITHUB_EVENT_LIMIT) return empty;
    event = JSON.parse(data.toString('utf8'));
  } catch {
    return empty;
  }
  const fits = (value: unknown, shape: EventShape): boolean => {
    if (value === null) return true;
    if (shape === 'string') return typeof value === 'string';
    if (shape === 'int') return Number.isSafeInteger(value);
    return isMapping(value) && Object.entries(shape).every(([key, inner]) => !Object.hasOwn(value, key) || fits(value[key], inner));
  };
  if (!isMapping(event) || !fits(event, EVENT_SHAPE)) return empty;
  const text = (...keys: string[]): string => {
    let value: unknown = event;
    for (const key of keys) value = isMapping(value) ? value[key] : undefined;
    return typeof value === 'string' ? value : '';
  };
  return {
    pullRequest: {
      headRef: text('pull_request', 'head', 'ref'),
      headSha: text('pull_request', 'head', 'sha'),
      headRepository: text('pull_request', 'head', 'repo', 'full_name'),
      baseRepository: text('pull_request', 'base', 'repo', 'full_name'),
    },
    repositoryDefaultBranch: text('repository', 'default_branch'),
  };
}

/** A repository reference (owner/name, an HTTPS URL or an SSH remote) as its lowercase host and its path, parsed as Go's net/url does. */
function parseRepository(input: string): { host: string; path: string } | undefined {
  let value = input.trim();
  if (!value) return undefined;
  if (value.startsWith('git@') && value.includes(':')) value = 'ssh://' + value.replace(':', '/');
  if (!value.includes('://')) {
    if (value.split('/').length !== 2 || value.startsWith('.')) return undefined;
    value = 'https://github.com/' + value;
  }
  const rest = value.slice(value.indexOf('://') + 3);
  const [beforeFragment = '', ...fragment] = rest.split('#');
  const [target = '', ...query] = beforeFragment.split('?');
  if (fragment.join('#') || query.join('?')) return undefined;
  const slash = target.indexOf('/');
  const authority = slash >= 0 ? target.slice(0, slash) : target;
  const host = authority.slice(authority.lastIndexOf('@') + 1);
  const hostParts = /^(\[[^\]]*\]|[^:]*)(?::(.*))?$/.exec(host);
  if (!hostParts || hostParts[1] === '' || hostParts[1] === '[]' || (hostParts[2] !== undefined && !/^[0-9]*$/.test(hostParts[2]))) return undefined;
  let path: string;
  try {
    path = decodeURIComponent(slash >= 0 ? target.slice(slash) : '');
  } catch {
    return undefined;
  }
  path = path.replace(/\/$/, '').replace(/\.git$/, '');
  return path ? { host: host.toLowerCase(), path } : undefined;
}

function normalizeRepository(value: string): string {
  const parsed = parseRepository(value);
  if (!parsed) return '';
  return parsed.host + (parsed.host === 'github.com' ? parsed.path.toLowerCase() : parsed.path);
}

/** The path above a repository's name, the owner on GitHub, in the provider's case. */
function repositoryNamespace(value: string): string {
  const segments = (parseRepository(value)?.path ?? '').replace(/^\//, '').split('/');
  if (segments.length < 2 || segments.includes('')) return '';
  return segments.slice(0, -1).join('/');
}

function isFullCommitSha(commit: string): boolean {
  return (commit.length === 40 || commit.length === 64) && /^[0-9a-f]+$/i.test(commit);
}

function sameCommit(a: string, b: string): boolean {
  return isFullCommitSha(a) && a.toLowerCase() === b.toLowerCase();
}
