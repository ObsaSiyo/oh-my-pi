# Automation: Local Prompt, Loop and Schedule Control

`omp automation` sends prompts to, and reads and controls `/loop` and `/schedule` in, an interactive session (or an RPC host that turned it on with `set_automation`) you already have open, from another terminal on the same machine. Nothing leaves your machine: no relay, no network port.

For agents that keep working without an open session, see [Bots (unattended automation)](#bots-unattended-automation).

## Enable it

The endpoint is off by default. Inside a session, `/bot on` publishes it for that session, `/bot off` withdraws it, and `/bot` shows whether it is on and the session id. To have every new session publish it, run `omp config set automation.localEndpoint true`.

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
   omp automation queue --session <id> --steer --prompt 'update your todo panel'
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

- Interactive sessions publish an endpoint with `/bot on`; RPC hosts with the `set_automation` command (both honour `automation.localEndpoint`). In RPC, confirmations go to the client as `confirm` UI requests; loops with `--while`/`--until` and goal replacement behave as in the TUI. Print-mode runs do not publish one.
- RPC clients can also drive their own session through equivalent commands:
  - queue with `follow_up`;
  - goals with `goal`;
  - schedules with `schedule_list`, `schedule_add` and `schedule_cancel` (prompts are delivered while the RPC process runs);
  - bounded loops with `loop_start`, `loop_stop` and `loop_status`;
  - reading with `get_subagents`, `get_subagent_messages`, `get_todos`, `get_jobs`, `get_session_stats` and `cancel_subagent`.
- `trace` keeps only the live and most recent request per session (the monitor omp keeps); bodies are available only through `trace-capture`.

# Bots (unattended automation)

A bot is a named agent that outlives any terminal. It has a role, a working directory (usually its own git worktree), memory, versioned artifacts, a session it resumes on every run, and a queue of wakes that start those runs. A local supervisor delivers the wakes while you are away; by default a bot has full autonomy and decides on its own within the budget you gave it; a `supervised` bot instead leaves anything risky in an inbox for you to approve.

Everything lives on your machine under `~/.omp/bots`. Nothing is sent anywhere unless you turn on the HTTP adapter, and even that listens on `127.0.0.1` only.

Bot commands are `omp automation` actions; `omp automation help` lists them all. Most bot actions accept `--json` for machine-readable output. Session actions (`status`, `events`, `queue`, `todos`, `subagents`, `trace`, `logs`, …) accept `--bot <name>` to target a bot's running session: they resolve to the bot's host process and session, so `--pid` and `--session` are not needed.

### Create and manage bots

```
omp automation bot-create reviewer --role 'Review open PRs in this repo and leave notes' --repo .
omp automation bot-create notes --role 'Keep docs/notes.md tidy' --cwd ~/notes
omp automation bots
omp automation bot-show reviewer
omp automation bot-rename reviewer pr-reviewer
omp automation bot-rm pr-reviewer --yes
```

`bot-create <name> --role <text>` options:

| Flag | Meaning |
|---|---|
| `--repo <git repo>` | Create a git worktree for the bot (see [Workspace](#workspace)) |
| `--cwd <dir>` | Run in an existing directory instead (default: the current directory). Ignored with `--repo` |
| `--model <m>` | Model for the bot's runs |
| `--thinking <t>` | Thinking level |
| `--tools a,b` | Tool allowlist |
| `--workflow <id>` | Link a workflow budget envelope (see [Budgets](#budgets)) |
| `--autonomy full\|supervised` | Who decides during runs (default `full`; see [Autonomy](#autonomy)) |
| `--budget <usd>` | Create a USD workflow envelope (id `bot-<name>`, or `--workflow <id>`), approved by you at creation, and link it |

Names are 1–40 characters of `a-z`, `0-9` and `-`. Roles are at most 8 KiB. Commands accept a bot's name or its id.

`bot-set <name> [--autonomy full|supervised] [--role <t>] [--model <m>] [--thinking <level>] [--workflow <id>]` changes those fields of an existing bot.

`bot-show` prints the record (state, autonomy, role, repo, model, workflow, session file) plus memory and artifact counts. A bot's state is one of `idle`, `running`, `waiting_approval`, `paused` or `failed`.

`bot-rm` refuses without `--yes`. It deletes the bot's records and, for a `--repo` bot, removes its worktree.

### Autonomy

A bot's `autonomy` is `full` (the default; bots created before the field existed are full) or `supervised`.

Every supervisor run appends an unattended directive to the child's system prompt (`--append-system-prompt`, which replaces any discovered `APPEND_SYSTEM.md` for that run), followed by the bot's memory. It tells the agent it runs unattended as that bot; that you granted it authority at creation for its role within the linked budget envelope; that this envelope **is** the budget decision rules such as `AGENTS.md` ask for, so it proceeds without asking; that it never ends a run to ask you, but picks the conservative or standard option, records the decision and its rationale in a memory note and in the final summary, and continues; and that it stops only when done, blocked by its tools, or refused by the budget gate.

With `full` autonomy, the supervisor answers the child's UI requests itself (auto-review): a confirm is answered yes; a select takes the recommended option (the initial selection, or the option containing "recommended"), else the first; an ask takes the recommended option of each question, else the first. Each decision is journaled as `approval_end` with `by: "auto-review"` and `auto: true`; no inbox item is created. With `supervised`, these go to the [inbox](#inbox) as before.

### Memory

Memory is a small store of entries the bot gets as context on each run. Entries are `fact` (a keyed value; adding the same `--key` replaces it), `note` or `link`, and record where they came from (owner, run, …).

```
omp automation memory reviewer                      # same as `list`
omp automation memory reviewer context              # the block injected into runs
omp automation memory reviewer add --kind fact --key ci --text 'CI runs on GitHub Actions'
omp automation memory reviewer add --kind note --text 'Skip draft PRs'
omp automation memory reviewer edit <id> --text 'Skip draft and WIP PRs'
omp automation memory reviewer rm <id>
```

Limits: 200 entries per bot (the oldest is evicted past that), 2000 characters per entry, and about 8000 characters of memory in the run context.

### Artifacts

Artifacts are named, versioned outputs a bot keeps (reports, plans, drafts). Every write adds a version with its provenance (the run that produced it).

```
omp automation artifacts reviewer
omp automation artifacts reviewer show weekly-report
omp automation artifacts reviewer show weekly-report --version 2
```

`bot-show` prints the current version's content; `--json` prints its metadata instead.

### Workspace

With `--repo`, `bot-create` runs `git worktree add` on a new branch `bot/<name>` in `~/.omp/bots/<id>/workspace`, and the bot works there, never in your checkout. If the worktree cannot be created, the bot is not created. `bot-rm` removes the worktree again. Without `--repo` the bot works directly in `--cwd`.

### Wakes

A wake is a queued prompt with a due time. Each run of a bot is the delivery of one wake, resuming the bot's session.

```
omp automation wake reviewer 'check the new PRs'
omp automation wake reviewer 'post the summary' --in 2h
omp automation wake reviewer 'post the summary' --at 1797000000000 --request-id summary-1
omp automation run-now reviewer 'check the new PRs'
omp automation wakes            # pending and delivering wakes of every bot
omp automation wakes reviewer --all
omp automation wake-cancel <wakeId> [--bot reviewer]
omp automation wake-retime <wakeId> --in 10m      # or --at <epoch ms>; reorders delivery
```

- `--in` takes `30s`, `15m`, `2h`, `1d` or plain milliseconds; `--at` takes epoch milliseconds.
- `--request-id` makes the wake idempotent: queuing the same id again does not add a second wake.
- `wake-cancel` cancels a pending wake and journals `wake_cancelled` for the bot; a wake that is delivering or already delivered is refused with an error. `wake-retime` moves a pending wake (journals `wake_retimed`); `--bot` also checks the wake belongs to that bot.
- A fresh child publishes its endpoint a moment after it starts; the supervisor polls `status` for up to 15 s before the first delivery, and only then falls back to a `retry` run end.
- `run-now` queues a wake due now and tells you if no supervisor is running to deliver it.

### Routines

A routine creates wakes on a schedule or on an event. Under `full` autonomy `routine-add` creates the routine directly, without `--approval`; the routine records `approvedBy`: `owner` when you run the command, `auto-review` when a bot runs it (`OMP_BOT_ID` set). A `supervised` bot's routines need your approval before they exist:

```
omp automation routine-add reviewer triage --prompt 'triage new issues' --every 15m
```

The first call does not create anything: it opens a `routine` inbox item describing the routine, prints its id and exits with code **3**. Approve it, then rerun the same command with `--approval`:

```
omp automation approve <itemId>
omp automation routine-add reviewer triage --prompt 'triage new issues' --every 15m --approval <itemId>
```

The approval request expires after 24 hours.

Exactly one schedule:

| Flag | Fires |
|---|---|
| `--every 15m` | On an interval (`30s`, `15m`, `2h`, `1d` or milliseconds) |
| `--cron '<expr>'` | On a cron expression |
| `--file <path>` | When the file changes |
| `--git <repo> [--branch b]` | On a push to the repo (optionally one branch) |
| `--webhook <name>` | On `POST /hooks/<bot>/<name>` through the [HTTP adapter](#http-adapter) |
| `--message [from]` | When the bot receives a message (optionally only from one sender) |

Other options:

- `--catch-up run_once|skip|run_all` decides what happens to fire times missed while no supervisor ran. `run_once` (default) runs the latest and marks the rest missed; `skip` marks all missed; `run_all` runs them, at most `--catch-up-max n` (default 10) of the most recent.
- `--effects a,b` lists the effects the routine's runs are allowed.
- `--budget n` sets a per-run budget.
- `--goal` makes the routine drive a long-running goal (see below).

Manage routines:

```
omp automation routine-list [bot]
omp automation routine-pause reviewer triage
omp automation routine-resume reviewer triage
omp automation routine-rm reviewer triage
```

A bot can have at most 50 routines.

### Goals across restarts

A bot's long-running goal (its objective, status, budget used and last checkpoint) is stored in `~/.omp/bots/<id>/goal.json`. When the supervisor starts, every bot with an `active` goal gets a resume wake that carries the objective and the last checkpoint, so work continues after a reboot or a supervisor restart. Resume wakes are keyed by goal and checkpoint, so a restart never queues the same resume twice.

### The supervisor

Wakes are delivered only while a supervisor runs. It takes due wakes and, per bot, starts `omp --mode rpc` in the bot's workspace resuming its session with the automation endpoint on, then delivers each wake through that endpoint as a queued prompt keyed by the wake's request id, so a retry never runs it twice. Confirmations the run asks for are answered by auto-review (full autonomy) or from the bot's inbox (supervised). One run per bot at a time, at most 2 runs overall; an idle child is closed after 5 minutes.

```
omp automation serve                 # foreground, until Ctrl-C
omp automation serve --daemon        # as a persistent unit of the omp daemon
omp automation install               # macOS: launchd user agent that runs `omp automation serve`
omp automation uninstall
omp automation supervisor-status
```

- `install` writes a launchd user agent (`dev.ohmypi.omp.bot-supervisor`) that starts `omp automation serve` at login and logs to `~/.omp/bots/supervisor.log`. It is macOS-only; elsewhere run `omp automation serve` under your own service manager.
- `supervisor-status` shows whether a supervisor runs, its pid, mode, children and last heartbeat, and whether the launchd agent is installed.

#### Crashes

A run is never re-delivered. If the child dies mid-run, the run may already have had effects, so the wake fails for good and the bot's journal records `interrupted`. If the supervisor itself died and finds a wake still marked delivering when it starts again, it cannot know whether the run had effects: the wake is settled as `interrupted` with `uncertain: true`. Check `omp automation events --bot <name>` or `omp automation audit <name>` and queue a new wake yourself if the work should be redone.

#### Takeover and handback

```
omp automation takeover reviewer
omp automation takeover reviewer --no-attach
omp automation handback reviewer
```

`takeover` pauses unattended work for the bot (the supervisor closes its child) and opens the bot's session in your terminal, in its workspace. When you quit, the bot is handed back automatically. With `--no-attach` it only pauses and prints the `omp --resume` command to use; run `handback` when you are done.

### Inbox

Anything that needs your decision lands in the bot's inbox: routine approvals, confirmations a run asks for, and budget pauses.

```
omp automation approvals                  # live session approvals plus pending inbox items of every bot
omp automation approvals --bot reviewer --all
omp automation approve <itemId>
omp automation deny <itemId>
```

`approvals` is one list: approvals open in a reachable live session plus the persisted inbox items, which show with kind `bot:<kind>` (for example `bot:routine`, `bot:budget`). Without a live session it lists the inbox alone. Each decision is recorded once, in the inbox, and journaled.

- Every item has an expiry (24 hours for approvals from runs and routines, 7 days for budget items). An item that expires is recorded as `timeout` and treated as denied.
- The first decision wins; `approve`/`deny` exit 1 if the item was already decided otherwise. `--by <name>` records who decided (default `owner`).
- An extension's `automation_request` hook can decide an item as it opens (`allow` approves, `deny` denies); `ask` or no answer leaves it for you.

### Budgets

Link a bot to a workflow budget envelope with `omp automation bot-create … --workflow <id>` (see [Workflow budgets](budgets.md)). Before each run the supervisor checks the envelope. If admission refuses the run, no run starts. Under `full` autonomy the bot is set to `paused` with a `pausedReason`, its journal records `budget_stop` (`workflowId`, `reason`), and no inbox item is created; raise the envelope and run `omp automation handback <bot>` to resume (this clears the reason). A `supervised` bot is set to `paused`, its journal records `budget_pause`, and a `budget` inbox item asks to raise the envelope (by default to double the current ceiling) and resume. Approving it raises the envelope and resumes the bot.

### Working together

```
omp automation send reviewer writer 'PR #42 needs release notes' --artifact report.md
omp automation group-create release reviewer writer tester
omp automation group-send release reviewer 'release branch is green' --artifact a.md,b.md
```

- `send <from> <to> <text>` hands off a message (up to 16,000 characters, plus artifact references) by queuing one `message` wake for the recipient. The handoff is journaled on both sides.
- A group holds 2–6 distinct bots. `group-send` hands off to every member except the sender.
- From a live omp session, IRC reaches bots too: a message to `agent://<bot>` (name or id) becomes a handoff wake for that bot. Bot receivers are attached when the session starts, so a bot created later is reachable from sessions started after it.

### Watching bots

```
omp automation bots
omp automation events --bot reviewer
omp automation events --follow --bot reviewer
```

`bots` lists each bot with its state, next wake, budget, cumulative cost and tokens, and last result; `bots --json` includes the totals under `usage`. Every `run_end` records the run's tokens (input, output, cache read/write, total) and cost from the bot session's own stats as `usage`, plus the session's running total as `sessionUsage`; a bot's totals are the sum of its journaled `run_end` usage. `events --bot` reads the running bot's session journal, the same [events](#events) any session publishes; bot-level events (`wake_due`, `wake_delivered`, `wake_missed`, `run_start`, `run_end`, `takeover`, `handback`, `handoff_in`, `handoff_out`, `memory_write`, `artifact`, `budget_pause`, `budget_stop`, `interrupted`, `approval_open`, `approval_end`) appear there with `botId` in their ids. A bot that is not running has no live session; use `audit` for its history.

#### Todo freshness

While a run is in flight the supervisor reads the bot's journal. When the bot finishes work — a `git commit`, a write that ticks a card under `.omp/tasks`, a subagent or background job ending — and its todos have not changed since the previous such signal (and no `todos` update follows in the same step), the supervisor steers the running turn with "Update your todo panel now: mark finished items done and the next one in progress, before continuing." It uses `queue_prompt` with `mode: "steer"`, delivered at the next tool boundary, and journals `todo_steer`. At most one steer per signal.

#### Per-bot $10 cap and frugal policy

Every bot is capped at $10 for its lifetime by default: `bot-create` without `--budget`/`--workflow` creates a `bot-<name>` envelope of $10, and `--budget` above $10 is refused unless you also pass `--allow-over-cap`. The cap covers every run and every subagent: the supervisor starts the bot's child with `OMP_BOT_WORKFLOW_ID`, so its session links to the envelope and its subagents inherit the link. (Before this, a bot's runs were not charged to its envelope.) When the cap would be crossed the supervisor stops the bot cleanly (`budget_stop`). Bots that had no envelope are migrated onto $10 envelopes when the supervisor next ticks. `bot-rm` closes the envelope that `bot-create` (or the migration) made for the bot, journaling `envelope_closed`, so the name can be created again; an envelope shared through `--workflow` is never closed. Bots are `frugal` unless you set `--policy standard` (`bot-create`/`bot-set`): the directive tells them to spend the minimum the task needs and never to use up the balance, and the row shows `frugal · $0.31 of $5`.

#### Bot notifications

You do not need a watcher. Every open interactive session shows each bot event once as a chat notice (`Durable bot costbot finished · 3 commits · $4.12`, `Durable bot costbot paused: budget`, `… interrupted: …`, `… needs approval: …`) and a short badge on the bot's row, and sends the agent a compact message (bot, status, cost, first line of the final text, `/bots <name>`) that wakes an idle agent. Turn the agent message off with `bots.notifyAgent` (default true); the notice stays. Events come from the bot journal the supervisor already writes. Each session keeps a cursor (journal sequence per bot) in a `bot_notifications` session entry: a new session starts at now, and a resumed, restored or restarted one delivers what it missed while closed exactly once, collapsed per bot; a crash between delivery and the cursor save redelivers (at-least-once). **Agents should rely on this, not on `events --follow` loops or background watcher jobs, which die on restart.** With no bots nothing is read.

#### Durable bots panel sub-lines

Under each bot row the panel draws a tree of sub-lines (each section skipped when empty): current activity (`▸ bash  bun test  · 42s`, the latest message, or `starting…`), one warning line (old build, silent N min, a long tool, a question asked, failing checks, tool errors/retries, a required skill not loaded, waiting approval/budget/endpoint), todos, specs (`§ name · status · cards x/y`), the cost ledger and project ledger, subagents nested under their parent, background jobs, wake queue and routines, workspace (`⌂ branch · dirty · ↑ahead · last commit`), `✦ skills · model · ctx N%`, watchers (`👁`, from the endpoint `clients` op: `events --follow` sends its pid and argv) and pending approvals/handoffs. Past 6 lines it folds to `… n more (/bots <name>)`; `/bots <name>` shows everything. `bot-create`/`bot-set` take `--skills a,b` (required skills the directive tells the bot to read first) and `--spec path` (specs shown in the panel). Git, ledgers and specs are read-only and cached for 5 seconds.

#### Durable bots panel

While any bot exists, the interactive TUI shows a **Durable bots** section under the Subagents one: `Durable bots · N running`, then one row per bot with its state icon, the current run's elapsed time, tokens and cost (its session tree's total now minus its total when the run started, subagents included; labelled `session` when no start total is recorded), its cumulative cost against its budget envelope (`$0.42 / $5.00`), todo progress (`3/7 todos`), task progress when the run has a `.omp/tasks` file (`cards 4/6 · 8 commits`: cards ticked in the file its prompt names or it last wrote, commits since the run started; ⚠ on the todos when they lag the cards), active subagents, pending approvals and next wake, with its current activity or last result on a second line. Running bots are read live from their automation endpoint (`status`). `Ctrl+O` (`app.tools.expand`, rebindable) shows or folds this panel and the Subagents panel together, from any focus, alongside its tool-output toggle: folded, each shows only its header line (`Durable bots · N running`); expanded, every row and sub-line. The panels' click expanders flip the same state. Until you press it or click, the list folds to its header when every bot is idle and quiet for 10 minutes; with no bots it draws nothing and costs one directory read every 5 seconds. Click a bot, or run `/bots <name>`, for its detail: recent journal events, todos, subagents, run history with cost and tokens, last result and pending approvals. `/bots` alone lists every bot.

### HTTP adapter

An optional local HTTP API for chat relays and web or mobile clients. It is off by default.

```
omp automation adapter-enable [--port N]      # default port 47831
omp automation adapter-disable
omp automation token-add phone --bots reviewer,writer --ops status,send,inbox,decide
omp automation token-add relay --bots '*' --ops list,status
omp automation token-rm phone
```

- The adapter binds `127.0.0.1` only and runs with the supervisor.
- Every request needs `Authorization: Bearer <token>`. A token is shown once at creation and stored hashed. It is scoped to bots (`*` for all) and ops: `list`, `status`, `send`, `inbox`, `decide`, `webhook`.
- Each token is limited to 60 requests per minute (`429` past that). Bodies are JSON, at most 64 KiB. Responses are redacted.

| Endpoint | Op | Body |
|---|---|---|
| `GET /bots` | `list` | |
| `GET /bots/<bot>/status` | `status` | |
| `POST /bots/<bot>/messages` | `send` | `{"text": "...", "requestId": "..."}` |
| `GET /bots/<bot>/inbox` | `inbox` | |
| `POST /inbox/<itemId>` | `decide` | `{"approve": true}` |
| `POST /hooks/<bot>/<name>` | `webhook` | any JSON object; optional `X-Request-Id` header |

`messages` queues a wake (idempotent on `requestId`) and returns `202`. `decide` records the decision as made by `token:<label>`. `hooks` fires the bot's enabled `--webhook <name>` routine.

### Audit

```
omp automation audit reviewer > reviewer-audit.jsonl
omp automation audit reviewer --save
```

`audit` exports the bot's trail as redacted JSONL ordered by time: wakes, approvals, runs, tools, artifacts and spend, from the automation journal, inbox, budget ledger and the session and artifact files it references (by path, not content). `--save` writes the export under `~/.omp/bots/<id>/audit/` and prints its path; saving also applies retention: exports and decided inbox items older than 90 days are dropped, and only the newest exports fitting 64 MiB are kept.

### Files

Everything is under `~/.omp/bots` (inside your omp configuration root). Directories are created `0700` and files `0600`.

```
~/.omp/bots/
  supervisor.json         live supervisor status
  supervisor.log          launchd log
  groups.json
  http-adapter.json       adapter on/off and port
  http-tokens.json        hashed tokens
  <bot id>/
    bot.json              the record
    memory.json
    goal.json
    wakes.jsonl, delivered.jsonl
    routines/
    inbox/<itemId>.json
    artifacts/
    audit/
    workspace/            git worktree for --repo bots
```

Anyone who can read this directory can read your bots' memory and inbox; keep your configuration root private.

### Limits

| What | Limit |
|---|---|
| Bot name | 1–40 of `a-z0-9-` |
| Role | 8 KiB |
| Memory | 200 entries, 2000 characters each |
| Routines | 50 per bot |
| Catch-up (`run_all`) | 10 runs by default (`--catch-up-max`) |
| Concurrent runs | 1 per bot, 2 overall |
| Handoff text | 16,000 characters |
| Group size | 2–6 bots |
| Inbox item | title 200, effect 4000 characters |
| HTTP | 60 requests/minute per token, 64 KiB body |
| Audit retention | 90 days, 64 MiB of exports |

## Upgrading omp while bots run

The shared daemon re-execs into a newer build when a newer client connects. It declines (`busy`) while any unit has work in flight, including a supervised bot run, and the newer client asks again with backoff, so an install never interrupts a run. Bot children also survive a re-exec that does happen (idle supervisor); only runs cut mid-request were affected. This holds the upgrade rather than reconnecting the child: I could not reproduce the child's exit without its live logs, and holding is safe for every unit kind.
