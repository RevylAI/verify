import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { VerifyError } from '../errors.js';
import { PACKAGE_NAME } from '../version.js';
import {
  CHATGPT_PLAN_SCOPE,
  DEFAULT_ACCOUNT,
  MANAGE_USAGE_URL,
  activeAccountName,
  assertChatGPTAllowedHere,
  chatgptAuthPath,
  checkAccountName,
  markPlanNoticeShown,
  maskedEmail,
  planUsageEnabled,
  readChatGPTAuth,
  savedChatGPTAccounts,
  signInCommand,
  signInWithChatGPT,
  signOutOfChatGPT,
  useChatGPTAccount,
  type SavedChatGPTAccount,
} from '../chatgpt/auth.js';
import { listChatGPTModels, planNotice } from '../chatgpt/model.js';
import { openBrowser } from './login.js';

const REVYL_PRIVACY_URL = 'https://www.revyl.com/privacy';
const OPENAI_PRIVACY_URL = 'https://openai.com/policies/privacy-policy/';

export const CHATGPT_USAGE = `npx ${PACKAGE_NAME} chatgpt login [--account <name>] [--consent] | use <name> | logout [--account <name>] [--forget] | status`;

export const CHATGPT_HELP = `Usage: ${CHATGPT_USAGE}

Run instruction() and validation() on your ChatGPT plan with model: 'chatgpt/<model>'.

  login     Show what goes where, then continue with ChatGPT in your browser and allow Verify to use your plan.
            --account <name> signs in to that saved account, or adds a new one under that name.
            --consent shows the permission screen again, to allow plan usage after declining it.
  use       Make a saved account the active one, without a browser. Steps use the active account.
  logout    Revoke an account's session at OpenAI and remove its tokens: the active account, or --account <name>.
            --forget also removes its saved registration.
  status    Show the active account (masked), whether plan usage is allowed, your models, and any other saved accounts.

Tokens are saved in ~/.revyl (owner-only) and go only to auth.openai.com and api.openai.com, never to
Revyl. Sign in only on a computer you control, and never copy or share the token files. Plan usage is
refused in CI unless you authorize it with REVYL_CHATGPT_ALLOW_CI=1 on a machine only you control, and
always on GitHub-hosted runners. Manage usage: ${MANAGE_USAGE_URL}
`;

const PRIVACY_NOTICE = `Before you sign in with ChatGPT, what goes where:

  This computer  Receives your ChatGPT name, email, profile picture link and account ID, and saves the
                 email, account ID and sign-in tokens in ~/.revyl, readable only by you. Revyl never
                 receives any of them.
  OpenAI         Gets your sign-in, and for each step on a chatgpt/ model the step's text, a short log of
                 its actions and screenshots of the browser or device, including any password or personal
                 data in the text or on the screen.
  Revyl          Hosts and records the browser or device, so it gets the screen and each action the model
                 takes: the text it types, passwords included, the URLs it opens and, by default, its
                 descriptions of the elements to find on the screen. It also gets the model's name and
                 that it runs on a ChatGPT plan.

Scripts and coding agents you run on this computer, scheduled ones too, can use your plan until you sign
out. Sign in only on a computer you control, and only for your own requests.

Privacy: Revyl ${REVYL_PRIVACY_URL} · OpenAI ${OPENAI_PRIVACY_URL}
`;

export async function chatgptCommand(args: string[]): Promise<number> {
  const [subcommand, ...rest] = args;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: { account: { type: 'string' }, consent: { type: 'boolean' }, forget: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
  });
  if (values.help || subcommand === undefined || subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
    process.stdout.write(CHATGPT_HELP);
    return 0;
  }
  if (positionals.length !== (subcommand === 'use' ? 1 : 0) || (values.account !== undefined && subcommand !== 'login' && subcommand !== 'logout')) {
    throw new VerifyError('INVALID_ARGUMENT', `Usage: ${CHATGPT_USAGE}`);
  }
  const account = values.account === undefined ? undefined : checkAccountName(values.account);
  switch (subcommand) {
    case 'login':
      return login(account, Boolean(values.consent));
    case 'use':
      return use(checkAccountName(positionals[0]!));
    case 'logout':
      return logout(account ?? await activeAccountName(), Boolean(values.forget));
    case 'status':
      return status();
    default:
      throw new VerifyError('INVALID_ARGUMENT', `Unknown chatgpt command: ${subcommand.slice(0, 40)}. ${CHATGPT_USAGE}`);
  }
}

