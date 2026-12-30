# Errors

## Structured refusal reasons

`VerifyError.reason` is an optional typed `RefusalReason` and `httpStatus` is the HTTP status when available. They supplement, rather than replace, the existing `code`. Only recognized server codes are retained; raw error messages and unknown payloads are not exposed as reasons. Starts and navigation are never replayed automatically.

| Start refusal | Existing `code` | `reason` |
| --- | --- | --- |
| Web HTTP 409 capacity/availability | `API_ERROR` | `web_runtime_unavailable` |
| Computer HTTP 429 admission | `COMPUTER_LIMIT` | `computer_limit` |
| Computer HTTP 503 runtime availability | `NOT_AVAILABLE_ON_PLATFORM` | `runtime_unavailable` |
| Hosted child capacity | `COMPUTER_LIMIT` | `computer_at_capacity` (all children) or `computer_platform_at_capacity` (that platform) |
| Hosted runtime/capability | `NOT_AVAILABLE_ON_PLATFORM` | `computer_runtime_unavailable` / `computer_cannot_host_platform` / `web_runtime_not_configured` |
| Hosted parent no longer running | `SESSION_ENDED` | `computer_not_running` |
| Hosted parent inaccessible | `NOT_FOUND` | `computer_not_found` |
| Hosted build input | `INVALID_ARGUMENT` | `web_build_required`, `web_build_not_supported`, or corresponding `ios_` / `android_` codes |
| Hosted identity conflict | `SESSION_BUSY` | `web_session_conflict`, `ios_session_conflict`, `android_session_conflict` |
| Session profile refused | `CONFIG_INVALID` | `session_profile_undefined`, `project_not_found`, `repository_connection_missing` |
| Session profile request Verify built wrong | `INVALID_ARGUMENT` | `session_profile_source_required`, `session_profile_files_need_named` |
| Session profile script missing | `SESSION_PROFILE_FAILED` (`outcome: 'script_unavailable'`) | `session_profile_script_unavailable` |
| Repository unreadable after 3 attempts | `API_ERROR` | `repository_unavailable` |
| Computer HTTP 409 on `open()`, `openPersistent()` or `extend()`: the requested `timeoutMs` is above Revyl's maximum, or no host can keep it running that long | `NOT_AVAILABLE_ON_PLATFORM` | `lifetime_unsupported` |
| `writeFile()` over 64 KiB or `readFile()` of a file over 1 MiB on a Revyl backend without the file transfer API (HTTP 404 or 405); nothing was transferred | `NOT_AVAILABLE_ON_PLATFORM` | `file_transfer_unsupported` |
| Computer HTTP 403 `computer_not_enabled` that Pro would lift (`unlocks_with_card: true`) | `NOT_AVAILABLE_ON_PLATFORM` | `upgrade_required` |
| HTTP 409 on `typeFocused` (Web, iOS or Android): no text field has focus, and nothing was typed | `ACTION_FAILED` | `no_focused_input` |
| HTTP 409 on `typeFocused` on iOS or Android: the device can't tell which field has focus, such as a real iPhone, and nothing was typed | `NOT_AVAILABLE_ON_PLATFORM` | `focused_input_unavailable` |
| Mac create with `inference: true`: your organization isn't on a paid Revyl plan (HTTP 403) | `NOT_AVAILABLE_ON_PLATFORM` | `inference_not_enabled` |
| Mac create or persistent start with `inference`: no Mac with its own model is up now (HTTP 409); nothing was started | `NOT_AVAILABLE_ON_PLATFORM` | `inference_unavailable` |
| `validation()` or `extract()` on a Mac without a model answering (HTTP 409); the step didn't run | `NOT_AVAILABLE_ON_PLATFORM` | `step_engine_unavailable` |
| iOS or Web start inside a Mac whose model isn't answering, with local inference on (HTTP 409); nothing was started | `NOT_AVAILABLE_ON_PLATFORM` | `computer_local_inference_unavailable` |
| Any request, when you belong to several organizations and haven't chosen one (HTTP 409); nothing was started | `AUTH_REJECTED` | `organization_required` |
| Any request for an organization the API key can't act in, or a `REVYL_ORG_ID` Revyl can't use (HTTP 400 or 403) | `AUTH_REJECTED` | `organization_not_member`, `organization_mismatch`, `organization_header_malformed`, `organization_header_not_allowed`, `api_key_organization_mismatch`, `api_key_organization_not_member` |
| `openPersistent()` or `saveSnapshot()` in an organization that isn't on a paid Revyl plan (HTTP 403) | `NOT_AVAILABLE_ON_PLATFORM` | `persistent_computers_not_enabled` |

