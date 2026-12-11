# Automation: Local Prompt, Loop and Schedule Control

`omp automation` sends prompts to, and reads and controls `/loop` and `/schedule` in, an interactive session (or an RPC host that turned it on with `set_automation`) you already have open, from another terminal on the same machine. Nothing leaves your machine: no relay, no network port.

For agents that keep working without an open session, see [Bots](bots.md).

## Enable it

The endpoint is off by default. Inside a session, `/automation on` publishes it for that session, `/automation off` withdraws it, and `/automation` shows whether it is on and the session id. To have every new session publish it, run `omp config set automation.localEndpoint true`.

## Discovery and access

When enabled, the session publishes a private socket (a Unix domain socket on macOS/Linux, a named pipe on Windows) and discovery metadata under `~/.omp/run/automation-hosts`. The socket and metadata are owner-only. The metadata carries a random bearer token that `omp automation` presents on each request; the token never leaves that file and the host's memory. Anyone who can read the metadata directory can act as you, so keep your configuration root private.

Endpoint files are removed when the session exits; files left by a killed session are cleaned up by the next `omp automation` call.

## Workflow

1. Find the session:

   ```
   omp automation status
   ```

   This prints the session's id, loop state, pending scheduled prompts and current `/goal`. Copy the `sessionId`.

2. Act on that session by passing it with `--session`:

   ```
   omp automation queue --session <id> --prompt 'run the checks'
   omp automation queue-remove --session <id> --prompt 'run the checks'
   omp automation loop-start --session <id> --iterations 3 --prompt 'run the checks'
   omp automation loop-start --session <id> --minutes 30 --prompt 'keep fixing the failing tests'
   omp automation loop-start --session <id> --iterations 10 --until 'bun test' --prompt 'fix the failing tests'
   omp automation loop-stop --session <id>
   omp automation schedule-add --session <id> --when 2h30m --prompt 'summarize progress'
   omp automation schedule-add --session <id> --when 14:05 --prompt 'start the release checks'
   omp automation schedule-add --session <id> --when reset --prompt 'continue after the limit resets'
   omp automation schedule-cancel --session <id> --id 2
   omp automation goal-set --session <id> --objective 'migrate the parser to the new AST'
   omp automation goal-pause --session <id>
   omp automation goal-resume --session <id>
   omp automation goal-clear --session <id>
   ```

Rules:

- `queue` sends the prompt the way the composer does: queued as a follow-up while a turn runs (`"admission": "queued"`), otherwise it starts a turn (`"started"`). The host decides when it takes the prompt, so a turn that starts meanwhile queues it. A prompt the host does not send (an input hook handled it, or it was dropped) fails with `unavailable`.
- `queue-remove` removes a queued message whose text matches `--prompt` exactly. `--queue` picks `followUp` (default) or `steering`. A missing message fails with `not_found`.
- `loop-start` takes exactly one of `--iterations` (number of turns) or `--minutes`. Loops are always bounded.
- `loop-start` also takes at most one of `--while <cmd>` (keep looping while the shell command succeeds) or `--until <cmd>` (keep looping until it succeeds), like `/loop`. The count or duration bound still applies.
- `goal-set` sets the `/goal`, or replaces the active one, and starts working on it. A paused goal must be resumed or cleared first. `goal-pause`, `goal-resume` and `goal-clear` act like `/goal pause`, `/goal resume` and `/goal drop`; `goal-clear` does not ask for confirmation. Goal actions fail with `unavailable` when `/goal` is unavailable at the host (plan or vibe mode, or `goal.enabled` is off).
- `--when` uses `/schedule` syntax: a duration such as `2h30m`, a clock time such as `14:05`, or `reset`.
- The `--id` for `schedule-cancel` is the id shown in `status`.
- Use `--pid <pid>` only when several sessions publish an endpoint and `status` shows more than one.
- Every change must name the current session. If the session has changed since you copied its id, the request fails with `stale_session`.

## Observe what the session is doing

Everything here reads the same live sources the terminal shows: the Subagents panel and task rows, the jobs line and `proc://`, the todo list, `agent://` and `history://`. Nothing is copied into a second store.

