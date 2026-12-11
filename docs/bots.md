# Bots: Durable Agents

A bot is a named agent that outlives any terminal. It has a role, a working directory (usually its own git worktree), memory, versioned artifacts, a session it resumes on every run, and a queue of wakes that start those runs. A local supervisor delivers the wakes while you are away; anything risky waits in an inbox for you to approve.

Everything lives on your machine under `~/.omp/bots`. Nothing is sent anywhere unless you turn on the HTTP adapter, and even that listens on `127.0.0.1` only.

All commands are `omp bot <action>`. `omp bot` with no action lists them. Most actions accept `--json` for machine-readable output.

## Create and manage bots

```
omp bot create reviewer --role 'Review open PRs in this repo and leave notes' --repo .
omp bot create notes --role 'Keep docs/notes.md tidy' --cwd ~/notes
omp bot list
omp bot show reviewer
omp bot rename reviewer pr-reviewer
omp bot rm pr-reviewer --yes
```

`create <name> --role <text>` options:

| Flag | Meaning |
|---|---|
| `--repo <git repo>` | Create a git worktree for the bot (see [Workspace](#workspace)) |
| `--cwd <dir>` | Run in an existing directory instead (default: the current directory). Ignored with `--repo` |
| `--model <m>` | Model for the bot's runs |
| `--thinking <t>` | Thinking level |
| `--tools a,b` | Tool allowlist |
| `--workflow <id>` | Link a workflow budget envelope (see [Budgets](#budgets)) |

Names are 1–40 characters of `a-z`, `0-9` and `-`. Roles are at most 8 KiB. Commands accept a bot's name or its id.

`show` prints the record (state, role, repo, model, workflow, session file) plus memory and artifact counts. A bot's state is one of `idle`, `running`, `waiting_approval`, `paused` or `failed`.

`rm` refuses without `--yes`. It deletes the bot's records and, for a `--repo` bot, removes its worktree.

## Memory

Memory is a small store of entries the bot gets as context on each run. Entries are `fact` (a keyed value; adding the same `--key` replaces it), `note` or `link`, and record where they came from (owner, run, …).

```
omp bot memory reviewer                      # same as `list`
omp bot memory reviewer context              # the block injected into runs
omp bot memory reviewer add --kind fact --key ci --text 'CI runs on GitHub Actions'
omp bot memory reviewer add --kind note --text 'Skip draft PRs'
omp bot memory reviewer edit <id> --text 'Skip draft and WIP PRs'
omp bot memory reviewer rm <id>
```

Limits: 200 entries per bot (the oldest is evicted past that), 2000 characters per entry, and about 8000 characters of memory in the run context.

## Artifacts

Artifacts are named, versioned outputs a bot keeps (reports, plans, drafts). Every write adds a version with its provenance (the run that produced it).

```
omp bot artifacts reviewer
omp bot artifacts reviewer show weekly-report
omp bot artifacts reviewer show weekly-report --version 2
```

`show` prints the current version's content; `--json` prints its metadata instead.

## Workspace

With `--repo`, `create` runs `git worktree add` on a new branch `bot/<name>` in `~/.omp/bots/<id>/workspace`, and the bot works there, never in your checkout. If the worktree cannot be created, the bot is not created. `rm` removes the worktree again. Without `--repo` the bot works directly in `--cwd`.

## Wakes

A wake is a queued prompt with a due time. Each run of a bot is the delivery of one wake, resuming the bot's session.

```
omp bot wake reviewer 'check the new PRs'
omp bot wake reviewer 'post the summary' --in 2h
omp bot wake reviewer 'post the summary' --at 1797000000000 --request-id summary-1
omp bot run-now reviewer 'check the new PRs'
omp bot wakes            # pending and delivering wakes of every bot
omp bot wakes reviewer --all
```

- `--in` takes `30s`, `15m`, `2h`, `1d` or plain milliseconds; `--at` takes epoch milliseconds.
- `--request-id` makes the wake idempotent: queuing the same id again does not add a second wake.
- `run-now` queues a wake due now and tells you if no supervisor is running to deliver it.

## Routines

A routine creates wakes on a schedule or on an event. Every routine needs your approval before it exists.

```
omp bot routine-add reviewer triage --prompt 'triage new issues' --every 15m
```

The first call does not create anything: it opens a `routine` inbox item describing the routine, prints its id and exits with code **3**. Approve it, then rerun the same command with `--approval`:

```
omp bot approve <itemId>
omp bot routine-add reviewer triage --prompt 'triage new issues' --every 15m --approval <itemId>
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
omp bot routine-list [bot]
omp bot routine-pause reviewer triage
omp bot routine-resume reviewer triage
omp bot routine-rm reviewer triage
```

A bot can have at most 50 routines.

## Goals across restarts

A bot's long-running goal (its objective, status, budget used and last checkpoint) is stored in `~/.omp/bots/<id>/goal.json`. When the supervisor starts, every bot with an `active` goal gets a resume wake that carries the objective and the last checkpoint, so work continues after a reboot or a supervisor restart. Resume wakes are keyed by goal and checkpoint, so a restart never queues the same resume twice.

## The supervisor

Wakes are delivered only while a supervisor runs. It takes due wakes and, per bot, starts `omp --mode rpc` in the bot's workspace resuming its session, then delivers the wake as a prompt. One run per bot at a time, at most 2 runs overall; an idle child is closed after 5 minutes.

```
omp bot serve                 # foreground, until Ctrl-C
omp bot serve --daemon        # as a persistent unit of the omp daemon
omp bot install               # macOS: launchd user agent that runs `omp bot serve`
omp bot uninstall
omp bot supervisor-status
```

- `install` writes a launchd user agent (`dev.ohmypi.omp.bot-supervisor`) that starts `omp bot serve` at login and logs to `~/.omp/bots/supervisor.log`. It is macOS-only; elsewhere run `omp bot serve` under your own service manager.
- `supervisor-status` shows whether a supervisor runs, its pid, mode, children and last heartbeat, and whether the launchd agent is installed.

### Crashes

A run is never re-delivered. If the child dies mid-run, the run may already have had effects, so the wake fails for good and the bot's journal records `interrupted`. If the supervisor itself died and finds a wake still marked delivering when it starts again, it cannot know whether the run had effects: the wake is settled as `interrupted` with `uncertain: true`. Check `omp bot follow` and queue a new wake yourself if the work should be redone.

### Takeover and handback

```
omp bot takeover reviewer
omp bot takeover reviewer --no-attach
omp bot handback reviewer
```

`takeover` pauses unattended work for the bot (the supervisor closes its child) and opens the bot's session in your terminal, in its workspace. When you quit, the bot is handed back automatically. With `--no-attach` it only pauses and prints the `omp --resume` command to use; run `handback` when you are done.

## Inbox

Anything that needs your decision lands in the bot's inbox: routine approvals, confirmations a run asks for, and budget pauses.

```
omp bot approvals              # pending items of every bot
omp bot approvals reviewer --all
omp bot approve <itemId>
omp bot deny <itemId>
```

- Every item has an expiry (24 hours for approvals from runs and routines, 7 days for budget items). An item that expires is recorded as `timeout` and treated as denied.
- The first decision wins; `approve`/`deny` exit 1 if the item was already decided otherwise. `--by <name>` records who decided (default `owner`).
- An extension's `automation_request` hook can decide an item as it opens (`allow` approves, `deny` denies); `ask` or no answer leaves it for you.

## Budgets

Link a bot to a workflow budget envelope with `omp bot create … --workflow <id>` (see [Workflow budgets](budgets.md)). Before each run the supervisor checks the envelope. If admission refuses the run, the bot is set to `paused`, its journal records `budget_pause`, and a `budget` inbox item asks to raise the envelope (by default to double the current ceiling) and resume. Approving it raises the envelope and resumes the bot.

## Working together

```
omp bot send reviewer writer 'PR #42 needs release notes' --artifact report.md
omp bot group-create release reviewer writer tester
omp bot group-send release reviewer 'release branch is green' --artifact a.md,b.md
```

- `send <from> <to> <text>` hands off a message (up to 16,000 characters, plus artifact references) by queuing one `message` wake for the recipient. The handoff is journaled on both sides.
- A group holds 2–6 distinct bots. `group-send` hands off to every member except the sender.
- From a live omp session, IRC reaches bots too: a message to `agent://<bot>` (name or id) becomes a handoff wake for that bot. Bot receivers are attached when the session starts, so a bot created later is reachable from sessions started after it.

## Watching bots

```
omp bot status
omp bot follow
omp bot follow --bot reviewer,writer --limit 100
```

`status` lists each bot with its state, next wake, budget and last result. `follow` prints recent journal activity across bots (default 50 events).

## HTTP adapter

An optional local HTTP API for chat relays and web or mobile clients. It is off by default.

```
omp bot adapter-enable [--port N]      # default port 47831
omp bot adapter-disable
omp bot token-add phone --bots reviewer,writer --ops status,send,inbox,decide
omp bot token-add relay --bots '*' --ops list,status
omp bot token-rm phone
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

## Audit

```
omp bot audit reviewer > reviewer-audit.jsonl
omp bot audit reviewer --save
```

`audit` exports the bot's trail as redacted JSONL ordered by time: wakes, approvals, runs, tools, artifacts and spend, from the journal, inbox, budget ledger and the session and artifact files it references (by path, not content). `--save` writes the export under `~/.omp/bots/<id>/audit/` and prints its path; saving also applies retention: exports and decided inbox items older than 90 days are dropped, and only the newest exports fitting 64 MiB are kept.

## Files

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
    journal.jsonl         event journal (capped at 4 MiB)
    audit/
    workspace/            git worktree for --repo bots
```

Anyone who can read this directory can read your bots' memory, journals and inbox; keep your configuration root private.

## Limits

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
| Journal | 4 MiB |
| HTTP | 60 requests/minute per token, 64 KiB body |
| Audit retention | 90 days, 64 MiB of exports |