`web_runtime_unavailable` does not distinguish full capacity from an unavailable runtime. `computer_limit` does not distinguish queued work from concurrency exhaustion. Inspect these fields to classify refusal without parsing prose; do not infer a specific cause or automatically start a replacement session.

Ordinary start errors retain recognized safe server diagnostic codes such as `web_app_required` in the message even when they are not typed refusal reasons. An iOS or Android start that Revyl refuses as invalid (HTTP 400 or 422), such as a device model or OS version it doesn't offer, throws `INVALID_ARGUMENT` with Revyl's explanation, which lists the values it accepts; nothing was started. An iOS or Android start whose app or build Revyl can't find (HTTP 404) throws `INVALID_ARGUMENT` too, with what wasn't found and the fix: `Revyl refused to start the session (HTTP 404): App not found: <id>. Check app.appId and app.buildId: copy them from the app's page in Revyl, use an API key from the same organization, and upload a build if the app has none. No session was started.` Other server messages and payloads, including every Web and hosted start's, are not copied into startup diagnostics.

Web navigation timeouts expose `reason: 'request_timeout'` with HTTP 504 and `code: 'ACTION_UNCERTAIN'`: the action budget expired before navigation was confirmed, but the request may still commit and the session remains open. A normalized `protocol_error` also preserves uncertainty and its HTTP status. Neither error causes Verify to replay navigation or close the session. Inspect the live page before deciding whether to navigate again.

Everything Verify throws on purpose is a `VerifyError` with a stable `code`. Messages name the problem and, for step failures, end with the session link.

```ts
import { isVerifyError } from '@revyl/verify';

try {
  await session.validation('The cart is empty');
} catch (error) {
  if (isVerifyError(error) && error.code === 'VALIDATION_FAILED') { /* … */ }
  throw error;
}
```

