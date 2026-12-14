# Signed in from the first step: session profiles

A session profile is a script in your project that Revyl runs as a session starts, before your first step. It can sign a test user in and hand the browser its cookies and a first page, so every session starts signed in and your steps test the app instead of the login form. This guide adds a profile to a project and opens a web session with it.

Profiles work on web, iOS, Android and Mac computers; this guide uses the web.

## What you'll build

1. A profile named `signed-in` in `.revyl/config.yaml`.
2. Its script, which signs in to a demo site over HTTP and writes the session cookie and a first page for the browser.
3. A Verify script that opens a cloud browser with `profile: 'signed-in'` and checks that the first screen is the signed-in page.

The demo site is [the-internet.herokuapp.com](https://the-internet.herokuapp.com/login), whose login page publishes its test account (`tomsmith` / `SuperSecretPassword!`). Use a test account of your own app the same way.

## Before you start

- A Revyl account and a project that already exists in Revyl, in your API key's organization. Verify reads `.revyl/config.yaml` from the current folder or the nearest one above it, and its `project.id` must name that project. `revyl init` in your app's checkout writes the file with a new id, which Revyl doesn't know until the project is published: connect the repository to Revyl (`revyl github connect`), then run `revyl config push` from the checkout. Or put an existing project's id in `project.id`. With an id Revyl doesn't have, `open()` throws `CONFIG_INVALID` with reason `project_not_found`.
- Node.js 22.18 or later and `npm install @revyl/verify` in an ESM project.

## 1. Name the profile

Add the profile to `.revyl/config.yaml`:

```yaml
project:
  id: <your Revyl project id>
session:
  profiles:
    signed-in:
      script: demo-sign-in
```

A `script` without a `/` is a script name: Revyl runs `.revyl/scripts/demo-sign-in.sh` with bash. Add `default_profile: signed-in` under `session` to run it on every start that doesn't pick another.

## 2. Write the script

Save this as `.revyl/scripts/demo-sign-in.sh`:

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

The script runs on Revyl's hosted runner, not on your machine, in an empty folder with `bash`, `curl`, `jq`, Python and Node.js. It writes two of the files Revyl gives it:

- `$REVYL_BROWSER_STORAGE_STATE_FILE`: the browser's cookies, in Playwright's storage-state format. The browser holds them before its first page.
- `$REVYL_DEEP_LINK_FILE`: the first page to open, as a path on the app's site. It must answer 200; a page that answers 404 fails the start. A single-page app on a static host, such as GitHub Pages, answers 404 on its client-side routes (`/inventory.html` on a Pages-hosted store, say), so write a path the host serves, such as `/`, or `/?/inventory.html` when the site uses the GitHub Pages SPA redirect shim, and navigate to the route in your first step.

`httpOnly: true` in the cookie above suits a session cookie only the server reads, as this one is. A cookie the page's own JavaScript reads, such as a token a single-page app takes from `document.cookie`, needs `httpOnly: false`: the browser hides an `httpOnly` cookie from the page's scripts, and the app then acts signed out.

Test it on your machine first: `REVYL_BROWSER_STORAGE_STATE_FILE=state.json REVYL_DEEP_LINK_FILE=link bash .revyl/scripts/demo-sign-in.sh`.

## 3. Open a session with it

Save this as `signed-in.mts` in the same project:

```ts
import { open } from '@revyl/verify';

const target = { platform: 'web', app: { url: 'https://the-internet.herokuapp.com' } } as const;

const session = await open(target, { profile: 'signed-in' });
console.log(`Live view: ${session.viewerUrl}`);
try {
  const check = await session.validation('The Secure Area page is shown with a Logout button.');
  console.log(`Validation passed: ${check.passed}. ${check.reason ?? ''}`);
  await session.screenshot({ path: 'secure-area.png' });
} finally {
  await session.close();
}
```

Run it with `node signed-in.mts`. The `.mts` extension makes Node run it as an ES module in any project:

```text
[verify] web: Revyl web app <app-id> for https://the-internet.herokuapp.com (pin it with app: { appId: '<app-id>' })
[verify] web: starting web session https://app.revyl.ai/sessions/<id>
[verify] web: waiting for session profile signed-in
[verify] web: ready
Live view: https://app.revyl.ai/sessions/<id>
[verify] web: ✓ validation "The Secure Area page is shown with a Logout button." (15.0s)
Validation passed: true. The screenshot shows the 'Secure Area' page …
[verify] web: closed
```

`open()` returns only after Revyl reports that the profile succeeded, so the first step already sees the signed-in page. Pass `profile: 'none'` to start without any profile, for example to test the login form itself.

## Python and Go

```python
from revyl_verify import Target, open

web = Target(platform="web", url="https://the-internet.herokuapp.com")
with open(web, profile="signed-in") as session:
    session.validation("The Secure Area page is shown with a Logout button.")
```

```go
s, err := verify.Open(ctx, verify.Target{Platform: verify.Web, URL: "https://the-internet.herokuapp.com"}, verify.OpenOptions{Profile: "signed-in"})
if err != nil {
	return err
}
defer s.Close(context.Background())
if _, err := s.Validation(ctx, "The Secure Area page is shown with a Logout button."); err != nil {
	return err
}
```

Both read the same `.revyl/config.yaml` and send the same script.

## What Verify sends, and what stays private

Verify sends the profile's definition, its script as it is on disk (uncommitted changes included, up to 64 KiB) and your project id, plus your Git branch when it finds one. The script's output never comes back to Verify, because setup scripts often handle secrets. Don't commit real passwords in a script: keep them in Revyl and read them from the script, as [Session profiles](https://docs.revyl.com/devices/session-profiles) in the Revyl docs describes.

Before adding this setting, ensure every Revyl CLI that reads your config supports `revyl session-profile script-log show`. Older CLI releases reject the new key. Once those clients are upgraded, add the boolean `keeps_script_log: true` to keep what the script prints for a deliberate read later:

```yaml
session:
  profiles:
    signed-in:
      script: scripts/revyl/signed-in.sh
      keeps_script_log: true
```

On a backend that supports script logs, Revyl keeps the last 1 MiB for 30 days. Owner, Admin, Member and Internal people of the organization can read it with their own login or personal API key. Verify checks support once per `open()` and omits the setting if the backend lacks it or the check fails. False or absent keeps today's discard behavior.

A failed profile with a kept log adds `error.scriptLogId` and the read command to the error, never the log text:

```bash
# Read a kept script log using the id from the error.
revyl session-profile script-log show <script-log-id>
```

If Revyl reports that it kept no log, the error says so; an unavailable log gets a short reason. Backends that report no script-log status keep the previous error text.

## Limits and errors

| What happened | Error | What to do |
| --- | --- | --- |
| No `.revyl/config.yaml` here or above | `CONFIG_NOT_FOUND` | Run from your app's checkout, or pass `profile: 'none'` |
| No `project.id`, or an unknown profile name | `CONFIG_INVALID` | The message names the file and the fix |
| `project.id` isn't a project in Revyl in this API key's organization, for example a new id from `revyl init` that was never published | `CONFIG_INVALID`, reason `project_not_found` | Connect the repository (`revyl github connect`) and run `revyl config push`, put an existing project's id in `project.id`, or pass `profile: 'none'` |
| The script exited with an error, ran past 300 seconds, or wrote a bad file | `SESSION_PROFILE_FAILED`, with `error.outcome` | Read a kept script log with the command in the error, or run the script yourself; `outcome` and `failureReason` say what broke. Revyl stops the session |
| The first page didn't load | `SESSION_START_FAILED` | Write a path that answers 200 to `$REVYL_DEEP_LINK_FILE`; on a static host, `/` rather than a single-page app's route |
| A Linux computer | `NOT_AVAILABLE_ON_PLATFORM` | Profiles run on web, iOS, Android and Mac computers |

[api.md](../api.md#session-profile-errors) has the full tables. Sites end sign-ins on their own schedule; a profile signs in fresh on every start.

## Clean up

Nothing to remove: the profile's session closes with `close()` like any other, and the hosted runner's folder is discarded after the run.

## Next

- [Playwright for the clicks, Revyl for the judgment](playwright-cdp.md).
- [Session profiles](https://docs.revyl.com/devices/session-profiles) in the Revyl docs: every output file, iOS and Android launch values, and Mac computers.
