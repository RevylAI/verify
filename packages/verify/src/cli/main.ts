#!/usr/bin/env node
import { rm } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { DEFAULT_BACKEND_URL, RevylClient, isOrganizationRefusal } from '../api/client.js';
import type { Platform } from '../api/types.js';
import { missingCredentialsMessage, readStoredCredentials, resolveCredentials, revylCredentialsPath, storedLogins } from '../auth.js';
import { VerifyError, errorMessage, isVerifyError } from '../errors.js';
import { report, type SessionReport } from '../report.js';
import { PACKAGE_NAME, VERSION } from '../version.js';
import { SKILL_DIRECTORIES, SKILL_NAME, setUpAgents } from './agents.js';
import { existingInitFiles, initProject, validateInitAnswers, type InitAnswers } from './init.js';
import { installVerify, packageHasVerify } from './install.js';
import { signIn } from './login.js';
import { CHATGPT_USAGE, chatgptCommand } from './chatgpt.js';

const INIT_USAGE = `npx ${PACKAGE_NAME} init [--platform ios|android|web|mac] [--app-id <id>] [--url <https-url>] [--force] [--yes] [--no-install] [--no-config] [--no-agents-md] [--no-skill]`;
const DOCS = `https://github.com/RevylAI/verify/tree/v${VERSION}/packages/verify/docs`;

const HELP = `verify ${VERSION}: open Revyl cloud browsers, devices, and computers from your code

Usage
  ${INIT_USAGE}
      Install Verify, write verify.config.ts and an example script, set up your coding agent, and sign in
  npx ${PACKAGE_NAME} login
      Sign in to Revyl through your browser
  npx ${PACKAGE_NAME} logout
      Revoke the API key your browser sign-in created and remove the saved login from this computer
  npx ${PACKAGE_NAME} whoami
      Check which Revyl account your credentials belong to
  ${CHATGPT_USAGE}
      Run your own-model steps on your ChatGPT plan: sign in, sign out, or check the sign-in and models
  npx ${PACKAGE_NAME} report <session-id> [--json]
      Print a session's status, link and steps, also after the script that ran it exited.
      Exits 0 whenever the report was read, whatever the session's outcome.

Authentication
  In a terminal, init, login, and your first open() sign you in through your browser and save the
  login to ~/.revyl/credentials.json, which the Revyl CLI shares. In CI, set REVYL_API_KEY instead.

Docs: ${DOCS}
`;

const INIT_HELP = `Usage: ${INIT_USAGE}

Writes verify.config.ts and verify/example.mts, installs Verify when the project lacks it, sets up
your coding agent, and signs you in through your browser when no credentials are saved. Running it
again changes nothing that is already set up.

Coding agent setup, at the repository root:
  - a Verify section in AGENTS.md, between <!-- verify:start --> and <!-- verify:end --> markers.
    AGENTS.md is created when missing. A repository with a CLAUDE.md and no AGENTS.md gets the
    section in CLAUDE.md instead, because Claude Code reads only CLAUDE.md when one exists.
  - the ${SKILL_NAME} skill in ${SKILL_DIRECTORIES.map((directory) => `${directory}/`).join(' and ')}, where Claude Code, Cursor,
    Codex and other agents look for skills.

  --platform    ios, android, web, or mac. Without it, init asks. iOS and Android without --app-id
                open the device's built-in Settings app, so the example runs before you upload anything.
  --app-id      The Revyl app to open. Optional for web: without it, Verify finds or creates one Revyl
                web app for the URL's origin and prints its id, which --app-id pins.
  --url         The public HTTPS URL a web target opens (default https://example.com).
  --force         Overwrite verify.config.ts and verify/example.mts if they exist. Without it, init
                  keeps them and needs no --platform.
  --yes           Install Verify without asking.
  --no-install    Skip installing Verify.
  --no-config     Skip writing verify.config.ts and verify/example.mts.
  --no-agents-md  Skip the Verify section in AGENTS.md or CLAUDE.md.
  --no-skill      Skip the ${SKILL_NAME} skill.

Docs: ${DOCS}/getting-started.md
`;

