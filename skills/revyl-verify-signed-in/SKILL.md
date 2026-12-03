---
name: revyl-verify-signed-in
description: Use when the change you need to verify sits behind a sign-in, on the web, iOS, Android or a cloud Mac, and you want every Revyl session to start signed in instead of typing a password in steps. For example, "check the dashboard as a signed-in user", "verify the settings page after login" or "test my change to the account screen". You add a session profile to .revyl/config.yaml, open with @revyl/verify's open(target, { profile }), and report pass, fail or inconclusive.
---

# Verify a signed-in flow

A session profile is a script in the project that Revyl runs while a session starts, before your first step. It signs a test user in and hands the session its cookies and first page, so your steps test the change, not the login form. The `revyl-verify-web` and `revyl-verify-ios-android` skills cover the steps after sign-in.

**Before you start:** Node.js 22.18 or later runs a `.mts` script directly; install Verify with `npm install -D @revyl/verify`. It signs in with `REVYL_API_KEY`, or with the login `npx @revyl/verify login` saves; `npx @revyl/verify whoami` checks that and starts nothing. Never print or commit the key.

Never put a password, key or customer data in step text, `type()` calls or a committed script: step text is sent to Revyl and printed.

## 1. Check the project is in Revyl

Profiles live in the project's `.revyl/config.yaml`, and its `project.id` must name a project that already exists in Revyl, in the API key's organization.

- If the project has no `.revyl/config.yaml`, run `revyl init` in the app's checkout, then publish it: connect the repository with `revyl github connect` and run `revyl config push` from the checkout. Until then, Revyl doesn't know the new id.
- Or put an existing Revyl project's id in `project.id`; ask the user for it.

## 2. Name the profile and write its script

```yaml
project:
  id: <your Revyl project id>
session:
  profiles:
    signed-in:
      script: demo-sign-in
```

A `script` without a `/` runs `.revyl/scripts/demo-sign-in.sh` with bash on Revyl's hosted runner, not on your machine, in an empty folder with `bash`, `curl`, `jq`, Python and Node.js. For the web it writes two files Revyl gives it:

- `$REVYL_BROWSER_STORAGE_STATE_FILE`: the cookies, in Playwright's storage-state format. A cookie the page's own JavaScript reads needs `httpOnly: false`, or the app acts signed out.
- `$REVYL_DEEP_LINK_FILE`: the first page, as a path that must answer 200. A single-page app on a static host answers 404 on its routes, so write `/` and navigate from there.

This script signs in to a public demo site with its published test account; use a test account of your app the same way, with the password kept in Revyl, not in the script:

```bash
#!/usr/bin/env bash
set -euo pipefail

curl -fsS -c jar.txt -o /dev/null \
  -d 'username=tomsmith&password=SuperSecretPassword!' \
  https://the-internet.herokuapp.com/authenticate

cookie=$(awk -F'\t' '$6 == "rack.session" { print $7 }' jar.txt)
test -n "$cookie"

jq -n --arg value "$cookie" '{
  cookies: [{ name: "rack.session", value: $value, domain: "the-internet.herokuapp.com", path: "/", httpOnly: true, secure: true }],
  origins: []
}' > "$REVYL_BROWSER_STORAGE_STATE_FILE"

printf '/secure' > "$REVYL_DEEP_LINK_FILE"
```

Try it on your machine before you open a session: `REVYL_BROWSER_STORAGE_STATE_FILE=state.json REVYL_DEEP_LINK_FILE=link bash .revyl/scripts/demo-sign-in.sh`. For iOS, Android and Mac profiles, see the Revyl docs linked below.

## 3. Open with the profile and check the change

Save this as `verify/signed-in.mts` in the same project and run `node verify/signed-in.mts`:

```ts
import { open } from '@revyl/verify';

const session = await open({ platform: 'web', app: { url: 'https://the-internet.herokuapp.com' } }, { profile: 'signed-in' });
try {
  await session.validation('The Secure Area page is shown with a Logout button');
  await session.screenshot({ path: '.verify/secure-area.png' });
} finally {
  await session.close();
}
```

`open()` returns only after Revyl reports the profile succeeded, so the first step already sees the signed-in page. Start with a validation that the user is signed in, then the steps and validations for your change.

- `default_profile: signed-in` under `session` runs the profile on every `open()` that doesn't pick another, including ones that pass no options.
- `{ profile: 'none' }` runs no profile, for example to test the sign-in form itself, or to open a session in a project whose `.revyl/config.yaml` isn't ready.
- Profiles run on web, iOS, Android and cloud Mac sessions. A session opened inside a Mac with `mac.open()` takes no profile.

## Report one verdict

Every script prints the session link on its first `[verify]` line and `✓` or `✗` for each step. A failure exits non-zero and prints the error's code and message: after `close()` in `finally`, Node prints it as `VerifyError: …` with `code: 'VALIDATION_FAILED'` (or another code) below; while a session is still open, as a line `CODE: message` followed by `[verify] Closing …`. Checks after the first failed one don't run.

Only a check decides the verdict, never a step that merely ran. Report exactly one, with the session link from the first `[verify]` line:

- **Pass:** the script exited 0 and every `validation()` printed `✓`.
- **Fail:** a validation about the change printed `✗` and threw `VALIDATION_FAILED`. Quote Revyl's reason.
- **Inconclusive:** anything else ended the script before its validations answered, including every profile error below. Say what stopped it and what would unblock it.

A failed sign-in is not a verdict on the change: fix the profile, then run again.

## Profile errors

| Error | Cause | Do this |
| --- | --- | --- |
| `CONFIG_NOT_FOUND` | No `.revyl/config.yaml` in this folder or above | Run from the app's checkout, or pass `profile: 'none'` |
| `CONFIG_INVALID` | No `project.id`, or an unknown profile name | Fix what the message names |
| `CONFIG_INVALID`, reason `project_not_found` | `project.id` isn't a project in Revyl in this key's organization | Publish the project (step 1), use an existing project's id, or pass `profile: 'none'` |
| `SESSION_PROFILE_FAILED` | The script failed, ran past 300 seconds or wrote a bad file; `error.outcome` and `failureReason` say which | Run the script on your machine as above and fix it |
| `SESSION_START_FAILED` | The first page didn't load | Write a path that answers 200 to `$REVYL_DEEP_LINK_FILE` |

## Python and Go

Both read the same `.revyl/config.yaml`. Python: `open(Target(platform="web", url="https://the-internet.herokuapp.com"), profile="signed-in")`. Go: `verify.Open(ctx, target, verify.OpenOptions{Profile: "signed-in"})`.

## Guides

- [Signed in from the first step](https://docs.revyl.com/verify/guides/session-profiles)
- [Session profiles](https://docs.revyl.com/devices/session-profiles) in the Revyl docs: every output file, and iOS, Android and Mac profiles
