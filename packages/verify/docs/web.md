# Web

A web target opens your app in a Revyl cloud browser.

Web is available to every organization, including the Free plan.

```ts
{
  platform: 'web',
  app: { url: 'https://pr-123.preview.example.com' },
  viewport: { width: 1440, height: 900 },
}
```

A URL is all a web target needs. Every web session belongs to a web app in Revyl, so on the first `open()` for a URL's origin (`https://pr-123.preview.example.com` above), Verify finds or creates one Revyl web app for it, named `Verify web <hash>`, where `<hash>` is the first 10 hex digits of the SHA-256 of the host, so the app list in Revyl doesn't show the host. It prints the app's id once:

```text
[verify] web: Revyl web app 3f6c2a4e-… for https://pr-123.preview.example.com (created; pin it with app: { appId: '3f6c2a4e-…' })
```

Later opens of the same origin reuse that app, and in the same process they make no extra call. To pick the name yourself, pass `app: { url, name: 'Checkout previews' }`: Verify finds or creates the web app with exactly that name, 1 to 100 characters, and `name` can't be combined with `appId`. Creating the app needs an API key whose role can create apps; with a key that can't, `open()` fails with `AUTH_REJECTED` and you pass the `appId` of an existing Web app instead.

`npx @revyl/verify init --platform web --url https://example.com` writes a config with this target.

## Pin a Web app (optional)

Add `app.appId` to use one particular Revyl web app, such as the one Verify printed, or one your team already has. `buildId` belongs to an app, so it needs `appId` too, as does `branch` without `url`; and a Web session inside a cloud Mac (`computer.open()`) still takes `app: { appId, buildId }` of an existing build. To create a web app yourself:

1. **In the dashboard:** open [app.revyl.ai](https://app.revyl.ai), click **Create app**, keep **Web** selected, and enter your site's public HTTPS URL. Copy the app id from the app's page.
2. **Or with the [Revyl CLI](https://github.com/RevylAI/revyl-cli#install):** `revyl app create --name "My Web App" --platform web` prints the app id.

Then scaffold a config with it, or put it in `app.appId` yourself:

```bash
npx @revyl/verify init --platform web --app-id <app-id> --url https://example.com
```

## What it opens

- With `app.url`, each `open()` registers the URL as a build of the Revyl web app (the one for the URL's origin, or `app.appId`) and opens that exact build. Revyl reuses a build for the same app, [branch](#branches), URL and SHA-1 commit. Another branch gets its own build. Only SHA-1 commits go in `commit_sha`; without one, the app, branch and URL identify the build. The URL must be public HTTPS; Revyl's browser cannot reach `localhost` or a private network. A URL without its scheme, such as `example.com`, throws `INVALID_ARGUMENT` saying to add `https://`, with the corrected URL; Verify doesn't add it for you, so the URL you pass is the URL Revyl opens.
- The first page has 20 seconds to answer, or `open()` throws `SESSION_START_FAILED` with `Couldn't open the app URL: the site didn't respond within 20 seconds`. A development server that builds a page on its first request can be slower than that, so request the URL yourself until it answers quickly, such as with `curl -sS -o /dev/null --max-time 300 <url>`, then open it; or point Verify at a production build.
- With `app.appId` and `app.buildId`, it opens that exact build.
- With `app.appId` alone, it opens the default build of the [branch](#branches): its latest web build, or the one you pinned.

## Branches

`branch` is your Git branch, or a name you choose for a line of builds without Git. Each branch of a Revyl app has a default build: its latest, or the one you pinned.

- **`app: { appId }` alone:** Verify detects your checkout's Git branch, including the branch a matching GitHub Actions, GitLab CI or Buildkite job built, and opens its default build. If the branch has no build, Verify reports the fallback: `[verify] web: No build on feature/cart yet: using main's build 2026.12.12.` With no branch detected, Revyl uses the app's default branch.
- **`url` without `branch`:** Revyl registers the URL on the detected Git branch. If Verify can't detect one, Revyl uses the head branch of the one open pull or merge request whose head commit matches your checkout in that repository. With no match or more than one, Revyl uses the app's default branch.
- **Detection off:** unless you name a branch, both URL registrations and sessions use the app's default branch.
- **Named,** as in `app: { url, branch: 'checkout-redesign' }`, the URL's build lands on that branch, even when Git has no such branch. `app: { appId, branch }` opens that branch's default build, and when it has none, `open()` throws `NOT_FOUND` and starts no session rather than opening another branch's build.

To match a review, Verify sends the checkout's full HEAD commit (SHA-1 or SHA-256) and, when available, its `origin` remote in `metadata.git`. Verify strips URL credentials, query strings and fragments. It logs where Revyl registered the build and why, including the review number when a review chose the branch.

## Signing in

Most apps need a signed-in user. Revyl can open a test-only sign-in route before the session starts, so the session begins signed in:

```ts
signIn: { path: '/__test/sign-in', secret: 'E2E_SIGN_IN_TOKEN', persona: 'admin' }
```

`secret` is the **name** of an organization secret in Revyl, never its value. Revyl sends the secret's value to `path` on your app, which should sign in a test user and redirect. Keep that route disabled in production.

## Steps on web

`instruction` and `validation` use the same Revyl endpoints on web as on iOS and Android, and each step shows up in the session's report.

The default Revyl service is used for normal setup. Authenticate with a matching API key or CLI login.

A Revyl backend that does not run steps on web yet answers with `step_output_not_available`, which Verify reports as `NOT_AVAILABLE_ON_PLATFORM`. The same script works there with no change once it does. `open`, `screenshot`, `viewerUrl`, and `close` work on web everywhere.

Revyl runs one step at a time on a session. A step sent while another is still running, for example one that just timed out and is still being cancelled, fails with `SESSION_BUSY`.

## Exact actions

**Early access.** Since TypeScript (`@revyl/verify`) 0.4.0, Python (`revyl-verify`) 0.2.0 and Go v0.3.0. `doubleTap`, `longPress`, `drag`, `typeFocused`, `goHome`, and Web keys and modifiers in `pressKey`, are new in TypeScript 0.5.0, Python 0.3.0 and Go v0.4.0. The [Python](https://github.com/RevylAI/verify/blob/v0.10.0/python/README.md#exact-actions) and [Go](https://github.com/RevylAI/verify/blob/v0.10.0/go/README.md#exact-actions) READMEs show them with each language's names. When you know exactly what to click, skip the agent. Exact actions run in the browser as given, with no model, and mix freely with `instruction()` and `validation()`:

```ts
import { open } from '@revyl/verify';

const session = await open('web');                               // https://www.saucedemo.com in examples/web-store
try {
  await session.type({ target: 'Username field' }, 'standard_user');   // Revyl finds the element you describe
  await session.type({ target: 'Password field' }, 'secret_sauce');
  await session.pressKey('enter');
  await session.validation('A list of products is shown');
  await session.swipe('up');                                     // the finger moves up, so the page scrolls down
  await session.instruction('Add the Sauce Labs Onesie to the cart');  // hand the fuzzy part to the agent
  await session.swipe('down');                                   // back to the top, so the cart icon is on screen
  const cart = await session.locate('Shopping cart icon');      // a point in screenshot pixels
  await session.tap(cart);                                       // a tap by coordinates
  await session.validation('The cart lists the Sauce Labs Onesie');
  await session.back();                                          // browser history
  await session.validation('A list of products is shown');
} finally {
  await session.close();
}
```

A location is `{ target: 'a description' }`, which Revyl's grounding model finds on the current page, or `{ x, y }` in screenshot pixels from the top-left corner; `screenSize()` gives the bounds and `locate(target)` gives an element's point without acting. `type()` clicks the field and clears it first unless you pass `{ clear: false }`. `openUrl(url)` loads a page like `navigate(url)`.

More actions, new in 0.5.0, on the same store:

```ts
import { open } from '@revyl/verify';

const session = await open('web');                               // https://www.saucedemo.com in examples/web-store
try {
  await session.type({ target: 'Username field' }, 'standard_user');  // taps the field, then types
  await session.pressKey('tab');                                 // focus moves to the password field
  await session.typeFocused('secret_sauce');                     // types into the field that has focus, replacing its text
  await session.pressKey('enter');
  await session.validation('A list of products is shown');
  await session.tap({ target: 'Open Menu button' });
  await session.pressKey('escape');                              // closes the menu
  await session.validation('The side menu is closed');
  await session.doubleTap({ target: 'Products heading' });       // a double-click
  await session.pressKey('a', { modifiers: ['ctrl'] });          // a chord: a lowercase letter or digit with modifiers
  await session.longPress({ target: 'Products heading' }, { duration: 800 });  // press and hold for 800 ms
  await session.drag({ target: 'Sauce Labs Backpack description' }, { target: 'Sauce Labs Bike Light description' });  // selects the text between
} finally {
  await session.close();
}
```

**Typing: one rule on every platform.** To type, call `type({ target: 'Email field' }, text)`: it taps the field you describe and types into it, replacing its text unless you pass `{ clear: false }`. It works the same on Web, iOS, Android and a Mac computer. `typeFocused(text)` types wherever focus already is, without tapping, for example after `tap({ target })`, on every platform (iOS and Android since 0.8.1). When no field has focus it throws `ACTION_FAILED` with reason `no_focused_input` and types nothing. A device that can't tell which field has focus, such as a real iPhone, throws `NOT_AVAILABLE_ON_PLATFORM` with reason `focused_input_unavailable`; use `type({ target }, text)` there. `typeFocused` replaces the field's text unless you pass `{ clear: false }`; it suits a field you reached with `pressKey('tab')`. `pressKey()` takes `'enter'`, `'backspace'`, `'tab'`, `'escape'`, `'delete'`, `'space'`, `'arrowup'`, `'arrowdown'`, `'arrowleft'`, `'arrowright'`, `'home'`, `'end'`, `'pageup'` and `'pagedown'`, with up to four `modifiers` held (`'ctrl'`, `'shift'`, `'alt'`, `'meta'`); with modifiers a lowercase letter or digit works too. The shortcut key on Web is `'ctrl'`, so select all with `pressKey('a', { modifiers: ['ctrl'] })`: `'meta'` is not the shortcut key here, though it is Command on a [Mac computer](computers.md#screen). `longPress()` holds for 1500 ms unless you pass `duration`, from 1 to 5000. `drag(from, to)` presses at one location, moves to the other and releases. A failed action throws `ACTION_FAILED`. One whose outcome Revyl can't confirm throws `ACTION_UNCERTAIN` or `TIMEOUT`, so check the session before acting again. Actions are never repeated. If Verify can't reach Revyl, the action fails with `API_ERROR` and isn't resent either, so check the session before trying it again. [api.md](api.md#exact-actions) lists every call.

| Call | Web | iOS | Android | Mac computer |
| --- | --- | --- | --- | --- |
| `tap({ x, y })`, `tap({ target })`, `screenSize` | Yes | Yes | Yes | Yes |
| `locate` | Yes | Yes | Yes | No, use `tap({ target })`, which returns the point it clicked, or read the point off `screenshot()` |
| `type({ target }, text)`, the way to type | Yes | Yes | Yes | Yes: clicks the field, selects its text unless `{ clear: false }`, then types |
| `doubleTap`, `longPress`, `swipe`, `drag` | Yes | Yes | Yes | No |
| `pressKey(key, { modifiers })` | Yes: `'enter'`, `'backspace'`, `'tab'`, `'escape'`, arrows and more, with modifiers | `'enter'` and `'backspace'` only | `'enter'` and `'backspace'` only | Yes: the Web keys and modifiers, where `'meta'` is Command |
| `typeFocused(text, { clear })` | Yes, types into the focused field; `ACTION_FAILED` (`no_focused_input`) when none has focus | Yes since 0.8.1, the same; a real iPhone throws `NOT_AVAILABLE_ON_PLATFORM` (`focused_input_unavailable`) | Yes since 0.8.1, the same | Yes, with `{ clear: false }` |
| `back()` | Yes, browser history | No, tap the on-screen back control | Yes, the system back button | No |
| `goHome()` | No, use `openUrl` or `navigate` | Yes, the home screen | Yes, the home screen | No |
| `openUrl(url)` | Yes, loads an http(s) URL in the tab | Yes, a URL or deep link | Yes, a URL or deep link | No |
| `launchApp(bundleId)` | No, use `openUrl` or `navigate` | Yes | Yes | No |
| `navigate(url)` | Yes | No, use `openUrl` | No, use `openUrl` | No |
| `instruction`, your own model | Yes | Yes | Yes | No, use `tap({ target })`, `type({ target }, text)` and `exec()` |
| `validation`, `extract` | Yes | Yes | Yes | Yes, on a Mac opened with `inference: true`; see [computers.md](computers.md#checks-on-the-macs-own-model) |
| `screenshot()` | Yes | Yes | Yes | Yes |
| `exec`, files, processes | No, open a Mac computer | No, open a Mac computer | No, open a Mac computer | Yes |

**Coordinates.** Prefer a description, such as `tap({ target: 'Sign in button' })`: Revyl finds the element on the current screen, and you never handle coordinates. Otherwise a point is `{ x, y }` in screenshot pixels on every platform: whole numbers from the top-left corner of the image `screenshot()` returns. So a position you read off a screenshot goes to `tap()`, `type()`, `swipe()` and every other exact action unchanged. `screenSize()` returns the screenshot's width and height, and `locate()` and the points `tap()`, `doubleTap()`, `longPress()` and `type()` return use the same pixels. A point outside the screenshot is refused with `INVALID_ARGUMENT` before any action is sent, and the message names the valid range. On iOS, Verify converts the pixels to the screen's points for you. On Web they equal CSS pixels at the default device scale factor of 1, and you still pass screenshot pixels at any other. This holds from TypeScript 0.4.1, Python 0.2.1 and Go v0.3.1; earlier versions took iOS points. On a Mac computer a point is in screenshot pixels too, and `tap({ target })` returns the point it clicked in the same pixels. Verify refuses a negative or fractional point before sending it, and Revyl refuses one past the screen's edge without clicking; both throw `INVALID_ARGUMENT` naming the valid range.

A call a platform doesn't support throws `NOT_AVAILABLE_ON_PLATFORM`, and its message names the alternative.

When you pass a [`model`](own-model.md), your model uses `tap`, `doubleTap`, `longPress`, `type`, `swipe`, `drag`, `pressKey`, `openUrl` and, where the platform has them, `typeFocused`, `back` and `goHome` inside `instruction()`.
