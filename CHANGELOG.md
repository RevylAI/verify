# Changelog

## 0.10.0 (unreleased)

Released together with Python 0.8.0 and Go v0.9.0: the three are the same release, with the same features.

- **Breaking change:** On web, iOS and Android, `app: { appId }` now selects your checkout's Git branch instead of always using the app's default branch. It runs the selected branch's pinned build, or its latest if unpinned. If the detected branch has no build, Revyl uses the default branch's build and Verify logs the fallback. Apps with Git branch detection off still use their default branch. To keep targeting a particular branch, pass its name in `branch`.
- **Breaking change:** With a web `url` and no `branch`, Verify registers the build on the detected Git branch. If there's no detected branch, Revyl uses the head branch of the one open pull or merge request matching the checkout's commit and repository, then the app's default branch. With detection off, only a named branch overrides the default. Verify logs where the build landed and why, including the review number for a match, and opens that exact build.
- URL registration sends `repository_default_branch` so a Revyl app with no connected repository can adopt it while its default branch has no builds. Verify uses the matching GitHub Actions event, GitLab's `CI_DEFAULT_BRANCH` or Buildkite's `BUILDKITE_PIPELINE_DEFAULT_BRANCH`, then your checkout's `origin/HEAD`, and leaves it out when none names one.
- Revyl reuses a build for the same app, branch, URL and SHA-1 commit (when available). Another branch gets its own build. URL registration sends `branch` with `branch_source` (`explicit_branch` or `git_branch`) and the checkout's SHA-1 as `commit_sha` when available.
- `metadata.git` includes the full HEAD commit (including SHA-256) and the `origin` remote when available. Verify strips URL credentials, query strings and fragments, and sends no Git metadata outside a checkout or before its first commit.
- GitLab CI branch and merge-request pipelines detect their Git branch on detached checkouts when `CI_COMMIT_SHA` matches HEAD. Tags and SHA mismatches leave the branch unset; a named local branch or an explicit target branch still wins. Fork merge requests use `namespace:branch`, as GitHub fork pull requests do.
- iOS and Android targets take `app: { appId, branch }` to name a branch, as web does. A named branch with no build throws `NOT_FOUND`, says how to upload one, and starts no session; it never falls back to another branch.
- A web target takes `app: { url, branch }` without `appId`: the URL's build lands on that branch of the web app Verify finds or creates. `app: { appId, branch }` runs that branch's pinned build when it has one, instead of its latest.
- A Mac computer takes `branch`, such as `{ platform: 'mac', branch: 'release/4.3' }`: the branch its session profile's setup reads from Git. It needs a session profile, and Linux computers don't take it. When its profile sets `requires_repository_checkout` and Git doesn't have the branch, `open()` throws `CONFIG_INVALID` with reason `repository_branch_not_found`.
- A session profile's setup reads the target's `branch` when it names one, else your Git branch as before.
- Revyl picks the build when the session starts: a web start no longer reads the app and lists its builds first. A web app with no build there still throws `SESSION_START_FAILED`.
- Starts send `branch` and `branch_source` along with the older `branch_name` or `git_branch_name`.

## Go 0.9.0 (unreleased)

To be published as the `go/v0.9.0` tag. Same release as TypeScript 0.10.0.

- **Breaking change:** `AppID` alone and web `URL` builds now use the checkout's Git branch, as in TypeScript 0.10.0. Apps with detection off keep using their default branch. Set `Branch` to keep targeting a particular branch.
- iOS and Android take `Branch` with `AppID`. A named branch with no build returns `ErrNotFound` and starts no session.
- A web target takes `URL` and `Branch` without `AppID`. `AppID` with `Branch` runs that branch's pinned build when it has one.
- `Target{Platform: verify.Mac, Branch: "release/4.3"}` picks the branch the session profile's setup reads from Git; it needs a profile, and Linux doesn't take it. `ErrConfigInvalid` with reason `repository_branch_not_found` (`verify.ReasonRepositoryBranchNotFound`) means Git doesn't have the branch a profile with `requires_repository_checkout` reads.
- A web start no longer reads the app and lists its builds first: Revyl picks the build.
- `verify.Version` and the `User-Agent` report 0.9.0.

## Python 0.8.0 (unreleased)

Same release as TypeScript 0.10.0.

- **Breaking change:** `app_id` alone and web `url` builds now use the checkout's Git branch, as in TypeScript 0.10.0. Apps with detection off keep using their default branch. Set `branch` to keep targeting a particular branch.
- iOS and Android take `branch` with `app_id`. A named branch with no build raises `NOT_FOUND` and starts no session.
- A web target takes `url` and `branch` without `app_id`. `app_id` with `branch` runs that branch's pinned build when it has one.
- `Target(platform="mac", branch="release/4.3")` picks the branch the session profile's setup reads from Git; it needs a profile, and Linux doesn't take it. `CONFIG_INVALID` with reason `repository_branch_not_found` means Git doesn't have the branch a profile with `requires_repository_checkout` reads.
- A web start no longer reads the app and lists its builds first: Revyl picks the build.
- `revyl_verify.__version__` and the `User-Agent` report 0.8.0.

## Verify plugin 1.4.5

- The `revyl-verify` skill explains Git branch detection and open review matching for web URL builds.

## Verify plugin 1.4.4

- The `revyl-verify` skill distinguishes Git branch detection for `appId` from URL registration, and its version links name Verify 0.10.0, Python 0.8.0 and Go v0.9.0.

## 0.9.5 (unreleased)

Released together with Python 0.7.5 and Go v0.8.5: the three are the same release, with the same features.

- A persistent computer can be Linux: `openPersistent(name, { os: 'linux' })` creates a persistent Linux computer instead of a Mac. `os` is `'macos'` (the default, so existing calls are unchanged) or `'linux'`, and anything else throws `INVALID_ARGUMENT` before anything is sent. Like `fromSnapshot` and `inference`, it is used only when the call creates the computer, which keeps that OS for good; an existing computer, opened by name or ID, opens as the OS it was created with, and its session's `platform` follows that OS. Snapshots of a Linux computer work as on a Mac, and a copy made with `fromSnapshot` must pass the OS of the computer the snapshot saved, or Revyl refuses it with `INVALID_ARGUMENT`. Needs a Revyl backend that offers persistent Linux computers.
- `open()` returns sooner on iOS and Android, about 0.9 seconds in the middle case and up to 2. While a device starts, Verify now checks it every 100 ms for the first 5 seconds of each wait, every 250 ms until 30 seconds, every 500 ms until a minute, then every 2 seconds as before; it used to wait 2 seconds between every two checks. A check that can't reach the device is still followed by a 2-second pause. A start that waits for a session profile is checked the same way.

- Sign in with ChatGPT, TypeScript only: `npx @revyl/verify chatgpt login` signs in through your browser, and `model: 'chatgpt/<model>'` runs `instruction()` and `validation()` on a model from your ChatGPT plan through OpenAI's Responses API, with no API key. It shows what goes to OpenAI and to Revyl, and sends nothing until you agree. `chatgpt status` lists your models and `chatgpt logout` revokes the session at OpenAI. `chatgpt login --account <name>` saves more accounts, each with its own registration and tokens, and `chatgpt use <name>` switches between them; an open session keeps its account. Tokens stay in `~/.revyl` (owner-only) and go only to OpenAI. A plan usage limit throws the new `CHATGPT_USAGE_LIMIT` with the Manage usage link and never falls back to Revyl's agent. `chatgpt/` models are refused in CI, since a plan may serve only its owner's requests; `REVYL_CHATGPT_ALLOW_CI=1` authorizes them on a self-hosted machine only you control, and never on a GitHub-hosted runner. `chatgpt()` builds the adapter for `localAgent()`. See [Use your ChatGPT plan](packages/verify/docs/chatgpt.md).
- `open()` tells Revyl whose model runs a session's steps (Revyl's agent, your own key, or your ChatGPT plan) in an `X-Revyl-Agent-Model-Source` header, for usage analytics. Older Revyl backends ignore it.

## Go 0.8.5 (unreleased)

- `OpenPersistentOptions.OS` creates a persistent Linux computer with `"linux"`, as `os` does in TypeScript 0.9.5. Empty or `"macos"` creates a Mac, as before; any other value returns `ErrInvalidArgument`. An existing computer opens as the OS it was created with, and a copy from `FromSnapshot` must set its snapshot's computer's OS.
- `Open` returns sooner on iOS and Android, about 0.9 seconds in the middle case and up to 2, by checking a starting device more often at first, as in TypeScript 0.9.5.

## Python 0.7.5 (unreleased)

- `open_persistent(name, os="linux")` creates a persistent Linux computer, as `os` does in TypeScript 0.9.5. `"macos"`, the default, creates a Mac, as before; any other value raises `INVALID_ARGUMENT`. An existing computer opens as the OS it was created with, and a copy from `from_snapshot` must pass its snapshot's computer's OS.
- `open()` returns sooner on iOS and Android, about 0.9 seconds in the middle case and up to 2, by checking a starting device more often at first, as in TypeScript 0.9.5.

## Verify plugin 1.4.3

- The `revyl-verify` skill's version links name Verify 0.9.5, Python 0.7.5 and Go v0.8.5.

## 0.9.4 (2026-12-10)

Released together with Python 0.7.4 and Go v0.8.4: the three are the same release, with the same features.

- A Mac or Linux computer is ready sooner. While it starts, Verify waits on Revyl's waiting read of the computer, which answers as soon as it is active, instead of reading its report every 2 seconds, which added up to 2 seconds (about 1 on average) to every start. Against a Revyl backend without the waiting read, it still reads every 2 seconds.

## 0.9.3 (2026-12-05)

Released together with Python 0.7.3 and Go v0.8.3: the three are the same release, with the same features.

