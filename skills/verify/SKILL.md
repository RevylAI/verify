---
name: verify
description: Use on "/verify", "verify my change", "check that this works end to end" or "prove the PR works". It verifies the current change in this repository on Revyl. You read the diff to see what changed (an iOS or Android app, a website, a signed-in flow, or an app or tool that runs on a Mac), pick the platform, write and run one @revyl/verify script, and end with one verdict, pass, fail or inconclusive, with the session link and what was checked.
---

# /verify

Prove the current change works the way a user would see it, on a Revyl cloud browser, iOS simulator, Android emulator or cloud Mac, and end with one verdict. The `revyl-verify` skill is the full SDK reference; this is the workflow.

Invoking /verify is the go-ahead for the sessions this check needs, one at a time. Sessions are billed, so don't open more than you need, and always close what you open.

## 1. Work out what changed

1. Read the change: `git status`, `git diff`, and on a branch `git diff $(git merge-base HEAD origin/main)`, or the pull request the user named. Read its description for a repro.
2. Pick the platform from what the diff touches:

| The change is in | Verify on |
| --- | --- |
| An iOS or Android app (Swift, Kotlin, React Native, Flutter, Expo …) | An iOS simulator or Android emulator. Pick iOS when the app builds for both, unless the change is Android-only |
| A website or web app | A cloud browser |
| A page or screen behind sign-in | The same platform, started signed in with a session profile |
| A macOS app, a command-line tool or build that runs on macOS, or a page that must be checked in Safari | A cloud Mac |

3. Write 1 to 4 checks before you start. Each one names where to start, what to do and the visible result that counts as a pass, and becomes one `validation()`, or on a Mac possibly your own assertion. Check what the change is meant to do for a user, not what the code says.

## 2. Set up

- Node.js 22.18 or later, and `npm install -D @revyl/verify`. The script is TypeScript whatever language the project uses.
- `npx @revyl/verify whoami` checks the sign-in and starts nothing. If it fails, ask the user to run `npx @revyl/verify login` or set `REVYL_API_KEY`. Never print or commit the key.

## 3. Put the change where Revyl can reach it

Revyl runs in the cloud, so it can't reach your machine, `localhost` or a private network.

