---
name: revyl-verify-web
description: Use after you change a website or web app, to prove the change works in a Revyl cloud browser and report pass, fail or inconclusive with a link to the session. For example, "check the new pricing page on the preview", "make sure checkout still works after my change" or "verify the mobile layout at 390 px". You open the page's public HTTPS URL with @revyl/verify, act with plain sentences or with Playwright over CDP, and validate what the page shows.
---

# Verify a web change

Open the changed page in a Revyl cloud browser, do what a user would do, and check what the page shows. Sessions are billed: the user asking you to check the change is the go-ahead for the sessions it needs.

**Before you start:** Node.js 22.18 or later runs a `.mts` script directly; install Verify with `npm install -D @revyl/verify`. It signs in with `REVYL_API_KEY`, or with the login `npx @revyl/verify login` saves; `npx @revyl/verify whoami` checks that and starts nothing. Never print or commit the key.

## 1. Get a URL Revyl can open

Revyl's browser runs in the cloud, so it opens only a public `https://` URL, such as a preview deployment. It can't reach `localhost` or a private network. If the change isn't deployed anywhere public, ask the user for a preview URL; don't report a verdict without one.

## 2. Check it in plain sentences

Save this as `verify/check-web.mts` and run `node verify/check-web.mts`. It runs as written; put your URL and steps in:

```ts
import { open } from '@revyl/verify';

const session = await open({ platform: 'web', app: { url: 'https://demo.playwright.dev/todomvc/' } });
try {
  await session.instruction('Add a todo named Buy milk');
  await session.validation('The list shows one todo, Buy milk, and the footer says 1 item left');
  await session.screenshot({ path: '.verify/web.png' });
} finally {
  await session.close();
}
```

- Write one instruction per goal and one validation per thing the change should make true. Name what is visible, not selectors.
- `session.navigate('<url>')` goes to another page in the same session.
- For a layout change, add `viewport: { width: 390, height: 844 }` to the target, next to `app`.
- The first open of a URL's origin finds or creates a Revyl web app for it and prints its id. If `open()` throws `AUTH_REJECTED` because the key can't create apps, ask the user for an existing Web app's id and pass `app: { appId: '<id>', url: '<url>' }`.

## 3. Or drive it with Playwright, judge it with Verify

When the project already has selectors you trust, or the steps need form fills or exact clicks, attach Playwright to the same browser and keep `validation()` for the verdict. Install `playwright-core` (no browser download; the browser is Revyl's):

```ts
import { open } from '@revyl/verify';
import { chromium } from 'playwright-core';

const session = await open({ platform: 'web', app: { url: 'https://www.saucedemo.com' } });
try {
  const browser = await chromium.connectOverCDP((await session.cdp()).url);
  try {
    const page = browser.contexts()[0]!.pages()[0]!;
    await page.locator('#user-name').fill('standard_user');
    await page.locator('#password').fill('secret_sauce');
    await page.locator('#login-button').click();
    await page.locator('#add-to-cart-sauce-labs-backpack').click();
    await session.validation('The cart icon shows 1 item and the backpack button now says Remove');
  } finally {
    await browser.close();
  }
} finally {
  await session.close();
}
```

- `cdp()` returns a single-use URL that expires 60 seconds after it returns: connect right away, call `cdp()` again for another connection, and never log the URL.
- Use the session's own page, `browser.contexts()[0].pages()[0]`; `browser.newContext()` is refused.
- `browser.close()` only disconnects; `session.close()` ends the session.
- A Playwright assertion that fails is a fail too, when it checks the change.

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
| `INVALID_ARGUMENT` about the URL | Pass a full `https://` URL; the message shows the corrected one. |
| `SESSION_START_FAILED` | The first page didn't load: check the URL answers 200 from the public internet. |
| `AUTH_REJECTED` on the first open | Pass the `appId` of an existing Web app, as above. |
| `INSTRUCTION_FAILED` | Make the step more specific or split it, and run the script once more. |
| `STEP_FAILED` | Revyl couldn't finish the step; that says nothing about the page. Watch the link, then run the script once more. |

A page that needs a signed-in user: see the `revyl-verify-signed-in` skill. To read a run after the script exited: see `revyl-verify-report`.

## Python and Go

The steps are the same. Python: `open(Target(platform="web", url="https://demo.playwright.dev/todomvc/"))`, and `session.cdp()` with Playwright's `connect_over_cdp`. Go: `verify.Open(ctx, verify.Target{Platform: verify.Web, URL: "https://demo.playwright.dev/todomvc/"})`, and `CDP` with chromedp.

## Guides

- [Playwright for the clicks, Revyl for the judgment](https://docs.revyl.com/verify/guides/playwright-cdp)
- [One script, every platform](https://docs.revyl.com/verify/guides/every-platform)