| Code | What happened | What to do |
| --- | --- | --- |
| `INVALID_ARGUMENT` | A call got a bad value: an unknown target name, an empty step, two steps at once on one session, a point outside the screenshot, `typeFocused` on a computer without `{ clear: false }`, a device model or OS version Revyl doesn't offer, or an iOS or Android app or build id Revyl can't find | The message names the argument, and for a device, the values Revyl accepts |
| `CONFIG_NOT_FOUND` | `open('name')` found no `verify.config.ts` at or above the current folder, or `open(target, { profile })` found no `.revyl/config.yaml` there | Run `npx @revyl/verify init`, pass `options.config`, or pass a target object |
| `CONFIG_INVALID` | The config failed validation or did not load, `.revyl/config.yaml` can't give the session profile Verify needs (no `project.id` UUID, or the name isn't in `session.profiles`), or Revyl refused the profile with `session_profile_undefined`, `project_not_found` or `repository_connection_missing` | The message names the exact option and the rule. For `project_not_found`, `project.id` must name a project that already exists in Revyl, in this API key's organization: a new id from `revyl init` isn't known until the project is published, so connect the repository (`revyl github connect`) and run `revyl config push`, put an existing project's id in `project.id`, or pass `profile: 'none'` |
| `AUTH_MISSING` | No `REVYL_API_KEY` and no saved login | Run `npx @revyl/verify login` in a terminal, or set `REVYL_API_KEY` |
| `AUTH_REJECTED` | Revyl rejected the credentials, refused the organization the request is for, or refused a computer screen action with HTTP 403 | Create a new API key, or log in again. When the reason names an organization, [choose an organization](configuration.md#choose-an-organization) instead: a new login doesn't help. For a screen action, the key's owner needs the Member role or above, and CI runner keys can't control the screen yet |
| `EDGE_BLOCKED` | An HTTP 403 has a `text/html` content type and nonempty `cf-ray`, without a valid JSON body | Check network access or contact support; Verify does not retry the request |
| `API_ERROR` | Revyl returned an unexpected response | Try again; after an exact action, check the session first, since the action may have run. If it persists, report it with the session link |
| `SESSION_START_FAILED` | The browser, device, or computer did not start, or the app an iOS or Android target names by bundle id could not be launched (the message names the bundle id and has the session link) | Computer `no_host` reports the 120-second unclaimed-start context; `device_limit` reports queued-work/concurrency context. Inspect the session and cleanup before starting again. |
| `SESSION_PROFILE_FAILED` | A session profile failed: Verify couldn't send its script, Revyl couldn't find it, or it ran and failed. `error.outcome` is `script_failed`, `script_timed_out`, `script_unavailable`, `output_invalid` or `runner_failed`, and `error.failureReason` is Revyl's reason | Follow the message for the outcome; see [Session profiles](api.md#session-profile-errors). Revyl stops the session itself |
| `SESSION_ENDED` | The session was closed, stopped, or expired, or Revyl answered 404 for the session itself. A computer command still running when your own `close()` stopped the computer throws it too, once `close()` has confirmed the stop and release; the message says `close()` stopped it | Close explicitly; computer expiry does not prove release |
| `SESSION_BUSY` | A step conflict, a persistent computer another run has starting or running, computer operation limit, someone controlling a computer's screen in the Revyl viewer, or `recording()` on a computer you haven't closed | Inspect the state before another call; a terminal computer alone does not prove release |
| `COMPUTER_LIMIT` | Computer admission was refused due to queued work (including iOS) or the concurrency limit | Wait for capacity; Verify does not retry or stop a definitely refused start |
| `NOT_AVAILABLE_ON_PLATFORM` | The call is unavailable: `instruction()` on a computer, `validation()` or `extract()` on a Mac without its own model or on Linux, local inference or persistent computers not enabled for the organization, device shell/file/recording methods, an exact action the platform lacks (such as `back()` on iOS, `goHome()` or `launchApp()` on Web, keys other than Enter and Backspace on iOS and Android, `typeFocused()` on a device that can't tell which field has focus), computer access or runtime unavailable, or a backend without web steps | See [web.md](web.md) and [computers.md](computers.md#availability-and-errors) |
| `COMMAND_FAILED` | A computer command exited nonzero | Read its reason; use `exec(argv, { check: false })` to inspect the exit code and output instead |
| `NOT_FOUND` | A computer file or resource was not found; `deletePersistent()` or `deleteSnapshot()` found nothing by that name or ID, including one already deleted; or `report(sessionId)` found no such session in this API key's organization at the API origin it names | Check the workspace-relative path, the name or ID (`listPersistent()`, `listSnapshots()`), or the session id and the API key |
| `ACCESS_DENIED` | The computer refused access | Check permissions; do not assume host/root access |
| `ACTION_FAILED` | Revyl refused or failed a request on the session, such as `typeFocused` with no field focused (reason `no_focused_input`) | Read the reason in the message; for `no_focused_input`, type with `type({ target }, text)`, which taps the field first |
| `ACTION_UNCERTAIN` | The connection failed mid-request, or Revyl couldn't confirm a computer screen action, so the step may or may not have run | Verify does not repeat it; check the session link before deciding what to do |
| `RELEASE_PENDING` | `close()` stopped the computer, but its Mac still hadn't confirmed the release 60 seconds later. Revyl keeps retrying it until the computer's lifetime ends | Call `close()` again to check; it resolves once the release is confirmed |
| `NOT_STARTED` | A computer command, file write or other operation waited for the computer's other operations for its whole timeout and never started, so nothing ran. Revyl reports this when an operation queues behind running ones: a Mac that runs one command at a time, more concurrent commands than the computer allows, or a file write waiting for running commands. Older Revyl backends report the same case as `TIMEOUT` | It is safe to retry: give it a longer timeout, or wait for the running command to end |
| `INSTRUCTION_FAILED` | Revyl's agent, or your model, could not do what the instruction asked. `error.result` is the failed `StepResult`, with `model` when it ran on your model | Make the instruction more specific, or split it into smaller steps |
| `VALIDATION_FAILED` | The validation did not hold | The message has Revyl's reason; watch the recording at the session link |
| `STEP_FAILED` | Revyl could not run the step to an outcome: it errored, it was cancelled on Revyl, a validation came back without a verdict, or Revyl accepted the step but still answered "Live step not found" about 10 seconds later (`httpStatus` 404). This says nothing about your app, and `soft` does not cover it. Verify leaves the session open. | Watch the session at the link. After "Live step not found", the step may still be running, so wait for it to finish (another step meanwhile gets `SESSION_BUSY`), then run the step again |
| `MODEL_ERROR` | Your model's provider refused the request or could not be reached after retries, the model kept answering without calling a tool, or a reply was cut off at the output token cap | The message has the provider's reason, with the key redacted, and the next step: check the key, the model name, image and tool support, or wait out a rate limit. See [troubleshooting your own model](own-model.md#troubleshooting) |
| `MODEL_KEY_MISSING` | A `'provider/model'` string's key is not in the environment, or a `chatgpt/` model has no usable ChatGPT sign-in, wasn't allowed plan usage, or runs in CI | Set the variable the message names, or pass `{ id, baseURL, apiKey }`. For `chatgpt/`, follow the message: `npx @revyl/verify chatgpt login` (`--consent` to allow plan usage); see [Use your ChatGPT plan](chatgpt.md#limits-automation-and-ci) for CI |
| `CHATGPT_USAGE_LIMIT` | Your ChatGPT plan's usage limit for Verify was reached (HTTP 429). Nothing fell back to Revyl's agent | Manage usage at https://chatgpt.com/settings/usage, or leave `model` out to run on Revyl credits |
| `TIMEOUT` | A step, a session start, or a request ran out of time | Inspect the session before retrying. The default 10-minute start timeout is separate from the 120-second unclaimed-start failure. See [computer availability](computers.md#availability-and-errors). |

`EDGE_BLOCKED` does not require Cloudflare branding in the HTML body. A `cf-ray` header alone is not proof of a block: any syntactically valid JSON body retains its existing error mapping, even if the content type is incorrectly `text/html`. HTTP 401 is unchanged. Edge-block errors include `httpStatus` but never copy the response body or ray ID into the error.

Computer operations use `TIMEOUT` for bounded runtime with confirmed termination, `NOT_STARTED` when the timeout ran out while the operation was still waiting for the computer and nothing ran, and `ACTION_UNCERTAIN` when termination, execution, or cleanup is unconfirmed. An observed successful operation can return its result while logging pending/failed evidence. Timeout never proves rollback, and failed evidence does not prove the command never ran. Never automatically retry a mutation with a fresh request id; inspect the computer first. See [computers.md](computers.md).

### Computer screen actions

Clicks, typing and keys on a Mac computer's screen map Revyl's answers to these codes, read from the answer's `detail`, never from its HTTP status alone. Verify never repeats a screen action, except after `screen_starting`, which it tries again for up to 30 seconds. See [computers.md](computers.md#screen).

| Revyl's answer | `code` | What it means |
| --- | --- | --- |
| 409 `screen_control_held` | `SESSION_BUSY` | Nothing happened: someone controls the screen in the viewer. Try again after they release it; control frees itself after 2 minutes without input |
| 409 `screen_control_lost` | `SESSION_BUSY` | Nothing happened: control of the screen changed hands before the action was sent. Try again; if someone controls the screen in the viewer, wait until they release it |
| 409 `screen_starting` for more than 30 seconds | `SESSION_BUSY` | Nothing happened: the screen is still starting. Try again after the number of seconds the message names |
| 422 `screen_target_not_found` | `ACTION_FAILED` | Nothing was clicked: Revyl didn't find the described target. A target that isn't there can also be clicked as a look-alike, so check the point `tap({ target })` returns |
| 503 `screen_target_unavailable` | `API_ERROR` | Nothing was clicked: Revyl couldn't look the target up just then. It is safe to try again |
| 422 `invalid_request` on a described tap | `NOT_AVAILABLE_ON_PLATFORM` | Nothing was clicked: this backend doesn't have described clicks yet. Pass a point |
| 422 `screen_point_outside` | `INVALID_ARGUMENT` | Nothing was clicked: the point is past the screen's edge. The message names the valid range |
| 422 `invalid_request` on a tap at a point | `INVALID_ARGUMENT` | Nothing was clicked: the computer refused the point, as when it is no longer on the screen after the display size changed. Take a new `screenshot()` and pick the point from it |
| 422 `invalid_request` on typing or a key | `INVALID_ARGUMENT` | Part of the action may have run. Take a `screenshot()` before you try again |
| 422 `screen_key_unsupported` | `INVALID_ARGUMENT` | Nothing was pressed: the computer can't press that key. Use a key `pressKey` lists, or `typeFocused` for a printable character |
| `screen_text_unsupported` | `INVALID_ARGUMENT` | Nothing was typed: the computer can't type some of the characters |
| `screen_input_uncertain`, `screen_unavailable`, `screen_input_unavailable` or `owner_unavailable` on an action (409 or 503), any other 5xx, or no answer at all | `ACTION_UNCERTAIN` | The action may have happened. Take a `screenshot()` before you do it again |
| 403 | `AUTH_REJECTED` | The key's owner needs the Member role or above; CI runner keys can't control the screen yet |
| 503 `authentication_unavailable` | `API_ERROR` | Nothing happened: Revyl couldn't check the key. It is safe to try again |

Any other refusal of a computer request names its reason and what to do next: `run_closed` (`SESSION_ENDED`) says to start a new computer, `inaccessible` (`NOT_FOUND`) says to check the id and the key's organization, a 401 or 403 (`AUTH_REJECTED`) says to check the key and its owner's role, and an answer Verify can't classify (`API_ERROR`) says to try again.

## Troubleshooting

- **`NOT_AVAILABLE_ON_PLATFORM`:** the requested method is not available for that target. Computers don't run `instruction()` or `locate()`; use `tap({ target })` and `type({ target }, text)`. `validation()` and `extract()` run only on a Mac opened with `inference: true` ([guide](guides/mac-model-checks.md)). Web and mobile targets do not expose computer commands or files. Read `error.reason` for the exact refusal.
- **`COMPUTER_LIMIT`:** computer admission was refused because of queued work or a concurrency limit. Verify does not retry creation or stop a definitely refused start.
- **Blank first screen:** mobile startup uses a bounded, best-effort blank-frame observation, not a rendered-readiness guarantee. Begin with an instruction that reaches the screen your workflow needs. See [mobile.md](mobile.md#steps).
- **A validation report looks successful but the assertion failed:** inspect each step's `effective_status` and `validation_result`, and compare `validations_passed` with `total_validations` rather than transport counters. See [reading the verdict](end-to-end.md#reading-the-verdict).
- **`Verify needs Node.js 22.18 or later`, or `ERR_UNKNOWN_FILE_EXTENSION` for a `.ts` or `.mts` script:** Verify needs Node.js 22.18 or later, which runs TypeScript files directly. Older versions refuse the script before Verify loads, and npm only warns (`EBADENGINE`) when you install on them. Check `node -v` and upgrade.
