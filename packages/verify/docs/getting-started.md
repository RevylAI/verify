# Getting started

Verify needs Node.js 22.18 or later, which runs TypeScript files directly, and a Revyl account.

## Install and run

```bash
npm install @revyl/verify
```

Save this as `verify/check.mts` and use an inline target when you do not need a named config:

```ts
import { open } from '@revyl/verify';

const session = await open({ platform: 'ios', app: { bundleId: 'com.apple.Preferences' } });
try {
    await session.instruction('Open General, then About');
    await session.validation('The screen shows the operating system version');
} finally {
    await session.close();
}
```

Use `appId` when you want to target your own uploaded app.

Run it with `node verify/check.mts`. For a Web target, use `open({ platform: 'web', app: { url: 'https://example.com' } })`: Verify finds or creates one Revyl web app for the URL's origin and prints its id, which `appId` pins (see [web.md](web.md)). For a computer, use `open({ platform: 'mac' })`.

On the first interactive run, Verify opens the Revyl browser approval flow once and saves the login in `~/.revyl/credentials.json` for the CLI and SDK to share. It prints a live session link, then ordered step results:

```text
[verify] ios: starting ios session https://app.revyl.ai/sessions/…
[verify] ios: ready
[verify] ios: ✓ instruction "Open General, then About" (12.0s)
[verify] ios: ✓ validation "The screen shows the operating system version" (9.8s)
[verify] ios: closed
```