const USAGE_CODES = new Set(['INVALID_ARGUMENT', 'AUTH_MISSING', 'AUTH_REJECTED']);

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case undefined:
    case '-h':
    case '--help':
    case 'help':
      process.stdout.write(HELP);
      return 0;
    case '-v':
    case '--version':
      process.stdout.write(`${VERSION}\n`);
      return 0;
    case 'init':
      return initCommand(rest);
    case 'login':
    case 'logout':
    case 'whoami': {
      const { values } = parseArgs({ args: rest, options: { help: { type: 'boolean', short: 'h' } } });
      if (values.help) {
        process.stdout.write(HELP);
        return 0;
      }
      if (command === 'login') return signInAndCheck(Boolean(process.stdin.isTTY) && !process.env.CI);
      return command === 'logout' ? logoutCommand() : whoamiCommand();
    }
    case 'report':
      return reportCommand(rest);
    case 'chatgpt':
      return chatgptCommand(rest);
    default:
      process.stderr.write(`Unknown command: ${command}\n\n${HELP}`);
      return 2;
  }
}

async function initCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      platform: { type: 'string', short: 'p' },
      'app-id': { type: 'string' },
      url: { type: 'string' },
      force: { type: 'boolean' },
      yes: { type: 'boolean' },
      'no-install': { type: 'boolean' },
      'no-config': { type: 'boolean' },
      'no-agents-md': { type: 'boolean' },
      'no-skill': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    process.stdout.write(INIT_HELP);
    return 0;
  }
  const interactive = Boolean(process.stdin.isTTY) && !process.env.CI;
  const kept = values['no-config'] || values.force ? [] : existingInitFiles(process.cwd());
  const writeConfig = !values['no-config'] && kept.length === 0;
  let answers: InitAnswers | undefined;
  if (values.platform) {
    answers = validateInitAnswers({
      platform: values.platform as Platform,
      ...(values['app-id'] ? { appId: values['app-id'] } : {}),
      ...(values.url ? { url: values.url } : {}),
    });
  } else if (writeConfig && !interactive) {
    throw new VerifyError('INVALID_ARGUMENT', 'Pass --platform web, ios, android, or mac when not running in a terminal, or --no-config to set up only the coding agent.');
  }
  if (!values['no-install'] && !(await packageHasVerify(process.cwd()))) {
    let installApproved = !interactive || Boolean(values.yes);
    if (interactive && !values.yes) {
      const readline = createInterface({ input: process.stdin, output: process.stdout });
      try {
        const answer = (await readline.question(`Install ${PACKAGE_NAME} as a dev dependency? (Y/n) `)).trim().toLowerCase();
        installApproved = answer === '' || answer === 'y' || answer === 'yes';
      } finally {
        readline.close();
      }
    }
    if (installApproved) await installVerify(process.cwd());
  }
  if (writeConfig) {
    answers ??= await askInitQuestions(values['app-id'], values.url);
    const result = await initProject(process.cwd(), answers, { force: values.force ?? false });
    process.stdout.write(`Created ${result.created.join(' and ')}${result.gitignoreAdded.length > 0 ? `, and added ${result.gitignoreAdded.join(' and ')} to .gitignore` : ''}.\n`);
  } else if (kept.length > 0) {
    process.stdout.write(`Kept ${kept.join(' and ')}, which already exist. Pass --force to overwrite them.\n`);
  }
  if (!values['no-agents-md'] || !values['no-skill']) {
    const setup = await setUpAgents(process.cwd(), { instructions: !values['no-agents-md'], skill: !values['no-skill'] });
    process.stdout.write(
      setup.written.length > 0
        ? `Set up your coding agent: wrote ${setup.written.join(', ')}.\n`
        : `Your coding agent is already set up (${setup.unchanged.join(', ')}).\n`,
    );
  }
  let signedIn = true;
  try {
    await signInAndCheck(interactive);
  } catch (error) {
    signedIn = false;
    process.stdout.write(
      `Could not confirm a Revyl sign-in: ${isVerifyError(error) ? `${error.code}: ` : ''}${errorMessage(error)}\nThe files above are written and need no change. Sign in, then run the example.\n`,
    );
  }
  const steps = [
    ...(signedIn ? [] : [`Sign in: run npx ${PACKAGE_NAME} login in a terminal, or set REVYL_API_KEY to a key from Revyl (Settings → API keys). Check it with npx ${PACKAGE_NAME} whoami.`]),
    ...(existingInitFiles(process.cwd()).length === 2 ? ['Run: node verify/example.mts'] : []),
    ...(!answers || answers.platform === 'mac' || answers.platform === 'web' || answers.appId ? [] : ['To test your own app, put its Revyl app id in verify.config.ts in place of the Settings bundle id.']),
    ...(values['no-agents-md'] && values['no-skill'] ? [] : ['Ask your coding agent to check something, such as "check that the home page loads": it now uses Verify.']),
  ];
  process.stdout.write(
    [
      'Next:',
      ...steps.map((step, index) => `  ${index + 1}. ${step}`),
      '',
    ].join('\n'),
  );
  return 0;
}

