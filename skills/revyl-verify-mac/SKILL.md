---
name: revyl-verify-mac
description: Use when a change needs a Mac to verify: a web page in Safari, a macOS desktop app, a command-line tool or build that must run on macOS, or an iOS simulator or web app hosted inside a Mac. For example, "check the page in Safari", "make sure my macOS app opens the new window" or "run the tests on a Mac and check the result". You open a Revyl cloud Mac with @revyl/verify, run commands and click by description, check the screen with the Mac's own model, and report pass, fail or inconclusive.
---

# Verify on a cloud Mac

`open({ platform: 'mac' })` gives you a whole Revyl cloud Mac: run programs with `exec()`, read and write files, click and type by description, and, on a Mac opened with `inference: true`, check the screen in a sentence with `validation()`. 
**Before you start:** Node.js 22.18 or later runs a `.mts` script directly; install Verify with `npm install -D @revyl/verify`. It signs in with `REVYL_API_KEY`, or with the login `npx @revyl/verify login` saves; `npx @revyl/verify whoami` checks that and starts nothing. Never print or commit the key.

Cloud Macs, local inference and persistent computers come with paid Revyl plans. Starting a Mac is billed by the minute: ask the user before you start one, unless they asked you to check something on a Mac. If Revyl refuses with `upgrade_required`, `inference_not_enabled` or `persistent_computers_not_enabled`, tell the user their organization's plan needs an upgrade; don't retry.

## Check a page in Safari

This runs as written on an organization with cloud Macs and local inference. Save it as `verify/check-safari.mts` and run `node verify/check-safari.mts`:

```ts
import { open } from '@revyl/verify';
import { setTimeout as sleep } from 'node:timers/promises';

const mac = await open({ platform: 'mac', inference: true, timeoutMs: 15 * 60_000 });
try {
  await mac.exec(['open', '-a', 'Safari', 'https://demo.playwright.dev/todomvc/']);
  await sleep(5_000);
  await mac.type({ target: 'the What needs to be done? field' }, 'Buy milk');
  await mac.pressKey('enter');
  await mac.validation('Safari shows a todo list with one item, Buy milk');
  await mac.screenshot({ path: '.verify/safari.png' });
} finally {
  await mac.close();
}
```

`timeoutMs` caps the Mac's lifetime from create (2 hours by default), so a script that dies early doesn't leave it running long. `close()` stops it.

## The calls a Mac has

- **Commands:** `exec(['program', 'arg'])` takes an argument array, not a shell line; for a shell, `exec(['/bin/zsh', '-lc', '…'])`. It runs in the Mac's workspace folder, where `writeFile()` puts files. It throws `COMMAND_FAILED` on a non-zero exit unless you pass `{ check: false }`, and returns `{ exitCode, stdout, stderr }`. One command runs up to 5 minutes (`{ timeout: 300_000 }`).
- **Files:** `writeFile('notes.txt', text)` (up to 64 KiB) and `readFile('notes.txt')` (the first 1 MiB), by paths relative to the Mac's workspace, which is also `$HOME` for commands. Not `~/notes.txt` or `/Users/...`.
- **Screenshots:** `screenshot({ path })` saves on your machine, creating folders as needed.
- **Screen:** `tap({ target: 'the Save button' })` and `type({ target: 'the search field' }, text)` find what you describe on a fresh screenshot and click it, in several seconds. They can click a look-alike, so check the point `tap()` returns or take a screenshot after. `pressKey('s', { modifiers: ['meta'] })` is Command-S.
- **Checks:** `validation()` and `extract()` need `inference: true`; the Mac's own model answers them with no per-check fee. `instruction()` doesn't exist on a Mac: act with `tap`, `type`, `pressKey` and `exec`.
- **Apps inside the Mac:** `mac.open({ platform: 'ios', app: { bundleId: 'com.apple.Preferences' } })` opens an iOS simulator inside the Mac, with `instruction()` and `validation()` as on any iOS session; an iOS or web build takes `app: { appId, buildId }` of a build already in Revyl. On an inference Mac, its validations and single taps run on the Mac's model first. Close it before the Mac.

## A desktop app or a command-line change

Get the code or build onto the Mac with `exec`, such as `exec(['git', 'clone', '--depth', '1', '<public repo url>', 'app'])` or `exec(['curl', '-fsSLo', 'app.zip', '<https url>'])`, then build and run it there. Never put a token or password in a command or file.

- When the change is in output, run the command that is your check with `{ check: false }` and assert on its result yourself, such as `if (run.exitCode !== 0 || !run.stdout.includes('Saved')) throw new Error('Check failed: ' + run.stdout)`. Then a failed check reads as a fail, while a setup command's `COMMAND_FAILED` reads as inconclusive.
- When the change is on screen, open the Mac with `inference: true`, start the app with `exec(['open', 'MyApp.app'])` (to open a system app on a new document, write an empty file and open it: `writeFile('notes.txt', '')`, then `exec(['open', '-a', 'TextEdit', 'notes.txt'])`), act with `tap` and `type`, and check with `validation()`. Without inference, save a `screenshot()` and look at it yourself; that alone isn't a pass.

## Report one verdict

Every script prints the session link on its first `[verify]` line and `✓` or `✗` for each step. A failure exits non-zero and prints the error's code and message: after `close()` in `finally`, Node prints it as `VerifyError: …` with `code: 'VALIDATION_FAILED'` (or another code) below; while a session is still open, as a line `CODE: message` followed by `[verify] Closing …`. An error your own check throws prints as `Error: …` with no code. Checks after the first failed one don't run.

Only a check decides the verdict, never a step that merely ran. Report exactly one, with the session link from the first `[verify]` line:

- **Pass:** the script exited 0 and every check passed.
- **Fail:** a check about the change came out false: a `validation()` threw `VALIDATION_FAILED` (quote its reason), or your own check threw, as `Error: Check failed: …` does above (quote its message).
- **Inconclusive:** anything else ended the script first, such as a setup command's `COMMAND_FAILED`, `STEP_FAILED` (the model couldn't confirm an answer), `ACTION_UNCERTAIN`, `TIMEOUT`, `COMPUTER_LIMIT` or a plan refusal. Say what stopped it and what would unblock it.

## When it goes wrong

| What you see | Do this |
| --- | --- |
| `NOT_AVAILABLE_ON_PLATFORM` on `validation()` | Open the Mac with `inference: true`. |
| `NOT_AVAILABLE_ON_PLATFORM`, `inference_unavailable` | No Mac with a model is free now; nothing started. Try again later, or check without inference. |
| `ACTION_UNCERTAIN` | The action may or may not have run: take a screenshot before you act again. |
| `COMPUTER_LIMIT` | The organization is at its limit; don't retry in a loop. Tell the user. |
| `SESSION_BUSY` | Run one step at a time per Mac, and don't control the screen in the viewer meanwhile. |

To keep a Mac's disk between runs, such as a signed-in Safari or a built project, see the persistent computers guide.

## Python and Go

The calls are the same with each language's names. Python: `open(Target(platform="mac", inference=True))`, `mac.exec([...])`. Go: `verify.Open(ctx, verify.Target{Platform: verify.Mac, Inference: new(true)})`.

## Guides

- [A cloud Mac your agent can drive](https://docs.revyl.com/verify/guides/mac-computer)
- [Check a Mac's screen with its own model](https://docs.revyl.com/verify/guides/mac-model-checks)
- [Apps inside an inference Mac](https://docs.revyl.com/verify/guides/apps-inside-an-inference-mac)
- [Keep a Mac between runs](https://docs.revyl.com/verify/guides/persistent-computers)
