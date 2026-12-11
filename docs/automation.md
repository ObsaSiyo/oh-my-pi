# Automation: Local Prompt, Loop and Schedule Control

`omp automation` sends prompts to, and reads and controls `/loop` and `/schedule` in, an interactive session you already have open, from another terminal on the same machine. Nothing leaves your machine: no relay, no network port.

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

- `queue` sends the prompt the way the composer does: queued as a follow-up while a turn runs (`"admission": "queued"`), otherwise it starts a turn (`"started"`).
- `queue-remove` removes a queued message whose text matches `--prompt` exactly. `--queue` picks `followUp` (default) or `steering`. A missing message fails with `not_found`.
- `loop-start` takes exactly one of `--iterations` (number of turns) or `--minutes`. Loops are always bounded.
- `loop-start` also takes at most one of `--while <cmd>` (keep looping while the shell command succeeds) or `--until <cmd>` (keep looping until it succeeds), like `/loop`. The count or duration bound still applies.
- `goal-set` sets the `/goal`, or replaces the active one, and starts working on it. A paused goal must be resumed or cleared first. `goal-pause`, `goal-resume` and `goal-clear` act like `/goal pause`, `/goal resume` and `/goal drop`; `goal-clear` does not ask for confirmation. Goal actions fail with `unavailable` when `/goal` is unavailable at the host (plan or vibe mode, or `goal.enabled` is off).
- `--when` uses `/schedule` syntax: a duration such as `2h30m`, a clock time such as `14:05`, or `reset`.
- The `--id` for `schedule-cancel` is the id shown in `status`.
- Use `--pid <pid>` only when several sessions publish an endpoint and `status` shows more than one.
- Every change must name the current session. If the session has changed since you copied its id, the request fails with `stale_session`.

## Confirmation at the host

`queue`, `loop-start`, `schedule-add`, `goal-set` and `goal-resume` cause model turns, so the session shows a confirmation dialog in its terminal. For `loop-start` with `--while` or `--until`, the dialog shows the shell command. The dialog closes after two minutes without an answer, which counts as declined. Nothing starts until someone at the host approves it. `loop-stop`, `schedule-cancel`, `queue-remove`, `goal-pause`, `goal-clear` and `status` do not prompt.

## Errors

Failed requests print a JSON result with `"ok": false` and an `error` code, and the command exits nonzero.

| Code                       | Meaning                                                                              |
| -------------------------- | ------------------------------------------------------------------------------------ |
| `stale_session`            | The session changed since you copied its id. Run `status` again.                     |
| `denied`                   | The host declined the confirmation, or no answer came within two minutes.            |
| `busy`                     | Another automation request is already waiting for confirmation.                      |
| `loop_active`              | Loop mode is already on. Stop it first or wait for it to finish.                     |
| `not_found`                | No pending scheduled prompt has that id, no queued message matches, or no goal to act on. |
| `unavailable`              | `/goal` is unavailable at the host (plan or vibe mode, or `goal.enabled` is off).   |
| `invalid_argument`         | A flag value is wrong, such as an unparsable `--when` or a non-positive bound.      |
| `authentication_failed`    | The bearer token did not match. Usually the session restarted; run `status` again.  |

Requests that cannot be routed to a host, or that hit an ambiguous one, fail in the CLI with an error message and exit code 1.

## Limits

- Only interactive sessions publish an endpoint. Print-mode and RPC runs do not.
- RPC clients drive their own session: they queue with `follow_up`, set goals with `goal`, and manage schedules with `schedule_list`, `schedule_add` and `schedule_cancel` (scheduled prompts are delivered while the RPC process runs). Loop mode exists only in interactive sessions.