| Action | Shows |
| --- | --- |
| `status` | Loop, schedule and goal state, plus `sequence` (the current event position) and `observation`, which holds the turn state (idle, streaming, compacting or retrying), the active tool, the queue, the last reply, context use, session usage and cost, running subagents, jobs and todo counts, pending confirmations and any running trace capture |
| `events [--after N] [--wait S] [--follow]` | Numbered events after `N`. `--wait` holds the request open for up to 30 s until the next event arrives. `--follow` prints events as JSON lines until you stop it |
| `subagents` | The subagent tree for this session, nested and finished ones included. Each row has the agent, task, status, stage, tool count, requests, tokens, context %, cost, current tool, recent output, retry state and `agent://`/`history://` links |
| `subagent-log --id <id> [--from-byte N]` | One page (up to 256 KiB) of a subagent's transcript, running or finished, with `nextByte` for the next page |
| `jobs` | Background jobs (newest first) with their status, label, pid and output tail, plus `waitingOn`, the number still running |
| `todos` | The session's todo phases and tasks |
| `approvals` | Every confirmation the endpoint raises plus every extension or tool dialog open in the session (kinds `dialog:confirm` (tool approval prompts too), `dialog:select`, `dialog:input`, `dialog:editor`, `dialog:ask`, `dialog:form`): pending ones and the last 20 closed, each with an id, kind, effect and final state (`approved`, `answered`, `denied`, `timeout`, `cancelled` or `stale`). They are answered only at the terminal |
| `trace [--limit N]` | Provider request summaries for the live and most recent request: provider, model, retries, status, provider request id, timings and frame counts. Each live subagent is listed with its own live and most recent request; finished subagents are counted in `subagentsWithoutLiveSession` |
| `logs [--level L] [--since MS] [--limit N]` | The tail of omp's log file, filtered to this process and session. Lines are redacted and capped at 2000 characters |

### Events

Every event has a `sequence`, a time, the `sessionId`, a `type`, `ids` and a bounded `data` payload. `ids` correlates the event using any of `runId`, `toolCallId`, `subagentId`, `parentId`, `jobId` and `approvalId` that apply.

| Group | Types |
| --- | --- |
| Runs | `run_start`, `run_end` (with status, error, duration, tokens and cost) |
| Turn activity | `tool_start`, `tool_end`, `message`, `queue`, `retry`, `notice`, `compaction`, `model_change` |
| Subagents | `subagent_start`, `subagent_progress` (at most one per second per subagent), `subagent_end` |
| Jobs, todos and messages | `job_start`, `job_end`, `todos`, `irc` |
| Confirmations and stops | `approval_open`, `approval_end`, `cancel`, `trace_capture` |
| Loop and goal | `loop` (`state` `started`, `paused`, `resumed` or `ended`; an ended loop has a `reason`: `stopped`, `limit`, `condition`, `condition_error`, `session_switched`, `failed`, `budget` (a budget gate refused the next iteration) or `shutdown`, plus the message shown; `remaining` iterations or `deadlineMs` for a timed loop), `goal` (`state` is the goal's status: `active`, `paused`, `budget-limited`, `complete` or `dropped`, with `goalId`, the `objective` cut to 500 characters and, for a completed goal, `reason`) |
| Session | `session_switched`, `interrupted` |

Things that start and finish (runs, tools, subagents, jobs, confirmations) are tracked until they close. When the session switches, the host closes, or omp restarts after a crash, anything still open is reported as an `interrupted` event with `"uncertain": true`. Its outcome is unknown, never assumed.

When the session switches (`/new`, resume, or an RPC `new_session`/`switch_session`/`fork`):

- A running trace capture ends first, with reason `session_switched`, so the next session's requests never go into the old capture file.
- Scheduled prompts belong to their session: `status` lists the new session's schedules, and the old session's run again when it is resumed.
- An RPC `loop_start` loop ends with a `loop` event, reason `session_switched`. A TUI `/loop` keeps running in the new session (reset loops start a new session every iteration).

The host keeps the last 5,000 events in memory. If your `--after` value is older than that, the reply is `{"expired": true, "sequence": N}`: read `status` again and continue from `N`. `--follow` does this for you and prints a `resync` line.

Events are also written to an owner-only file per session under `~/.omp/run/automation-journal/`. At 4 MiB the file rotates, keeping one older generation. Credentials are redacted before an event is stored or sent.

### Following a prompt to completion

`queue` returns `afterSequence` and, for a prompt that started a turn, its `runId`. Wait for the matching `run_end`:

```sh
omp automation queue --session <id> --prompt 'run the checks' --request-id checks-1
omp automation events --after <afterSequence> --follow
```

A queue draining, or a turn ending, does not mean the task is complete. The `run_end` status says how the run ended (`completed`, `cancelled` or `failed`).

### Stop work

These need `--session` and do not ask for confirmation, because they only stop work:

- `abort` stops the current run the way the terminal interrupt does: goal continuation and loop replay stop first, so the aborted turn does not start another. The reply lists what stopped. A run already in flight still counts any tokens it used.
- `cancel-subagent --id <id>` stops a subagent this session started. A tombstone is recorded so it is not revived when the session is restored. The reply's `message` (the subagent's stop outcome) is cut to 4,000 characters; when cut, the reply adds `messageTruncated: true` and the full `messageLength`.
- `job-cancel --id <id>` cancels a background job.