- **Web:** the change must be deployed at a public `https://` URL, such as a preview deployment. If there is none, ask the user for one; without it the verdict is inconclusive. The first page has 20 seconds to answer, and a development server that builds a page on its first request can take longer, so request each page the check visits yourself until it answers quickly, such as `curl -sS -o /dev/null --max-time 300 <url>`, right before you run the script. Guide: [Playwright for the clicks, Revyl for the judgment](https://docs.revyl.com/verify/guides/playwright-cdp), for pages with selectors you trust.
- **iOS or Android:** build the app with the change, a simulator `.app` (zipped) for iOS or an `.apk` for Android, and upload it with the Revyl CLI: `revyl build upload --file ./MyApp.app.zip --app <app-id> --platform ios --json`. The upload's `build.build_id` goes in `app: { buildId }`. `revyl app create --name "My App" --platform ios --json` makes an app once. If you can't build, ask the user for a build id. Guide: [Check an iOS change](https://docs.revyl.com/verify/guides/check-an-ios-change).
- **Signed in:** add a session profile to `.revyl/config.yaml`, a script Revyl runs before the first step to sign a test user in, and open with `{ profile: 'signed-in' }`. Its `project.id` must be a project that exists in Revyl; otherwise `open()` throws `CONFIG_INVALID` with reason `project_not_found`. Never type a password in a step. Guide: [Signed in from the first step](https://docs.revyl.com/verify/guides/session-profiles).
- **Cloud Mac:** cloud Macs come with paid Revyl plans. Get the code onto the Mac with `exec`, such as `exec(['git', 'clone', '--depth', '1', '<public repo url>', 'app'])`, then build and run it there. Guides: [A cloud Mac your agent can drive](https://docs.revyl.com/verify/guides/mac-computer) and [Check a Mac's screen with its own model](https://docs.revyl.com/verify/guides/mac-model-checks).

## 4. Write and run one script

Save it as `verify/check.mts` and run `node verify/check.mts`. This one runs as written; put in your target and your checks:

```ts
import { open } from '@revyl/verify';

const session = await open({ platform: 'web', app: { url: 'https://demo.playwright.dev/todomvc/' } });
try {
  await session.instruction('Add a todo named Buy milk');
  await session.validation('The list shows Buy milk and the footer says 1 item left');
  await session.screenshot({ path: '.verify/check.png' });
} finally {
  await session.close();
}
```

| Platform | Open it with |
| --- | --- |
| Web | `open({ platform: 'web', app: { url: 'https://…' } })` |
| iOS, Android | `open({ platform: 'ios', app: { buildId: '<build id>' } })`, or `platform: 'android'` |
| Signed in | `open(target, { profile: 'signed-in' })` |
| Cloud Mac | `open({ platform: 'mac', inference: true, timeoutMs: 15 * 60_000 })` |

- Write each step as one sentence about what is visible: `instruction()` acts and `validation()` checks. Reach the changed screen with instructions (none when the page opens on it), then run one validation per check, each right after the steps it needs.
- On a Mac there is no `instruction()`. Act with `exec(['program', 'arg'])`, `tap({ target: 'the Save button' })`, `type({ target: 'the search field' }, text)` and `pressKey`, and open Safari with `exec(['open', '-a', 'Safari', url])`. Check the screen with `validation()`, which the Mac's own model answers. Check a command's output yourself: run it with `{ check: false }` and `throw new Error('Check failed: …')` when `exitCode` or `stdout` is wrong.
- Mac input limits: Command is `'meta'`, as in `pressKey('s', { modifiers: ['meta'] })`, and `'cmd'` throws `INVALID_ARGUMENT`. `pressKey()` takes named keys such as `'enter'`, `'tab'` and `'escape'`, or a lowercase letter or digit with a modifier, but no punctuation, so open a shortcut like Command+, from the app's menu with `tap()`. There's no hover: `tap()` always clicks, so Verify's screen calls can't show a tooltip or a hover-only control. `typeFocused()` throws unless you pass `{ clear: false }`; to replace a field's text, use `type({ target }, text)`.
- Never put passwords, keys or customer data in step text: it is sent to Revyl and printed.

Every script prints the session link on its `[verify] … starting … session` line, and `✓` or `✗` for each step. On the web, the line before it names the Revyl web app Verify found or created for the URL; that needs nothing from you. Screenshots go to `.verify/`, which you can gitignore; don't commit the script unless the user asks. A failure exits non-zero and prints the error's code and message: after `close()` in `finally`, Node prints it as `VerifyError: …` with `code: 'VALIDATION_FAILED'` (or another code) below; while a session is still open, as a line `CODE: message` followed by `[verify] Closing …`. Checks after the first failed one don't run.

## 5. Report one verdict

Only a check decides the verdict, never a step that merely ran.

- **Pass:** the script exited 0, at least one `validation()` or check of your own ran, and every check passed. A script that only acts, takes screenshots or runs commands without asserting on them is never a pass.
- **Fail:** a check about the change came out false: `VALIDATION_FAILED`, or the script's own `Check failed` error. Quote the reason.
- **Inconclusive:** anything else stopped the run before its checks answered, such as `INSTRUCTION_FAILED`, `STEP_FAILED`, `TIMEOUT`, a sign-in or config error, a plan refusal, or no URL or build to open. Never report it as a pass or a fail.

Report it like this:

```markdown
**Verdict: PASS | FAIL | INCONCLUSIVE**: <one sentence>
- Change: <branch or pull request>, <commit>
- Session: <the session link>
- Checked: <each check, ✓ or ✗, with Revyl's reason for a ✗>
- Not covered: <anything you couldn't check, and why>
```

## 6. On a fail or inconclusive, read the session's report

`npx @revyl/verify report <session-id>` prints the session's status and each step with its verdict and reasoning, after the script exited; `--json` prints all of it. The id is the end of the session link. It opens no session, so it's also a safe way to confirm a session ended.

| What stopped it | Next |
| --- | --- |
| `VALIDATION_FAILED` | Read the reasoning and look at the screenshot. If it shows the app doing the right thing for the steps that ran, the check is wrong: fix the check. Otherwise the change is: say so. |
| `INSTRUCTION_FAILED` | Make the step more specific or split it. If what it needs may be missing, check for that with a validation. |
| `STEP_FAILED`, `TIMEOUT` | Revyl couldn't finish the step, which says nothing about the change. Watch the link. |
| `SESSION_START_FAILED` with `didn't respond within 20 seconds` | The cloud browser's first page didn't answer in time, often a development server building the page. Request the URL yourself until it answers quickly, then run once more. |
| `AUTH_MISSING`, `AUTH_REJECTED` | Ask the user to run `npx @revyl/verify login` or set `REVYL_API_KEY`. |
| `CONFIG_INVALID`, `INVALID_ARGUMENT`, `NOT_AVAILABLE_ON_PLATFORM` | The call is wrong: fix what the message names. |
| `upgrade_required`, `inference_not_enabled` | The organization's plan needs an upgrade. Tell the user; don't retry. |

Change one thing and run the script once more, at most. Every step runs Revyl's agent again and is billed, so don't rerun to probe, and don't catch errors or pass `{ soft: true }` to make a check pass.

## More

The `revyl-verify` skill has every call, Python and Go, and every error. All guides: https://docs.revyl.com/verify/guides.