async function login(requested: string | undefined, consent: boolean): Promise<number> {
  assertChatGPTAllowedHere();
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw new VerifyError('MODEL_KEY_MISSING', 'ChatGPT sign-in needs a terminal and a browser on this computer.');
  const account = await confirmLogin(requested);
  const record = await signInWithChatGPT({ account, consent, print: (line) => process.stderr.write(`${line}\n`), openBrowser });
  const who = maskedEmail(record.email);
  process.stdout.write(`Signed in to ChatGPT${who ? ` as ${who}` : ''}${account === await activeAccountName() ? '' : `, saved as '${account}'`}.\n`);
  if (!planUsageEnabled(record)) {
    process.stdout.write(`ChatGPT plan usage was not allowed (${CHATGPT_PLAN_SCOPE} was not granted), so chatgpt/ models won't run on this account. Run ${signInCommand(account)} --consent to allow it, or use a model with an API key.\n`);
    return 1;
  }
  const others = (await savedChatGPTAccounts()).filter((saved) => saved.name !== account);
  if (others.length > 0) process.stdout.write(`Active account: ${account}. chatgpt/ models now use it.\n`);
  const twin = others.find((saved) => saved.record?.subject === record.subject);
  if (twin) process.stdout.write(`'${account}' and '${twin.name}' are the same ChatGPT user. If you didn't mean to add another workspace, run npx ${PACKAGE_NAME} chatgpt logout --account ${account} --forget, then sign in again and pick the other account in the browser.\n`);
  if (!record.plan_notice_shown) {
    process.stdout.write(planNotice());
    await markPlanNoticeShown({}, account);
  }
  await printModels();
  return 0;
}

/** Shows the privacy notice, and the saved accounts to choose from, before anything is sent. Returns the account to sign in to. */
async function confirmLogin(requested: string | undefined): Promise<string> {
  const saved = await savedChatGPTAccounts();
  const preset = requested ?? (saved.length > 0 ? await activeAccountName() : DEFAULT_ACCOUNT);
  const verb = saved.some((account) => account.name === preset) ? 'sign in to' : 'add';
  process.stderr.write(`${PRIVACY_NOTICE}\n`);
  const choosing = requested === undefined && saved.length > 0;
  if (choosing) process.stderr.write(`${accountList(saved)}\n\n`);
  const answer = await ask(
    choosing ? `Press Enter to agree and ${verb} '${preset}', or type another saved account or a new name to add one (Ctrl+C to cancel): `
      : requested !== undefined ? `Press Enter to agree and ${verb} '${preset}' (Ctrl+C to cancel): `
      : 'Press Enter to agree and continue (Ctrl+C to cancel): ',
  );
  if (!answer || /^y(es)?$/i.test(answer)) return preset;
  if (!choosing || /^no?$/i.test(answer)) throw cancelled();
  return checkAccountName(answer);
}

const cancelled = () => new VerifyError('MODEL_KEY_MISSING', 'ChatGPT sign-in was cancelled. Nothing was sent.');

async function ask(question: string): Promise<string> {
  const readline = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const closed = new Promise<never>((_, reject) => readline.once('close', () => reject(new Error())));
    return (await Promise.race([readline.question(question), closed])).trim();
  } catch {
    process.stderr.write('\n');
    throw cancelled();
  } finally {
    readline.close();
  }
}

async function use(name: string): Promise<number> {
  const record = await useChatGPTAccount(name);
  const who = maskedEmail(record.email);
  process.stdout.write(`Active account: ${name}${who ? ` (${who})` : ''}. chatgpt/ models now use it; a session that is already open keeps its account.\n`);
  await printModels();
  return 0;
}

