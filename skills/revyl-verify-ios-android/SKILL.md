---
name: revyl-verify-ios-android
description: Use after you change an iOS or Android app, to prove the change works on a Revyl cloud iOS simulator or Android emulator and report pass, fail or inconclusive with a link to the session. For example, "check my fix on iOS", "make sure the new onboarding screen shows on Android" or "verify this build before I merge". You put the build on Revyl, open it with @revyl/verify, reach the change with plain-sentence steps and validate what the screen shows.
---

# Verify an iOS or Android change

Install the changed build on a Revyl cloud iOS simulator or Android emulator, do what a user would do to reach the change, and check the screen. Sessions are billed: the user asking you to check the change is the go-ahead for the sessions it needs.

**Before you start:** Node.js 22.18 or later runs a `.mts` script directly; install Verify with `npm install -D @revyl/verify`. It signs in with `REVYL_API_KEY`, or with the login `npx @revyl/verify login` saves; `npx @revyl/verify whoami` checks that and starts nothing. Never print or commit the key.

## 1. Try the script on Settings first

The built-in Settings app needs no upload, so this runs as written on any Revyl account. Save it as `verify/check-ios.mts` and run `node verify/check-ios.mts`:

```ts
import { open } from '@revyl/verify';

const session = await open({ platform: 'ios', app: { bundleId: 'com.apple.Preferences' } });
try {
  await session.instruction('Open General, then About');
  await session.validation('The screen shows the iOS version');
  await session.screenshot({ path: '.verify/about.png' });
} finally {
  await session.close();
}
```

On Android, save it as `verify/check-android.mts`, open `{ platform: 'android', app: { bundleId: 'com.android.settings' } }`, and use `instruction('Open About phone, then scroll or navigate until the Android version is visible')` and `validation('The screen shows the Android version')`.

## 2. Put the changed build on Revyl

Revyl installs a build it holds. It doesn't build your source, and it can't reach files on your machine.

- iOS needs a simulator build: a `.app` or a zipped `.app`, not an `.ipa`. Android needs an APK; if it has native libraries, include `x86_64`.
- With the Revyl CLI, create the app once with `revyl app create --name "My App" --platform ios --json` (its `id` is the app id), then upload each build with `revyl build upload --file ./MyApp.app.zip --app <app-id> --platform ios --json`. The upload's `build.build_id` is the build id. For Android, upload the `.apk` with `--platform android`.
- If the project's `verify.config.ts` has an `ios` or `android` target, `open('ios')` opens it; check which app it names.

## 3. Open the build, reach the change, validate it

`app` takes exactly one of these:

| `app` | Opens |
| --- | --- |
| `{ buildId: '<build id>' }` | That build. Use it for a change you just uploaded, so the session runs your binary and not a newer one someone else uploaded. |
| `{ appId: '<app id>' }` | The app's newest build. |
| `{ artifactUrl: 'https://…/app.apk' }` | A build at a public HTTPS URL. |
| `{ bundleId: 'com.apple.Preferences' }` | An app already on the device. |

```ts
import { open } from '@revyl/verify';

const session = await open({ platform: 'ios', app: { buildId: '<build id>' } });
try {
  await session.instruction('Wait until the home screen has loaded, then open the cart');
  await session.validation('The cart shows an empty-state message with a Start shopping button');
  await session.screenshot({ path: '.verify/cart.png' });
} finally {
  await session.close();
}
```

- Write one instruction per goal to reach the changed screen, then one validation per thing the change should make true. Name what is visible, not code or selectors.
- When the change depends on the screen, add `device: { model: 'iPhone 16', osVersion: 'iOS 18.5' }` or `device: { model: 'Pixel 7', osVersion: 'Android 14' }`. Write values as Revyl names them; a value Revyl doesn't offer throws `INVALID_ARGUMENT` listing the ones it does.
- To check iOS and Android in one run, open both targets in parallel; see the guide below.

## Report one verdict

Every script prints the session link on its first `[verify]` line and `✓` or `✗` for each step. A failure exits non-zero and prints the error's code and message: after `close()` in `finally`, Node prints it as `VerifyError: …` with `code: 'VALIDATION_FAILED'` (or another code) below; while a session is still open, as a line `CODE: message` followed by `[verify] Closing …`. Checks after the first failed one don't run.

Only a check decides the verdict, never a step that merely ran. Report exactly one, with the session link from the first `[verify]` line:

- **Pass:** the script exited 0 and every `validation()` printed `✓`.
- **Fail:** a validation about the change printed `✗` and threw `VALIDATION_FAILED`. Quote Revyl's reason.
- **Inconclusive:** anything else ended the script before its validations answered, such as `INSTRUCTION_FAILED`, `STEP_FAILED`, `TIMEOUT` or a sign-in, config or plan error. Say what stopped it and what would unblock it.

When an instruction fails because something it needs isn't on screen, that may be the bug: check for it with a validation, such as `validation('A Save button is shown')`, so the run ends in a verdict.

## When it goes wrong

| What you see | Do this |
| --- | --- |
| `CONFIG_INVALID` naming `app` | Pass exactly one of `buildId`, `appId`, `artifactUrl` or `bundleId`. |
| The first validation judges a loading screen | Start with an instruction that waits for the screen you need. |
| `INSTRUCTION_FAILED` | Make the step more specific or split it, and run the script once more. |
| `STEP_FAILED` | Revyl couldn't finish the step; that says nothing about the app. Watch the link, then run the script once more. |

Don't rerun a whole script again and again to probe one step: every step runs Revyl's agent again. To read a run after the script exited, see the `revyl-verify-report` skill.

## Python and Go

The steps are the same. Python: `open(Target(platform="ios", build_id="<build id>"))`. Go: `verify.Open(ctx, verify.Target{Platform: verify.IOS, BuildID: "<build id>"})`.

## Guides

- [Check an iOS change from your coding agent](https://docs.revyl.com/verify/guides/check-an-ios-change)
- [One script, every platform](https://docs.revyl.com/verify/guides/every-platform)