- `openPersistent()` no longer connects to a persistent computer that another run has starting or running. It throws `SESSION_BUSY` and leaves the computer alone, since either run's `close()` would stop it under the other; before, it connected, and the first run to close stopped the computer the other was using. The message says what to do: wait for that run to close it, use another name, or open a copy from a snapshot with `fromSnapshot`. To work next to that run without stopping it, `attach(id, { stopOnClose: false })` with the ID the message names, once the computer is running; for a computer a killed script left running, `attach(id)` and `close()` stop it and keep its disk. A computer whose last stop is still saving is waited for, as before. Two runs that start the same stopped computer within moments of each other can still both connect, because Revyl answers both starts the same way.
- The docs and the `revyl-verify` skill list a Mac's input limits: `pressKey()` takes `'meta'` for Command (`'cmd'` throws `INVALID_ARGUMENT`), no punctuation keys, and no hover, and `typeFocused()` needs `{ clear: false }`. They also say that a cloud browser's first page has 20 seconds to answer, or `open()` throws `SESSION_START_FAILED`, and to warm a development server first.
- A web target without `appId` finds or creates its Revyl web app under a name that doesn't show the URL's host: `Verify web <hash>`, where `<hash>` is the first 10 hex digits of the SHA-256 of the host (lowercase, an international name in its Unicode form, such as `bücher.de` whether you type it so or as `xn--bcher-kva.de`, with the port when it isn't 443), instead of `Verify: <host>`. Private preview hosts no longer appear in your organization's app list or the Sessions list through the app name. Each host still maps to one app, and TypeScript, Python and Go give the same host the same name. Apps named `Verify: <host>` aren't found under the new name, so the next `open()` for each host creates one new app and prints its id with `created;`; you can delete the old `Verify: <host>` apps in Revyl, or keep using one by passing its `appId`. The web app's build still records the URL it opens.
- A web target takes `app: { url, name }` to name the Revyl web app Verify finds or creates, such as `app: { url: 'https://pr-123.preview.example.com', name: 'Checkout previews' }`, in `open()` and in `verify.config.ts`. Without `name` it stays `Verify web <hash>`. Verify finds the app with exactly that name or creates it, the same way as the default name. `name` must be 1 to 100 characters after trimming, with no control characters, and can't be combined with `appId`, since an `appId` app already exists; iOS, Android and apps opened inside a computer reject it. When an app of that name exists but isn't a web app, `open()` throws `INVALID_ARGUMENT` saying to pass another `name` or an `appId`; that error, and the one for a URL Revyl registered without a build id, no longer show the URL.
- A device that fails to start says why. `SESSION_START_FAILED` used to read `The ios device did not start (failed): Session failed`; it now carries Revyl's reason for the session, without the app's host, and the session link, and keeps the old text when Revyl gives no reason.
- A computer that fails to start names Revyl's reason, as in `The mac computer ended before it was ready (failed: host_start_failed). It is safe to try again: open() starts a new computer.` Before, only `no_host` and `device_limit` were explained and every other reason was dropped. A persistent computer's error names and explains it the same way, and always says to call `openPersistent()` again.
- Links Verify prints, such as session links, `report()`'s `viewerUrl` and the API key hint when no credentials are found, point at the same Revyl as the API it talks to. Without `appUrl`, they follow `backendUrl`.
- Errors about the web app Verify keeps for a URL no longer repeat the URL or its host: they say `the app URL`.
- A web target with `timeoutMs` says a web session stops after `idleTimeoutSeconds` without a step or a CDP command. The `cdp()` docs say that each CDP command the script sends counts as activity, and that a script that goes quiet longer than `idleTimeoutSeconds` sends a cheap command such as `Browser.getVersion` or raises `idleTimeoutSeconds`.
- The CDP docs say the cloud browser accepts every JavaScript dialog itself, so `accept()` and `dismiss()` from a script fail with `No dialog is showing`, and how to stub `window.confirm`; and that a headless page may lack focus until the script turns on `Emulation.setFocusEmulationEnabled`.

## Go 0.8.4 (2026-12-10)

- A Mac or Linux computer is ready sooner, about 1 second on average: while it starts, `Open` and `OpenPersistent` ask Revyl to answer once it is active or has ended, up to 10 seconds, instead of reading its report every 2 seconds. An older Revyl backend that answers at once is still read at most once every 2 seconds.

## Go 0.8.3 (2026-12-05)

- `OpenPersistent` returns `ErrSessionBusy` for a persistent computer that another run has starting or running, and leaves it alone, instead of connecting to it, as in TypeScript 0.9.3. The message names `Attach` with `StopOnClose` false for working next to that run, and `Attach` then `Close` for a computer a killed program left running.
- Without `AppID`, a web target's Revyl web app is named `Verify web <hash>` from a SHA-256 of the URL's host instead of `Verify: <host>`, the same name TypeScript 0.9.3 and Python 0.7.3 give that host. The next `Open` for each host creates one new app; the old `Verify: <host>` apps can be deleted in Revyl.
- `Target.AppName` names the Revyl web app Verify finds or creates for `URL`, such as `AppName: "Checkout previews"`, as `app.name` does in TypeScript 0.9.3: 1 to 100 characters after trimming, no control characters, not with `AppID`, and web only. Empty keeps `Verify web <hash>`.
- A web session that ends before it is ready returns `ErrSessionStartFailed` with Revyl's reason, without the app's host, instead of `Web session ended before becoming ready`, as in TypeScript. A device that fails to start says Revyl's reason and the session link instead of `Device assignment failed.`, and a session that ends before its profile finishes leaves out the app's host.
- A computer that fails to start names Revyl's reason for every value, with what to do, as in TypeScript 0.9.3. `OpenPersistent` names and explains it the same way, then says to call it again.
- Session links point at the same Revyl as the API it talks to: without `AppURL`, they follow `BackendURL`.
- Errors about the web app Verify keeps for a URL no longer repeat the URL or its host.
- `Timeout` on a web or mobile target says when the session stops instead; the README says CDP commands count as activity for `IdleTimeoutSeconds`.

## Python 0.7.4 (2026-12-10)

- A Mac or Linux computer, including one `open_persistent()` starts, is ready sooner. While it starts, Verify waits on Revyl's waiting read of the computer (`GET /api/v1/computer-runs/{id}?wait_seconds=10`), which answers as soon as it is active, instead of reading its report every 2 seconds, which added up to 2 seconds (about 1 on average) to every start. Against a Revyl backend without the waiting read, it still reads every 2 seconds.

## Python 0.7.3 (2026-12-05)

- `open_persistent()` raises `SESSION_BUSY` for a persistent computer that another run has starting or running, and leaves it alone, instead of connecting to it, as in TypeScript 0.9.3. The message names `attach(id, stop_on_close=False)` for working next to that run, and `attach(id)` then `close()` for a computer a killed script left running.
- Without `app_id`, a web target's Revyl web app is named `Verify web <hash>` from a SHA-256 of the URL's host instead of `Verify: <host>`, the same name TypeScript 0.9.3 and Go 0.8.3 give that host. The next `open()` for each host creates one new app; the old `Verify: <host>` apps can be deleted in Revyl.
- `Target(app_name=...)` names the Revyl web app Verify finds or creates for `url`, such as `app_name="Checkout previews"`, as `app.name` does in TypeScript 0.9.3: 1 to 100 characters after trimming, no control characters, not with `app_id`, and web only. `None` keeps `Verify web <hash>`.
- A web session that ends before it is ready raises `SESSION_START_FAILED` with Revyl's reason, without the app's host, instead of `Web session ended before becoming ready`, as in TypeScript. A device that fails to start says Revyl's reason and the session link instead of `Device assignment failed.`, and a session that ends before its profile finishes leaves out the app's host.
- A computer that fails to start names Revyl's reason for every value, with what to do, as in TypeScript 0.9.3. `open_persistent()` names and explains it the same way, then says to call it again.
- Session links point at the same Revyl as the API it talks to: without `app_url`, they follow `backend_url`.
- Errors about the web app Verify keeps for a URL no longer repeat the URL or its host.
- `timeout` on a web or mobile target says when the session stops instead; the README says CDP commands count as activity for `idle_timeout_seconds`.

## Verify plugin 1.4.2

- The `revyl-verify` skill's version links name Verify 0.9.4, Python 0.7.4 and Go v0.8.4.

## Verify plugin 1.4.1

- The `revyl-verify` skill lists a Mac's input limits and the `SESSION_BUSY` rule for persistent computers, and its version links name Verify 0.9.3, Python 0.7.3 and Go v0.8.3.

## Verify plugin 1.4.0

- The `verify` skill is removed. The plugin now ships only `revyl-verify`, the SDK reference skill that `init` writes and the npm package bundles, and `npm run check:links` no longer reads `skills/verify/`.

## Verify plugin 1.3.2

- The `verify` skill says a failed script prints a `CODE: message` line, as Verify 0.9.2 does.

## 0.9.2 (unreleased)

Released together with Python 0.7.2 and Go v0.8.2: the three are the same release, with the same features.

- A script that closes its session in `finally`, as every example does, now prints a failure as the docs say: a `CODE: message` line, such as `VALIDATION_FAILED: Validation failed: "…". <Revyl's reason> See <session link>`, and exit code 1. Before, `close()` removed Verify's uncaught-error handler along with the last session, so Node printed its own dump of the `VerifyError` (the throwing line, a stack, the error's fields and the Node.js version) with the code buried in it. The `uncaughtException` handler now stays installed after the last session closes, as before only when nothing else listens for it, and steps aside for one the app adds later; an unhandled rejection after the last close reaches it through Node's own promotion, so an app's `uncaughtException` handler still sees it first; an error that isn't a `VerifyError` still prints with its stack. Python and Go already printed the code: an uncaught `VerifyError` ends a Python traceback with `VerifyError: CODE: message`, and a Go `*verify.Error` prints as `CODE: message`.
- `openPersistent()` needs a `timeoutMs` of at least 540000 (Python `open_persistent(timeout=)` at least 540, Go `OpenPersistentOptions.Timeout` at least 9 minutes) and throws `INVALID_ARGUMENT` below it, matching Revyl, which now refuses a shorter persistent lifetime with `invalid_request` and `min_timeout_seconds`; Verify names that minimum when Revyl sends it. A persistent computer starts saving its disk 3 minutes before its lifetime ends, after a start that can take 6 minutes, so a shorter run could end before it finished starting. Lifetimes on other computers, and `extend()`, still need at least 60000.
- `close()` on a computer whose Mac hasn't confirmed its release yet waits for it instead of throwing `ACTION_UNCERTAIN`. When the stop answers `stopped` with release `unknown` before the computer's lifetime ends, Revyl is still retrying the release, so `close()` re-reads the report every second for up to 60 seconds and resolves once it is confirmed. Still unconfirmed after that, it throws the new `RELEASE_PENDING`, and calling `close()` again sends the stop again and checks. After the lifetime ends, or on `owner_lost`, an unconfirmed release still throws `ACTION_UNCERTAIN`. This matches `revyl computer stop`, which exits 75 in the same case.
- A computer command or file call whose timeout ran out while it was still waiting for the computer's other operations throws the new `NOT_STARTED` instead of `TIMEOUT` "termination was confirmed": nothing ran, so it's safe to retry with a longer timeout or after the running command ends. This happens on a Mac that runs one command at a time, with more concurrent commands than the computer allows, or when `writeFile()` waits for running commands. Revyl marks such an operation `queued`; older backends don't, and those still give `TIMEOUT`.
- A computer command, file or process operation still running when you call `close()` on the same computer, or leave its `await using` block, throws `SESSION_ENDED` with `The computer was closed by close(), so the command was stopped` once `close()` has confirmed the computer's stop and release. It threw `ACTION_UNCERTAIN` before, though the computer was confirmed stopped. When `close()` can't confirm the stop and release, including `RELEASE_PENDING`, the operation still throws `ACTION_UNCERTAIN`.
- `exec()` says when Revyl cut a command's output: the result has `outputTruncated`, `true` when Revyl kept only the first 1 MiB of stdout and stderr combined, and `stdoutByteCount` and `stderrByteCount`, how many bytes the command wrote to each stream, when Revyl sends them. Older backends don't say, so there `outputTruncated` is `true` when exactly 1 MiB came back. Before, a cut output looked complete.
- `openPersistent()` keeps waiting when Revyl replaces a failed start. When the Mac starting a persistent computer fails or is still fetching its base, Revyl keeps the computer `starting` and moves it to a new run, by restoring the save on another Mac or by starting again on the same one. Verify threw `SESSION_START_FAILED` as soon as the first run ended; it now reads the computer when its run ends before it is ready and keeps waiting, within the same `startTimeout`, while the computer is still starting. It throws only once the computer itself has stopped. The session is addressed by the computer's ID, so `id`, `viewerUrl` and every later call reach the run that became active. A backend that doesn't replace starts stops the computer, and `openPersistent()` throws as before, about 5 seconds later: as `revyl computer start --wait` does, it reads a stopped computer once more after 5 seconds, since an older backend stops the computer for a moment while it replaces a start.
- `writeFile()` on a Mac or Linux computer takes up to 1 GiB instead of 64 KiB, and `readFile()` returns the whole file, up to 1 GiB, instead of its first 1 MiB. Data over 64 KiB, and files over 1 MiB, move the way `revyl computer upload` and `download` do: through Revyl's file transfer API (`/files/uploads` and `/files/downloads`), with the bytes going to or from a short-lived storage URL and the computer copying them with `curl` in an ordinary command, so a transfer runs beside other commands. Smaller data takes the same single operation as before. A read that returns exactly 1 MiB checks the file's size with `stat()` first. A large read checks the size it received and deletes Revyl's staged copy; storage requests carry no API key, and the storage URL never appears in a log or error. A transfer waits up to 10 minutes, or `timeout` when passed. Transfer failures map to `NOT_FOUND`, `ACCESS_DENIED`, `INVALID_ARGUMENT`, `API_ERROR`, `TIMEOUT` and, for a write that lost track of the copy after Revyl accepted it, `ACTION_UNCERTAIN`. On a Revyl backend without the transfer API, a large write or read throws `NOT_AVAILABLE_ON_PLATFORM` with the new reason `file_transfer_unsupported` and transfers nothing; writes over 64 KiB threw `INVALID_ARGUMENT` before.
- A web session that fails to start names itself once and leaves out the app's host. An inline target used to read `The web web session ended before it was ready (failed): … Couldn't open preview-123.example.com: the site returned 401.. See <link>`; it now reads `The web session ended before it was ready (failed): … Couldn't open the app URL: the site returned 401. See <link>`. A target from `verify.config.ts` keeps its name, as in `The staging web session …`. Revyl's reason in these errors and in a failed session profile no longer repeats `target.app.url`'s host.
- Every example pins `@revyl/verify` 0.9.2.
- The `revyl-verify` skill links this release's docs and says a failure prints a `CODE: message` line; the plugin version is 1.3.1.

## Go 0.8.2 (unreleased)

To be published as the `go/v0.8.2` tag. Same release as TypeScript 0.9.2.