async function logout(name: string, forget: boolean): Promise<number> {
  const existed = (await savedChatGPTAccounts()).some((account) => account.name === name);
  if (!existed) {
    process.stdout.write(`No ChatGPT account '${name}' on this computer.\n`);
    return 0;
  }
  const outcome = await signOutOfChatGPT({ account: name, forget });
  const path = chatgptAuthPath(name);
  const others = (await savedChatGPTAccounts()).filter((account) => account.name !== name && planUsageEnabled(account.record));
  const next = others.length > 0 && name === await activeAccountName() ? `chatgpt/ models stop until you sign in again or choose another account: npx ${PACKAGE_NAME} chatgpt use <${others.map((account) => account.name).join('|')}>\n` : '';
  if (outcome === 'not-signed-in') {
    process.stdout.write(`${forget ? `No ChatGPT session to revoke; removed ${path}.` : `ChatGPT account '${name}' is already signed out.`}\n${next}`);
    return 0;
  }
  const removed = forget ? `removed ${path}` : `removed the tokens from ${path} and kept its registration for your next sign-in`;
  if (outcome === 'revoked') {
    process.stdout.write(`Signed out of ChatGPT: OpenAI revoked this session, and Verify ${removed}.\n${next}`);
    return 0;
  }
  process.stdout.write(`Signed out locally (${removed}), but OpenAI did not confirm revoking the session. Disconnect the app in ChatGPT settings to be sure: https://chatgpt.com/settings\n${next}`);
  return 1;
}

async function status(): Promise<number> {
  const accounts = await savedChatGPTAccounts();
  const name = await activeAccountName();
  const list = accounts.length > 1 || (accounts.length === 1 && accounts[0]!.name !== name) ? `${accountList(accounts)}\n` : '';
  const record = await readChatGPTAuth({}, name);
  if (!record?.access_token && !record?.refresh_token) {
    process.stdout.write(`${list}Not signed in to ChatGPT${list ? ` on the active account, '${name}'` : ''}. Run ${signInCommand(name)}${list ? `, or npx ${PACKAGE_NAME} chatgpt use <name>` : ''}.\n`);
    return 1;
  }
  const who = maskedEmail(record.email);
  process.stdout.write(`${list}Signed in to ChatGPT${who ? ` as ${who}` : ''} (${list ? `account ${name}, ` : ''}client ${record.client_id.slice(0, 14)}…).\n`);
  if (!planUsageEnabled(record)) {
    process.stdout.write(`ChatGPT plan usage: not allowed. Run ${signInCommand(name)} --consent to allow it.\n`);
    return 1;
  }
  process.stdout.write(`ChatGPT plan usage: allowed (${CHATGPT_PLAN_SCOPE}).\n`);
  await printModels();
  return 0;
}

function accountList(accounts: SavedChatGPTAccount[]): string {
  const width = Math.max(...accounts.map((account) => account.name.length));
  return `Saved ChatGPT accounts:\n${accounts.map(({ name, active, record }) => {
    const state = !record ? 'unreadable file' : !record.access_token && !record.refresh_token ? 'signed out' : planUsageEnabled(record) ? 'signed in' : 'plan usage not allowed';
    return `  ${active ? '*' : ' '} ${name.padEnd(width)}  ${[maskedEmail(record?.email), record && `client ${record.client_id.slice(0, 14)}…`, state, active && 'active'].filter(Boolean).join(', ')}`;
  }).join('\n')}`;
}

async function printModels(): Promise<void> {
  const models = await listChatGPTModels();
  const width = Math.max(0, ...models.map((model) => model.slug.length + 8));
  process.stdout.write(
    models.length
      ? `Models on your plan (use model: 'chatgpt/<model>'):\n${models.map((model) => `  ${`chatgpt/${model.slug}`.padEnd(width)}  ${model.displayName}`).join('\n')}\n`
      : 'Your ChatGPT account lists no models for plan usage.\n',
  );
  process.stdout.write(`Using ChatGPT plan · Manage usage: ${MANAGE_USAGE_URL}\n`);
}