![Recording of the quickstart run at 4× speed: the terminal prints each step while the simulator opens General, then About](https://raw.githubusercontent.com/RevylAI/verify/9fd547fcef928cca990c1009f9e4284d6675437b/docs/images/verify-run.gif)

The URL is live during the run and keeps the report and available recording after it closes. A failed instruction or validation throws a typed error and includes the same URL.

![The Revyl session report for the run, showing the device recording, the Launch, Instruction, and Validation steps, and the validation's reasoning](https://raw.githubusercontent.com/RevylAI/verify/9fd547fcef928cca990c1009f9e4284d6675437b/docs/images/verify-session-report.webp)

In CI, Verify never prompts or opens a browser; set `REVYL_API_KEY` as a secret. The Python SDK signs in the same way: its first interactive `open()`, `attach()` or `current_computer()` call without credentials opens the browser approval flow, unless stdin or stderr is not a terminal or `CI` is set. The Go SDK never opens a browser; it uses `REVYL_API_KEY` or a login saved by TypeScript, Python, `npx @revyl/verify login` or the Revyl CLI.

## Scaffold a config (optional)

Use `init` when you want named targets in `verify.config.ts` and a generated example script. It is optional; installing the package is enough to use inline targets. It detects your package manager from the lockfile, asks before adding `@revyl/verify` as a dev dependency, asks what you want to open (iOS by default), adds `.verify/` and `node_modules/` to `.gitignore` when they're missing, signs you in through the browser when no credentials are saved, and prints the command that runs the example:

- `verify.config.ts`: the targets `open()` can start, by name
- `verify/example.mts`: a script that opens the target, runs steps and takes a screenshot (web/mobile) or checks commands and files (Mac) inside `try`, and closes the session in `finally`, so it closes even when a step fails
- `AGENTS.md` and the `revyl-verify` skill in `.agents/skills/` and `.claude/skills/`, so your coding agent uses Verify when you ask it to check something. See [configuration.md](configuration.md#command-line) for where they go and the flags that skip them.

In scripts and CI, pass the answers as flags. Non-interactive runs never prompt or open a browser; provide `REVYL_API_KEY` as a secret. If `init` can't confirm a sign-in after writing the files, it says why, lists signing in as the first next step and exits 0, because the files are written and need no change:

```bash
npx @revyl/verify init --platform ios
npx @revyl/verify init --platform android --app-id <revyl-app-id>
npx @revyl/verify init --platform web --url https://example.com
npx @revyl/verify init --platform mac
```

Use `--yes` to accept installation without a prompt, or `--no-install` when Verify is already installed. Without an app id, an iOS or Android target opens the device's built-in Settings app (`com.apple.Preferences` or `com.android.settings`) by bundle id, so the generated example runs on a brand-new account before you upload anything. A Web target needs only `--url` (default `https://example.com`): its first run finds or creates one Revyl web app for the URL's origin and prints the id, and `--app-id` pins one instead. A Mac target needs no app id. The generated config is ordinary TypeScript, so edit it when the example needs your own app, a pinned build, a public Web URL, or a different target.

## Manual setup

Use manual setup when you need to control the package manager or keep the generated files out of the project. Verify uses the same credential precedence as the Revyl CLI:

1. A usable login in `~/.revyl/credentials.json` marked `local_auth_override` takes precedence, even when `REVYL_API_KEY` is set.
2. Otherwise, `REVYL_API_KEY`, an API key you create in Revyl's settings.
3. Otherwise, a usable login in `~/.revyl/credentials.json`, saved by Verify's browser sign-in or the Revyl CLI. Expired access tokens fall back to a stored API key when present.

If you belong to several Revyl organizations, also [choose the one to work in](configuration.md#choose-an-organization).

```bash
npx @revyl/verify login          # signs in through your browser; or: export REVYL_API_KEY=...
npx @revyl/verify whoami         # checks the credentials without starting a session
npx @revyl/verify logout         # revokes the login's API key and removes the saved login
```

The browser sign-in creates an API key named after Verify, the project directory and the day, such as `Verify (shop-app, 2026-11-30)`. `logout` revokes that key in Revyl, so it stops working, and deletes `~/.revyl/credentials.json`, which the Revyl CLI shares.

In CI, keep the key in a secret manager rather than in source, command arguments, or logs.

## Point the config at your app

The generated iOS and Android targets open Settings. To test your own app, replace `bundleId` in `verify.config.ts` with `appId: '<your Revyl app id>'`, copied from the app's page in Revyl, or with the `bundleId` of an app already on the device. Mac targets need no app id.

- **Web:** set `app.url` to a public HTTPS URL; Revyl's cloud browser cannot reach `localhost`. Add `appId` only to pin a Revyl web app (see [web.md](web.md#pin-a-web-app-optional)).
- **iOS and Android:** upload a build to the app in Revyl, for example with `revyl build upload`; each session installs the newest one. See [mobile.md](mobile.md).
- **Mac:** computers are available to organizations on a current paid Revyl plan. `instruction()` is unavailable there; `validation()` and `extract()` work on a Mac opened with `inference: true`. See [computers.md](computers.md#availability-and-errors).

## Run the script

```bash
node verify/example.mts
```

The `.mts` extension makes Node run the script as an ES module whatever your `package.json` says about `"type"`. In a Yarn Plug'n'Play project, the default since Yarn 2, run it with `yarn node verify/example.mts`.

Illustrative output (durations vary):

```text
[verify] ios: starting ios session https://app.revyl.ai/sessions/…
[verify] ios: ready
[verify] ios: ✓ instruction "Open General, then About" (12.0s)
[verify] ios: ✓ validation "The screen shows the operating system version" (9.8s)
[verify] ios: closed
```

Open the link to watch the session live. After the session ends, the link keeps its report and any available recording. To read the result later from a terminal, after the script exited, run `npx @revyl/verify report <session-id>` (the id is the end of the link), or `--json` for JSON; a script can call [`report(sessionId)`](api.md#reportsessionid-options). The Revyl CLI also prints the stored report with `revyl device report --session-id <id>` for web/mobile, or `revyl computer report <id>` for computers. For a computer, call `recording()` after `close()` on the same object: it waits until Revyl has saved the video and returns its private link, without downloading it.

For validation verdicts in device reports, inspect each step's `effective_status` and `validation_result`, and compare `validations_passed` with `total_validations`. `passed_steps`, `failed_steps`, and transport `status: success` can describe successful execution of a validation whose verdict is false. See the [live example](end-to-end.md#reading-the-verdict).

## The whole API

```ts
import { open } from '@revyl/verify';

const session = await open('ios');                                   // a target from verify.config.ts
try {
  await session.instruction('Add the first product to the cart');    // Revyl's agent does it
  await session.validation('The cart badge shows 1');                // throws if it does not hold
  await session.tap({ target: 'Cart icon' });                         // or act yourself, no agent
  await session.screenshot({ path: '.verify/cart.png' });
} finally {
  await session.close();
}
```

Exact actions such as `tap`, `type`, `swipe` and `pressKey` (TypeScript 0.4.0, Python 0.2.0 and Go v0.3.0) act on the screen directly, by a description Revyl locates or by coordinates; see the [web](web.md#exact-actions) and [mobile](mobile.md#exact-actions) guides. A failed instruction or validation throws a `VerifyError`. An uncaught error in a plain script exits non-zero. Automatic cleanup is best effort, bounded to 15 seconds, and skips signal/error handlers that already have listeners. Always close in `try/finally`; a successful web/mobile close acknowledges the stop request, not confirmed physical release. Computer close requires confirmed terminal release. See [api.md](api.md) for cleanup details and every option, and [ci.md](ci.md) for calling Verify from a test runner.
