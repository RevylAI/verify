# For coding agents

This page is for AI coding agents (Claude Code, Cursor, Codex, and others) that use Verify to check an app on a cloud browser/device or run commands and files on a Mac computer. The rest of this folder describes the API in full; this page is the workflow.

`npx @revyl/verify init` installs the `revyl-verify` skill in `.agents/skills/` and `.claude/skills/` and adds a short Verify section to `AGENTS.md`, so an agent working in the project finds this workflow on its own. See [configuration.md](configuration.md#command-line).

## Workflow

1. Read `verify.config.ts` to learn the target names and their platforms. If there is none, run `npx @revyl/verify init --platform ios` or `--platform android` (without `--app-id` they open the built-in Settings app), `npx @revyl/verify init --platform web --app-id <id> --url <https-url>`, or `npx @revyl/verify init --platform mac`. If `init` prints `Could not confirm a Revyl sign-in`, its files are already written: sign in with `npx @revyl/verify login` or set `REVYL_API_KEY`, then go on to step 2, and don't run `init` again. You can also pass a target object to `open()`.
2. Check the credentials once with `npx @revyl/verify whoami`. It starts no session.
3. Write a short script, or extend an existing one, that opens one target, runs the steps you need, and closes:
   ```ts
   import { open } from '@revyl/verify';

   const session = await open('ios');
   try {
     await session.instruction('Sign in as the demo user');
     await session.validation('The dashboard shows at least one project card');
     await session.screenshot({ path: '.verify/dashboard.png' });
   } finally {
     await session.close();
   }
   ```
4. Name it `.mts` and run it with `node path/to/script.mts`; Node runs a `.mts` file as an ES module whatever `package.json` says, while a `.ts` file fails to import in a CommonJS project. Share the session link from the `[verify] … starting … session` line with the user, so they can watch.
5. Read the outcome from the exit code and stderr. Each step prints `✓` or `✗` with its text; a failure prints `CODE: message`, ending with the session link. Look at any screenshot you saved before changing the script or the app.

## Exact actions and coordinates

Use `instruction()` when the step needs judgement, and exact actions (`tap`, `doubleTap`, `longPress`, `type`, `swipe`, `drag`, `pressKey`, `locate`, `screenSize`) when you know exactly what to press. They work on Web, iOS and Android. To type, on every platform, use `type({ target: 'Email field' }, text)`: it taps the field and types into it. On a Mac computer's screen, `tap({ x, y })`, `tap({ target })`, `type({ target }, text)`, `screenSize()`, `typeFocused(text, { clear: false })` and `pressKey` work; see [computers.md](computers.md#screen). `typeFocused(text)` types into the field that already has focus on every platform; it throws `ACTION_FAILED` with reason `no_focused_input` when none has, and `NOT_AVAILABLE_ON_PLATFORM` on a device that can't tell, such as a real iPhone. On Web and Mac computers, `pressKey` also takes keys such as `'escape'`, `'tab'` and arrows, with `modifiers`. Select all with `pressKey('a', { modifiers: ['meta'] })` on a Mac computer, where `'meta'` is Command, and with `pressKey('a', { modifiers: ['ctrl'] })` on Web, where `'meta'` is not the shortcut key. On iOS and Android, `goHome()` goes to the home screen, `pressKey` takes only `'enter'` and `'backspace'`. A call the platform lacks throws `NOT_AVAILABLE_ON_PLATFORM` before anything is sent, and the message names what to use instead.

Prefer a description, such as `tap({ target: 'Sign in button' })`: Revyl finds the element on the current screen, and you never handle coordinates. Otherwise a point is `{ x, y }` in screenshot pixels on every platform: whole numbers from the top-left corner of the image `screenshot()` returns. So a position you read off a screenshot goes to `tap()`, `type()`, `swipe()` and every other exact action unchanged. `screenSize()` returns the screenshot's width and height, and `locate()` and the points `tap()`, `doubleTap()`, `longPress()` and `type()` return use the same pixels. A point outside the screenshot is refused with `INVALID_ARGUMENT` before any action is sent, and the message names the valid range. On iOS, Verify converts the pixels to the screen's points for you. On Web they equal CSS pixels at the default device scale factor of 1, and you still pass screenshot pixels at any other. This holds from TypeScript 0.4.1, Python 0.2.1 and Go v0.3.1; earlier versions took iOS points. On a Mac computer a point is in screenshot pixels too, and `tap({ target })` returns the point it clicked in the same pixels. Verify refuses a negative or fractional point before sending it, and Revyl refuses one past the screen's edge without clicking; both throw `INVALID_ARGUMENT` naming the valid range.

`swipe('up')` moves the finger up, so content scrolls down, on every platform. Actions return once Revyl accepts them, so after a swipe, drag, `goHome`, `openUrl` or `launchApp`, wait for the screen to settle before you `locate` or tap by coordinates.

```ts
import { open } from '@revyl/verify';

const session = await open('ios');
try {
  await session.tap({ target: 'General' });                 // first choice: describe the element
  const about = await session.locate('About');              // a point in screenshot pixels
  await session.tap(about);                                 // so it goes straight to tap()

  await session.screenshot({ path: '.verify/screen.png' }); // open it and find what to press
  await session.tap({ x: 660, y: 1500 });                   // a position read off the screenshot, unchanged
  await session.swipe('up', { from: { x: 660, y: 2000 } }); // swipe from a screenshot position too
  const { width, height } = await session.screenSize();     // the screenshot's size
  console.log(`x is 0 to ${width - 1}, y is 0 to ${height - 1}`);

  await session.longPress({ target: 'Wi-Fi row' });          // press and hold, 1.5 s by default
  await session.drag({ x: 660, y: 2000 }, { x: 660, y: 800 }); // press, move, release: the list follows the finger
  await session.goHome();                                   // the home screen, on iOS and Android
} finally {
  await session.close();
}
```

The [Python](https://github.com/RevylAI/verify/blob/v0.10.0/python/README.md#exact-actions) and [Go](https://github.com/RevylAI/verify/blob/v0.10.0/go/README.md#exact-actions) READMEs state the same rule with each language's names. [api.md](api.md#exact-actions) lists every call and its errors.

## Rules

Mac computers are available to organizations on a current paid Revyl plan. Ask before starting a computer, as for a device; do not repeat an uncertain start/stop to probe availability.

For computer work, use structured `exec(['program', 'arg'])`, `readFile`, `writeFile`, `stat`, and run-owned handles from `processes()`/`terminate(id)`. Check command output with ordinary assertions and close in `finally`; screenshots are supported. `instruction()` doesn't run on computers. To check the screen, open the Mac with `open({ platform: 'mac', inference: true })` and use `validation()` and `extract()`, which its own model answers ([guide](guides/mac-model-checks.md)); on a Mac without `inference` they throw `NOT_AVAILABLE_ON_PLATFORM`. To use the screen, read a point off `screenshot()` and `tap({ x, y })` it, or describe it with `tap({ target })`, and type with `type({ target: 'the search field' }, text)`, which clicks the field and types into it, or `typeFocused(text, { clear: false })` where the cursor already is. A described click takes several seconds, because Revyl takes a screenshot and finds the element first. It can pick a look-alike, and when the target isn't on the screen it can still click something else instead of failing. So check the point it returns or take a screenshot afterwards, and for anything that's hard to undo, read the point off `screenshot()` and use `tap({ x, y })`. After `ACTION_UNCERTAIN`, take a screenshot before you act again. Do not fall back to `instruction()` on computers or shell/file methods on mobile/web. See [computers.md](computers.md) for limits. Starting a computer is a paid external action and needs the same approval as starting a device.

Computers have a hard lifetime from create, not from readiness or activity: 2 hours by default, longer with `timeoutMs` on the target, and `extend(timeoutMs)` lengthens a running computer, up to Revyl's maximum from create (24 hours today). `expiresAt` is the authoritative deadline. `expiresAt` is optional on older APIs; expiry does not prevent close. To get the screen recording, call `await computer.close()` and then `await computer.recording()` on the same object before the script exits: it waits until Revyl has saved the video, usually a few seconds, and returns `{ url, durationSeconds?, startedAt? }`, or null if none was saved within 15 minutes; a check already under way then can take up to 30 seconds more. `attach()` can't reopen a closed computer to fetch it later. Never log or share its signed URL/query. Do not retry `COMPUTER_LIMIT` starts: queued work (including iOS) or the concurrency limit may be responsible.

- Write steps the way you would brief a person: what to do, or what should be true, in one sentence. Name visible things ("the blue Save button in the footer"), not implementation details.
- Use `instruction` for doing, `validation` for checking and `extract` for reading one value, such as `extract('the order number')`, which returns it in `value`. Do not ask an instruction to check something, or a validation to change anything.
- Inside a Mac opened with `inference: true`, iOS and Web sessions run validations and single-tap instructions on the Mac's own model first, by default. `engine` on each result says whether the Mac's model (`'local'`) or Revyl's hosted model (`'hosted'`) answered. A local verdict is final; open the session with `inference: false` when a check must run on the hosted model. See [apps inside an inference Mac](guides/apps-inside-an-inference-mac.md).
- A persistent computer (`openPersistent(name)`) keeps its disk after `close()`, and every copy you create from a snapshot is a computer that counts toward the organization's limit of 10 until deleted. Delete the ones you created with `deletePersistent(name)`, by exact name, never by listing and deleting everything. See [the persistence guide](guides/persistent-computers.md).
- Prefer several small steps to one long one. Small steps fail with clearer reasons and time out less.
- Each step stands alone: Revyl does not carry values from one step to the next. Put everything a step needs into its text.
- Every step runs Revyl's agent again; nothing is cached or replayed. Do not rerun a whole script to probe one step.
- Await each step. Two steps at once on one session throw `INVALID_ARGUMENT`.
- Do not catch `VerifyError` to make a check pass. A `NOT_AVAILABLE_ON_PLATFORM` error means the call is not offered on that platform; see [web.md](web.md) and [computers.md](computers.md). A `STEP_FAILED` error means the step did not run to an outcome, not that the app is wrong.
- Never automatically repeat a computer mutation after `ACTION_UNCERTAIN` or a timeout: the command may have run, and timeout does not prove termination or rollback. Do not log argv, stdin, file contents, or credentials.
- Always close what you open in `try/finally`. Each open session is paid. Automatic cleanup is best effort with a 15-second bound and skips signal/error events that already have listeners. Device close acknowledges stop, while computer close requires confirmed terminal release.
- Never put secrets in scripts or config. Credentials come from `REVYL_API_KEY` or a Revyl CLI login; web sign-in uses the **name** of a Revyl organization secret.
- Step descriptions are sent to Revyl and logged to stderr by default. Do not include private credentials or customer data in instruction or validation text; use test-only sign-in and synthetic data instead. `log: false` suppresses local progress, not remote processing or reports.