async function signInAndCheck(interactive: boolean): Promise<number> {
  const credentials = await resolveCredentials();
  if (!credentials) {
    if (!interactive) throw new VerifyError('AUTH_MISSING', `${missingCredentialsMessage()} In non-interactive environments, set the REVYL_API_KEY secret.`);
    await signIn();
  }
  try {
    return await whoamiCommand();
  } catch (error) {
    if (!interactive || !isVerifyError(error) || error.code !== 'AUTH_REJECTED' || isOrganizationRefusal(error)) throw error;
    await signIn({ force: true });
    return whoamiCommand();
  }
}

async function askInitQuestions(appId: string | undefined, url: string | undefined): Promise<InitAnswers> {
  const readline = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const platform = ((await readline.question('What do you want to open? [ios/android/web/mac] (ios): ')).trim().toLowerCase() || 'ios') as Platform;
    if (platform === 'mac') return validateInitAnswers({ platform, ...(appId ? { appId } : {}), ...(url ? { url } : {}) });
    if (platform === 'web') {
      const webUrl = url ?? ((await readline.question('HTTPS URL to open (Enter for https://example.com): ')).trim() || undefined);
      return validateInitAnswers({ platform, ...(appId ? { appId } : {}), ...(webUrl ? { url: webUrl } : {}) });
    }
    const id = appId ?? ((await readline.question('Revyl app id (Enter to use the built-in Settings app): ')).trim() || undefined);
    return validateInitAnswers({ platform, ...(id ? { appId: id } : {}), ...(url ? { url } : {}) });
  } finally {
    readline.close();
  }
}

async function whoamiCommand(): Promise<number> {
  const credentials = await resolveCredentials();
  if (!credentials) throw new VerifyError('AUTH_MISSING', missingCredentialsMessage());
  const client = new RevylClient({ token: credentials.token, organizationId: credentials.organizationId });
  const who = await client.whoAmI();
  const name = who.email ?? who.user_id ?? 'an unnamed user';
  const org = who.org_name ?? who.org_id;
  process.stdout.write(`Signed in to Revyl as ${name}${org ? ` in ${org}` : ''} (credentials from ${credentials.source}).\n`);
  if (client.backendUrl !== DEFAULT_BACKEND_URL) process.stdout.write(`Revyl API: ${client.backendUrl}\n`);
  return 0;
}

const REPORT_USAGE = `Usage: npx ${PACKAGE_NAME} report <session-id> [--json]`;

async function reportCommand(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
  if (values.help) {
    process.stdout.write(`${REPORT_USAGE}\n\nPrints a Revyl session's status, link and steps. --json prints them as JSON.\n`);
    return 0;
  }
  if (positionals.length !== 1) throw new VerifyError('INVALID_ARGUMENT', `report takes one session id. ${REPORT_USAGE}`);
  const result = await report(positionals[0]!);
  process.stdout.write(values.json ? `${JSON.stringify(result, null, 2)}\n` : reportText(result));
  return 0;
}

