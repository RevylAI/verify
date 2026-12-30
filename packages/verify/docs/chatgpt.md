# Use your ChatGPT plan

**Early access, TypeScript only.** Since `@revyl/verify` 0.9.5. Sign in with ChatGPT once, then run `instruction()` and `validation()` on a model from your ChatGPT plan, with no API key. It is a [your own model](own-model.md) provider: the agent loop runs in your process and calls OpenAI from your computer, and Revyl hosts the browser or device. It works on every Revyl plan, Free included. [Which models and what each side charges](#models-and-charges) is below.

This uses OpenAI's open-source [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source) flow, which is for a tool running on your own computer, for your own requests.

## Sign in

Run this yourself in a terminal, on a computer you control:

```bash
npx @revyl/verify chatgpt login
```

Verify first prints a privacy notice (the same facts as [What goes where](#what-goes-where)) and sends nothing until you press Enter. Then your browser opens at `auth.openai.com`. Continue with ChatGPT, pick the account and workspace, and allow Revyl Verify to use your ChatGPT plan. Back in the terminal, Verify prints a one-time notice and the models your plan offers:

```text
Signed in to ChatGPT as k•••@•••.com.
You're using your ChatGPT plan.
Model calls on chatgpt/ models count toward your ChatGPT plan, and Revyl doesn't charge for them. Revyl's own usage is separate: device time and, by default, finding elements on the screen.
Manage usage: https://chatgpt.com/settings/usage
Models on your plan (use model: 'chatgpt/<model>'):
  chatgpt/gpt-6.2-sol   GPT-6.2 Sol
  ...
Using ChatGPT plan · Manage usage: https://chatgpt.com/settings/usage
```

| Command | What it does |
| --- | --- |
| `npx @revyl/verify chatgpt login` | Signs in, or signs in again to a saved account. `--account <name>` picks a saved account or adds a new one. `--consent` shows the permission screen again, to allow plan usage after declining it |
| `npx @revyl/verify chatgpt status` | Shows the active account (masked), whether plan usage is allowed, your models, and any other saved accounts |
| `npx @revyl/verify chatgpt use <name>` | Makes a saved account the active one, without a browser |
| `npx @revyl/verify chatgpt logout` | Revokes the active account's session at OpenAI and removes its tokens. `--account <name>` signs out another one. `--forget` also removes the saved registration |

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

## Models and charges

- **Which models.** `chatgpt status` lists the ones your ChatGPT account can use. OpenAI decides that list, and whether your ChatGPT plan or workspace may be used here; a Business workspace admin has to allow it. An account that can't be used gets `subscription_sharing_user_not_eligible`.
- **OpenAI** counts the model calls toward your ChatGPT plan's limits. Past them, it uses ChatGPT credits only if you allowed apps to in [ChatGPT settings → Usage](https://chatgpt.com/settings/usage), or, on Business, as your workspace allows.
- **Revyl** doesn't charge for those model calls. It does count the browser or device minutes, as for any session: they come out of your plan's free minutes first, then you pay or wait, by [your Revyl plan](https://www.revyl.com/pricing). By default Revyl's own model also finds the elements your model names, and that AI usage can count too. To leave it out, use a model that points accurately with `localAgent({ model: chatgpt({ model }), grounding: 'model' })`; see [Picking a model](own-model.md#picking-a-model).

## More than one account

One account needs none of this. To add another, such as a work account or a second workspace, give it a name:

```bash
npx @revyl/verify chatgpt login --account work   # adds it and makes it active
npx @revyl/verify chatgpt use default            # back to the first account
npx @revyl/verify chatgpt status                 # lists them; * marks the active one
```

- The first account is `default`. A name is yours to choose, stays the same, and tells accounts apart even when they share an email. Each has its own registration with OpenAI and its own tokens.
- `chatgpt/` models use the active account. A session opened with a `chatgpt/` model keeps the account it started with, so switching never moves it to another plan. A step with its own `chatgpt/` model uses the account active when the step starts.
- Signing in again to a saved name shows OpenAI's account picker. Pick the same ChatGPT account; otherwise Verify keeps the saved one and says so.
- Signing out of the active account stops `chatgpt/` models. Verify never picks another account for you.
- Accounts are for keeping your own work apart. OpenAI's [terms](https://openai.com/policies/sign-in-with-chatgpt-terms/) don't allow rotating accounts to get around usage limits, or using someone else's plan.

## What goes where

- **On your computer.** OpenAI sends Verify your ChatGPT name, email, profile picture link and account ID. Verify saves only the email, the account ID and your sign-in tokens, in `~/.revyl/chatgpt-auth.json`, or `chatgpt-auth.<name>.json` for a named account, next to an opaque host id. The files are owner-only (`0600` in a `0700` directory); on Windows they get your profile folder's default permissions. The tokens go only to `auth.openai.com` and `api.openai.com`, and are replaced with `[redacted]` in errors.
- **To OpenAI.** Each turn sends the step's text, a short action log and one screenshot. A password or personal data in the step's text or on the screen goes with it, so use test accounts and test data. Verify sets `store: false`, so the response isn't saved for later retrieval; what else OpenAI keeps is up to its [privacy policy](https://openai.com/policies/privacy-policy/) and your ChatGPT settings.
- **To Revyl.** What it gets for any [own-model](own-model.md#what-goes-where) step: the browser or device it hosts and records, each action the model takes, and the model's name, plus that the steps run on a ChatGPT plan (`chatgpt_plan`), for usage analytics. The actions carry what the model wrote for them: the text it types, passwords included, the URLs it opens and, by default, its descriptions of the elements to find, such as "General row", which can repeat parts of the step's text. With `grounding: 'model'` it sends coordinates instead of descriptions. Revyl never gets the step's full text, the rest of the model's replies, your ChatGPT tokens or your ChatGPT identity. Revyl's [privacy policy](https://www.revyl.com/privacy) covers it.
- **Stopping.** `chatgpt logout` revokes the session and removes the tokens. To disconnect Verify altogether, use ChatGPT settings → Security and login → Sign in with ChatGPT.

The access token lasts an hour and refreshes on its own. Refreshes are serialized with a lock file, so parallel scripts on one computer share one sign-in.

## Limits, automation and CI

- **Usage limits.** When your plan's limit for Verify is reached, the step throws `CHATGPT_USAGE_LIMIT` with a link to [ChatGPT settings → Usage](https://chatgpt.com/settings/usage). Verify never falls back to Revyl's agent on its own; leave `model` out to run on Revyl credits instead. Plus plans share a five-hour limit across every app that uses the plan.
- **Your scripts and agents.** Signing in lets the scripts and coding agents you run on that computer use your plan, scheduled ones included. Schedule only your own work, and sign out to stop it.
- **Keep the sign-in on that computer.** OpenAI's terms allow tokens only in local storage you control. Don't copy, sync or commit the files in `~/.revyl`, put them in a CI secret store, or sign in on a hosted runner, a cloud workspace someone else operates or a shared login.
- **CI is refused.** When `CI` is set, a `chatgpt/` model throws `MODEL_KEY_MISSING` before anything starts; use an API-key model there. The one exception is a self-hosted machine that only you control, where only you can start runs, so no one else's push or pull request can. Sign in on that machine itself, then authorize its automation with `REVYL_CHATGPT_ALLOW_CI=1`. GitHub-hosted runners are refused even with it.
- **A machine of yours without a browser.** Connect with `ssh -L 1455:127.0.0.1:1455 <your-machine>`, run `chatgpt login` there, and open the printed link in your local browser. The tokens are created on that machine and never copied.
- **Not yet in Python or Go.**

## Troubleshooting

| Error | What it means | What to do |
| --- | --- | --- |
| `MODEL_KEY_MISSING`: needs a ChatGPT sign-in | No sign-in on this computer | `npx @revyl/verify chatgpt login` |
| `MODEL_KEY_MISSING`: doesn't allow using your ChatGPT plan | Plan usage was declined at sign-in | `npx @revyl/verify chatgpt login --consent` |
| `MODEL_KEY_MISSING`: was revoked or expired | The app was disconnected in ChatGPT settings, or the session lapsed | Sign in again |
| `MODEL_KEY_MISSING`: don't run in CI | `CI` is set | Use an API-key model in CI, or see [CI](#limits-automation-and-ci) for a self-hosted machine only you control |
| `MODEL_KEY_MISSING`: No ChatGPT account '…' is saved | The active account was removed | `npx @revyl/verify chatgpt use <name>` with one it lists |
| `AUTH_REJECTED`: a different ChatGPT account | The browser signed in to another account than the saved one | Pick the right account, or add it with `chatgpt login --account <name>` |
| `CHATGPT_USAGE_LIMIT` | Your plan's usage limit for Verify was reached | Manage usage in ChatGPT settings, or leave `model` out |
| `MODEL_ERROR` with `subscription_sharing_user_not_eligible` | Plan usage isn't available for this account or workspace | Use an API-key model |
