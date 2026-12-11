# Workflow budgets

A workflow budget is an owner-approved spending envelope shared by every session linked to one workflow: the parent session, its subagents and child sessions, scheduled prompts and `/loop` replays. It sits on top of the existing per-session limits; `session.warnCost`/`session.maxCost` (`--warn-cost`/`--max-cost`) and the `/goal` token budget behave exactly as before.

Durable bots link to an envelope with `omp automation bot-create --workflow <id>`; see [Bots](automation.md#budgets).

## Envelopes

An envelope records the workflow id, owner, scope, unit (`usd` or `tokens`), horizon (start, optional end), ceiling, revision, status (`active`, `exhausted`, `closed`) and who approved it. Envelopes live under `<config root>/budgets/` as `<workflowId>.json` (file mode 0600, directory 0700).

An envelope that is missing, unreadable or past its horizon end reads as **unknown**. Unknown never means "unlimited": a linked session with an unknown envelope is refused admission.

The session's link to its workflow (`workflow_link`) survives reopening the session, is inherited by child sessions, and is untouched by `/goal` replacement.

## `/budget`

```
/budget create <ceiling> [usd|tokens]
/budget raise <ceiling>
/budget close
/budget show
```

`create` and `raise` open a confirmation dialog at the host terminal and record the result as an approval; the decision spends that approval exactly once. A raise without a fresh granted approval is refused and leaves the envelope unchanged; each approved raise bumps the revision by one. `close` blocks new admission. `show` prints the snapshot described below.

## Endpoint ops

The `omp automation` local endpoint exposes `budget_show` (a read) and `budget_raise` (`sessionId`, `ceiling`, optional `workflowId`). `budget_raise` always asks at the host and is recorded in `approvals`; the endpoint never raises a budget on its own. A ceiling at or below the current one is refused with `invalid_argument` without opening a dialog, and `budget_show` omits the owner and approver. The CLI forms are `omp automation budget-show` and `omp automation budget-raise --session <id> --ceiling <n>`. Over RPC, `get_budget` returns the linked snapshot (`null` while unlinked). Turn-starting ops are refused with `budget_exhausted` before any approval dialog opens when the workflow gate would refuse the turn's next request: the check uses the same reservation estimate and headroom as the gate.

## Gate order

Every model turn passes the admission gates in a fixed order; the first refusing gate wins and is named in the refusal:

1. `provider-quota` — provider usage reports (stale reports are skipped)
2. `session.maxCost` — the per-session cost cap
3. `workflow-envelope` — the workflow envelope and its ledger
4. `goal-token-budget` — the active `/goal` budget
5. `turn-cap` — loop/schedule turn limits
6. `max-time` — deadlines

Within the workflow gate, a request whose model price is unknown is refused under the hard policy rather than admitted unpriced. A small headroom share (5% of the ceiling) is held back from ordinary admission.

Each request reserves an estimate, not a provider ceiling: its prompt tokens (about one token per three serialized characters, a fixed allowance per image) at the input rate, plus an output allowance at the output rate. The output allowance is the request's max output tokens capped at 8,192, so a short turn on a model with a large max output (64k for Haiku 4.5) does not hold the whole worst case. A response that runs past its reservation is settled at its measured cost with the overrun recorded in full, and the next admission sees it.

## Ledger

Each workflow has an append-only ledger (`<workflowId>.ledger.jsonl`, mode 0600) of `reserve`, `settle` and `release` entries. Reservations are taken under a per-workflow lock, so parent and child gates on the same workflow cannot together oversubscribe the remaining balance. Settlement records the provider-measured amount (or an estimate, or `unknown`) without clipping: an overrun past the reservation is recorded in full and stays in the balance.

The balance is computed from the ledger alone, so restarting, resuming a session or replacing its goal never resets it. Reservations left open by a process that ended are reported as `budget_interrupted` and stay reserved; they are never guessed settled.

Once the envelope is exhausted, due scheduled prompts are dropped without being completed or retried, and `/loop` replays stop without submitting or counting an iteration. A loop whose iteration the gate refuses mid-request ends with reason `budget` too, instead of pausing for a retry. Such stops are labelled `stopped`, never `completed`.

## Visibility

One snapshot feeds every surface: `/budget show`, `omp automation` status, RPC `get_budget` and the status-line segment (`budget $1.20/$5.00 stopped`), shown in the `default` preset while the session is linked to a workflow (add `budget` to the segments of other presets or a custom layout). It reports scope, unit, period, ceiling, reserved, measured, estimated, unknown operations, remaining (negative after an overrun), provenance and status (`active`, `stopped`, `closed`, `unknown`). It carries no owner, approver or account identity. Budget events (`budget_reserve`, `budget_settle`, `budget_refused`, `budget_revised`, `budget_interrupted`) appear in the automation event journal.

## Cost accounting

Every charge omp records names its price: provider, model, the price-catalog revision, currency (USD), the input, output, cache-read and cache-write rates, and when it was priced. Cached input is charged at that model's own cache rates. A model whose catalog prices are missing or all zero is **unknown**, never free: its usage is recorded as an unknown charge, not as $0, and a later catalog change never rewrites an amount already written. Each charge has a provenance: `provider-measured` when the provider itself reported the charge, `catalog-estimate` when omp priced reported usage from the catalog, or `unknown`.

Each model request is one operation, tagged with its session, the operation that started it (for a subagent, the turn that spawned it) and a channel: `main`, `subagent`, `side:compaction`, `side:advisor`, `side:background`, `retry`, `scheduled` or `loop`. A subagent's spend is counted once, under its own operation, so totals never count it twice. Operation ids survive resume and are passed to subagents in other processes.

A session not linked to a workflow budget still records its cost, in a per-session ledger at `<config root>/costs/<rootSessionId>.ledger.jsonl` (mode 0600, same format as workflow ledgers). Sessions that predate it have no rows for their earlier turns: on resume, those assistant messages are reported as a historical gap with a count, never filled in as charges. While there is a gap, an unknown charge, or no ceiling, the remaining amount is shown as unknown (`?` in the status line) instead of a balance that might be wrong.

A stream that is aborted or fails is settled with whatever usage the provider reported and labeled partial. A charge that arrives after a workflow budget stopped is still counted, overrun included, but the workflow stays `stopped`. Every report lists what it does not cover: external commands, unmetered providers and charges made outside omp.

`/budget show`, RPC `get_budget` and the status line (`cost $0.88?` for an unlinked session) show per-channel and per-operation totals, provenance counts, exclusions, the historical gap and current warnings (`historical_gap`, `unknown_charges`, `partial_charges`, `overrun`). `/budget show` and the status line also work for an unlinked session once it has recorded cost (a ceiling-less ledger, remaining unknown). `get_budget` stays non-breaking: it returns `null` for an unlinked session, `ceiling` and `remaining` are always numbers, and the added fields (`source`, `byChannel`, `operations`, `warnings`, `exclusions`, `partial`, `overrun`, `spent`, `provenanceCounts`, `historicalGap`, optional `remainingUncertain`) come in addition to the existing ones. `remainingUncertain: true` marks a `remaining` that may overstate the balance (historical gap or unknown charges). A prompt refused before it was sent is handed back with lifecycle `dropped`; a due scheduled prompt whose send threw is handed back as `failed` and its `schedule_dropped` reason is `failed`. Neither is reported as completed or retried silently.

This is accounting, not a billing cap. omp reads no provider invoices or account usage and sets no provider billing limits; the existing `--warn-cost`, `--max-cost` and RPC `cost_cap` behavior is unchanged.

## Token awareness

Tokens are not dollars, provider quota or the context window. Every settled request records the provider's reported token fields (`input`, `output`, `reasoning`, `cacheRead`, `cacheWrite`) on its ledger row; a field the provider did not report is **unknown**, never zero. A settle with no report counts as an unknown operation. Each operation counts once: a duplicate settle receipt is refused and changes nothing, and a resumed or restarted session reads the same ledger. The goal token budget keeps its own counting.

RPC `get_token_usage` returns the session's reported usage (linked workflow ledger, else its root-session cost ledger): measured and unknown operations, per-field totals, `unknownFields` (totals that are lower bounds), `billable` (input + output + cache write) and provenance. With `nextRequestTokens` it also returns a `decision` (`allowed` or `blocked`, with a reason, the remaining tokens and the estimate's uncertainty). The owner-approved token envelope is the hard admission the workflow gate already enforces; a session with no token envelope is always `allowed`. Estimates (`estimateRequestTokens`) are never exact: there is no tokenizer, images use a flat allowance and opaque replay data are flagged `images` / `opaque-replay`, and the estimate is recomputed per model. omp never switches models or accounts to avoid a token stop and infers no provider-wide or weekly balance.

## Non-goals

Pi-durable's per-instance `createBudget` token budget (a warning at 80%, sends refused once exceeded) served as a design reference only. Workflow budgets add no second scheduler — scheduled prompts and loops keep their existing runners and only consult admission — and claim no provider-account authority: the envelope limits what omp spends, it does not read or set provider billing limits.