`trace-capture --capture start` writes to an owner-only file (`~/.omp/run/automation-journal/<session>.<startMs>-<n>.trace.jsonl`, a new file per capture): request summaries and response headers, plus every request payload as sent (the full prompt and history) and every streamed response frame. This covers the session and its subagents, including subagents running on worker threads (their bodies are forwarded to the main thread only while a capture runs). Each body record is redacted and cut to 64 KiB, with `truncated` and its full `length`. Starting a capture asks for confirmation, because the file holds your conversation; `--capture stop` does not. A capture ends at its size cap (`--max-bytes`: 8 MiB by default, from 4 KiB to 32 MiB) with reason `size_limit`; a later `--capture stop` returns that result with `alreadyStopped: true`.

The endpoint ops `budget_show` and `budget_raise` read and raise the workflow budget envelope linked to the session (`/budget` at the host). `budget_show` is a read. `budget_raise` (`sessionId`, `ceiling`, optional `workflowId`) always shows a confirmation dialog at the host and is recorded in `approvals`; the endpoint never raises a budget on its own. A ceiling at or below the current one is refused with `invalid_argument` before any dialog opens. `budget_show` returns the envelope without its owner or approver identity. From the CLI: `omp automation budget-show [--workflow <id>]` and `omp automation budget-raise --session <id> --ceiling <n> [--workflow <id>] [--request-id <key>]`; a retry with the same `--request-id` never raises twice.

### Safe retries

Pass `--request-id <key>` with any change. If the same key arrives again within 10 minutes, the host replays the first answer instead of acting again, so retrying after a timeout never queues a prompt twice. A refusal that acted on nothing (such as `busy`, `denied` or `stale_session`) is not remembered, so retrying with the same key tries again. Reusing a key for a different request fails with `invalid_argument`.

## Confirmation at the host

`queue`, `loop-start`, `schedule-add`, `goal-set`, `goal-resume` and `trace-capture --capture start` show a confirmation dialog in the session's terminal. The first five start model turns; a trace capture can record secrets in response headers. For `loop-start` with `--while` or `--until`, the dialog shows the shell command. The dialog closes after two minutes without an answer, which counts as declined. Nothing starts until someone at the host approves it. Every confirmation is recorded with an id (see `approvals`). Stop and read actions do not prompt.

## Errors

Failed requests print a JSON result with `"ok": false` and an `error` code, and the command exits nonzero.

| Code                       | Meaning                                                                              |
| -------------------------- | ------------------------------------------------------------------------------------ |
| `stale_session`            | The session changed since you copied its id. Run `status` again.                     |
| `denied`                   | The host declined the confirmation, or no answer came within two minutes.            |
| `busy`                     | Another automation request is already waiting for confirmation.                      |
| `loop_active`              | Loop mode is already on. Stop it first or wait for it to finish.                     |
| `not_found`                | No pending scheduled prompt has that id, no queued message matches, or no goal to act on. |
| `unavailable`              | `/goal` is unavailable at the host (plan or vibe mode, or `goal.enabled` is off), or a queued prompt was not sent. |
| `invalid_argument`         | A flag value is wrong, such as an unparsable `--when` or a non-positive bound.      |
| `authentication_failed`    | The bearer token did not match. Usually the session restarted; run `status` again.  |

Requests that cannot be routed to a host, or that hit an ambiguous one, fail in the CLI with an error message and exit code 1.

## Limits

- Interactive sessions publish an endpoint with `/automation on`; RPC hosts with the `set_automation` command (both honour `automation.localEndpoint`). In RPC, confirmations go to the client as `confirm` UI requests; loops with `--while`/`--until` and goal replacement behave as in the TUI. Print-mode runs do not publish one.
- RPC clients can also drive their own session through equivalent commands:
  - queue with `follow_up`;
  - goals with `goal`;
  - schedules with `schedule_list`, `schedule_add` and `schedule_cancel` (prompts are delivered while the RPC process runs);
  - bounded loops with `loop_start`, `loop_stop` and `loop_status`;
  - reading with `get_subagents`, `get_subagent_messages`, `get_todos`, `get_jobs`, `get_session_stats` and `cancel_subagent`.
- `trace` keeps only the live and most recent request per session (the monitor omp keeps); bodies are available only through `trace-capture`.
