---
name: revyl-verify-ci
description: Use when the user wants a Verify check to run in CI on every pull request or push, such as a GitHub Actions job that opens the preview deployment or a new mobile build on Revyl and fails the job when the change doesn't work. For example, "run this check in CI", "add a Verify job to our workflow" or "fail the PR if checkout breaks". You add a script that exits non-zero on a failed check, a workflow that runs it with a REVYL_API_KEY secret, and read failed jobs as fail or inconclusive.
---

# Verify in CI

Verify is a library, so CI runs a Verify script like any other: the runner needs Node.js 22.18 or later and a `REVYL_API_KEY` secret, and the browsers, devices and Macs run in Revyl's cloud. A failed validation throws, so the script exits non-zero and the job fails. The `revyl-verify` skill covers writing the script; the `revyl-verify-web`, `revyl-verify-ios-android` and `revyl-verify-mac` skills cover each platform.

## 1. Write a script that takes its target from the environment

Save it as `verify/checkout.mts`, with steps for your change. Pin the Revyl web app with `appId` in CI: each preview host would otherwise get a new Revyl web app.

```ts
import { open } from '@revyl/verify';

const { PREVIEW_URL, REVYL_WEB_APP_ID } = process.env;
if (!PREVIEW_URL || !REVYL_WEB_APP_ID) throw new Error('Set PREVIEW_URL and REVYL_WEB_APP_ID.');

const session = await open({ platform: 'web', app: { appId: REVYL_WEB_APP_ID, url: PREVIEW_URL } });
try {
  await session.instruction('Add the first product to the cart and open the cart');
  await session.validation('The cart lists one product and a Checkout button');
  await session.screenshot({ path: '.verify/cart.png' });
} finally {
  await session.close();
}
```

For iOS or Android, upload the build in an earlier step and pass its build id the same way, as `app: { buildId: process.env.REVYL_BUILD_ID }` after the same check that it is set.

## 2. Add the workflow

Ask the user to add `REVYL_API_KEY` as a repository or organization secret (a key from Revyl, Settings → API keys) and `REVYL_WEB_APP_ID` as a repository variable. You can't add them, and the key never goes in the workflow, the script, its arguments or the logs.

```yaml
name: Verify
on:
  pull_request:

jobs:
  verify:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@v5
      - uses: actions/setup-node@v5
        with:
          node-version: 24
          cache: npm
      - run: npm ci
      - run: node verify/checkout.mts
        env:
          REVYL_API_KEY: ${{ secrets.REVYL_API_KEY }}
          REVYL_WEB_APP_ID: ${{ vars.REVYL_WEB_APP_ID }}
          PREVIEW_URL: https://pr-${{ github.event.number }}.preview.example.com
      - if: ${{ !cancelled() }}
        uses: actions/upload-artifact@v4
        with:
          name: verify-screenshots
          path: .verify/
```

Set `PREVIEW_URL` the way the project's previews are named, or from the output of the step that deploys the preview. `@revyl/verify` must be in the project's `devDependencies` so `npm ci` installs it. Pull requests from forks get no repository secrets, so their runs end in `AUTH_MISSING`.

In a test runner instead of a script, open and close the session inside the test and give it a long timeout, such as `600_000` ms in Vitest or Jest, or `test.setTimeout(600_000)` in Playwright Test. A thrown error fails the test with its code and the session link.

## 3. Read a failed job

The job fails on any error, but only some are verdicts on the change. Read the step's log: each check prints `✓` or `✗`, the first `[verify]` line has the session link, and a failure prints its code, as `code: 'VALIDATION_FAILED'` under Node's `VerifyError: …` output, or as a line `CODE: message` followed by `[verify] Closing …`.

- **Pass:** the step exited 0 and every `validation()` printed `✓`.
- **Fail:** `VALIDATION_FAILED`: the change doesn't do what the check says. Quote Revyl's reason and give the link.
- **Inconclusive:** anything else, such as `AUTH_MISSING` (no secret in this run), `INSTRUCTION_FAILED`, `STEP_FAILED`, `TIMEOUT`, `SESSION_START_FAILED` (the preview wasn't up) or a config error. Fix the cause and re-run the job; don't call it a failure of the change.

With only a session link or id, `npx @revyl/verify report <session-id>` prints each step's verdict; see the `revyl-verify-report` skill.

## On a revyl-macos runner

A job with `runs-on: revyl-macos` runs on a Revyl cloud Mac. There, `currentComputer()` attaches to that Mac without starting another one, and `computer.open(target)` runs iOS or web checks inside it. Follow the cookbook below; it sets up Node and the steps.

## Python and Go

`pip install revyl-verify` and `python verify/checkout.py`, or `go run ./verify`, with the same secret and variables. A failed validation raises or returns an error, so exit non-zero on it.

## Guides

- [CI and test runners](https://github.com/RevylAI/verify/blob/v0.9.1/packages/verify/docs/ci.md)
- [Use the Verify SDK in a Mac CI job](https://docs.revyl.com/cookbooks/verify-in-macos-job)
- [One script, every platform](https://docs.revyl.com/verify/guides/every-platform)
