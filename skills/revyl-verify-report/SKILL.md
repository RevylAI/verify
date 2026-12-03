---
name: revyl-verify-report
description: Use when a Verify run or Revyl session has finished, often failed, and you need to say what happened and whether the change passed, failed or is inconclusive. For example, "why did the verify check fail?", "what happened in this session?" with a Revyl session link or id, or a CI job that failed in a Verify step. You read the script's output or run npx @revyl/verify report <session-id>, sort the outcome by its error code, and say what to fix.
---

# Read and triage a Verify run

A Verify run leaves two records: the script's output, and the session in Revyl, which keeps its recording and each step's verdict after the script exits. Read them, sort the outcome into one verdict, and name the next fix.

**Before you start:** `npx @revyl/verify` needs Node.js 22.18 or later. It signs in with `REVYL_API_KEY`, or with the login `npx @revyl/verify login` saves; `npx @revyl/verify whoami` checks that and starts nothing. Never print or commit the key.

## 1. Read the script's output

The first `[verify]` line has the session link. Each step prints `✓` or `✗` with its text and time. A failure exits non-zero and prints the error's code and message: after `close()` in `finally`, Node prints it as `VerifyError: …` with `code: 'VALIDATION_FAILED'` (or another code) below; while a session is still open, as a line `CODE: message` followed by `[verify] Closing …`. The message says what to do. Exit code 0 means every step passed.

## 2. Read the session's report

With only a link or an id, as from a CI log or the user, read the report. The id is the UUID at the end of the session link, before any `?`:

```bash
npx @revyl/verify report <session-id>
```

```text
Session <session-id> (ios): completed
Link: https://app.revyl.ai/sessions/<session-id>
1. passed  instruction  Open General, then About
   The About screen is now open …
2. failed  validation  The screen shows the iOS version
   The screen shows General, not About …
```

It starts nothing, works after the script exited, and exits 0 whenever it read the report, whatever the session's outcome. `--json` prints `{ id, viewerUrl, platform, status, finished, error, steps }`, and each step has `type`, `description`, `status`, `passed` (`true`, `false` or `null` when Revyl recorded no verdict), `reasoning` and `error`. In a script, `report(sessionId)` from `@revyl/verify` returns the same object.

- Only validations carry a verdict. An instruction's `passed`, often `null`, says at most whether the step ran. The text report shows one line per step, its error or else its reasoning, so use `--json` to quote the reasoning in full.
- Judge by the validations, never by the session's `status`: a session that completed can hold a failed validation.
- A validation's `passed` is a verdict only when its `reasoning` says what the screen showed against the check: `passed` can come from whether the step ran rather than from a verdict. With an `error`, or no such reasoning, read it as inconclusive. When you have the script's output, it decides.
- `finished: false` means the session is still running; wait, then read it again.
- A cloud Mac's report lists its commands, file operations and the app sessions it hosted (`type: 'app_session'`, with the session's id in `description`); read an app session's own report with that id.
- `NOT_FOUND` means no such session in this API key's organization: check the id, and that the key belongs to the organization that ran it.

## 3. Sort it into one verdict

| Verdict | When | Next |
| --- | --- | --- |
| **Pass** | The script exited 0. From a report alone: every check the run was meant to make is there with `passed: true` and reasoning that confirms it, the session has no `error`, and no step after them failed. A report with no validations is never a pass. | Report it with the link. |
| **Fail** | `VALIDATION_FAILED` in the script's output; an error the script's own check threw, such as `Error: Check failed: …` with a stack trace instead of a code; or, from a report alone, a validation with `passed: false` whose reasoning describes the screen | The change doesn't do what the check says. Quote the reasoning, look at the recording or a saved screenshot, and fix the app. If the reasoning shows the app doing the right thing for the steps that ran, the check is wrong: fix its steps or its expected value, not the app. |
| **Inconclusive** | `INSTRUCTION_FAILED` | The agent couldn't do the step. Make it more specific or split it; if the thing it needs may be missing, check for it with a validation. |
| | `STEP_FAILED`; a validation with `passed: null`, an `error`, or no reasoning that states a verdict | Revyl couldn't finish the step, which says nothing about the app. Watch the link, then run once more. |
| | `TIMEOUT`, `SESSION_START_FAILED`, `SESSION_BUSY`, `ACTION_UNCERTAIN` | Look at the session before you retry. A start failure on web usually means the URL didn't answer 200. |
| | `AUTH_MISSING`, `AUTH_REJECTED` | Ask the user to run `npx @revyl/verify login` or set `REVYL_API_KEY`. |
| | `CONFIG_NOT_FOUND`, `CONFIG_INVALID`, `INVALID_ARGUMENT`, `NOT_AVAILABLE_ON_PLATFORM` | The call is wrong: fix what the message names. |
| | `upgrade_required`, `inference_not_enabled`, `persistent_computers_not_enabled` | The organization's plan needs an upgrade; tell the user, don't retry. |
| | `SESSION_PROFILE_FAILED` | The sign-in profile failed; see the `revyl-verify-signed-in` skill. |

An inconclusive run is never reported as a pass or a fail. Say what stopped it and what would unblock it.

## Rules

- Don't catch errors or pass `{ soft: true }` to make a check pass.
- Don't rerun a whole script again and again to probe one step: every step runs Revyl's agent again and is billed. Change one thing, then run once.
- Give the user the session link with every verdict, so they can watch the recording.

## Python and Go

Python: `from revyl_verify import report`, then `report("<session-id>")`. Go: `verify.Report(ctx, "<session-id>", verify.ReportOptions{})`. Both return the same fields.

## Guides

- [Errors: every code and what to do](https://github.com/RevylAI/verify/blob/v0.9.1/packages/verify/docs/errors.md)
- [Verify guides](https://docs.revyl.com/verify/guides)