function reportText(result: SessionReport): string {
  const firstLine = (value: string | null) => value?.split(/\r?\n/).find((line) => line.trim() !== '')?.trim();
  const sessionError = firstLine(result.error);
  const lines = [
    `Session ${result.id}${result.platform ? ` (${result.platform})` : ''}: ${result.status}`,
    `Link: ${result.viewerUrl}`,
    ...(sessionError ? [`Error: ${sessionError}`] : []),
  ];
  if (result.steps.length === 0) lines.push("No steps in Revyl's report for this session.");
  result.steps.forEach((step, index) => {
    lines.push(`${index + 1}. ${step.status}  ${step.type}${step.description ? `  ${firstLine(step.description)}` : ''}`);
    const note = firstLine(step.error) ?? firstLine(step.reasoning);
    if (note) lines.push(`   ${note}`);
  });
  return `${lines.join('\n')}\n`;
}

async function logoutCommand(): Promise<number> {
  const path = revylCredentialsPath();
  const stored = await readStoredCredentials(path).catch((error: unknown): never => {
    throw new VerifyError('AUTH_MISSING', `${errorMessage(error)} Verify can't revoke the API key it may hold, so nothing was removed. Delete the key in Revyl (Settings → API keys), then remove ${path}.`, { cause: error });
  });
  const envNote = process.env.REVYL_API_KEY?.trim() ? 'REVYL_API_KEY is still set in this environment, so Verify keeps using it.\n' : '';
  if (!stored) {
    process.stdout.write(`No saved Revyl login on this computer.\n${envNote}`);
    return 0;
  }
  const logins = storedLogins(stored);
  const notes: string[] = [];
  const failures: string[] = [];
  for (const login of logins) {
    const whose = logins.length > 1 && login.org_name ? ` for ${login.org_name}` : '';
    if (login.api_key && login.api_key_id) {
      let status: number | string;
      try {
        status = (await new RevylClient({ token: login.api_key, backendUrl: login.origin, organizationId: null }).send('POST', '/api/v1/entity/users/revoke_cli_api_key', { body: { api_key_id: login.api_key_id }, retry: false, timeoutMs: 15_000 })).status;
      } catch (error) {
        status = errorMessage(error);
      }
      if (status === 401 || status === 404) notes.push(` Its API key${whose} was already revoked or deleted in Revyl.`);
      else if (typeof status === 'number' && status >= 200 && status < 300) notes.push(` Revoked its API key${whose} in Revyl, so the key no longer works anywhere.`);
      else failures.push(`Revyl didn't revoke this login's API key${whose} (${typeof status === 'number' ? `HTTP ${status}` : status}), so the key still works and nothing was removed.`);
    } else if (login.api_key) {
      notes.push(` The API key it held${whose} didn't come from a browser sign-in here, so it still works until you delete it in Revyl (Settings → API keys).`);
    }
  }
  if (failures.length > 0) {
    throw new VerifyError('API_ERROR', `${failures.join(' ')} Run npx ${PACKAGE_NAME} logout again, or delete the key in Revyl (Settings → API keys) and then remove ${path}.`);
  }
  await rm(path, { force: true }).catch((error: unknown) => {
    throw new VerifyError('AUTH_MISSING', `Could not remove ${path}: ${errorMessage(error)}`);
  });
  process.stdout.write(`Signed out: removed ${path}, which the Revyl CLI shares.${notes.join('')}\n${envNote}`);
  return 0;
}

export async function runCli(argv: string[]): Promise<number> {
  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 18)) {
    process.stderr.write(`Verify needs Node.js 22.18 or later; this is Node.js ${process.version}.\n`);
    return 1;
  }
  try {
    return await main(argv);
  } catch (error) {
    if (isVerifyError(error)) {
      process.stderr.write(`${error.code}: ${error.message}\n`);
      return USAGE_CODES.has(error.code) ? 2 : 1;
    }
    if (error instanceof TypeError && (error as NodeJS.ErrnoException).code?.startsWith('ERR_PARSE_ARGS')) {
      process.stderr.write(`${error.message}\nRun 'verify --help' for usage.\n`);
      return 2;
    }
    process.stderr.write(`${errorMessage(error)}\n`);
    return 1;
  }
}

process.exitCode = await runCli(process.argv.slice(2));
