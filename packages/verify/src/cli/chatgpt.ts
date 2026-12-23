import { parseArgs } from 'node:util';
import { VerifyError } from '../errors.js';
import { PACKAGE_NAME } from '../version.js';
import {
  CHATGPT_PLAN_SCOPE,
  MANAGE_USAGE_URL,
  assertChatGPTAllowedHere,
  chatgptAuthPath,
  markPlanNoticeShown,
  maskedEmail,
  planUsageEnabled,
  readChatGPTAuth,
  signInWithChatGPT,
  signOutOfChatGPT,
} from '../chatgpt/auth.js';
import { listChatGPTModels, planNotice } from '../chatgpt/model.js';
import { openBrowser } from './login.js';

export const CHATGPT_USAGE = `npx ${PACKAGE_NAME} chatgpt login [--consent] | logout [--forget] | status`;

export const CHATGPT_HELP = `Usage: ${CHATGPT_USAGE}

Run instruction() and validation() on your ChatGPT plan with model: 'chatgpt/<model>'.

  login     Continue with ChatGPT in your browser and allow Verify to use your plan.
            --consent shows the permission screen again, to allow plan usage after declining it.
  logout    Revoke this computer's ChatGPT session at OpenAI and remove its tokens.
            --forget also removes the saved registration, to sign in with another account.
  status    Show the signed-in account (masked), whether plan usage is allowed, and your models.

Tokens are saved in ~/.revyl/chatgpt-auth.json (owner-only) and go only to auth.openai.com and
api.openai.com, never to Revyl. Plan usage is refused in CI unless REVYL_CHATGPT_ALLOW_CI=1, since
your plan may serve only your own requests. Manage usage: ${MANAGE_USAGE_URL}
`;

export async function chatgptCommand(args: string[]): Promise<number> {
  const [subcommand, ...rest] = args;
  const { values } = parseArgs({ args: rest, options: { consent: { type: 'boolean' }, forget: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
  if (values.help || subcommand === undefined || subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
    process.stdout.write(CHATGPT_HELP);
    return 0;
  }
  switch (subcommand) {
    case 'login':
      return login(Boolean(values.consent));
    case 'logout':
      return logout(Boolean(values.forget));
    case 'status':
      return status();
    default:
      throw new VerifyError('INVALID_ARGUMENT', `Unknown chatgpt command: ${subcommand.slice(0, 40)}. ${CHATGPT_USAGE}`);
  }
}

async function login(consent: boolean): Promise<number> {
  assertChatGPTAllowedHere();
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw new VerifyError('MODEL_KEY_MISSING', 'ChatGPT sign-in needs a terminal and a browser on this computer.');
  const record = await signInWithChatGPT({ consent, print: (line) => process.stderr.write(`${line}\n`), openBrowser });
  const who = maskedEmail(record.email);
  process.stdout.write(`Signed in to ChatGPT${who ? ` as ${who}` : ''}.\n`);
  if (!planUsageEnabled(record)) {
    process.stdout.write(`ChatGPT plan usage was not allowed (${CHATGPT_PLAN_SCOPE} was not granted), so chatgpt/ models won't run. Run npx ${PACKAGE_NAME} chatgpt login --consent to allow it, or use a model with an API key.\n`);
    return 1;
  }
  if (!record.plan_notice_shown) {
    process.stdout.write(planNotice());
    await markPlanNoticeShown();
  }
  await printModels();
  return 0;
}

async function logout(forget: boolean): Promise<number> {
  const outcome = await signOutOfChatGPT({ forget });
  const path = chatgptAuthPath();
  if (outcome === 'not-signed-in') {
    process.stdout.write(forget ? `No ChatGPT session to revoke; removed ${path}.\n` : 'No ChatGPT session on this computer.\n');
    return 0;
  }
  const removed = forget ? `removed ${path}` : `removed the tokens from ${path} and kept its registration for your next sign-in`;
  if (outcome === 'revoked') {
    process.stdout.write(`Signed out of ChatGPT: OpenAI revoked this session, and Verify ${removed}.\n`);
    return 0;
  }
  process.stdout.write(`Signed out locally (${removed}), but OpenAI did not confirm revoking the session. Disconnect the app in ChatGPT settings to be sure: https://chatgpt.com/settings\n`);
  return 1;
}

async function status(): Promise<number> {
  const record = await readChatGPTAuth();
  if (!record?.access_token && !record?.refresh_token) {
    process.stdout.write(`Not signed in to ChatGPT. Run npx ${PACKAGE_NAME} chatgpt login.\n`);
    return 1;
  }
  const who = maskedEmail(record.email);
  process.stdout.write(`Signed in to ChatGPT${who ? ` as ${who}` : ''} (client ${record.client_id.slice(0, 10)}…).\n`);
  if (!planUsageEnabled(record)) {
    process.stdout.write(`ChatGPT plan usage: not allowed. Run npx ${PACKAGE_NAME} chatgpt login --consent to allow it.\n`);
    return 1;
  }
  process.stdout.write(`ChatGPT plan usage: allowed (${CHATGPT_PLAN_SCOPE}).\n`);
  await printModels();
  return 0;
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
