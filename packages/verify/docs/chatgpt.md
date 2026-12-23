# Use your ChatGPT plan

**Early access, TypeScript only.** Since `@revyl/verify` 0.9.5. Sign in with ChatGPT once, then run `instruction()` and `validation()` on a model from your ChatGPT plan, with no API key. It is a [your own model](own-model.md) provider: the agent loop runs in your process, Revyl hosts the browser or device, and Revyl still bills device time. Model calls count toward your ChatGPT plan's usage, not Revyl credits.

This uses OpenAI's open-source [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source) flow, which is for a tool running on your own computer, for your own requests.

## Sign in

```bash
npx @revyl/verify chatgpt login
```

Your browser opens at `auth.openai.com`. Continue with ChatGPT, pick the account and workspace, and allow Revyl Verify to use your ChatGPT plan. Back in the terminal, Verify prints a one-time notice and the models your plan offers:

```text
Signed in to ChatGPT as k•••@•••.com.
You're using your ChatGPT plan.
Steps on chatgpt/ models count toward your ChatGPT plan usage, not Revyl credits; Revyl still bills device time.
Manage usage: https://chatgpt.com/settings/usage
Models on your plan (use model: 'chatgpt/<model>'):
  chatgpt/gpt-6.2-sol   GPT-6.2 Sol
  ...
Using ChatGPT plan · Manage usage: https://chatgpt.com/settings/usage
```

| Command | What it does |
| --- | --- |
| `npx @revyl/verify chatgpt login` | Signs in. `--consent` shows the permission screen again, to allow plan usage after declining it |
| `npx @revyl/verify chatgpt status` | Shows the account (masked), whether plan usage is allowed, and your models |
| `npx @revyl/verify chatgpt logout` | Revokes this computer's session at OpenAI and removes its tokens. `--forget` also removes the saved registration, to sign in with another account |

## Run steps on it

```ts
import { open } from '@revyl/verify';

const session = await open('web', { model: 'chatgpt/gpt-6.2-sol' });
try {
  await session.instruction('Open the Pricing page');
  await session.validation('The page shows pricing plans');
} finally {
  await session.close();
}
```

Use a slug from `chatgpt status`. Before it starts a session, `open()` checks your sign-in, refreshing it if needed, and that your account lists the model, so neither problem uses device time; a slug your account doesn't list throws `INVALID_ARGUMENT`, naming the ones it does. Per step, `{ model: 'chatgpt/<model>' }` works as for any provider, with the same check before the step touches the device. For more control, build the agent yourself:

```ts
import { chatgpt, localAgent } from '@revyl/verify';

const agent = localAgent({ model: chatgpt({ model: 'gpt-6.2-sol', reasoningEffort: 'low' }), maxTurns: 10 });
```

Measured on a Revyl web session (revyl.com, Dec 2026) with `chatgpt/gpt-6.1-terra`: "Open the Pricing page" passed in 2 turns and 16.5 s (3,977 tokens), and "The page shows Revyl pricing plans" passed in 1 turn and 2.1 s (1,420 tokens), at about 1.5 s per model call. One run, so treat it as a direction.

## What goes where

- **Tokens** are saved in `~/.revyl/chatgpt-auth.json`, owner-only (`0600` in a `0700` directory), next to an opaque host id in `~/.revyl/chatgpt-host.json`. They go only to `auth.openai.com` and `api.openai.com`, never to Revyl, and are replaced with `[redacted]` in errors.
- **Requests** go to OpenAI's Responses API with `store: false`, so OpenAI keeps no conversation. Each turn sends the step's prompt, a short action log and one screenshot.
- **Revyl** sees what it sees for any [own-model](own-model.md#what-goes-where) step, plus that the session's steps run on a ChatGPT plan (`chatgpt_plan`), for usage analytics. It never sees your tokens, email or the model's output.
- On Windows the file gets your profile folder's default permissions.
- The access token lasts an hour and refreshes on its own. Refreshes are serialized with a lock file, so parallel scripts on one computer share one sign-in.

## Limits and CI

- **Usage limits.** When your plan's limit for Verify is reached, the step throws `CHATGPT_USAGE_LIMIT` with a link to [ChatGPT settings → Usage](https://chatgpt.com/settings/usage). Verify never falls back to Revyl's agent on its own; leave `model` out to run on Revyl credits instead. Plus plans share a five-hour limit across every app that uses the plan.
- **CI is refused.** OpenAI's terms let your plan serve only your own requests, and a shared runner serves other people's changes, so a `chatgpt/` model throws `MODEL_KEY_MISSING` when `CI` is set. If the runner is yours alone, set `REVYL_CHATGPT_ALLOW_CI=1` and copy `~/.revyl/chatgpt-auth.json` to it over a secure channel; keeping that use within OpenAI's terms is then on you. Each refresh rotates the token, so two computers sharing one file sign each other out: after copying, delete the file on the machine you copied from instead of running `chatgpt logout` there, which would revoke the session the runner now uses.
- **Not yet in Python or Go.**

## Troubleshooting

| Error | What it means | What to do |
| --- | --- | --- |
| `MODEL_KEY_MISSING`: needs a ChatGPT sign-in | No sign-in on this computer | `npx @revyl/verify chatgpt login` |
| `MODEL_KEY_MISSING`: doesn't allow using your ChatGPT plan | Plan usage was declined at sign-in | `npx @revyl/verify chatgpt login --consent` |
| `MODEL_KEY_MISSING`: was revoked or expired | The app was disconnected in ChatGPT settings, or the session lapsed | Sign in again |
| `MODEL_KEY_MISSING`: don't run in CI | `CI` is set | Use an API-key model in CI, or `REVYL_CHATGPT_ALLOW_CI=1` on a runner only you use |
| `CHATGPT_USAGE_LIMIT` | Your plan's usage limit for Verify was reached | Manage usage in ChatGPT settings, or leave `model` out |
| `MODEL_ERROR` with `subscription_sharing_user_not_eligible` | Plan usage isn't available for this account or workspace | Use an API-key model |
