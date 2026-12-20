# Mac computers

Verify opens a Revyl cloud macOS computer for commands, files, processes, screenshots, and clicks and keys on its screen. It does not open an assigned physical computer. Mac computers are available to organizations on a current paid Revyl plan. If yours can't start one, ask [support@revyl.ai](mailto:support@revyl.ai).

```bash
export REVYL_API_KEY=...
npx @revyl/verify init --platform mac
node verify/example.mts
```

`init` installs the package and checks credentials. Running the script starts a paid computer. No app id, build, device selector, image selector, or local Mac is needed. The generated script checks commands and a file round trip without agent steps.

Installed tools, paths, resources, and desktop dimensions are not fixed SDK guarantees.

Three guides cover what this page only summarizes:

- [Check a Mac's screen with its own model](guides/mac-model-checks.md): `validation()` and `extract()` on a Mac opened with `inference: true`.
- [Test an iOS or Web app inside an inference Mac](guides/apps-inside-an-inference-mac.md): app sessions whose steps run on the Mac's model first.
- [Keep a Mac between runs](guides/persistent-computers.md): persistent computers and snapshots, with use cases, what is kept, lifetimes and cleanup.

## Commands and files

```ts
import { open } from '@revyl/verify';

const computer = await open({ platform: 'mac', startTimeout: 600_000 });
try {
  const result = await computer.exec(['uname', '-s']);
  console.log(result.stdout);
  await computer.writeFile('hello.txt', 'Hello!\n');
  const bytes = await computer.readFile('hello.txt');
  console.log(bytes.toString('utf8'));
  console.log(await computer.stat('hello.txt'));
  await computer.screenshot({ path: '.verify/mac.png' });
} finally {
  await computer.close();
}
```

| Call | Result |
| --- | --- |
| `exec(argv: string[], { timeout?, stdin?, check? }?)` | `{ exitCode: number, stdout: string, stderr: string, outputTruncated: boolean, stdoutByteCount?: number, stderrByteCount?: number }`. Output strings are UTF-8 decoded. Revyl keeps the first 1 MiB of stdout and stderr combined; `outputTruncated` is `true` when it cut the rest, and `stdoutByteCount`/`stderrByteCount` are how many bytes the command wrote to each stream, when Revyl says. On older Revyl backends, which don't say, `outputTruncated` is `true` when exactly 1 MiB came back. Nonzero exit throws `COMMAND_FAILED` unless `check: false`. |
| `readFile(path, { timeout? }?)` | A `Buffer` with the whole file, up to 1 GiB. Use this for exact binary bytes. A file over 1 MiB comes through Revyl's file transfer API (see [Large files](#large-files)). |
| `writeFile(path, data: string \| Uint8Array, { timeout? }?)` | `void`. Strings are UTF-8 encoded. Writes up to 1 GiB; more than 64 KiB goes through Revyl's file transfer API (see [Large files](#large-files)). |
| `stat(path, { timeout? }?)` | `{ kind: 'file' \| 'directory', size: number }`, with size in bytes. |
| `processes({ timeout? }?)` | Up to 64 `{ id: string, state: 'running' \| 'exited', exitCode?: number }` entries from commands on this computer. |
| `terminate(id, { timeout? }?)` | `void` after confirmed termination. Use an id from `processes()`, not an operating-system PID. |
| `screenshot({ path? }?)` | PNG `Uint8Array`; optionally saves it locally. |
| `extend(timeoutMs)` | `void`. Keeps the computer running at least `timeoutMs` (whole seconds) from now, up to Revyl's maximum after create (24 hours today). |

`exec` takes structured argv, not a shell line. For shell syntax, explicitly invoke a shell, such as `['/bin/sh', '-c', 'printf hello']`. Never interpolate untrusted input into shell text. `stdin` accepts a string or `Uint8Array`. At most 64 arguments and 16,384 UTF-8 argv plus stdin bytes are allowed. Revyl keeps only the first 1 MiB of combined stdout/stderr; the command still runs to completion. Commands are synchronous at the library boundary; there is no interactive terminal or background-process creation API.

Paths are relative to the computer's workspace: no leading slash, empty components, `.` or `..`, backslashes, colons, or control characters. A path is at most 1,024 UTF-8 bytes. File calls don't expand `~`, so write `notes.txt`, not `~/notes.txt`, and they refuse absolute paths such as `/Users/computer/Desktop/notes.txt`.

**Where the workspace is.** The workspace is `/Users/computer/workspace`, and commands run with `$HOME` set to it, so in `exec` `~/notes.txt` and `$HOME/notes.txt` are the file `writeFile('notes.txt', …)` wrote. The Desktop and Downloads folders are `/Users/computer/Desktop` and `/Users/computer/Downloads`, outside the workspace. To put a file there, write it into the workspace and move it with a command: `exec(['mv', 'notes.txt', '/Users/computer/Desktop/'])`. To make a directory, run a command such as `['mkdir', '-p', 'output']` before writing into it. There is no recursive sync API. To keep the whole disk between runs, use a [persistent computer](#persistent-computers-and-snapshots).

### Large files

`writeFile()` with more than 64 KiB, and `readFile()` of a file over 1 MiB, move the bytes the way `revyl computer upload` and `revyl computer download` do: through a short-lived storage URL Revyl hands out, while the computer copies them with `curl` in an ordinary command, so a transfer can run beside your other commands. Each file can be up to 1 GiB, and is held in memory. Smaller data goes through the same single operation as before, so small files are exactly as fast as they were. When a read returns exactly 1 MiB, Verify checks the file's size with `stat()` before deciding to transfer the rest.

A large write replaces the file only once every byte has arrived and its size matches. A large read checks that the bytes it received match the file's size, then deletes Revyl's staged copy; storage expires a copy a failed delete leaves after about a day. Verify sends storage requests without your API key and never logs or reports the storage URL. A transfer waits up to 10 minutes, or for `timeout` when you pass one, within the computer's remaining lifetime; Revyl bounds the copy inside the computer at 5 minutes.

| What happened | Error |
| --- | --- |
| Nothing at the path (`not_found`) | `NOT_FOUND` |
| The computer refused the path, it isn't a regular file, or it couldn't be written (`access_denied`, `not_a_file`, `write_failed`) | `ACCESS_DENIED` |
| More than 1 GiB (`too_large`) | `INVALID_ARGUMENT` |
| Storage refused or was unreachable, or the size didn't match (`transfer_failed`, `size_mismatch`); the file is unchanged, so it's safe to try again | `API_ERROR` |
| The copy inside the computer took over 5 minutes (`timed_out`), or a read stopped waiting | `TIMEOUT` |
| A write lost track of the copy after Revyl accepted it (it stopped waiting, or reading the transfer's status failed), or its outcome is unknown; check the file before you write it again | `ACTION_UNCERTAIN` |
| The Revyl backend has no file transfer API; nothing was transferred, and data within 64 KiB written or 1 MiB read still works | `NOT_AVAILABLE_ON_PLATFORM`, reason `file_transfer_unsupported` |

### Timeouts and lifetime

Operation `timeout` is milliseconds, defaults to 30,000, and must be an integer from 1 to 300,000. It is also bounded by the run's remaining lifetime. A computer has a hard lifetime **from create**, not from readiness or last activity: 2 hours by default, or longer with `timeoutMs` on the target (whole seconds, at least 60000). Revyl sets the maximum, 24 hours today; a longer `timeoutMs` throws `NOT_AVAILABLE_ON_PLATFORM` with reason `lifetime_unsupported` and a message naming the longest it accepts. `extend(timeoutMs)` keeps a running computer going at least that long from now, up to Revyl's maximum after create, and updates `expiresAt`; it never shortens the lifetime, so retrying is safe. Lifetimes over 2 hours can be refused with `COMPUTER_LIMIT` (`computer_long_limit`: at most 2 such computers per organization at once) or `NOT_AVAILABLE_ON_PLATFORM` (no host can run that long, or the host can't extend). `expiresAt` is authoritative; `idleTimeoutSeconds` and the agent `stepTimeout` do not configure computer lifetime or commands. `expiresAt` is a `Date` when the API returns `expires_at`, and otherwise undefined (including on devices and older APIs). Verify refuses new operations after that deadline and bounds operation/screenshot observation by it; expiry does not prevent explicit close or recording retrieval. Revyl allows at most 256 operations per run.

## Screen

**Early access**, since TypeScript 0.6.0, Python 0.4.0 and Go v0.5.0. A script can click, type and press keys on the computer's screen, at points it reads off `screenshot()` or at elements it describes:

```ts
import { open } from '@revyl/verify';

const computer = await open({ platform: 'mac', startTimeout: 600_000 });
try {
  await computer.writeFile('notes.txt', 'Notes\n');
  await computer.exec(['open', '-a', 'TextEdit', 'notes.txt']);   // exec runs in the workspace
  await new Promise((resolve) => setTimeout(resolve, 3_000));      // let the window open
  await computer.screenshot({ path: '.verify/mac.png' });           // open it and find the text
  await computer.type({ target: 'the white text area of the TextEdit window' }, 'First line\nSecond line');  // clicks, selects all, types; check the point it returns
  await computer.typeFocused('\nThird line', { clear: false });     // types where the cursor already is
  await computer.screenshot({ path: '.verify/mac-after.png' });
} finally {
  await computer.close();
}
const recording = await computer.recording();                     // waits until Revyl has saved the video
```

| Call | What it does |
| --- | --- |
| `screenshot({ path? })` | A PNG of the whole screen. Its pixels are the coordinates the other calls take |
| `screenSize()` | The screenshot's `{ width, height }`: x is 0 to width - 1, y is 0 to height - 1 |
| `tap({ x, y })` | Clicks the point with the left button and resolves with it. Whole numbers from the top-left corner of the screenshot |
| `tap({ target })` | Revyl finds the described element on a fresh screenshot, clicks it, and resolves with the point it clicked, in screenshot pixels. The description is 1 to 500 characters. Takes several seconds |
| `type({ target }, text, { clear })` | The way to type: clicks the described field (or a point `{ x, y }`), selects its text with Command+A unless `clear` is `false`, then types, so the text replaces what was there. Resolves with the point clicked. The same limits on text as `typeFocused` |
| `typeFocused(text, { clear: false })` | Types the text where the cursor is, in the app that has focus. `{ clear: false }` is required, because Verify doesn't clear anything first: to replace text, select it with `pressKey('a', { modifiers: ['meta'] })` and type over it. Up to 16,384 characters, including line breaks (`\n`) and tabs (`\t`); other control characters are refused before anything is typed. Long text goes in pieces of up to 500 characters, in order |
| `pressKey(key, { modifiers })` | Presses a key: `'enter'`, `'backspace'`, `'tab'`, `'escape'`, `'delete'`, `'space'`, `'arrowup'`, `'arrowdown'`, `'arrowleft'`, `'arrowright'`, `'home'`, `'end'`, `'pageup'` or `'pagedown'`, with up to four `modifiers`: `'meta'` (Command), `'ctrl'`, `'alt'` (Option) and `'shift'`. With modifiers a lowercase letter or digit works too, so Command+A is `pressKey('a', { modifiers: ['meta'] })`. Any other key, punctuation such as `,` included, and `'cmd'` as a modifier throw `INVALID_ARGUMENT` before anything is sent, so reach a shortcut like Command+, through the app's menu, and type punctuation with `typeFocused(text, { clear: false })` or `type()`, which replaces the field's text. On Web the shortcut key is `'ctrl'` instead |

`locate()` isn't available on computers, because Revyl can't find a point there without clicking it; `tap({ target })` returns the point it clicked instead. `doubleTap`, `longPress`, `swipe`, `drag`, `back`, `goHome`, `openUrl` and `launchApp` aren't available on computers either, and a description works only in `tap` and `type`. They throw `NOT_AVAILABLE_ON_PLATFORM` before anything is sent; open apps and files with `exec()`, such as `exec(['open', '-a', 'TextEdit', 'notes.txt'])`. For TextEdit, open a file rather than the bare app: opened without a file, it may show a file picker instead of a document. Verify has no hover: its screen calls never move the pointer without clicking.

### Described clicks

```ts
const point = await computer.tap({ target: 'the Help menu in the menu bar' });   // several seconds
await computer.screenshot({ path: '.verify/help.png' });                       // check what it clicked
```

A described click takes several seconds, because Revyl takes a screenshot and finds the element first. It can pick a look-alike, and when the target isn't on the screen it can still click something else instead of failing. So check the point it returns or take a screenshot afterwards, and for anything that's hard to undo, read the point off `screenshot()` and use `tap({ x, y })`.

### Behaviour and errors

Each call returns when Revyl has accepted the action, not when the app has finished reacting, so take a screenshot before you rely on what changed. Verify never repeats a screen action, with one exception: when Revyl answers `screen_starting`, nothing happened, so Verify waits as long as Revyl asks and tries again, for up to 30 seconds. Window positions and the desktop size aren't fixed, so for a script that runs unattended, run it once up to the screenshot, read the points off that image, and then write them into the script.

A script that controls the screen keeps control for 120 seconds after its last action. During that time a teammate can't take control of the screen in the Revyl viewer. The other way round, while someone controls the screen in the viewer, the script's actions throw `SESSION_BUSY`.

| What happened | Error | What to do |
| --- | --- | --- |
| A point past the screen's edge (`screen_point_outside`), or a negative or fractional one | `INVALID_ARGUMENT`, and nothing was clicked | The message names the valid range |
| `typeFocused` without `{ clear: false }`, or `type` or `typeFocused` with control characters other than `\n` and `\t`, or with more than 16,384 characters | `INVALID_ARGUMENT` before anything is sent | The message says how to fix the call |
| The computer can't type some of the characters (`screen_text_unsupported`) | `INVALID_ARGUMENT`, and nothing was typed | Type those characters another way, such as writing a file with `writeFile` |
| Someone controls the screen in the viewer (`screen_control_held`) | `SESSION_BUSY`, and nothing happened | Try again after they release it; control frees itself after 2 minutes without input |
| Control of the screen changed hands before the action was sent (`screen_control_lost`) | `SESSION_BUSY`, and nothing happened | Try again; if someone controls the screen in the viewer, wait until they release it |
| The computer refused a click at a point (`invalid_request` on `tap({ x, y })`), as when the point is no longer on its screen after its display size changed | `INVALID_ARGUMENT`, and nothing was clicked | Take a new screenshot and pick the point from it |
| The computer refused typing or a key (`invalid_request`) | `INVALID_ARGUMENT`; part of it may have run | Take a `screenshot()` before you try again |
| The computer can't press that key (`screen_key_unsupported`) | `INVALID_ARGUMENT`, and nothing was pressed | Use a key `pressKey` lists, or `typeFocused` for a printable character |
| The screen is still starting (`screen_starting`) for more than 30 seconds | `SESSION_BUSY`, and nothing happened | Try again after the number of seconds the message names |
| Revyl didn't find the described target (`screen_target_not_found`) | `ACTION_FAILED`, and nothing was clicked | Take a screenshot and pass a point to `tap({ x, y })`, or describe the element differently |
| Revyl couldn't look the target up just then (`screen_target_unavailable`) | `API_ERROR`, and nothing was clicked | It is safe to try again |
| The backend doesn't have described clicks yet (`invalid_request` on a described tap) | `NOT_AVAILABLE_ON_PLATFORM`, and nothing was clicked | Pass a point to `tap({ x, y })` |
| Revyl can't confirm the action (`screen_input_uncertain`, `screen_unavailable`, `screen_input_unavailable` or `owner_unavailable`, any other HTTP 5xx, or no answer at all) | `ACTION_UNCERTAIN` | It may have happened. Take a `screenshot()` before you do it again |
| The API key may not control the screen (HTTP 403) | `AUTH_REJECTED` | The key's owner needs the Member role or above. CI runner keys can't control the screen yet |
| Revyl couldn't check the key (HTTP 503 `authentication_unavailable`) | `API_ERROR`, and nothing happened | It is safe to try again |

When long text fails part way, the error says how many characters were certainly typed and whether the piece that failed may have been typed, counting characters as Unicode code points, so an emoji is one. Every other refusal names its reason and what to do next, such as starting a new computer after `run_closed`.

## Checks on the Mac's own model

**New in TypeScript 0.8.0, Python 0.6.0 and Go v0.7.0.** Open a Mac with `inference: true` and it runs on a Revyl Mac that has its own vision model. Then `validation(text, { soft? })` checks a statement against its screen and `extract(text)` reads a value off it, returning a `StepResult` with the value in `value`. The Mac's model answers both, usually in 2 to 3 seconds, and `engine` on the result is `'local'`:

```ts
const mac = await open({ platform: 'mac', inference: true });
try {
  await mac.validation('The Dock is visible at the bottom of the screen');
  const date = await mac.extract('the date at the right end of the menu bar');
  console.log(date.value);
} finally {
  await mac.close();
}
```

- **Cost.** Steps on a computer have no per-step fee, and these run only on the Mac's own model, so they carry no inference charge. You pay the Mac's minutes, as for any computer.
- **Availability.** Local inference comes with paid Revyl plans. Opening a Mac with `inference` throws `NOT_AVAILABLE_ON_PLATFORM` with reason `inference_not_enabled` when your organization isn't on one (upgrade its plan to use it), and `inference_unavailable` when no Mac with a model is free right now; nothing is started either way. Linux computers don't take `inference`.
- **`computer.inference`** is `'ready'`, `'unavailable'` or `'unknown'`: whether the Mac's model answered when Verify last read the computer's report, at open and on each `report()`. It is `undefined` on a computer opened without inference.
- **Results.** A false statement throws `VALIDATION_FAILED` unless `soft: true`. An answer the model can't confirm is never a pass: it throws `STEP_FAILED` with the model's reason, as does an `extract()` that finds nothing (`local_model_found_no_value`).
- **Refusals.** On a Mac opened without inference, or when its model stopped answering, both throw `NOT_AVAILABLE_ON_PLATFORM` (`step_engine_unavailable`) without running. The model answers one step at a time for the Mac and the app sessions inside it: when it stayed busy too long the step throws `SESSION_BUSY`, naming `step_engine_busy`, so run one step at a time per computer. While someone controls the screen in the viewer they throw `SESSION_BUSY` (`screen_control_held`).
- **`instruction()`** stays unavailable on computers. To click one thing by its description, use `tap({ target: 'the Save button' })`; to type into a field, use `type({ target: 'the search field' }, text)`.

The [Mac model guide](guides/mac-model-checks.md) has the Python and Go versions and more on writing steps the model can answer.

## Recording

To get a computer's screen recording, close it and then call `recording()` on the same object, in the same process:

```ts
await computer.close();
const recording = await computer.recording();   // { url, durationSeconds?, startedAt? } or null
```

Revyl saves the video a few seconds after the computer is released, so `recording()` waits: it asks every 5 seconds until the video is saved, for up to `timeoutMs` (`recording({ timeoutMs })`, 900000, 15 minutes, by default; 0 asks once). It returns `null` only when none was saved in that time. A check already under way when the time runs out can take up to 30 seconds more, so its answer isn't lost. Since 0.7.1; earlier versions returned `null` at once while the video was still uploading. On a computer that is still running it throws `SESSION_BUSY` saying to call `close()` first. `attach()` can't reopen a closed computer, so get the recording before your script exits; after that it is only in the session at `viewerUrl`. `durationSeconds` is a finite nonnegative number; `startedAt` is a `Date`. Missing or nullable optional fields are omitted. Verify doesn't download the video.

The HTTPS URL is signed and short-lived. Keep it private, including its query string; do not log or publish it. Call `recording()` again when a fresh URL is needed. The report carries no recording URL; `viewerUrl` remains a Revyl UI link, not a download URL. Web/mobile sessions reject `recording()` locally with `NOT_AVAILABLE_ON_PLATFORM`.

## Availability and errors

Mac computers are available to organizations on a current paid Revyl plan. A `503 runtime_unavailable` or typed `computer_not_enabled` becomes `NOT_AVAILABLE_ON_PLATFORM` with this availability guidance. When Revyl says Pro would unlock Macs for the organization (`computer_not_enabled` with `unlocks_with_card: true`, sent to Free-plan organizations), the error keeps `NOT_AVAILABLE_ON_PLATFORM` but has `reason: 'upgrade_required'` and says so: `Mac computers come with Pro, so Revyl refused this computer (computer_not_enabled, upgrade_required).`, followed by Revyl's upgrade offer and its HTTPS billing link when Revyl sends one (an owner or admin is asked to add a card; a member is asked to ask one of them), and otherwise by `Add a card in Revyl's billing settings to unlock them.` `openPersistent()` refuses the same way, without the session link. A `429 computer_limit` becomes `COMPUTER_LIMIT`: queued work (including iOS) or the concurrency limit can cause it, and the response does not identify which. Verify does not retry the create or send a stop after these definite admission refusals. `operation_limit` remains `SESSION_BUSY`. Availability is determined by the server.

The default `startTimeout` remains 600000 ms; override it explicitly if needed. An unclaimed start can transition to `failed` with `failure_reason: 'no_host'` after 120 seconds from create. Verify stops readiness polling and throws `SESSION_START_FAILED` with that context, then attempts bounded cleanup. This is not a 120-second timeout for every start: claimed guests may take longer. `device_limit` also yields `SESSION_START_FAILED`, with queued-work/concurrency context. A start timeout or unconfirmed close does not prove resources were released. Inspect the session and contact support rather than blindly repeating a start or stop.

`instruction()` throws `NOT_AVAILABLE_ON_PLATFORM` on computers without sending anything. `validation()` and `extract()` run on a Mac opened with `inference: true` and throw `NOT_AVAILABLE_ON_PLATFORM` (`step_engine_unavailable`) on other Macs; see [Checks on the Mac's own model](#checks-on-the-macs-own-model). Screenshots are supported, but screenshot readiness is separate from command readiness. For the screen, use the calls in [Screen](#screen). On web, iOS, and Android, shell/file/process methods throw `NOT_AVAILABLE_ON_PLATFORM`.

For the first 30 seconds after a computer becomes active, `screenshot()` retries exact structured `screen_unavailable` responses (HTTP 409 or 503) and `screen_starting` (HTTP 409). Backoff starts at 500 ms and doubles up to 2 seconds; the fixed window does not restart on each call. Cancellation, close, expiry, and the observation deadline still bound the wait. Exhausting that window yields `SESSION_BUSY` with a desktop-not-ready message, rather than requiring a caller sleep. Authentication failures, unrelated errors, malformed responses, and transport failures are not replayed. Commands and other mutations are never retried by this screenshot behavior.

Missing files and access denials throw `NOT_FOUND` and `ACCESS_DENIED`. An operation timeout with confirmed termination throws `TIMEOUT`. An operation whose timeout ran out while it was still waiting for the computer's other operations (a Mac that runs one command at a time, too many concurrent commands, or a file write waiting for running commands) never started, and throws `NOT_STARTED`: nothing ran, so retrying it with a longer timeout or after the running command ends is safe. Unconfirmed termination or execution throws `ACTION_UNCERTAIN`. Neither implies rollback. Execution outcome, evidence recording, and physical release are independent: an observed successful command can return its result while logging pending/failed report evidence. Do not repeat a mutation merely because its response was lost. Check the computer in Revyl before deciding what to do next. A command still running when you call `close()` on the same computer, or leave its `await using` block, throws `SESSION_ENDED`, saying `close()` stopped it, once `close()` has confirmed the computer's stop and release; if `close()` can't confirm them, the command throws `ACTION_UNCERTAIN`. See [errors.md](errors.md).

## Persistent computers and snapshots

A computer from `open()` is deleted when it closes. A persistent computer, which comes with paid Revyl plans, keeps it instead: `openPersistent(name, options?)` opens the Mac with that name, creating it if needed, and `close()` stops it and keeps its whole disk, so the next `openPersistent(name)` boots from it. Memory and running processes don't survive a stop. `saveSnapshot(computer, name)` saves a stopped computer's disk as a snapshot, `openPersistent(other, { fromSnapshot })` creates a new computer from it, and `listPersistent()`, `listSnapshots()`, `deletePersistent()` and `deleteSnapshot()` manage them. Without a paid plan, `openPersistent()` and `saveSnapshot()` throw `NOT_AVAILABLE_ON_PLATFORM` with reason `persistent_computers_not_enabled`; upgrade the organization's plan to use them.

```ts
import { openPersistent } from '@revyl/verify';

const mac = await openPersistent('ios-dev');
try {
  if ((await mac.exec(['test', '-f', '.setup-done'], { check: false })).exitCode !== 0) {
    await mac.exec(['/bin/zsh', '-lc', 'brew install swiftlint'], { timeout: 300_000 });
    await mac.writeFile('.setup-done', 'v1\n');
  }
} finally {
  await mac.close();   // stops it and keeps the disk
}
```

| Option of `openPersistent()` | Meaning |
| --- | --- |
| `os` | Only when this call creates the computer: `'macos'` (the default) or `'linux'` (since 0.9.5). An existing computer keeps the OS it was created with, and a copy must take its snapshot's computer's OS, otherwise `INVALID_ARGUMENT` |
| `fromSnapshot` | Only when this call creates the computer: start its disk as this snapshot's. `created` on the session says whether it did |
| `inference` | Only when this call creates the computer: run it on Macs with their own model, on every later start too. Copies from a snapshot don't inherit it |
| `withoutInference` | Start a stopped inference computer once without the model, when none is up. Needs a Revyl backend that offers it, otherwise `INVALID_ARGUMENT` |
| `timeoutMs` | This run's lifetime, as on `open()`: 2 hours by default, up to Revyl's maximum (24 hours today) |
| `startTimeout` | How long to wait until it is ready: 15 minutes by default, since a start from a snapshot restores the disk first |

Each run bills like any Mac, and saved disks and snapshots bill at $0.04 per GB-month while Revyl stores them. A few saves have an end, which `savedDiskExpiresAt` on list entries shows when Revyl reports one. An organization keeps at most 100 snapshots by default. `deletePersistent()` and `deleteSnapshot()` throw `NOT_FOUND` when nothing has that name or ID, including one already deleted.

**In CI, budget the waits.** The defaults add up: `openPersistent()` waits up to 15 minutes, `close()` up to 10 minutes for the save, `saveSnapshot()` up to 15 minutes and a copy's `openPersistent()` another 15. A job that times out first is killed before `finally` runs, so nothing closes. Set each wait so their sum, plus your commands, stays under the job's timeout; the [persistence guide](guides/persistent-computers.md#in-ci-a-timeout-budget) has a recipe.

The [persistence guide](guides/persistent-computers.md) covers what is kept and what isn't, use cases (a dev environment set up once, parallel copies from a snapshot, a browser that stays signed in, a long-running agent workspace), lifetimes, cleanup and every error.

## Lifecycle and transport

Use `attach(computerId)` to take cleanup ownership of an existing active computer without creating one. `computer.open(target)` starts Web and iOS children on a Mac. An iOS child takes `app: { bundleId }`, such as the built-in Settings app `'com.apple.Preferences'`, or an existing `app: { appId, buildId }` pair, and optional `device: { model, osVersion }`; a Web child takes an existing app/build pair. `launchApp(bundleId)` works in an iOS child. `computer.open()` returns an iOS child once its app's first screen has drawn, waiting up to 30 seconds for it ([mobile.md](mobile.md#steps)). A child inherits the parent's client and expiry. Parent close attempts child cleanup for at most five seconds before requesting computer release; the server also stops remaining children. See [the hosted API](api.md#computeropentarget) for arguments, localhost navigation, and cleanup semantics. These are app sessions, not natural-language control of the computer desktop itself.

Inside a Mac opened with `inference: true`, iOS and Web sessions run their validations, and instructions that are a single tap, on the Mac's own model first, with Revyl's hosted model as the fallback for every other step and for answers the Mac's model can't give. This is the default; pass `inference: false` to `computer.open()` to run a session on the hosted model only. `engine` on each step says which answered. Steps the Mac's model answers carry no inference charge, and app sessions inside a computer add no device minutes of their own. When the Mac's model isn't answering, the session's start throws `NOT_AVAILABLE_ON_PLATFORM` (`computer_local_inference_unavailable`). See [the guide](guides/apps-inside-an-inference-mac.md).

For a computer owned by another caller, such as a CI runner, use `attach(computerId, { stopOnClose: false })`. It is not registered for automatic cleanup. Explicit close still cancels pending child starts and closes hosted children within the five-second cleanup phase, but never sends a stop for the computer. The computer's owner is responsible for releasing it; a child-cleanup failure does not authorize stopping the parent.

Verify mints a session UUID, creates `/api/v1/computer-runs` with `os: 'macos'` for `platform: 'mac'`, then waits with `GET /computer-runs/{id}?wait_seconds=10`, which answers once the computer is active or has ended (or after 10 seconds), until `state: 'active'`, which means it is ready. It reads at most once every 2 seconds, so a backend that answers at once is polled as before. `starting` alone is not readiness. The public Mac target spelling is `mac`, not `macos`.

Each command is submitted once to `/computer-runs/{id}/operations` with its own UUID `request_id` and `Prefer: respond-async`. The operation id is UUIDv5 with the computer UUID as namespace and the request UUID string as name. A `202` response has JSON `null`; Verify reads the operation by id until it settles instead of submitting it again.

**Breaking wire change:** Verify 0.3.0 requires the encoded-only backend, which is already live on revyl.ai. Computer arguments use `argv_b64`, one padded URL-safe base64 string per UTF-8 argument, and file paths use `path_b64`; the request omits raw `argv` and `path`. Public APIs and decoded input limits are unchanged. Existing `stdin` and file `data` fields remain standard base64, and process commands are unchanged. This encoding is not encryption. Screenshot uses standard base64 PNG.

Verify bounds operation observation to the earlier of 310 seconds or the returned expiry, and explicit stop requests to 310 seconds independently of expiry. This is separate from the command's `timeout`: the backend may hold the async submission for 60 seconds before returning `202`. Automatic process-exit cleanup has a shorter 15-second budget and is best effort; use explicit `await close()` in `finally` to observe confirmed release.

For an owning attachment, `close()` posts `/computer-runs/{id}/stop`, and the same automatic process cleanup as other sessions applies. A non-owning attachment never sends that stop. Always close in `finally` or use `await using` so hosted children are cleaned up. A terminal state alone is not confirmed physical release. When the stop answers that the computer is stopped but its Mac hasn't confirmed the release yet (`release: 'unknown'` before the computer's lifetime ends), Revyl is still retrying the release, so `close()` re-reads the report every second for up to 60 seconds and resolves once it is confirmed. If it is still unconfirmed after that, `close()` throws `RELEASE_PENDING`; call `close()` again to send the stop again and check. An unconfirmed release after the lifetime ends, or `owner_lost`, still throws `ACTION_UNCERTAIN`. Keep computer output and screenshots private: they can contain application data and credentials. Verify does not log file contents, argv, stdin, or command output automatically.