- `Close` on a computer whose Mac hasn't confirmed its release yet waits up to a minute for it and returns the new `ErrReleasePending` if it is still unconfirmed; the next `Close` checks again, as in TypeScript 0.9.2.
- A computer operation whose timeout ran out while it was still waiting for the computer's other operations returns the new `ErrNotStarted` instead of `ErrTimeout`: nothing ran, so it's safe to retry, as in TypeScript 0.9.2.
- An `Exec`, file or process operation that `Close` interrupts returns `ErrSessionEnded`, saying `Close` stopped the command, once `Close` has confirmed the stop and release, as in TypeScript 0.9.2; otherwise it still returns `ErrActionUncertain`. An operation cut off by its own `ctx` still returns `ErrActionUncertain`, and the message now says the command may still be running in the computer and to call `Processes` and `Terminate`.
- `ExecResult` has `OutputTruncated` and `StdoutByteCount`/`StderrByteCount` (`*int64`, nil when Revyl doesn't say), as in TypeScript 0.9.2.
- `OpenPersistent` keeps waiting, within the same `StartTimeout`, while Revyl replaces a failed start with a new run and the computer stays starting, and returns `ErrSessionStartFailed` only once the computer has stopped, as in TypeScript 0.9.2.
- `WriteFile` takes up to 1 GiB and `ReadFile` returns the whole file, up to 1 GiB, through Revyl's file transfer API above 64 KiB written or 1 MiB read, as in TypeScript 0.9.2; `OperationOptions.Timeout`, when set, bounds a transfer, otherwise 10 minutes. A backend without the transfer API returns `ErrNotAvailableOnPlatform` with the new `ReasonFileTransferUnsupported`.
- `verify.Version` and the `User-Agent` report 0.8.2.

## Python 0.7.2 (unreleased)

Same release as TypeScript 0.9.2.

- `close()` on a computer whose Mac hasn't confirmed its release yet waits up to 60 seconds for it and raises the new `RELEASE_PENDING` if it is still unconfirmed; calling `close()` again checks again, as in TypeScript 0.9.2.
- A computer command, file or process operation that `close()` interrupts, for example from another thread, raises `SESSION_ENDED` once `close()` has confirmed the stop and release, as in TypeScript 0.9.2; otherwise it still raises `ACTION_UNCERTAIN`.
- A computer command or file call whose timeout ran out while it was still waiting for the computer's other operations raises the new `NOT_STARTED` instead of `TIMEOUT`: nothing ran, so it's safe to retry, as in TypeScript 0.9.2.
- `ExecResult` has `output_truncated` and `stdout_byte_count`/`stderr_byte_count` (`None` when Revyl doesn't say), as in TypeScript 0.9.2.
- `open_persistent()` keeps waiting, within the same `start_timeout`, while Revyl replaces a failed start with a new run and the computer stays starting, and raises `SESSION_START_FAILED` only once the computer has stopped, as in TypeScript 0.9.2.
- `write_file()` takes up to 1 GiB and `read_file()` returns the whole file, up to 1 GiB, through Revyl's file transfer API above 64 KiB written or 1 MiB read, as in TypeScript 0.9.2. Their `timeout` now defaults to `None`: 30 seconds for the single operation as before, and 600 seconds for a transfer. A backend without the transfer API raises `NOT_AVAILABLE_ON_PLATFORM` with the new reason `file_transfer_unsupported`.
- `revyl_verify.__version__` and the `User-Agent` report 0.7.2.

## 0.9.1 (unreleased)

Released together with Python 0.7.1 and Go v0.8.1: the three are the same release, with the same features. It fixes what a pass over every Verify user journey found.

- A web URL without its scheme says how to fix it. `open({ platform: 'web', app: { url: 'example.com' } })` throws `INVALID_ARGUMENT` with `target.app.url has no scheme; add https://, as in url: 'https://example.com'.` instead of saying Revyl can't reach localhost; Verify doesn't add the scheme itself, so the URL you pass is the URL Revyl opens. An `http://` URL says to use `https://`, with the corrected URL; a `localhost`, `.local` or private-network URL says Revyl can't reach it; anything else still names the rule. `init --url` gives the same messages.
- `report(sessionId)` and `npx @revyl/verify report <id>` list a Mac or Linux computer's steps, as its session page does, through the computer report the app reads (`GET /api/v1/computer-runs/{id}` and `/sessions`): each command (`type: 'exec'`, with its redacted command line), file and process operation, and each app session it hosted (`type: 'app_session'`, its id in the description), in the order they started. They printed "No steps in Revyl's report for this session" before. Revyl doesn't record screen actions or `validation()` and `extract()` on the computer itself, so those still aren't listed.
- iOS sessions opened inside a Mac with `computer.open()` return once the app's first screen has drawn, so the first step no longer judges a blank screen. On Mac hosts that report `app_ready` on the device's health, Verify waits for it to be true; on older hosts, it waits until a screenshot has content and the next one, half a second later, is the same. Both waits are bounded at 30 seconds, after which `open()` continues with a `debug:` log line, as before. Standalone sessions are unchanged.
- The API key that browser sign-in (`init`, `login` or a first `open()`) creates is named `Verify (<project directory>, <YYYY-MM-DD>)` instead of the computer's host name, and the sign-in request sends `X-Revyl-Client: verify`, so Revyl can show the approval page as Verify's.
- `npx @revyl/verify logout` revokes that API key in Revyl before it deletes `~/.revyl/credentials.json`, and says so; a key already revoked or deleted is fine. When Revyl can't revoke it, `logout` exits 1 and removes nothing, so running it again works. A key the file holds that no browser sign-in created is left alone, as before, and the message says it still works.
- Computer lifetimes have no client-side maximum: `timeoutMs` on a Mac or Linux target, `openPersistent()` and `extend()` still need whole seconds of at least 60000, and Revyl sets the maximum (24 hours today), so a raised server maximum works without an SDK upgrade. Above it, `open()`, `openPersistent()` and `extend()` throw `NOT_AVAILABLE_ON_PLATFORM` with reason `lifetime_unsupported` and the longest Revyl accepts; `openPersistent()` treats it as a refusal and doesn't stop the computer again. Verify used to refuse anything over 86400000 ms itself.
- The release link gate (`npm run check:links`) also reads every page in docs.revyl.com's `llms.txt` and checks its Verify pins: a page may pin this checkout's version or, before it is published, the release before it. With `--release`, as the release workflows run it, any other pin fails the gate; otherwise it's a warning. It missed the `verify-in-macos-job` cookbook's `@revyl/verify@0.7.0` because it only read this repository's files. The three guides docs.revyl.com now publishes are checked there instead of through their local copies.
- Every example pins `@revyl/verify` 0.9.1.

## Go 0.8.1 (unreleased)

To be published as the `go/v0.8.1` tag. Same release as TypeScript 0.9.1.

- A `URL` without its scheme returns `ErrInvalidArgument` with `URL has no scheme; add https://, as in URL: "https://example.com".`; `http://`, localhost and private-network URLs get the matching fix, as in TypeScript 0.9.1.
- `Report` lists a Mac or Linux computer's commands, file and process operations and hosted app sessions as its `Steps`, as in TypeScript 0.9.1.
- `computer.Open` returns an iOS session once its app's first screen has drawn: `app_ready` on hosts that report it, otherwise a non-blank screenshot that holds still across two reads, bounded at 30 seconds, as in TypeScript 0.9.1.
- `Target.Timeout`, `OpenPersistentOptions.Timeout` and `Extend` no longer refuse more than 24 hours; they still need whole seconds of at least 1 minute, and Revyl sets the maximum (24 hours today); above it `Open`, `OpenPersistent` and `Extend` return `ErrNotAvailableOnPlatform` with `lifetime_unsupported`, as in TypeScript 0.9.1.
- `verify.Version` and the `User-Agent` report 0.8.1.

## Python 0.7.1 (unreleased)

Same release as TypeScript 0.9.1.

- A `url` without its scheme raises `INVALID_ARGUMENT` with `url has no scheme; add https://, as in url="https://example.com".`; `http://`, localhost and private-network URLs get the matching fix, as in TypeScript 0.9.1.
- `report()` lists a Mac or Linux computer's commands, file and process operations and hosted app sessions as its `steps`, as in TypeScript 0.9.1.
- `computer.open()` returns an iOS session once its app's first screen has drawn, as in TypeScript 0.9.1.
- The API key browser sign-in creates is named `Verify (<project directory>, <YYYY-MM-DD>)` instead of the host name.
- `Target(platform="mac", timeout=...)`, `open_persistent(timeout=...)` and `extend()` no longer refuse more than 86400 seconds; they still need whole seconds of at least 60, and Revyl sets the maximum (24 hours today); above it `open()`, `open_persistent()` and `extend()` raise `NOT_AVAILABLE_ON_PLATFORM` with `lifetime_unsupported`, as in TypeScript 0.9.1.
- `revyl_verify.__version__` and the `User-Agent` report 0.7.1.

## Verify plugin 1.3.0

The plugin ships from this repository's `main` branch, not in the npm package, and `init` still writes only the `revyl-verify` skill.

- New `verify` skill: run `/verify` and your agent checks the current change end to end. It reads the diff to see what changed (an iOS or Android app, a website, a signed-in flow, or an app or tool that runs on a Mac), picks the platform, writes and runs one script, and ends with one verdict, pass, fail or inconclusive, with the session link and what was checked. On a fail or inconclusive it reads the session with `verify report`. Each platform links its guide on docs.revyl.com.
- `npm run check:links` checks the new skill's links, and the npm package still bundles only `skills/revyl-verify/`.

## 0.9.0 (unreleased)

Released together with Python 0.7.0 and Go v0.8.0: the three are the same release, with the same features.

- Web targets need only a URL: `open({ platform: 'web', app: { url: 'https://www.revyl.com/pricing' } })`, and the same in `verify.config.ts` targets. Without `appId`, Verify finds or creates one Revyl web app per URL origin, named `Verify: <host>` (the lowercase host, with the port when it isn't 443), through Revyl's app API, then registers the URL as a build and starts the session as before. It does this once per origin in a process, and logs the id once, before the start line: `web: Revyl web app <id> for https://www.revyl.com (created; pin it with app: { appId: '<id>' })`, without `created;` when the app already existed.
- `appId` is optional on web and pins a Revyl web app, unchanged. `buildId` and `branch` need `appId`; without it the error says to pass `appId`, or `url` alone. A web target with neither `url` nor `appId` says `web needs app: { url: 'https://example.com' }, a public HTTPS URL; add appId to pin a Revyl web app.`
- An API key whose role can't create apps gets `AUTH_REJECTED` with a message saying so and to pass `appId` of an existing Web app. When the app named `Verify: <host>` exists but isn't a web app, `open()` throws `INVALID_ARGUMENT` naming it and saying to pass the `appId` of a Web app.
- Web sessions inside a cloud Mac (`computer.open()`) still take `app: { appId, buildId }`.
- `init --platform web` needs no `--app-id`: it writes a web target with `app: { url }` (`--url`, default `https://example.com`) and the example script; `--app-id` still pins an app. Interactive `init` asks only for the URL for web.
- Docs, examples and the `revyl-verify` skill open web targets by URL alone; the skill no longer asks the user to create a Web app. web.md's "Create the Web app" section is now "Pin a Web app (optional)". Every example pins `@revyl/verify` 0.9.0.

## Go 0.8.0 (unreleased)

To be published as the `go/v0.8.0` tag. Same release as TypeScript 0.9.0.

- `verify.Open(ctx, verify.Target{Platform: verify.Web, URL: "https://…"})` needs no `AppID`: Verify finds or creates one Revyl web app per URL origin, named `Verify: <host>`, once per process, and the `Log` callback gets `web: Revyl web app <id> for <origin> (… pin it with AppID: "<id>")`, as in TypeScript 0.9.0. `AppID` still pins an app; `BuildID` and `Branch` need it. A key that can't create apps returns `ErrAuthRejected`, and an existing app of that name that isn't a web app `ErrInvalidArgument`.
- `verify.Version` and the `User-Agent` report 0.8.0.

## Python 0.7.0 (unreleased)

Same release as TypeScript 0.9.0.

- `open(Target(platform="web", url="https://…"))` needs no `app_id`: Verify finds or creates one Revyl web app per URL origin, named `Verify: <host>`, once per process, and logs `web: Revyl web app <id> for <origin> (… pin it with app_id="<id>")`, as in TypeScript 0.9.0. `app_id` still pins an app; `build_id` and `branch` need it. A key that can't create apps raises `AUTH_REJECTED`, and an existing app of that name that isn't a web app `INVALID_ARGUMENT`.
- `revyl_verify.__version__` and the `User-Agent` report 0.7.0.

## 0.8.2 (unreleased)

Released together with Python 0.6.2 and Go v0.7.2: the three are the same release, with the same features.

- `report(sessionId)` reads a finished session's outcome after the process that ran it has exited: `{ id, viewerUrl, platform, status, finished, error, startedAt, endedAt, steps }`, each step with `type`, `description`, `status`, `passed`, `reasoning` and `error`. It works for Web, iOS, Android and computer sessions (a computer has no steps). An id that isn't a UUID throws `INVALID_ARGUMENT` before any request; a session the API key's organization doesn't have throws `NOT_FOUND`. `SessionReport`, `SessionReportStep` and `ReportOptions` are exported.
- `npx @revyl/verify report <session-id> [--json]` prints the same report: the status, the session link and each step with its verdict and reasoning, or JSON with `--json`. It exits 0 whenever it read the report, whatever the session's outcome.
- iOS sessions inside a cloud Mac: `computer.open({ platform: 'ios', app: { bundleId: 'com.apple.Preferences' } })` opens an app already on the simulator, as on a standalone iOS simulator, so the Settings quick start runs inside a Mac unchanged. A bundle id the simulator doesn't have throws `SESSION_START_FAILED` with Revyl's list of installed apps. `launchApp()` works there too. iOS sessions inside a Mac also take `device: { model, osVersion }`; Revyl refuses a pair it can't run inside a computer with a message naming the fix. `url`, `branch` and `artifactUrl` stay refused inside a computer, and so does `bundleId` for Android.
- `deleteSnapshot(idOrName)` throws `NOT_FOUND` for a snapshot that's already deleted, as documented, by ID as well as by name. It reads the snapshot first and then deletes it by the ID it read; before, deleting an already-deleted ID by ID succeeded.
- Session profiles: the `project_not_found` refusal says the project must already exist in Revyl, that the id `revyl init` writes isn't known until the project is published, and how to publish it (`revyl github connect`, then `revyl config push`), or to pass `profile: 'none'`. It used to suggest only a different API key or fixing `project.id`.
- Clearer target errors, matching Python and Go: a target without `app` says what goes there for its platform (web: `app: { appId }` plus an optional `url`, `buildId` or `branch`; iOS and Android: exactly one of `appId`, `buildId`, `artifactUrl` or `bundleId`, with the Settings bundle id as an example). An option that belongs to another platform, such as `device` on a web target, `viewport` on iOS or `inference` on a target passed to `open()`, says which platform takes it and what to use instead.
- `whoami` adds a `Revyl API: <origin>` line when it asked a Revyl API other than the default.
- `init`: `verify/example.mts` closes the session in a `finally` block, and `.gitignore` gains `node_modules/` as well as `.verify/` when they are missing.
- Docs: a version map at the top of each README; one "which call works where" table per language with "your own model" and "inside a cloud Mac" columns (`extract()` is refused with your own model; inside a Mac, `bundleId` and `launchApp` on iOS, no session profiles); `.mts` wherever a guide runs a TypeScript file with `node`; the persistent-computers guide has a timeout budget for CI and says where the workspace is relative to `$HOME`; the session-profiles guide says a deep link must answer 200 (single-page apps on static hosts) and when a cookie needs `httpOnly: false`; the apps-inside-an-inference-Mac guide opens Settings by `bundleId`. Guides and examples no longer say they work with 0.7.1, and every example pins `@revyl/verify` 0.8.2.
- The `revyl-verify` skill links the docs of its own version instead of `main`, adds a session-profile section, and covers `report()` and iOS inside a Mac; the plugin version is 1.2.0.
- Release gate: `npm run check:links` fails when a link in the skill, the READMEs, llms.txt or the docs index doesn't answer 200, or when a version-pinned link names an older version than its package. CI and both release workflows run it.

## Go 0.7.2 (unreleased)

To be published as the `go/v0.7.2` tag. Same release as TypeScript 0.8.2.

- `verify.Report(ctx, sessionID, verify.ReportOptions{})` returns a finished session's `*SessionReport` after the process that ran it has exited, as in TypeScript 0.8.2. A non-UUID id returns `ErrInvalidArgument`; an unknown session `ErrNotFound`.
- iOS inside a Mac: `computer.Open` takes `verify.Target{Platform: verify.IOS, BundleID: "com.apple.Preferences"}` with no `AppID` or `BuildID`, and `DeviceModel`/`OSVersion`, as in TypeScript 0.8.2. `LaunchApp` works there.
- `DeleteSnapshot` returns `ErrNotFound` for an already-deleted snapshot by ID, as documented.
- "Could not reach Revyl" names the origin it tried and the cause: `Could not reach Revyl at https://backend.revyl.ai: connection refused; …`.
- `project_not_found` says how to get a project, as in TypeScript 0.8.2.
- `verify.Version` and the `User-Agent` report 0.7.2.

## Python 0.6.2 (unreleased)

Same release as TypeScript 0.8.2.

- `report(session_id)` and `async_report(session_id)` return a finished session's `SessionReport` after the process that ran it has exited, as in TypeScript 0.8.2. `SessionReport` and `SessionReportStep` are exported.
- iOS inside a Mac: `computer.open(Target(platform="ios", bundle_id="com.apple.Preferences"))` and `device_model`/`os_version`, as in TypeScript 0.8.2. `launch_app()` works there.
- `delete_snapshot()` raises `NOT_FOUND` for an already-deleted snapshot by ID, as documented.
- "Could not reach Revyl" names the origin it tried, also when signing in.
- `project_not_found` says how to get a project, as in TypeScript 0.8.2.
- `revyl_verify.__version__` and the `User-Agent` report 0.6.2.

## 0.8.1 (2026-11-27)

- iOS and Android: `typeFocused(text, { clear })` types into the field that already has focus, for example after `tap({ target })`, instead of throwing `NOT_AVAILABLE_ON_PLATFORM` before anything is sent. It posts `/input` with no point. When nothing has focus it throws `ACTION_FAILED` with reason `no_focused_input`, as on Web, and the message says to use `type({ target }, text)` or tap the field first. A device that can't tell which field has focus, such as a real iPhone, throws `NOT_AVAILABLE_ON_PLATFORM` with the new reason `focused_input_unavailable`, naming `type({ target }, text)`. A Revyl device too old to type without a point answers HTTP 422, and `typeFocused` throws the same `NOT_AVAILABLE_ON_PLATFORM` error and message as 0.8.0. Your own model's tools still offer `type_focused` on Web only.
- A device action that fails with an unclassified HTTP error now carries `httpStatus` on its `VerifyError`.
- Docs: the README, API, mobile, web, errors and agents pages and llms.txt say `typeFocused` works on iOS and Android, with both refusals.
- Docs: persistent computers. `deletePersistent()` stops a running computer the normal way, which saves its disk, before deleting it and its disk for good; the docs and its doc comment said it stopped without saving. The 10-computer limit is gone, so the guide, computers page and `COMPUTER_LIMIT` doc comment name only the 100-snapshot default. Saved disks and snapshots bill at $0.04 per GB-month; the guide no longer says stored disks are free in limited preview. The `revyl-verify` skill says the same about delete and storage. No behavior change.

## Go 0.7.1 (2026-11-27)

To be published as the `go/v0.7.1` tag.

- iOS and Android: `TypeFocused` types into the field that already has focus instead of returning `ErrNotAvailableOnPlatform`, as in TypeScript 0.8.1. With nothing focused it returns `ErrActionFailed` with `Reason` `ReasonNoFocusedInput`; a device that can't tell which field has focus, such as a real iPhone, returns `ErrNotAvailableOnPlatform` with the new `ReasonFocusedInputUnavailable`; a Revyl device too old to type without a point (HTTP 422) returns the same `ErrNotAvailableOnPlatform` error and message as v0.7.0.
- Docs: the README says `TypeFocused` works on iOS and Android, with both refusals.
- Docs: persistent computers. `DeletePersistent` stops a running computer the normal way, which saves its disk, before deleting it; the README and doc comment said it stopped without saving. The README drops the 10-computer limit, keeps the 100-snapshot default and says saved disks and snapshots bill at $0.04 per GB-month. No behavior change.
- `verify.Version` and the `User-Agent` report 0.7.1.

## Python 0.6.1 (2026-11-27)

- iOS and Android: `type_focused(text, clear=...)` types into the field that already has focus instead of raising `NOT_AVAILABLE_ON_PLATFORM`, as in TypeScript 0.8.1, also on `AsyncSession`. With nothing focused it raises `ACTION_FAILED` with `reason="no_focused_input"`; a device that can't tell which field has focus, such as a real iPhone, raises `NOT_AVAILABLE_ON_PLATFORM` with the new `reason="focused_input_unavailable"`; a Revyl device too old to type without a point (HTTP 422) raises the same `NOT_AVAILABLE_ON_PLATFORM` error and message as 0.6.0.
- Docs: the README says `type_focused` works on iOS and Android, with both refusals.
- Docs: persistent computers. `delete_persistent()` stops a running computer the normal way, which saves its disk, before deleting it; the README and docstring said it stopped without saving. The README drops the 10-computer limit, keeps the 100-snapshot default and says saved disks and snapshots bill at $0.04 per GB-month. No behavior change.
- `revyl_verify.__version__` and the `User-Agent` report 0.6.1.

## 0.8.0 (2026-11-27)

- Mac computers: `validation()` and `extract()` run on a Mac opened with `open({ platform: 'mac', inference: true })`, answered by that Mac's own vision model next to the computer, usually in 2 to 3 seconds, with `engine: 'local'` on the result. They post the computer's `/steps`. They carry no inference charge: you pay the Mac's minutes. A false validation throws `VALIDATION_FAILED` unless `soft`, an answer the model can't confirm or an `extract()` that finds nothing throws `STEP_FAILED` with the model's reason, a Mac without its model answering throws `NOT_AVAILABLE_ON_PLATFORM` (`step_engine_unavailable`) naming the fix, a model busy with another step `SESSION_BUSY` (`step_engine_busy`), and a Linux computer `NOT_AVAILABLE_ON_PLATFORM` before anything is sent. `instruction()` on computers still throws `NOT_AVAILABLE_ON_PLATFORM`, now naming `tap({ target })` and `type({ target }, text)`.
- Mac computers: `inference: true` on a Mac target sends `inference: true` on create, and the computer's `inference` property reads `'ready'`, `'unavailable'` or `'unknown'` from each report (`undefined` without it). A create refused with `inference_not_enabled` (local inference comes with paid Revyl plans; the message says to upgrade the organization's plan) or `inference_unavailable` (no Mac with a model is up) throws `NOT_AVAILABLE_ON_PLATFORM` with that reason. `inference` on a Linux target throws `INVALID_ARGUMENT`. Leaving it out sends the same create as before.
- Local inference for app sessions: iOS and Web sessions opened with `computer.open()` inside a Mac opened with `inference: true` run their validations, and instructions that are a single tap, on the Mac's model first, with Revyl's hosted model as the fallback for every other step and for answers the Mac's model can't give within 25 seconds. **This is the default inside an inference Mac**; `inference: false` on the target turns it off for that session, and `inference: true` on Android throws `INVALID_ARGUMENT`. It sends `inference: 'local'` on the hosted start. A verdict the Mac's model gives is final. A start Revyl refuses with `computer_local_inference_unavailable` throws `NOT_AVAILABLE_ON_PLATFORM` with that reason and a message naming both fixes; it was reported as `SESSION_BUSY` (HTTP 409) before. Steps the Mac's model answers carry no inference charge, and app sessions inside a computer add no device minutes.
- `extract(text)` on every session reads one value off the screen and returns it in the new `StepResult.value`. On web, iOS and Android it runs on Revyl's agent as the live step `extract`; a session opened with `model` or `agent` throws `INVALID_ARGUMENT`. `StepResult.type` adds `'extract'`, and the new `StepResult.engine` (`'local'` or `'hosted'`) says who answered when Revyl says. `ExtractOptions` and `ComputerInferenceReadiness` are exported.
- Persistent computers: `openPersistent(name, { inference: true })` creates a computer that runs on Macs with their own model on every start; `withoutInference: true` starts a stopped one once without the model, and a backend that doesn't offer it throws `INVALID_ARGUMENT` saying so (it is sent only when true). `savedDiskExpiresAt` on `listPersistent()` and snapshot entries says when a save stops being able to start a computer, when Revyl reports one. `inference_not_enabled` and `inference_unavailable` map as on `open()`.
- Paid-plan refusals: Revyl now gives persistent computers and local inference to every organization on a paid plan, so the `persistent_computers_not_enabled` refusal from `openPersistent()` and `saveSnapshot()` and the `inference_not_enabled` refusal from `open()` and `openPersistent()` say a paid Revyl plan is needed and to upgrade the organization's plan, instead of asking support@revyl.ai to turn the feature on: `Persistent computers need a paid Revyl plan, so this API key's organization can't use them (persistent_computers_not_enabled). Upgrade the organization's plan to use them.` The code (`NOT_AVAILABLE_ON_PLATFORM`) and reasons are unchanged.
- Docs: three new guides, [checks on a Mac's own model](packages/verify/docs/guides/mac-model-checks.md), [apps inside an inference Mac](packages/verify/docs/guides/apps-inside-an-inference-mac.md) and [persistent computers and snapshots](packages/verify/docs/guides/persistent-computers.md), with use cases for a dev environment set up once, parallel copies from a snapshot, a browser that stays signed in and a long-running agent workspace. Persistent computers, shipped in 0.7.0 without docs, are now on the computers and API pages. The computers, API, errors and agents pages, the README and llms.txt no longer say validation doesn't run on computers or that there is no snapshot API, and the agents page adds the 30-second recording note. Runnable examples: `examples/mac-inference`, `python/examples/mac_inference.py` and `go/examples/macinference`.
- `init` sets up your coding agent, so asking it to "check that this page loads" ends in a Verify script instead of a guess. At the repository root (the nearest folder above with a `.git`), it writes the new `revyl-verify` skill to `.agents/skills/revyl-verify/SKILL.md`, which Cursor, Codex and Capy read, and `.claude/skills/revyl-verify/SKILL.md`, which Claude Code reads. It adds a short Verify section, between `<!-- verify:start` and `<!-- verify:end -->` markers, to `AGENTS.md`, creating it when missing; a repository with a `CLAUDE.md` and no `AGENTS.md` gets the section in `CLAUDE.md`, because Claude Code reads only `CLAUDE.md` when one exists. `--no-agents-md` and `--no-skill` skip either part. It writes no MCP configuration, because Verify runs in your scripts.
- Running `init` again changes nothing. When `verify.config.ts` or `verify/example.mts` exists, `init` keeps both and needs no `--platform`, where it used to stop and ask for `--force`; `--force` still overwrites them. The new `--no-config` skips them, so `npx @revyl/verify init --no-config` sets up only the coding agent, including in Python and Go projects.
- The `revyl-verify` skill ships in the npm package and at `skills/revyl-verify/` in this repository, which is also a plugin for Claude Code (`/plugin marketplace add RevylAI/verify`), Cursor and Capy. The Python and Go READMEs say how to install it without init. The skill also covers `extract()`, `validation()` and `extract()` on a Mac opened with `inference: true`, persistent computers, and the paid-plan refusals; the plugin version is 1.1.0.

## Go 0.7.0 (2026-11-27)

To be published as the `go/v0.7.0` tag.

- Computers: `Validation` and `Extract` work on a Mac opened with `verify.Target{Platform: verify.Mac, Inference: new(true)}`, on the Mac's own vision model, as in TypeScript 0.8.0. Results carry `Engine` `"local"`. `s.Inference()` reports the model's readiness as `verify.InferenceReady`, `verify.InferenceUnavailable` or `verify.InferenceUnknown`, refreshed at `Open`, `Attach`, `OpenPersistent` and `Report`, and is `""` on every other session. A step on a Mac opened without inference returns `ErrNotAvailableOnPlatform` with `Reason` `ReasonStepEngineUnavailable` and says to open it with inference. `step_engine_busy` and `screen_control_held` return `ErrSessionBusy`, and an uncertain answer returns `ErrStepFailed`, never a pass. On a Linux computer the steps return `ErrNotAvailableOnPlatform` before sending, and `Inference` on a Linux target returns `ErrInvalidArgument`. A create refused with `inference_not_enabled` or `inference_unavailable` returns `ErrNotAvailableOnPlatform` with `Reason` `ReasonInferenceNotEnabled` or `ReasonInferenceUnavailable`. `Instruction` on a computer still returns `ErrNotAvailableOnPlatform`, and its message now names `Tap(ctx, verify.Element("the Save button"))` and `Type(ctx, verify.Element("the search field"), text)`.
- `Extract(ctx, text, ExtractOptions{Timeout})` on every session reads one value off the screen into the new `StepResult.Value`, as in TypeScript 0.8.0. On web, iOS and Android it runs on Revyl's agent. It returns `ErrStepFailed` when nothing is read, and `ErrInvalidArgument` on a session opened with `WithModel`, `WithCustomModel` or `WithAgent`. The new `StepResult.Engine` (`"local"` or `"hosted"`) says who answered, only when Revyl says.
- iOS and Web sessions that `computer.Open` starts inside a Mac opened with inference run their steps on the Mac's model first, with Revyl's hosted model as the fallback, by default, as in TypeScript 0.8.0. `Inference: new(false)` in the `Target` opts out, and `Inference: new(true)` on Android returns `ErrInvalidArgument`. A start refused with `computer_local_inference_unavailable` returns `ErrNotAvailableOnPlatform` with `Reason` `ReasonComputerLocalInferenceUnavailable`, saying to try again shortly or pass `Inference: new(false)`.
- Persistent computers: `OpenPersistentOptions.Inference` asks for the Mac's model when the call creates the computer, and `WithoutInference` starts a stopped inference computer once without it, as in TypeScript 0.8.0. A backend that doesn't offer `WithoutInference` returns `ErrInvalidArgument` saying so. `PersistentComputer.SavedDiskExpiresAt` and `ComputerSnapshot.SavedDiskExpiresAt` show when a save stops being startable, when Revyl reports an end.
- Paid-plan refusals, as in TypeScript 0.8.0: `OpenPersistent` and `SaveSnapshot` with `ReasonPersistentComputersNotEnabled`, and `Open` and `OpenPersistent` with `ReasonInferenceNotEnabled`, say a paid Revyl plan is needed and to upgrade the organization's plan, instead of asking support@revyl.ai. The code and reasons are unchanged.
- `go/examples/macinference` runs `Validation` and `Extract` on a Mac opened with inference and, with `IOS_APP_ID` and `IOS_BUILD_ID` set, a soft validation in an iOS session inside it.
- Docs: the README documents `Validation` and `Extract` on a Mac opened with inference, `Extract` with `StepResult.Value` and `Engine` on every session, local inference for iOS and Web sessions inside an inference Mac, billing, and, for the first time, persistent computers and snapshots. It corrects the sentences and the "Which call works where" rows that said `Validation` isn't available on computers, and says that a `Recording` check already under way when the 15 minutes run out can take up to 30 seconds more. It also says how to give a coding agent the `revyl-verify` skill: `npx @revyl/verify init --no-config --no-install`, a copy of the skill file without Node.js, or the Verify plugin.
- `verify.Version` and the `User-Agent` report 0.7.0. A call that uses none of these sends the same requests as v0.6.1.

## Python 0.6.0 (2026-11-27)

- Mac computers: `validation()` and `extract()` work on a Mac opened with `open(Target(platform="mac", inference=True))`, as in TypeScript 0.8.0. They run on the Mac's own vision model and return a `StepResult` with `engine="local"`; a false statement raises `VALIDATION_FAILED` unless `soft=True`, and an uncertain answer or nothing read raises `STEP_FAILED`. On a Mac opened without inference they raise `NOT_AVAILABLE_ON_PLATFORM` with `reason="step_engine_unavailable"` and a message saying to open it with inference; on a Linux computer they raise it before anything is sent. A busy model or someone holding the screen in the viewer raises `SESSION_BUSY` (`step_engine_busy`, `screen_control_held`). `instruction()` on computers still raises `NOT_AVAILABLE_ON_PLATFORM`, now naming `tap("the Save button")` and `type("the search field", text)`.
- `Target(..., inference=...)`: on a Mac target, `inference=True` asks for a Mac with its own model. A create refused with `inference_not_enabled` or `inference_unavailable` raises `NOT_AVAILABLE_ON_PLATFORM` with that `reason`, and the message says what to do. `inference=True` on a Linux target raises `INVALID_ARGUMENT`, as does `inference` on a `Target` passed to `open()` for Web, iOS or Android.
- `inference` on `Session` and `AsyncSession` is `"ready"`, `"unavailable"` or `"unknown"` on a Mac opened with inference, refreshed whenever Verify reads the computer's report (`open()`, `attach()`, `open_persistent()`, `report()`), and `None` on every other session, as in TypeScript 0.8.0. The `ComputerInferenceReadiness` type is exported.
- `extract(text)` on every `Session` and `AsyncSession` reads one value off the screen and returns a `StepResult` with `value`, as in TypeScript 0.8.0. On Web, iOS and Android it runs on Revyl's agent; a session opened with `model` or `agent` raises `INVALID_ARGUMENT`. `StepResult` gains `value` (extract steps only) and `engine` (`"local"` or `"hosted"` when Revyl says, else `None`).
- Local inference for app sessions inside an inference Mac, as in TypeScript 0.8.0: iOS and Web sessions from `computer.open()` inside a Mac opened with `inference=True` run their steps on the Mac's model first, with Revyl's hosted model as the fallback, by default. `Target(..., inference=False)` opts one session out; `inference=True` on Android raises `INVALID_ARGUMENT`. A start refused because the Mac's model isn't answering raises `NOT_AVAILABLE_ON_PLATFORM` with `reason="computer_local_inference_unavailable"` and a message saying to try again shortly or pass `inference=False`.
- Persistent computers, as in TypeScript 0.8.0: `open_persistent(name, inference=True)` creates a computer that runs on a Mac with its own model on every start; `without_inference=True` starts a stopped inference computer once without the model, and raises `INVALID_ARGUMENT` on a Revyl backend that doesn't offer it. `inference_not_enabled` and `inference_unavailable` raise `NOT_AVAILABLE_ON_PLATFORM` with that `reason`. `PersistentComputer` and `ComputerSnapshot` gain `saved_disk_expires_at`.
- Paid-plan refusals, as in TypeScript 0.8.0: `persistent_computers_not_enabled` from `open_persistent()` and `save_snapshot()`, and `inference_not_enabled` from `open()` and `open_persistent()`, say a paid Revyl plan is needed and to upgrade the organization's plan, instead of asking support@revyl.ai. The code and reasons are unchanged.
- `revyl_verify.__version__` and the `User-Agent` report 0.6.0. A call that uses none of these sends the same requests as 0.5.1.
- Docs: the README documents `validation()` and `extract()` on a Mac opened with inference, `extract()` on every session, local inference for iOS and Web sessions inside a Mac, what inference costs, and, for the first time, persistent computers and snapshots; the "which call works where" table, the platform table, the Mac `Target` fields, `StepResult` fields and troubleshooting no longer say validations are unavailable on computers, and the recording paragraph says a check already under way when `timeout` runs out can take up to 30 seconds more. New runnable example `python/examples/mac_inference.py`. It also says how to give a coding agent the `revyl-verify` skill: `npx @revyl/verify init --no-config --no-install`, a copy of the skill file without Node.js, or the Verify plugin.

## 0.7.1 (2026-11-25)

- Web: `typeFocused()` with no text field focused throws `ACTION_FAILED` with the new reason `no_focused_input` and the message `Nothing was typed: no text field has focus (no_focused_input). Use type({ target: 'the email field' }, text), which taps the field and types into it, or tap the field first.` Revyl answers this with HTTP 409, which 0.7.0 reported as `SESSION_BUSY`, so a script or agent gave up on a call it could fix. Your own model's loop now feeds the message back to the model instead of ending the step, because `ACTION_FAILED` doesn't abort it. A session that really is busy, such as a second step while one runs, still throws `SESSION_BUSY`.
- Typing has one rule on every platform: `type({ target }, text)`. Mac computers now take `type(at, text, { clear })`: it clicks the field (a description or a point), selects its text with Command+A (Ctrl+A on Linux) unless `clear` is `false`, types, and resolves with the point clicked. It refuses control characters other than `\n` and `\t` before clicking. `typeFocused()` on iOS and Android still throws `NOT_AVAILABLE_ON_PLATFORM` before anything is sent, now naming `type({ target: 'the email field' }, text)`. The README, the API page and the web, mobile, computers, errors and agents pages teach `type({ target }, text)` as the way to type everywhere, and your own model's tool list describes `type` as the way to type and `type_focused` as needing a focused field.
- Computers: `recording()` after `close()` waits until Revyl has saved the video, asking every 5 seconds, and returns it; it returns `null` only when none was saved within `timeoutMs` (`recording({ timeoutMs })`, 15 minutes by default, 0 to ask once). Revyl saves the video a few seconds after release, so 0.7.0's `recording()` right after `close()` returned `null`, and `attach()` can't reopen a closed computer to fetch it later. Called on a running computer it still throws `SESSION_BUSY`, now saying to call `close()` first. The docs say to call `recording()` on the same object after `close()`, before the script exits.
- Docs: session profiles run on Revyl's production backend, so the API page and the Python and Go READMEs no longer say a profile name is refused there (#66).
- Computers: a Mac computer create that Revyl refuses with `computer_not_enabled` and `unlocks_with_card: true`, as it does for a Free-plan organization, throws `NOT_AVAILABLE_ON_PLATFORM` with the new reason `upgrade_required` instead of no reason and the generic support guidance. The message reads `Mac computers come with Pro, so Revyl refused this computer (computer_not_enabled, upgrade_required).`, then Revyl's upgrade offer and billing link (`<offer message>: <https billing link>`) when Revyl sends one with an HTTPS link and a single-line message of at most 160 characters, and otherwise `Add a card in Revyl's billing settings to unlock them.` `open()` adds the session link as before; `openPersistent()` refuses the same way. The code is unchanged, the create is still not retried and no stop is sent, and any other `computer_not_enabled` refusal keeps its current message.

## Go 0.6.1 (2026-11-25)

To be published as the `go/v0.6.1` tag.

- Web: `TypeFocused` with no text field focused returns `ErrActionFailed` with `Reason` `ReasonNoFocusedInput` and a message naming `session.Type(ctx, verify.Element("the email field"), text)`, as in TypeScript 0.7.1, instead of `ErrSessionBusy`. A session that really is busy still returns `ErrSessionBusy`.
- `Type(ctx, at, text, TypeOptions{Clear})` works on Mac computers, as in TypeScript 0.7.1. `TypeFocused` on iOS and Android names `Type(ctx, verify.Element(…), text)`.
- Computers: `Recording(ctx)` after `Close` waits until Revyl has saved the video, for up to 15 minutes or `ctx`'s deadline, as in TypeScript 0.7.1; it returns `(nil, nil)` only when none was saved by then, and `ctx.Err()` when `ctx` is canceled.
- A Mac computer create refused with `computer_not_enabled` and `unlocks_with_card: true` returns `ErrNotAvailableOnPlatform` with `Reason` `ReasonUpgradeRequired` on `Open` and `OpenPersistent`, as in TypeScript 0.7.1.
- `verify.Version` and the `User-Agent` report 0.6.1.

## Python 0.5.1 (2026-11-25)

- Web: `type_focused()` with no text field focused raises `ACTION_FAILED` with `reason="no_focused_input"` and a message naming `type("the email field", text)`, as in TypeScript 0.7.1, instead of `SESSION_BUSY`. A session that really is busy still raises `SESSION_BUSY`.
- `type(at, text, clear=True)` works on Mac computers, as in TypeScript 0.7.1. `type_focused()` on iOS and Android names `type("the email field", text)`.
- Computers: `recording(timeout=900)` after the computer is closed waits until Revyl has saved the video, as in TypeScript 0.7.1, and returns `None` only when none was saved within `timeout` seconds. `AsyncSession.recording()` takes `timeout` too.
- A Mac computer create refused with `computer_not_enabled` and `unlocks_with_card: true` raises `NOT_AVAILABLE_ON_PLATFORM` with `reason="upgrade_required"` on `open()` and `open_persistent()`, as in TypeScript 0.7.1.
- The `User-Agent` reports 0.5.1.

## 0.7.0 (2026-11-23)

- Web sessions: `cdp()` (TypeScript, Python, `AsyncSession`) and `CDP(ctx)` (Go) return a single-use Chrome DevTools Protocol endpoint, `{ url, expiresAt }` / `CDPEndpoint(url, expires_at)` / `CDPEndpoint{URL, ExpiresAt}`, valid for 60 seconds, so Playwright (`connectOverCDP`), Puppeteer or chromedp can attach to the session's browser while `instruction()` and `validation()` keep working. It posts `device-proxy/{run}/cdp`. iOS, Android and computers throw `NOT_AVAILABLE_ON_PLATFORM` before any request, a closed session `SESSION_ENDED`, and a backend without the route `NOT_AVAILABLE_ON_PLATFORM`. The endpoint's url is left out of `console.log`, `repr()` and `fmt` output. The API page and the Python and Go READMEs list the rules (one connection at a time, the session's own page, `browser.close()` only disconnects, http(s) navigation only, no downloads, a fixed window size, a 24 MB reply limit), with runnable Playwright and chromedp examples in `examples/web-cdp`, `python/examples/cdp_playwright.py` and `go/examples/cdp`.
- `settle: false` on `tap`, `doubleTap`, `longPress`, `type`, `typeFocused`, `swipe`, `drag` and `pressKey` (Python keyword `settle=False`, Go `Settle: new(false)` in `TapOptions`, `DragOptions`, `LongPressOptions`, `TypeOptions`, `SwipeOptions` and `KeyOptions`) returns without the web runtime's wait for the page to settle, for games, animations and rapid input; on web it sends `skip_settle: true`, and on iOS, Android and computers it is accepted and changes nothing. The screen may not show the result yet, so check it with `screenshot()` or `validation()`. A non-boolean `settle` throws `INVALID_ARGUMENT`. Leaving it out sends the same requests as before.
- Session profiles: `open(target, { profile: 'signed-in' })` asks Revyl to run that profile from `session.profiles` in your app's `.revyl/config.yaml` and returns once Revyl reports it succeeded. Revyl runs the script, never Verify: on its hosted runner for web, iOS and Android, and on the Mac for a Mac computer. Verify sends the project, the checkout's Git branch (found as the Revyl CLI finds it, including the branch GitHub Actions or Buildkite built on a detached checkout), and the profile's script as it is on disk, uncommitted changes included. A failed profile throws the new `SESSION_PROFILE_FAILED` with `outcome` and `failureReason`; a Linux computer with a profile name throws `NOT_AVAILABLE_ON_PLATFORM`. `profile: 'none'` sends nothing. A computer call that Revyl refuses with 409 `session_profile_running` while a profile still runs is sent again, with backoff, until the start timeout, then throws `TIMEOUT`. When Revyl can't read the repository (`repository_unavailable`), the same start is sent twice more. **Behavior change:** when you leave `profile` out and `.revyl/config.yaml` at or above the current folder sets `session.default_profile`, that profile now runs; pass `profile: 'none'` to start without it. **Until Revyl's production backend runs profiles for API starts:** a profile name throws `NOT_AVAILABLE_ON_PLATFORM` (`Revyl doesn't run session profiles for API starts yet; open the session without profile.`), and a default profile is logged and skipped, so `open()` opens the session without it. Now depends on `yaml` to read the config.
- Persistent Mac computers, for organizations with persistent computers enabled: `openPersistent(name)` opens the Mac with that name, creating it if needed; `close()` stops it and keeps its disk, and the next `openPersistent(name)` boots from that disk. `saveSnapshot(computer, name)` saves a stopped computer's disk, `openPersistent(other, { fromSnapshot })` starts a new computer from it, and `listPersistent()`, `listSnapshots()`, `deletePersistent()` and `deleteSnapshot()` manage them. Other organizations get `NOT_AVAILABLE_ON_PLATFORM` with reason `persistent_computers_not_enabled`. Nothing else changes: `open()` sends the same requests as before.
- Computers: choose a lifetime at create with `timeoutMs` (TypeScript, whole seconds in milliseconds), `timeout` (Python `Target`, seconds) or `Timeout` (Go `Target`), from 1 minute to 24 hours, sent as the API's `timeout_seconds`; omitted, the server's 2-hour default applies and the create request is unchanged. `extend()` / `Extend` keeps a running computer going at least that long from now, up to 24 hours after create, and updates `expiresAt` / `expires_at` / `ExpiresAt()`, including for hosted sessions. `computer_long_limit` maps to `COMPUTER_LIMIT` and `extend_unsupported` to `NOT_AVAILABLE_ON_PLATFORM`.
- Computers: a create refused with `lifetime_unsupported`, because no host can keep the computer running that long, throws `NOT_AVAILABLE_ON_PLATFORM` with `reason: 'lifetime_unsupported'` and is not retried. The message names the longest `timeoutMs` Revyl accepts when Revyl says (`pass timeoutMs of at most 7200000`), and otherwise asks for a shorter one.
- Docs: the API page and the Python and Go READMEs no longer say a web session stays `running` after `close()` until its recording is saved. Revyl now gives a stopped web session its final status in about 2 seconds, inside `report()`'s 5-second wait, and saves the recording a few seconds later. The rule is the same on web, iOS and Android: if a report still reads `running`, call `report()` again. No SDK change.

## Go 0.6.0 (2026-11-23)

Published as the `go/v0.6.0` tag.

- `CDP(ctx)` on a web session returns a single-use `CDPEndpoint{URL, ExpiresAt}`, valid for 60 seconds, for chromedp, Playwright or Puppeteer, as in TypeScript 0.7.0. `go/examples/cdp` is a runnable chromedp example in its own module, so chromedp stays out of the SDK's dependencies.
- `Settle: new(false)` in `TapOptions`, `DragOptions`, `LongPressOptions`, `TypeOptions`, `SwipeOptions` and `KeyOptions` skips the web runtime's settle wait, as in TypeScript 0.7.0.
- Persistent Mac computers, for organizations with persistent computers enabled, as in TypeScript 0.7.0: `OpenPersistent`, `SaveSnapshot`, `ListPersistent`, `ListSnapshots`, `DeletePersistent` and `DeleteSnapshot`. `PersistentComputerSession.Close` stops the computer and keeps its disk. Other organizations get `ErrNotAvailableOnPlatform` with `Reason` `ReasonPersistentComputersNotEnabled`.
- Computers: `Timeout` in a computer `Target` chooses a lifetime from 1 minute to 24 hours, and `Extend` keeps a running computer going, as in TypeScript 0.7.0.
- Computers: a create refused with `lifetime_unsupported` returns `ErrNotAvailableOnPlatform` with `Reason` `ReasonLifetimeUnsupported` and is not retried, naming the longest `Timeout` Revyl accepts when Revyl says, as in TypeScript 0.7.0.
- Session profiles: `OpenOptions.Profile` asks Revyl to run a profile from your app's `.revyl/config.yaml`, with the same `session.default_profile` behavior change, `Profile: "none"`, errors (`ErrSessionProfileFailed`, `Error.Outcome`, `Error.FailureReason`), retries and production fallback as TypeScript 0.7.0. `Attach` and `CurrentComputer` return `ErrInvalidArgument` when `Profile` is set. The module now depends on `gopkg.in/yaml.v3`.
- `verify.Version` and the `User-Agent` report 0.6.0. A call that uses none of these sends the same requests as v0.5.3, unless `.revyl/config.yaml` sets `session.default_profile`.

## Python 0.5.0 (2026-11-23)

- `cdp()` on a web `Session` and `AsyncSession` returns a single-use `CDPEndpoint(url, expires_at)`, valid for 60 seconds, for Playwright or Puppeteer, as in TypeScript 0.7.0. `python/examples/cdp_playwright.py` runs a full Playwright script.
- `settle=False` on `tap`, `double_tap`, `long_press`, `type`, `type_focused`, `swipe`, `drag` and `press_key` skips the web runtime's settle wait, as in TypeScript 0.7.0.
- Persistent Mac computers, for organizations with persistent computers enabled, as in TypeScript 0.7.0: `open_persistent`, `save_snapshot`, `list_persistent`, `list_snapshots`, `delete_persistent` and `delete_snapshot`. `close()` or leaving a `with` block stops the computer and keeps its disk. Other organizations get `NOT_AVAILABLE_ON_PLATFORM` with reason `persistent_computers_not_enabled`.
- Computers: `timeout` in a computer `Target`, in seconds, chooses a lifetime from 1 minute to 24 hours, and `extend()` keeps a running computer going, as in TypeScript 0.7.0.
- Computers: a create refused with `lifetime_unsupported` raises `NOT_AVAILABLE_ON_PLATFORM` with `reason="lifetime_unsupported"` and is not retried, naming the longest `timeout` Revyl accepts when Revyl says, as in TypeScript 0.7.0.
- Session profiles: `open(target, profile="signed-in")` and `async_open(..., profile=...)` ask Revyl to run a profile from your app's `.revyl/config.yaml`, with the same `session.default_profile` behavior change, `profile="none"`, errors, `outcome` and `failure_reason`, retries and production fallback as TypeScript 0.7.0. `attach()` and `current_computer()` take no `profile`. Now depends on `PyYAML`.
- The `User-Agent` reports 0.5.0. A call that uses none of these sends the same requests as 0.4.3, unless `.revyl/config.yaml` sets `session.default_profile`.

## 0.6.3 (2026-11-16)

- An iOS or Android `open()` whose app or build Revyl can't find (HTTP 404) throws `INVALID_ARGUMENT` saying what wasn't found and how to fix it, instead of a bare `API_ERROR … failed with HTTP 404`: `Revyl refused to start the session (HTTP 404): App not found: <id>. Check app.appId and app.buildId: copy them from the app's page in Revyl, use an API key from the same organization, and upload a build if the app has none. No session was started.` Web and hosted starts still copy no server text.
- A bundle id that can't be launched throws `SESSION_START_FAILED` with the session link: `Could not launch <bundle id> on the ios device: <reason> Check that the bundle id names an app installed on the device. See <link>`.
- `report()` right after `close()` waits up to 5 seconds for a final status (`completed`, `failed`, `cancelled` or `timeout`), so an iOS or Android session no longer reports `running`. If Revyl is slower, it returns the status Revyl has. A slow or failing read during the wait never stretches it past 5 seconds or turns it into an error: `report()` returns the last report it got. A web session stays `running` until Revyl has saved its recording, which can take longer than 5 seconds; call `report()` again later for its final status.
- Your own model: a custom `ModelAdapter` that stops when `modelTimeout` aborts its signal throws `TIMEOUT` with the built-in adapters' message, `<name> did not answer in time. Raise localAgent() modelTimeout for slow or local models.`, instead of the adapter's raw `TimeoutError`.
- `INSTRUCTION_FAILED` and `VALIDATION_FAILED` carry the failed step as `error.result`, so a step that ran on your model reports its turns and tokens on `error.result.model`, as in Python and Go.
- `verify init` that wrote its files but can't confirm a sign-in (no key, a rejected key, or Revyl unreachable) prints `Could not confirm a Revyl sign-in:` with the reason, makes signing in step 1 under "Next:", and exits 0 instead of 1 or 2, because the files are written and need no change.
- Every other call sends the same requests as 0.6.2. Docs: the npm page shows the new README hero, which landed after 0.6.2 was tagged, and the API, errors, configuration, getting-started, agents and own-model pages describe the changes above.

## Go 0.5.3 (2026-11-16)

Published as the `go/v0.5.3` tag.

- `OpenOptions.Log` gets `<platform>: starting <platform> session <link>` as soon as the session ID exists, before the browser or device is ready, then `ready`, on web, iOS, Android and hosted sessions, as in TypeScript. Before, nothing was logged until `Open` returned. The README's quick start passes a `Log` callback.
- An iOS or Android `Open` whose `AppID` or `BuildID` Revyl can't find (HTTP 404) returns `ErrInvalidArgument` saying what wasn't found and how to fix it, instead of `ErrAPI` with a bare HTTP 404. No session was started.
- `ErrSessionStartFailed` for a `BundleID` that can't be launched names the bundle ID and Revyl's reason, with the session link, instead of `Could not launch the installed app.`
- `Report` right after `Close` waits up to 5 seconds for a final status, as in TypeScript 0.6.3. A web session can still report `running` after that wait.
- A custom `ModelAdapter` that stops when `ModelTimeout` ends its context returns `ErrTimeout` with the built-in adapters' message, instead of a bare `context deadline exceeded`.
- `verify.Version` and the `User-Agent` report 0.5.3. Every other call sends the same requests as v0.5.2.

## Python 0.4.3 (2026-11-16)

- iOS and Android print `[verify] ios: starting ios session <link>` as soon as the session ID exists, as Web and TypeScript do, instead of `starting session` without a link followed by `assigned session <link>`.
- An iOS or Android `open()` whose `app_id` or `build_id` Revyl can't find (HTTP 404) raises `INVALID_ARGUMENT` saying what wasn't found and how to fix it, instead of `API_ERROR` with a bare HTTP 404. No session was started.
- `SESSION_START_FAILED` for a `bundle_id` that can't be launched names the bundle id and Revyl's reason, with the session link, instead of `Could not launch the installed app.`
- `report()` right after `close()` waits up to 5 seconds for a final status, as in TypeScript 0.6.3. `AsyncSession` does the same. A web session can still report `running` after that wait.
- The `User-Agent` reports 0.4.3. Every other call sends the same requests as 0.4.2.

## 0.6.2 (2026-11-14)

- A Mac or Linux computer that starts prints only its start line with the session link, as Web, iOS and Android do: `[verify] mac: starting computer https://app.revyl.ai/sessions/…?kind=computer`. It no longer adds "Mac computers need a current paid Revyl plan, and Linux computers are not generally available. Ask support@revyl.ai about access." That guidance stays on the errors for a computer that doesn't start: a start Revyl refuses (`computer_not_enabled`, or `runtime_unavailable` for Linux), a start that times out, and a release Verify can't confirm.
- `verify init --platform mac` no longer prints the availability note under "Next:" or writes it at the top of `verify/example.mts`.
- Every call sends the same requests as 0.6.1.

## Go 0.5.2 (2026-11-14)

Published as the `go/v0.5.2` tag.

- A computer that starts sends only its start line with the session link to `OpenOptions.Log`, as in TypeScript 0.6.2: `mac: starting mac computer https://app.revyl.ai/sessions/…?kind=computer`. Refusals, timeouts and an unconfirmed release keep the availability guidance in their errors.
- `verify.Version` and the `User-Agent` report 0.5.2. Every call sends the same requests as v0.5.1.

## Python 0.4.2 (2026-11-14)

- A computer that starts prints only its start line with the session link, as in TypeScript 0.6.2: `[verify] mac: starting computer https://app.revyl.ai/sessions/…?kind=computer`. Refusals, timeouts and an unconfirmed release keep the availability guidance in their errors.
- Every call sends the same requests as 0.4.1.

## 0.6.1 (2026-11-13)

- An iOS or Android `open()` that Revyl refuses as invalid (HTTP 400 or 422) throws `INVALID_ARGUMENT` with Revyl's explanation instead of a bare `API_ERROR … failed with HTTP 422`. For a device model or OS version Revyl doesn't offer, the message lists the values it accepts, as in `Revyl refused to start the session (HTTP 422): Unsupported ios runtime '18.5'. Available: ['iOS 27.1', …, 'iOS 18.5']. Change the target to a value Revyl accepts and run again.` No session was started. Web and hosted starts keep their safe diagnostic codes and copy no server text.
- `device.osVersion` is the name Revyl uses, such as `'iOS 18.5'` or `'Android 14'`, as before; Verify sends it unchanged. The docs now show it that way, with models Revyl offers (`iPhone 16`, `iPhone Air`, `Pixel 7`).
- `verify init --platform web --url <url>` with a URL other than `https://example.com` writes an example with one validation that passes on any page that loads, instead of example.com's steps.
- Mac computer messages say what Revyl checks: a current paid plan. `init --platform mac` prints that instead of "early access", and computer errors say `Mac computers need a current paid Revyl plan, and Linux computers are not generally available.`
- Every other call sends the same requests as 0.6.0.
- Docs: device selectors Revyl accepts, a mobile exact-actions script that searches Settings for Accessibility, a web exact-actions script that scrolls back up before it locates the cart, `node verify/checkout.mts` in CI, non-owning attach examples that navigate to a public page, Mac availability on paid plans, `init --platform` in the README, your own model's Claude results, and `end-to-end.md` marked as a record of the 0.1.0 and 0.2.0 runs.

## Go 0.5.1 (2026-11-13)

Published as the `go/v0.5.1` tag.

- `ErrValidationFailed` names the step and the reason, as TypeScript does: `Validation failed: "<text>". <reason> See <link>`.
- An iOS or Android `Open` that Revyl refuses as invalid (HTTP 400 or 422) returns `ErrInvalidArgument` with Revyl's explanation, as in TypeScript 0.6.1, including the device models or OS versions it accepts. No session was started.
- The computer availability message says Mac computers need a current paid Revyl plan. Every other call sends the same requests as v0.5.0.

## Python 0.4.1 (2026-11-13)

- `VALIDATION_FAILED` names the step and the reason, as TypeScript does: `Validation failed: "<text>". <reason> See <link>`. `AsyncSession` gets the same message.
- An iOS or Android `open()` that Revyl refuses as invalid (HTTP 400 or 422) raises `INVALID_ARGUMENT` with Revyl's explanation, as in TypeScript 0.6.1, including the device models or OS versions it accepts. No session was started.
- The computer availability message says Mac computers need a current paid Revyl plan. Every other call sends the same requests as 0.4.0.
- Docs: device selectors Revyl accepts, `open_url("https://example.com")` in the exact-actions example, and a non-owning attach example.

## 0.6.0 (2026-11-12)

- Early access: a Mac computer's screen. `tap({ x, y })` clicks a point in screenshot pixels and resolves with it, `screenSize()` returns the screenshot's size, `typeFocused(text, { clear: false })` types where the cursor is, and `pressKey(key, { modifiers })` takes the Web keys and modifiers, where `'meta'` is Command and `'alt'` is Option, as in `pressKey('a', { modifiers: ['meta'] })` to select all.
- `typeFocused` on a computer requires `{ clear: false }` and throws `INVALID_ARGUMENT` without it, naming the fix. It takes up to 16,384 characters, with line breaks and tabs; other control characters are refused before anything is sent. Text over 500 characters goes in pieces, in order, and a failure part way says how many characters were certainly typed and whether the failed piece may have been.
- A point past the screen's edge throws `INVALID_ARGUMENT` naming the valid range, and nothing is clicked; negative and fractional points are refused before anything is sent. There is no extra request per click.
- Screen errors: someone controlling the screen in the Revyl viewer (`screen_control_held`) throws `SESSION_BUSY` and nothing happened; an action Revyl can't confirm (`screen_input_uncertain`, `screen_unavailable`, `screen_input_unavailable`) throws `ACTION_UNCERTAIN`; a 403 throws `AUTH_REJECTED` saying the key's owner needs the Member role or above and CI runner keys can't control the screen yet; a 503 `authentication_unavailable` throws `API_ERROR` and is safe to retry. These are read from the answer's `detail`, so `screen_unavailable` is uncertain as a 409 or a 503. Verify never repeats a screen action, except `screen_starting` (409, nothing happened): it waits as `Retry-After` asks and tries again for up to 30 seconds, then throws `SESSION_BUSY` naming when to try again.
- `tap({ target })` on a Mac computer: Revyl finds the described element on a fresh screenshot, clicks it, and `tap` resolves with the point it clicked. It takes several seconds and can click a look-alike, or something else when the target isn't on the screen, so the docs say to check the point or a screenshot afterwards. `screen_target_not_found` throws `ACTION_FAILED` and `screen_target_unavailable` throws `API_ERROR`, both with nothing clicked; a backend without described clicks (422 `invalid_request`) throws `NOT_AVAILABLE_ON_PLATFORM` saying to pass a point.
- `locate()` and the other exact actions aren't available on computers. They throw `NOT_AVAILABLE_ON_PLATFORM` before anything is sent, naming `tap({ x, y })`, `tap({ target })`, `typeFocused`, `pressKey` and `exec()`.
- Every other call sends the same requests as 0.5.0.
- Error messages on a computer say what happened and what to do next. `screen_control_lost` on a screen action throws `SESSION_BUSY` saying nothing was sent and to try again. `owner_unavailable`, a 5xx or no answer on a screen action throws `ACTION_UNCERTAIN` saying to take a screenshot before repeating it. `invalid_request` on `tap({ x, y })` says nothing was clicked and to pick the point from a new screenshot, and `screen_key_unsupported` says nothing was pressed. Partial typing counts characters as Unicode code points, the same in TypeScript, Python and Go, and a failure in the first piece says nothing was certainly typed. Every other computer refusal adds a next step, and the `screen_starting` message says "1 second" rather than "1 seconds".
- Docs: a Screen section in `computers.md`, the platform table, `api.md`, `errors.md`, `agents.md` and `llms.txt`. The Web docs say `'meta'` is not the shortcut key there; use `'ctrl'`.

## Go 0.5.0 (2026-11-12)

Published as the `go/v0.5.0` tag.

- Early access: a Mac computer's screen, as in TypeScript 0.6.0. `Tap(ctx, verify.Point{X, Y})`, `Tap(ctx, verify.Element("description"))` returning the point it clicked, `ScreenSize(ctx)`, `TypeFocused(ctx, text, TypeOptions{Clear})` with `Clear` pointing to `false`, and `PressKey(ctx, key, KeyOptions{Modifiers})`, where `ModifierMeta` is Command. Leaving `Clear` unset returns `ErrInvalidArgument` naming the fix.
- The same limits, errors and refusals as TypeScript 0.6.0: `ErrSessionBusy` for `screen_control_held`, `ErrActionUncertain` for an action Revyl can't confirm, `ErrAuthRejected` for a 403, `ErrActionFailed` for `screen_target_not_found`, a wait of up to 30 seconds on `screen_starting`, and `ErrNotAvailableOnPlatform` before any request for `Locate` and the other exact actions. Every other call sends the same requests as v0.4.0.
- The same error messages as TypeScript 0.6.0, each with a next step, with partial typing counted in Unicode code points.

## Python 0.4.0 (2026-11-12)

- Early access: a Mac computer's screen, as in TypeScript 0.6.0. `tap(Point(x, y))`, `tap("description")` returning the point it clicked, `screen_size()`, `type_focused(text, clear=False)` and `press_key(key, modifiers=[...])`, where `"meta"` is Command. Leaving `clear` out raises `INVALID_ARGUMENT` naming the fix. `AsyncSession` has the same methods.
- The same limits, errors and refusals as TypeScript 0.6.0, and every other call sends the same requests as 0.3.0.
- The same error messages as TypeScript 0.6.0, each with a next step, with partial typing counted in Unicode code points.

## 0.5.0 (2026-11-12)

- Early access: more exact actions on Web, iOS and Android. `doubleTap(at)` double-taps (double-clicks on Web), `longPress(at, { duration })` presses and holds for `duration` milliseconds (1 to 5000, 1500 by default), and `drag(from, to)` presses at one location, moves to the other and releases. They take a description or screenshot pixels like `tap`, and `doubleTap` and `longPress` resolve with the point.
- Web: `typeFocused(text, { clear })` types into the field that already has focus, without clicking, and replaces its text unless `clear` is `false`, the same default as `type()`. `pressKey` also takes `'tab'`, `'escape'`, `'delete'`, `'space'`, `'arrowup'`, `'arrowdown'`, `'arrowleft'`, `'arrowright'`, `'home'`, `'end'`, `'pageup'` and `'pagedown'`, and `{ modifiers }`: up to four of `'ctrl'`, `'shift'`, `'alt'` and `'meta'`, with which a lowercase letter or digit works too, as in `pressKey('a', { modifiers: ['ctrl'] })`. The `Key` and `KeyModifier` types are exported.
- iOS and Android: `goHome()` goes to the home screen.
- A call the platform lacks throws `NOT_AVAILABLE_ON_PLATFORM` before anything is sent, and the message names what to use: `typeFocused` on iOS and Android (use `type(location, text)`), keys other than `'enter'` and `'backspace'` or any modifiers on iOS and Android, and `goHome` on Web. Computers refuse all of them, like the other exact actions.
- Your own model can choose `double_tap`, `long_press` and `drag` on every platform, `type_focused` and the wider `press_key` on Web, and `go_home` on iOS and Android, with both groundings. The model sees these extra tools in its tool list; the tools it had before send the same requests as 0.4.1.
- Every existing call sends the same requests as 0.4.1. Your own model choosing `open_url` with a deep link on Web gets the `openUrl()` wording.
- Docs: the platform table, `api.md`, the web and mobile guides with a script for the new calls, `agents.md` and `llms.txt`.

## Go 0.4.0 (2026-11-12)

Published as the `go/v0.4.0` tag.

- Early access: more exact actions on Web, iOS and Android, as in TypeScript 0.5.0. `DoubleTap(ctx, at)` and `LongPress(ctx, at, LongPressOptions{Duration})` return the point; `Duration` is whole milliseconds from 1 millisecond to 5 seconds, and zero leaves Revyl's 1.5 seconds. `Drag(ctx, from, to)` presses, moves and releases.
- Web: `TypeFocused(ctx, text, TypeOptions{Clear})` types into the field that already has focus and replaces its text unless `Clear` points to `false`. `PressKey(ctx, key, KeyOptions{Modifiers})` adds `KeyTab`, `KeyEscape`, `KeyDelete`, `KeySpace`, `KeyArrowUp`, `KeyArrowDown`, `KeyArrowLeft`, `KeyArrowRight`, `KeyHome`, `KeyEnd`, `KeyPageUp` and `KeyPageDown`, and modifiers (`ModifierCtrl`, `ModifierShift`, `ModifierAlt`, `ModifierMeta`), with which `Key("a")` and other lowercase letters and digits work too. Existing `PressKey(ctx, key)` calls compile unchanged.
- iOS and Android: `GoHome(ctx)`.
- A call the platform lacks returns `ErrNotAvailableOnPlatform` before anything is sent, naming the alternative. Your own model can choose the new actions with both groundings, so it sees more tools; the tools it had send the same requests as v0.3.1, as does every existing call.
- `ErrInstructionFailed` names the step and the reason, as TypeScript does: `Instruction failed: "<text>". <reason> See <link>`. The uncertain-action message says "The step deadline passed". Your own model choosing `open_url` with a deep link on Web gets the `OpenURL` wording.

## Python 0.3.0 (2026-11-12)

- Early access: more exact actions on Web, iOS and Android, as in TypeScript 0.5.0. `double_tap(at)` and `long_press(at, duration=None)` return the point; `duration` is seconds, 0.001 to 5 in whole milliseconds, 1.5 by default. `drag(start, end)` presses, moves and releases.
- Web: `type_focused(text, clear=True)` types into the field that already has focus and replaces its text unless `clear` is `False`. `press_key(key, modifiers=())` adds `"tab"`, `"escape"`, `"delete"`, `"space"`, the arrows, `"home"`, `"end"`, `"pageup"` and `"pagedown"`, and modifiers (`"ctrl"`, `"shift"`, `"alt"`, `"meta"`), with which a lowercase letter or digit works too. `Key` and `KeyModifier` are exported.
- iOS and Android: `go_home()`. `AsyncSession` has every new method.
- A call the platform lacks raises `NOT_AVAILABLE_ON_PLATFORM` before anything is sent, naming the alternative. Your own model can choose the new actions with both groundings, so it sees more tools; the tools it had send the same requests as 0.2.1, as does every existing call.
- `INSTRUCTION_FAILED` names the step and the reason, as TypeScript does: `Instruction failed: "<text>". <reason> See <link>`, and the progress line for a failed step on your own model ends with the reason. Your own model choosing `open_url` with a deep link on Web gets the `open_url()` wording.

## 0.4.1 (2026-11-12)

- **Breaking for iOS exact actions (early access):** coordinates are now screenshot pixels on every platform. On iOS, `tap`, `type`, `swipe`'s `from`, `locate`, `screenSize` and the points `tap` and `type` return used the screen's points (440 × 956 on an iPhone whose screenshots are 1320 × 2868); they now use the screenshot's pixels, and Verify converts them to points for you. A script that passed iOS points must pass screenshot pixels instead: multiply by the screenshot's width over 0.4.0's `screenSize()` width (3 on that iPhone). Android and Web coordinates are unchanged, because their screenshots already match the screen.
- A point outside the screenshot is refused with `INVALID_ARGUMENT` before any action is sent, and the message names the valid range. The first call in a session that takes or returns a point reads the screen size once (on iOS, plus one screenshot), and later calls reuse it. Before refusing a point, Verify reads the size again, so a rotated device or a resized Web viewport doesn't get a valid point refused. On Android and Web, if the size can't be read, the action is sent as in 0.4.0; on iOS the call fails, because the scale is needed. Calls by description send the same requests as 0.4.0 on Android and Web.
- `locate()` keeps an off-screen match outside `screenSize()` instead of moving it to the edge, so you can tell it is off screen, and an action at it is refused.
- `instruction()` and `validation()` on your own model are unchanged: the model still sees screenshots, and Verify still maps its answers to the device.
- Docs: one coordinate rule in the same words for TypeScript, Python and Go, in the README, `api.md`, the web and mobile guides, `agents.md` and `llms.txt`. Web coordinates are screenshot pixels, which are CSS pixels at the default device scale factor of 1.

## Go 0.3.1 (2026-11-12)

Published as the `go/v0.3.1` tag.

- **Breaking for iOS exact actions (early access):** coordinates are now screenshot pixels on every platform, as in TypeScript 0.4.1. On iOS, `Tap`, `Type`, `Swipe`'s `From`, `Locate`, `ScreenSize` and the points `Tap` and `Type` return used the screen's points; they now use the screenshot's pixels, and Verify converts them to points for you. Android and Web coordinates are unchanged.
- A point outside the screenshot returns `ErrInvalidArgument` before any action is sent, naming the valid range, after Verify reads the size again in case the screen rotated. The screen size is read once per session. On Android and Web a failed size read skips the check and sends the action as before; on iOS it returns the error.
- README: the same coordinate rule as TypeScript and Python.

## Python 0.2.1 (2026-11-12)

- **Breaking for iOS exact actions (early access):** coordinates are now screenshot pixels on every platform, as in TypeScript 0.4.1. On iOS, `tap`, `type`, `swipe`'s `from_`, `locate`, `screen_size` and the points `tap` and `type` return used the screen's points; they now use the screenshot's pixels, and Verify converts them to points for you. Android and Web coordinates are unchanged. `AsyncSession` behaves the same.
- A point outside the screenshot raises `INVALID_ARGUMENT` before any action is sent, naming the valid range, after Verify reads the size again in case the screen rotated. The screen size is read once per session. On Android and Web a failed size read skips the check and sends the action as before; on iOS it raises.
- README: the same coordinate rule as TypeScript and Go.

## 0.4.0 (2026-11-11)

- Early access: run `instruction()` and `validation()` on your own model. `open('ios', { model: 'anthropic/claude-sonnet-5-5' })` runs every step on Claude with the key from `ANTHROPIC_API_KEY`; a step's `{ model }` overrides it. Built-in providers: Anthropic, OpenAI, Google, OpenRouter, Groq, Cerebras, xAI and Ollama, each reading its usual key variable; `anthropic/` and `openai/` also honour `ANTHROPIC_BASE_URL` and `OPENAI_BASE_URL` for proxies and gateways. `{ id, baseURL, apiKey, headers }` reaches any OpenAI-compatible endpoint, with the key taken only from `apiKey`. Your model names elements and Revyl's grounding model finds them. `StepResult.model` reports turns and tokens. Revyl's agent remains the default.
- Custom agents: `localAgent({ model, grounding, maxTurns, modelTimeout })` with the exported `anthropic()` and `openaiCompatible()` adapters, or your own `ModelAdapter`, passed as `{ agent }`.
- New errors `MODEL_KEY_MISSING` (thrown before any session starts) and `MODEL_ERROR`, whose messages name the next step for a rejected key, an unknown model, a rate limit, or a model without image input or tool calls.
- Early access: exact device actions on Web, iOS and Android: `tap`, `type`, `swipe`, `pressKey`, `back` (Web and Android), `openUrl`, `launchApp` (iOS and Android), `locate` and `screenSize`, by device coordinates or a described target. A call a platform doesn't support throws `NOT_AVAILABLE_ON_PLATFORM` naming the alternative. `swipe` directions are finger motion on every platform, so `'up'` scrolls content down; on Web, Verify sends Revyl the matching page direction.
- Fix healthy sessions failing with `SESSION_ENDED` right after a step was accepted. Revyl can answer the first `step_status` polls with 404 "Live step not found" while it is still listing the step's run; Verify now keeps polling for about 10 seconds. If the step still can't be found, it raises `STEP_FAILED` naming the step and leaves the session open, because the step may still be running. Other 404s still raise `SESSION_ENDED`.
- `npx @revyl/verify init` writes an example that runs on a brand-new account. When you leave the app id empty for iOS or Android, the config targets the device's built-in Settings app by bundle id (`com.apple.Preferences` or `com.android.settings`), and the example opens About and checks the operating system version. It no longer writes a placeholder app id that failed with `CONFIG_INVALID`, and the generated config no longer reads `REVYL_APP_ID`.
- `init` asks iOS first and defaults to it instead of web.
- A Web target needs a Web app id: `init` with web and no `--app-id` writes no files, explains how to create the Web app in the dashboard or with `revyl app create --platform web`, and prints the `init` command to run next.
- `init`'s "Next" list names only commands that can pass: `node verify/example.mts`, and for Mac only once your organization has access.
- `init` writes the example as `verify/example.mts`, so `node verify/example.mts` runs as an ES module whether `package.json` says `"type": "commonjs"` (what `npm init -y` writes on npm 11), `"type": "module"`, or nothing. As `verify/example.ts` it failed with `Cannot use import statement outside a module` in a CommonJS project.
- `init --help` prints init's options instead of `Unknown option '--help'`.
- Add `verify login`, which signs in through the browser, and `verify logout`, which removes `~/.revyl/credentials.json`, so you don't need the Revyl CLI for either. `verify --help` explains that `init`, `login` and the first `open()` sign you in through the browser.
- Sign-in and missing-credential errors point to `npx @revyl/verify login` instead of the separately installed Revyl CLI.
- Classify the hosted refusal `computer_platform_at_capacity` (the computer already runs as many children of that platform as it can, such as a second Web child on a Mac) as `COMPUTER_LIMIT` with that `reason`. Earlier versions report it as `SESSION_BUSY`.
- Map Web runtime target errors on HTTP 409 (`target_not_found`, `stale_target` and similar) to `ACTION_FAILED` instead of `SESSION_BUSY`.
- Docs: a new "Use your own model" guide (`docs/own-model.md` in the package), exact-action sections with runnable scripts in the web and mobile guides, and the `examples/byo-model` project.
- Docs: a computer's lifetime is two hours from create, not 60 minutes; `expiresAt` / `expires_at` is the authoritative deadline.
- Docs: the Web page explains how to create the Web app, starting with the dashboard, and drops the note about Revyl turning Web off. Getting started describes the new `init` and how the Python and Go SDKs sign in. The Go README has a runnable iOS Settings example.
- Docs: Linux computers are no longer offered in the README, the package docs or the examples, and the README drops its Security and Telemetry sections (SECURITY.md is unchanged). `platform: 'linux'` still works; nothing is deprecated.

## Go 0.3.0 (2026-11-11)

Published as the `go/v0.3.0` tag.

- Early access: run `Instruction` and `Validation` on your own model, as in TypeScript 0.4.0. `verify.WithModel("anthropic/claude-sonnet-5-5")` on `Open` or on one step reads the provider's usual key variable. The eight providers, `ANTHROPIC_BASE_URL` and `OPENAI_BASE_URL` with or without `/v1`, and `verify.WithCustomModel(verify.CustomModel{...})` for any OpenAI-compatible endpoint. `StepResult.Model` reports turns and tokens, cached input included.
- Custom agents: `verify.WithAgent(verify.LocalAgent{...})` with `verify.Anthropic` and `verify.OpenAICompatible`, or your own `ModelAdapter`.
- New errors `ErrModelKeyMissing` (returned before any Revyl request) and `ErrModelError`, with the same next-step hints as TypeScript.
- Early access: exact device actions on Web, iOS and Android: `Tap`, `Type`, `Swipe`, `PressKey`, `Back` (Web and Android), `OpenURL`, `LaunchApp` (iOS and Android), `Locate` and `ScreenSize`, by `verify.Point` or `verify.Element("...")`. They take a `context.Context`, and one cut off by its deadline returns `ErrActionUncertain`. `Swipe` directions are finger motion on every platform, so `SwipeUp` scrolls content down; on Web, Verify sends Revyl the matching page direction.
- `Open`, `Instruction` and `Validation` now take option values (`OpenOption`, `StepOption`, `ValidationOption`). Existing `OpenOptions{...}`, `StepOptions{...}` and `ValidationOptions{...}` literals still compile; a call that spread a `[]OpenOptions`, `[]StepOptions` or `[]ValidationOptions` slice with `...` must pass the options one by one.
- Map Web runtime target errors on HTTP 409 (`target_not_found`, `stale_target` and similar) to `ErrActionFailed` instead of `ErrSessionBusy`.
- Same fix as 0.4.0: a `step_status` 404 "Live step not found" right after a step was accepted is retried for about 10 seconds and then returns `ErrStepFailed`, instead of `ErrSessionEnded`. The session stays open.
- Classify the hosted refusal `computer_platform_at_capacity` as `ErrComputerLimit` with that reason, like 0.4.0.
- Computer refusals name the Go methods and point to `Exec` instead of `exec()`, and `Navigate` on a computer is refused that way instead of suggesting `OpenURL`.
- README: a runnable iOS Settings quick start, how the Go SDK uses a login saved by the other SDKs, a computer's two-hour lifetime, and Linux computers are no longer offered (`verify.Linux` still works).

## Python 0.2.0 (2026-11-11)

- Early access: run `instruction()` and `validation()` on your own model, as in TypeScript 0.4.0. `open(target, model="anthropic/claude-sonnet-5-5")` runs every step on it with the key from the provider's usual variable, and a step's `model=` overrides it. The eight providers, `ANTHROPIC_BASE_URL` and `OPENAI_BASE_URL` with or without `/v1`, and `CustomModel(id, base_url, api_key, headers, provider, grounding)` for any OpenAI-compatible endpoint. Works on the sync and asyncio APIs. `StepResult.model` reports turns and tokens, cached input included.
- Custom agents: `local_agent(model, grounding=, max_turns=, model_timeout=, max_image_side=)` with `anthropic()` and `openai_compatible()`, or your own `ModelAdapter`, passed as `agent=`.
- New error codes `MODEL_KEY_MISSING` (raised before any Revyl request) and `MODEL_ERROR`, with the same next-step hints as TypeScript.
- Early access: exact device actions on Web, iOS and Android, on `Session` and `AsyncSession`: `tap`, `type`, `swipe`, `press_key`, `back` (Web and Android), `open_url`, `launch_app` (iOS and Android), `locate` and `screen_size`, by `Point(x, y)` or a described target. `swipe` directions are finger motion on every platform, so `"up"` scrolls content down; on Web, Verify sends Revyl the matching page direction.
- Map Web runtime target errors on HTTP 409 (`target_not_found`, `stale_target` and similar) to `ACTION_FAILED` instead of `SESSION_BUSY`.
- Same fix as 0.4.0: a `step_status` 404 "Live step not found" right after a step was accepted is retried for about 10 seconds and then raises `STEP_FAILED`, instead of `SESSION_ENDED`. The session stays open.
- Classify the hosted refusal `computer_platform_at_capacity` as `COMPUTER_LIMIT` with that `reason`, like 0.4.0.
- `navigate()` on a computer raises `NOT_AVAILABLE_ON_PLATFORM` pointing to `exec()` and file operations, like the other device calls, instead of suggesting `open_url()`.
- Print progress to stderr by default, like TypeScript: `[verify] <platform>: …` lines with the session link as soon as it is known, `ready`, and each instruction or validation's outcome and duration. Step text is not printed. Pass `log=False` to turn the lines off, or `log=callback` to receive them. An explicit `log=None` now means the default.
- README: a computer's two-hour lifetime, and Linux computers are no longer offered (`Target(platform="linux")` still works).

## 0.3.2 (2026-11-11)

- Fix `npx @revyl/verify init` in pnpm projects: it now runs `pnpm add -D`. pnpm 9 and 10 rejected `--dev`, and pnpm 12 read it as "install only devDependencies", saved Verify under `dependencies` without installing it, and removed the project's other dependencies from `node_modules`.
- Fix `init` in Yarn projects: Yarn 3 and 4 get `--mode=skip-build` (the old `skip-builds` was rejected), Yarn 1 gets `--ignore-scripts`, and Yarn 2 gets a plain `add --dev`.
- `init` passes your environment to the package manager, so Corepack, proxy, registry and npm configuration variables reach the install.
- Add a `default` condition to the package exports of `@revyl/verify` and `revyl-verify`, so `verify.config.ts` loads in Yarn Plug'n'Play projects and CommonJS `require('@revyl/verify')` resolves through Node.js require(esm) on Node.js 22.12 and later.
- The `verify` CLI exits with `Verify needs Node.js 22.18 or later` on older Node.js instead of running `init` and writing a script that Node cannot load.

## Python 0.1.0 (2026-11-06)

First PyPI release of `revyl-verify` (import `revyl_verify`, Python ≥3.10), published from the `py/v0.1.0` tag with PyPI trusted publishing and attestations.

- Includes the Python surface described under 0.3.0 below: typed sync and asyncio sessions, `bundle_id` mobile targets, web and mobile instructions and validations, screenshots, encoded (`argv_b64`/`path_b64`) computer operations, hosted child sessions, `attach()` and `current_computer()`.
- Sign in automatically on the first interactive `open()`, `attach()` or `current_computer()` call through the Revyl browser approval flow, saving the login to `~/.revyl/credentials.json` for the Revyl CLI and other SDKs. Non-interactive runs and `CI` stay key-only and never open a browser.
- Verified live on production: the iOS Settings quickstart (`bundle_id="com.apple.Preferences"`) through a first-run browser sign-in, and a Mac `exec`/file round trip, from the built wheel in a clean virtual environment.

## 0.3.1 (2026-11-03)

- Docs: runnable `.mts` quickstart uses the built-in iOS Settings app, explains how to target an uploaded app with `appId`, clarifies that the Python SDK is not published to PyPI yet, and documents Web availability requirements.

## 0.3.0 (2026-10-31)

- Sign in automatically on the first interactive `open()`, `attach()`, or `currentComputer()` call using the Revyl CLI browser-approval flow; CI remains key-only and browser-free.
- Make `npx @revyl/verify init` install Verify, scaffold a project, sign in through the Revyl CLI browser approval flow when needed, and print the example command. Non-interactive runs use `REVYL_API_KEY` without prompting or opening a browser.
- Add `currentComputer()`, Python `current_computer()` / `async_current_computer()`, and Go `CurrentComputer` to attach non-owning to `REVYL_COMPUTER_ID`, with explicit ownership opt-in and a typed error when no current computer is configured.
- Add explicit non-owning computer attachment with `stopOnClose: false`, Python `stop_on_close=False`, and Go `OpenOptions.StopOnClose`. Closing these attachments still cleans up hosted children but leaves the computer running for its owner to release; the default remains owning.

- Removed environment overrides.

- **Breaking wire change:** encode computer-operation arguments as `argv_b64` and file paths as `path_b64` using padded URL-safe base64 of UTF-8, without changing public APIs, argument boundaries, or existing stdin/data fields. Verify 0.3.0 requires the encoded-only backend, which is already live on revyl.ai; no plaintext fallback or automatic replay is provided.

- Classify HTTP 403 responses with a `text/html` content type and nonempty `cf-ray` as `EDGE_BLOCKED` across TypeScript, Go and Python, unless the body is syntactically valid JSON. Preserve origin authentication errors, omit response content from edge-block messages, and do not retry blocked requests.

- Map hosted Web navigation `request_timeout` and `protocol_error` responses to `ACTION_UNCERTAIN` with safe reasons and HTTP status. Timeout messages explain that navigation may still commit and the session remains open; Verify never replays it.

- Treat ordinary Web `409 web_runtime_unavailable` admission refusals as definite pre-dispatch failures: preserve `API_ERROR` plus safe reason/status details and do not send a stop request. Allocated or otherwise uncertain Web failures retain cleanup.

- Bound parent computer cleanup's child phase to five seconds so slow child stops cannot prevent requesting parent release. Recognize `web_runtime_not_configured` as a definite hosted refusal, reject reports without a known session ID locally, preserve safe TypeScript startup diagnostics, and keep the original TypeScript `Session` interface compatible through the extended `OpenedSession` interface.

- Add public computer attachment, computer-hosted child sessions and deterministic Web navigation in TypeScript, Go and Python. Child sessions reuse the parent's authenticated client and expire with it; parent close attempts bounded child cleanup before requesting computer release. Initial hosted Web builds remain HTTPS; localhost is reached by navigation after start, subject to runtime availability.
- Preserve typed server refusal reasons and HTTP status alongside existing error codes, including Web `web_runtime_unavailable`, computer `computer_limit` and `runtime_unavailable`, without replaying starts or navigation.

- Preserve Python startup session identity, viewer links and separate cleanup outcomes on typed errors; add optional lifecycle logging to sync/async opening. Clean up identifiable malformed or uncertain starts, interrupt cancelled async startup, validate device stop acknowledgments, and preserve original failures when cleanup also fails.

- Prepare Python SDK 0.1.0 (`revyl-verify`, import `revyl_verify`) for Python ≥3.10, with typed sync and thread-adapted async sessions, seconds-based timeouts, web/mobile steps and early-access computer operations. Include fake-server coverage, wheel/sdist checks and an isolated installed-wheel smoke; Python has not been published or verified live. Its independent `py/v*` release workflow validates without publishing on dispatch, skips exact published versions, and requires administrator-enabled, protected-environment PyPI trusted publishing for new tag releases.

- Add the source-free `revyl-verify` npm alias with matching API, TypeScript types and CLI, pinned to the exact `@revyl/verify` version. Validate and pack both packages; optional CI publication checks each version independently and publishes the scoped package before the alias.
- Add a standard-library-only Go SDK for web, iOS, Android, and early-access Mac and Linux computers. Computer commands, binary files, process handles, screenshots, recording metadata, and confirmed-release cleanup require computer access through support@revyl.ai. Capacity refusals have a distinct `COMPUTER_LIMIT` code; no start or operation is automatically replayed.

## 0.2.0 (2026-10-27)

Prepared for release; see npm for publication status.

- Enable Linux named and inline computer targets with the shared Mac command, file, process, screenshot, and confirmed-release cleanup surface. Both operating systems remain early access; contact support@revyl.ai for access.
- Add `COMPUTER_LIMIT` for queued work (including iOS) or concurrency admission refusals, without retrying or stopping a definitely refused start. Preserve `SESSION_BUSY` for operation limits.
- Explain the 120-second unclaimed-start failure without shortening the default 10-minute start timeout.
- Expose optional `expiresAt` and bound operation/screenshot observation by the hard 60-minute lifetime from create, while keeping explicit close possible.
- Add computer `recording()` metadata retrieval after terminal state and confirmed release, including after close. Missing recordings return null; signed URLs remain private, with no automatic waiting or download.
- Keep Linux CLI init intentionally unavailable; use inline targets or config entries. Computer instruction/validation remain locally unavailable.
- Observe mobile first-screen content best-effort for up to 10 seconds after connection/launch, without pretending the runtime provides rendered-readiness guarantees. Generated mobile examples begin with an instruction to wait for the first screen before validation.
- Retry structured computer screen-not-ready responses with bounded backoff during the fixed startup window; do not replay mutations or unrelated failures.
- Skip CI publication when the exact version is already on npm, require explicit administrator opt-in for new CI publications, fail closed on registry lookup errors, and document manual Mac publication, optional trusted publishing, and independent Go module tags.

Regression validation uses fake API responses. The [end-to-end record](https://github.com/RevylAI/verify/blob/v0.2.0/packages/verify/docs/end-to-end.md) distinguishes baseline live runs from startup fixes still awaiting live re-verification.

## 0.1.0 (2026-10-26)

Published manually from a maintainer's Mac without provenance.

- Open Revyl cloud web browsers, iOS simulators, and Android emulators from TypeScript.
- Run natural-language instruction and validation steps, with typed failures and optional soft validation results.
- Save screenshots, share session links, and close sessions explicitly or during best-effort process cleanup.
- Configure named targets and initialize a script with the `verify` or `revyl-verify` command.
- Use environment credentials or an existing Revyl CLI login, with documentation included in the package.
- Include **early-access Mac computers** for commands, binary files, process handles, screenshots, and confirmed-release cleanup. Ask support@revyl.ai about access.
- Reserve Linux target types and document the future contract; opening Linux is not available in this release.

Requires Node.js 22.18 or later and a Revyl account. There is no bundled test runner or step replay. Mac operations remain covered by source-aligned fake-API tests; the attempted live start never reached active, so it did not prove any operation or confirmed cleanup.
