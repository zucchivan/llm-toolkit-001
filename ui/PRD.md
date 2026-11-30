# PRD — llm-toolkit-001 web UI

Status: draft for implementation · 2026-11-07
Owner: Ivan
Ship target: `ui/` sub-product, independent version from the loop kit

## 1. Summary

A local web control surface for one `llm-toolkit-001` loop. It answers three
questions without a terminal: **where is the loop, what needs a human, and what
did the agents actually change?**

The UI is a sub-product. It does not change loop semantics, config format, or
command behavior. It reads the loop's existing visibility output and invokes the
existing CLI. The only core changes are an explicitly versioned, additive "UI
seam" (Appendix A).

## 2. Problem

The loop is intentionally terminal-first, but the human loop is not a terminal
activity:

- `plan` stops for review in `router.md`; the review is a graph of tasks,
  dependencies, acceptance criteria, and target paths — awkward as prose.
- During `run`, the interesting state is spread across `router.md`,
  `.orch/wave-log.jsonl`, gate logs, verifier verdicts, `.orch/status.json`,
  and git state. `status --follow` gives a coarse panel; `inspect` is a
  snapshot.
- The M0-P14 serial driver freezes one candidate tree per wave and records
  gate/pass/acceptance/integration/workspace-disposal/publication receipts. The
  UI readout exposes additive revision, receipt-state, and latest-checkpoint
  facts, and P15 (ui 0.13.0) renders them: four receipt labels plus
  checkpoint-only diff reads on every diff route.
- A quarantined wave retains its pinned candidate for review and discards only
  its private workspace after an observed disposal receipt. A quarantine row or
  display patch alone is not rollback proof; the receipt journal is authoritative.
- Watching a run means babysitting a terminal, and switching context to check
  cost or the current task.

The CLI owns these operations, but the current evidence and recovery claims
have the limitations above; the UI must not present them as stronger guarantees.

## 3. Users and jobs

Primary user: the developer running one loop locally, on the same machine as
the repo and the provider credentials.

Jobs, in priority order:

1. Review a plan and decide whether to approve it (and which tasks to run).
2. Watch a live run: current task/wave, elapsed, spend, gate and verifier
   outcomes, failures.
3. Inspect what an implementer agent changed (per-task diff), especially after
   a failed wave or quarantine.
4. Intervene: handoff note, one-off verify, stop, export, resume after a
   provider-reset sleep.
5. Do all of the above for a run started in a terminal, not only one started
   from the UI.

## 4. Goals

- One phase-aware page that makes "where are we / what needs a human / what
  happens next" obvious.
- Full plan → review → approve & run flow without a terminal.
- Truthful live state for both UI-launched and terminal-launched runs.
- Per-task diffs, quarantine patches, and a live in-flight diff.
- Actions with exactly the CLI's semantics and safety (lock, exit codes,
  durability, resume).
- Local-only by construction: loopback bind, per-session token, no secrets in
  the browser.

## 5. Non-goals (v1)

- Editing `router.md`, `docs/prd.md`, `.orch/config.toml`, `PROMPT.md`, or
  `evals/recipes.toml` from the UI.
- Creating, deleting, or reordering tasks; overriding the planner's graph.
- Delivery override (`commit` / `pr`); delivery stays a config + CLI decision.
- Multi-project, project switcher, mobile.
- TLS of any kind (the LAN/Tailscale opt-in below ships plaintext-only, by
  design).
- User accounts, multi-user, shared servers.
- Live conversation token streaming or conversation search (the conversation
  list stays summaries; the drawer serves bounded read-only excerpts —
  Appendix A.5, shipped in 0.5.1).
- Editing git state, resolving conflicts, staging, or committing outside
  the CLI's delivery path.
- Browsing the durable SQLite store directly.
- Replacing the CLI. The CLI remains the engine/automation interface.

## 6. Product principles

1. **Attach first.** A run is a first-class thing whether it was started by
   the UI or by a terminal. The UI must work while a run holds the lock.
2. **The CLI is the contract.** Mutations spawn the CLI with the same flags a
   human would type. No reimplementation of the wave driver, gates, verifier,
   governor, or delivery in the server.
3. **Show truth, mark degradation.** Storage-mode and side-car-mode data look
   different; the UI says which one it is showing (and why) rather than
   pretending.
4. **Density over decoration.** This is an operator console. Tables,
   monospace, status glyphs + labels, restrained color.
5. **Diffs are display evidence.** Revision-qualified candidate artifacts are
   best-effort and may be absent or truncated. A display patch is not an
   acceptance certificate or rollback receipt. The live-diff route reads a
   frozen checkpoint (P15, ui 0.13.0) — an operator-checkout edit is never
   attributable to the task and must not be presented as its candidate.
6. **Nothing surprising.** No auto-approve, no auto-run, no hidden writes, no
   destructive action without a confirmation.

## 7. Scope (v1)

### 7.1 One phase-aware page

A single page, one project per server process, resolved from the `cwd` passed
to the command (default: current directory).

Persistent header:

- project path and kit/pi-durable versions;
- phase pill: `empty | planned | running | complete | blocked | quarantined |
  sleeping | planning`;
- current task + wave + local elapsed timer, when running;
- budget: spent / session ceiling, wave-warn threshold, spend rate;
- connection badge: `storage` (full readout) or `sidecars` (degraded, run owns
  the lock), plus `attached to pid N` when the run was not started by this UI;
- health dot (from `inspect --health` semantics) and alert text;
- actions: Plan, Approve & run, Run selected, Stop, Handoff, Verify, Export.

Main area, by phase:

| phase | main area |
| --- | --- |
| empty / no PRD | setup state: expected PRD path, `init` hint, Plan disabled until a PRD exists |
| planning | planning state: elapsed, cancel hint, last log line |
| planned | plan review: task cards in topological order, dependency chips, spec, acceptance, target paths, priority, selection checkboxes, Approve & run CTA |
| running / sleeping | live monitor: status strip, task table with current row highlighted, wave timeline, event log tail, current-task drawer |
| complete / blocked / quarantined | report: summary, spend, per-task outcomes, quarantine cards, export, "run again" |

Always available, non-modal:

- task detail drawer (task table row click);
- diff drawer (task or quarantine patch);
- event log panel (wave-log tail, filter by task/kind, pause, autoscroll);
- health panel (collapsible; errors and warnings first);
- notification stack (in-page toasts) and tab-title badge; an opt-in
  browser-notification toggle (§18, ui 0.10.0) raises an OS notification for
  new failure rows while the tab is hidden — permission is asked only by the
  toggle, never on page load.

No router library. Hash deep links only:
`#/task/<id>`, `#/diff/<task>`, `#/plan`, `#/health`.

### 7.2 Actions

The UI exposes exactly these mutations. Every one maps to a CLI invocation
(spawned as a child process, never imported).

| action | CLI equivalent | enabled when | notes |
| --- | --- | --- | --- |
| Plan | `plan [--prd path]` | no run active; router empty, or explicit replace confirmation | phase `planning` while it runs |
| Approve & run | `run --approve --revision <uuid> --tasks <id>…` | router planned/running with a visible plan revision; no other run active | the human approval stamp: the exact `{planRevision, selected}` tuple the dialog displayed (M0-P06) |
| Run selected | `run --approve --revision <uuid> --tasks <id>…` (checked ids only) | plan reviewed; selection non-empty; revision visible | subset of `todo` tasks; the same tuple rule — empty selection never becomes run-all |
| Stop | SIGINT to the active job | a running UI job, or a terminal-started run whose §7.2.1 identity verification passes | graceful; state stays resumable (exit 130); exactly one re-verified signal |
| Handoff | `handoff "<note>"` | always (publishes one atomically written note file; safe during a run) | claimed by the driver at a later wave boundary (oldest first, ≤ 3,000 chars per wave; M0-P17) |
| Verify | `verify --task <id>` | no run active; task has a retained candidate checkpoint | one-off read-only check of that candidate |
| Export | `export` | no run active | writes `.orch/artifacts/report.{json,html}` |

Guardrails:

- No config, router, PRD, or delivery editing. The UI has no `--deliver`
  control; in `delivery.mode = "pr"` core preflight therefore refuses before
  grant/model work and directs the operator to the CLI, where `--deliver`, the
  allowlisted origin, and reviewed base branch are confirmed.
- `run` always passes `--approve` from the Approve & run / Run selected
  buttons; there is no silent run.
- **Revision-bound confirmation (M0-P06, A.8):** opening a run dialog
  snapshots the displayed `{planRevision, selected ids}` tuple; confirming
  sends exactly that tuple — `--revision` plus repeated `--tasks` per id —
  and never re-reads the live selection. An empty selection or an absent
  plan revision disables/rejects the action; there is no fallthrough to
  run-all. Bare `run` (no flags) is sent ONLY by the explicit Resume path;
  it resumes the stored grant and never carries a new approval. If the plan
  is replanned behind an open dialog, the job uses the old revision and the
  CLI refuses it under the lock.
- Stop for a terminal-started run is offered only through the §7.2.1
  verification; an unverifiable holder is never signalled — the UI states the
  plain-words reason, and "stop it from its terminal" stands.
- Destructive-looking actions (Plan replace, Approve & run with quarantined
  tasks in the graph) require a confirmation dialog that states the effect.

### 7.2.1 Verified attached stop (M5-slice-3; Linux-only v1)

A terminal-started run may be stopped from the UI only when its process
identity verifies. The check runs server-side, straight off the operating
system, with NO seam change: `.orch/status.json` already carries
`lockedByPid`, and `/proc` carries the rest. ALL of the following must pass;
every failure answers with its plain-words reason and sends NO signal:

1. **Holder truth** — fresh, capped no-follow reads of `.orch/lock` and
   `.orch/status.json` agree on pid N, and Linux `/proc` confirms N is alive.
   A refused read, a mismatch, this server's own readout window, or a pid a
   running UI job record claims blocks attached Stop.
2. **Platform** — Linux `/proc` is required (501 when unavailable).
   macOS variant B is deferred (§18).
3. **Working directory** — `/proc/<pid>/cwd` realpath equals the project
   root. Failure text: "pid N is alive but its working directory is X, not
   this project".
4. **Command identity** — `/proc/<pid>/exe` and `/proc/<pid>/cmdline` match
   the SAME host-owned launch identity this UI records for its own jobs
   (M1-P01 step (f): `[node, ...(loader), entry]` selected and validated from
   the operator-selected trusted installation descriptor — never
   `KIT_UI_CLI_BIN`, the project's `.bin`, cwd or PATH), and the token
   immediately following the prefix is a lock-holding subcommand (`plan` or
   `run`). Tokens are compared canonically against the verified cwd. NOT
   required: any other token — flags, task lists. Anything else visible in the
   argv is ignored.
5. **One re-verified signal** — immediately before signalling, the full check
   re-runs (the run may have exited, or the holder may have changed between
   the browser's confirmation and now); the process start identity must still match, then exactly one `SIGINT` is sent —
   the kit's SIGINT clean-close path (exit 130, resumable). SIGTERM and
   SIGKILL are never sent. A check that fails on the second round answers
   "… nothing was signalled".

Lock-busy/staleness never auto-kills anything (§17): a stale or missing
holder, a changed pid, or a dead process stops every attempt at the check
that failed. The UI enables the attached Stop affordance only when the
latest `/api/jobs` payload reports the verification ok (that payload carries
the pid + command the confirm dialog shows); the POST re-verifies and is the
authoritative gate.

### 7.3 Run lifecycle

- **Launch:** spawn a detached job (Appendix B). The child keeps running if the
  browser or UI server closes.
- **Attach:** discover a live run from `.orch/status.json` (`lockedByPid`) and
  the wave log; display it identically to a UI-launched run, except for the
  "attached" badge; Stop follows the §7.2.1 verification.
- **Reattach:** on UI server start, scan job records for liveness and retain stale history. Ordinary Stop
  verifies the matching detached runner and its CLI child in `/proc`, including
  their relationship, working directory, executable, argv and start identity.
- **Sleep:** exit code 42 is surfaced as a distinct `sleeping` state with
  `sleepUntil` countdown when available, and a "Resume" action (= bare `run`:
  it resumes the stored grant exactly; no new approval is ever sent).
- **Exit codes (M0-P06/P14, A.8):** 0 is TWO outcomes told apart by durable
  state — whole-plan completion (the durable complete phase) vs "selection
  complete" (the granted subset fulfilled; todo tasks remain); 2 is a policy
  stop (quarantine/budget) or `recovery-required` uncertain effect — stopped
  short, never success; 42 sleeping; 1 error; 130 interrupted. The UI never infers completion from exit 0 alone
  and never presents a subset completion or an exit 2 as whole-plan success.

### 7.4 Diffs

- **Candidate artifacts (M0-P14):** the core attempts a revision-qualified
  flat `candidate-<revision>-<task>-w<N>.patch` plus stats side-car for every
  frozen wave candidate. The patch is the start-of-this-wave tree→candidate
  delta, not cumulative task history. Capture may fail or truncate; the
  artifact is display evidence, not an acceptance, rollback, or publication
  receipt.
- **Quarantine (P15 shipped, ui 0.13.0):** the pinned candidate is retained
  for review and the private workspace is discarded only after an observed
  rollback receipt. The UI renders the workspace-recovery label FROM that
  receipt — "discarded" appears only on a confirmed discard receipt; a
  quarantined status or a patch alone shows "no receipt" (or the recorded
  pending/failed/unknown state), never "rolled back".
- **Live (in-flight, P15 shipped, ui 0.13.0):** the live route reads ONLY the
  in-flight task's latest frozen checkpoint from the status side-car and
  diffs its immutable base→candidate trees (pure tree-to-tree plumbing: no
  working-copy read, no staging, no temporary index, nothing persisted).
  Before the first checkpoint it answers 409 with the reason; the drawer
  labels the freeze timestamp. Later operator-checkout edits are not task
  changes and cannot appear in the view.
- **Content:** file list with status (added/modified/deleted) and insertions /
  deletions; unified hunks with syntax-neutral line coloring; binary and
  oversized entries show stats + a notice, not content.
- **Exclusions:** engine-owned paths (`.orch/**`, `router.md`, `PROMPT.md`)
  are excluded from candidate artifacts and stats.
- **Semantics:** each artifact is wave-local (start tree→candidate). Retries
  start from the previous failed candidate; the accepted task lineage remains
  parent→candidate. M0-P15 ships the UI's revision/task/wave checkpoint-diff
  reads and the separate review/checks/recovery/publication labels: persisted
  reads select the CURRENT revision's newest candidate artifact (a legacy
  pre-revision patch is labeled "historical — no receipt" and never selected
  as current — in particular never for a new revision reusing a task id).
- **Wave scope (A.7, shipped 0.8.0; core source updated by M0-P14):** rows
  carry the wave start tree and frozen candidate tree. The tree-to-tree wave
  view uses those immutable OIDs; later operator-checkout edits are not wave
  changes.

### 7.5 Conversation visibility

- Conversation list with role (planner/implementer/verifier), task id, entry
  counts, resets, tool rounds, and per-conversation USD.
- Clicking a conversation opens its read-only drawer (and highlights its
  task): the stage-1 summary plus the A.5 bounded transcript excerpt
  (newest ≤ 2,000 entries, per-entry text capped, tool results collapsed;
  the caps state themselves in the drawer copy). Never a chat client.
- The verifier receives the diff stat + changed-file list plus the checked
  tree, the gate receipt id and the non-skipped gate outcomes; the UI must not
  imply it saw the full patch or every file.
- Approval requires per-criterion evidence on the checked tree (M0-P11): each
  pass must mark every criterion pass and cite `{"kind":"gate","id":…}` (an
  executed, non-scope, non-skipped passing gate) or `{"kind":"line","path":…,
  "line":…}` (an existing line in a text blob of that tree). Missing, malformed,
  duplicated, or unproven entries fail closed to `needs_human`; a well-formed
  explicit `reject` stays reject. Each pass commits its `loop.receipts` pass
  receipt before the next pass runs; verdict rows carry the additive `receipt`
  id. The UI renders these as recorded verdicts — it never treats an approval
  string count, an implementer status line, or a legacy row as conclusive
  evidence, and it does not decide human resolutions (that stays with the
  operator via the CLI).

### 7.6 Local operation — loopback default, opt-in LAN/Tailscale (C.1)

- Bind `127.0.0.1` by default. `--host <addr>` (or `KIT_UI_HOST`) opts into a
  non-loopback bind — a concrete interface address (LAN or Tailscale), a
  machine name, or `0.0.0.0` for every interface. The opt-in keeps the ENTIRE
  token model (Appendix C.1); there is still no TLS: over a Tailscale tailnet
  the encrypted mesh carries the traffic, over a raw LAN the HTTP — handshake
  token included — is PLAINTEXT and the startup banner says so.
- Per-session random token; the opened URL carries it once and is exchanged
  for an `HttpOnly; SameSite=Strict` cookie (Appendix C) — the flags never
  change with the bind, and the cookie is never `Secure` (no TLS).
- Default port: ephemeral (0), printed in the terminal; `--port` to pin.
- Open the browser automatically unless `--no-open`; failure to open prints
  the URL. A wildcard bind prints the machine's first LAN address (never
  `0.0.0.0`); loopback still reaches it.
- No provider credentials reach the browser. The UI server inherits the
  environment it was started with (same as the CLI).

## 8. UX flows

### 8.1 Cold start

1. `llm-toolkit-ui` (or `llm-toolkit-001 ui`) in the project root.
2. Missing `.orch/config.toml`: same plain-words error as the CLI, with the
   `init` command; exit 1. No UI.
3. Config exists but no PRD: page opens in setup state; Plan disabled with the
   expected path; everything else read-only/empty.
4. Config + PRD: Plan enabled.

### 8.2 Plan review

1. Click Plan (PRD path prefilled from config, editable path input).
2. `planning` state; live "still working" + elapsed.
3. On success: plan review. Tasks are ordered topologically; each card shows
   id, title, spec, acceptance, target paths, dependencies, priority, and
   whether it is selectable (dependencies `done`/empty).
4. Selection defaults to all tasks whose deps are satisfied. "Approve & run"
   confirms the count; "Run selected" runs the checked subset.
5. On planning failure: error state with the CLI's message, a retry button, and
   the log tail.

### 8.3 Live run

- Header shows current task/wave and an elapsed timer that ticks locally.
- Current task row is highlighted; completed rows keep their verdict/outcome.
- Wave timeline shows started/ended spans with outcome; a running span grows.
- Event log streams new rows; filters and pause.
- Current task drawer: spec, acceptance, target paths, feedback history, last
  gate summary, verifier verdict, live diff button.
- A failed gate or verifier rejection raises a toast; the task keeps its
  feedback rows so the next wave is explainable.

### 8.4 Quarantine

- Task turns red with a "quarantined" badge; the drawer explains the cause and
  shows any available revision-qualified candidate artifact and checkpoint.
  The workspace-recovery label is receipt-derived (P15 shipped, ui 0.13.0):
  "discarded" only on a confirmed discard receipt; task status or patch alone
  is not proof of rollback.
- Dependent tasks blocked by it are marked as blocked-by-dependency.
- Available next actions: Handoff, Verify, Export. There is no in-app
  resolution action and the UI must not invent one: unblocking a task is the
  operator's HUMAN decision at the CLI (M0-P18 `resolve`), so the drawer shows
  the copyable instructions instead —
  `llm-toolkit-001 resolve --revision <uuid> --task <id> --retry --reason TEXT`,
  and, only for a `needs_human` block, the
  `--accept-tree <oid> --evidence FILE` form — followed by `run`. No editable
  web authority, no “force done”, and no evidence editor belong in the UI.
  The UI renders the block reason and the refusal/remedy text the CLI prints;
  it never writes a resolution, an acceptance, or an integration ref.

### 8.5 Sleep (exit 42)

- Distinct sleeping banner with `sleepUntil` + countdown when available, and
  the cycle count.
- Resume action runs the CLI again; the durable sleep task resumes without
  losing state.
- The page stays live via side-cars while sleeping.

### 8.6 Completion

- Summary: tasks done/quarantined, waves, total spend vs ceiling, wall-clock
  span, delivery mode/outcome rows.
- Per-task diff access; Export button; "Run again" (only if todo tasks remain).

## 9. UI inventory

- `AppShell` — layout, header, notification stack, drawer host.
- `StatusStrip` — phase, current task/wave/elapsed, budget bar, connection and
  attach badges, alert.
- `PhaseView` — switches setup / planning / review / monitor / report.
- `TaskTable` — dense rows: status glyph + label, id, title, deps, waves,
  spend, last outcome; keyboard-navigable.
- `TaskCard` (plan review) — selection, spec, acceptance, target paths, deps.
- `TaskDrawer` — metadata, feedback timeline, gate summary, verdict, diff link.
- `DiffViewer` — file list, stats, hunks, binary/truncated notices, raw patch
  download.
- `WaveTimeline` — spans from wave-start/end rows; current span pulsing (motion
  reduced respected).
- `EventLog` — virtualized tail, filters, pause/autoscroll.
- `HealthPanel` — checks with severity, detail, and skipped-in-degraded mode.
- `BudgetBar` — spent/ceiling + wave-warn marker + per-model/task breakdown.
- `ActionDialog` — confirmations, PRD path, handoff note, selection.
- `JobsList` — UI-launched and attached runs, reattach/stale state.
- `Toast` / `TabTitle` — in-page notifications and title badge.

## 10. Visual design

- Dark-first, dense, terminal-adjacent; no chat bubbles, no ornamental cards.
- Base 13px UI text, 12px tables, `ui-monospace` for ids, shas, paths, logs,
  diffs.
- Palette via CSS variables: background, panel, elevated panel, border, text,
  muted, accent, ok, warn, bad, running, sleeping. Status is always
  glyph + label; color is secondary.
- Row height 28–32px; 8px spacing grid; one 150ms fade for drawers/toasts;
  honor `prefers-reduced-motion`.
- Desktop-first; usable down to ~1024px; no mobile layout in v1.
- Keyboard: `Esc` closes a drawer/dialog, `/` focuses the event filter, `?`
  opens a shortcut sheet. No single-key destructive shortcuts.

## 11. Data and contracts

### 11.1 Readout

The UI renders one `KitReadout` (the existing visibility seam), extended
additively by the UI seam. No new state model.

New readout fields (all optional, backward compatible):

```ts
interface KitReadout {
  seam?: 1;                       // present when the UI seam is available
  planRevision?: string;          // M0-P14 latest reviewed plan
  receiptStates?: {                // additive projection; loop.receipts is authoritative
    planRevision: string; taskId: string; wave: number;
    gate?: "pass" | "fail"; primary?: string; skeptic?: string;
    acceptance?: "accepted"; integration?: string; rollback?: string; delivery?: string;
  };
  checkpoint?: {                   // newest frozen candidate, if one exists
    wave: number; baseTree: string; candidateTree: string; asOf: number;
  };
  live?: {
    task: string;
    wave: number;
    startedAt: number;
    elapsedMs: number;
    pid?: number;
  };
  tasks: Array<KitTaskView & {
    status: "todo" | "in_progress" | "done" | "quarantined";
    diff?: DiffArtifactRef;
  }>;
  artifacts: Array<ArtifactFile & { kind: "gate" | "quarantine" | "diff" | "other" }>;
}

interface DiffArtifactRef {
  task: string;
  patch: string;                  // revision-qualified candidate artifact name, not content
  stats?: string;                 // artifact file name for the JSON stats
  bytes: number;
  truncated: boolean;
}
```

P15 renders `receiptStates` as four separate labels — review, checks,
workspace recovery, publication — via the core's shared `receiptLabels()`
derivation (the CLI's status/inspect/export views render the same words).
Each label is the recorded receipt state or "no receipt"; nothing is inferred
from task status (quarantine alone is not "discarded", approval alone is not
"published").

Modes:

- `storage`: the UI server acquired `.orch/lock`, read the full readout, released
  it immediately. Full sections present.
- `sidecars`: the lock was busy or acquisition failed; only
  `.orch/status.json`, `.orch/wave-log.jsonl`, artifacts, and live job records
  are used. Storage-only sections are absent; health marks them skipped; the
  UI shows the degraded badge and "last updated".

The server never holds the lock between requests. Readout acquisition retries
briefly on `LockBusyError`, then degrades.

### 11.2 HTTP API

All routes are same-origin + cookie/token authenticated (Appendix C); the
bind is loopback by default, with the opt-in LAN/Tailscale posture in
Appendix C.1. GETs need the session cookie from every peer in both postures.
JSON errors: `{ error: string, detail?: string }` with the listed status codes.

| method | path | purpose |
| --- | --- | --- |
| GET | `/` | SPA shell (built assets) |
| GET | `/api/readout` | current `KitReadout` + `mode` + `at` |
| GET | `/api/events` | SSE: `readout` snapshots, `job` updates, `heartbeat` |
| GET | `/api/jobs` | UI-launched + attached runs, with liveness |
| GET | `/api/jobs/:id` | one job record (status, exitCode, logPath) |
| GET | `/api/jobs/:id/log` | tail of a job log (`?n=200`, max 5000 lines) |
| POST | `/api/actions` | `{ kind, ...params }` → `202 { jobId }` |
| GET | `/api/tasks/:id/diff` | persisted patch + stats for the CURRENT plan revision's newest candidate artifact; `404` when none (a legacy same-named artifact is never served as current while a revision exists; with no revision known a legacy patch is served labeled `historical`) |
| GET | `/api/tasks/:id/diff?wave=N` | A.7 per-wave isolated diff between the wave's recorded trees; computed on demand, never persisted; `400` bad wave, `409` not isolatable (plain reason) |
| GET | `/api/tasks/:id/diff/live` | P15: the in-flight task's latest frozen checkpoint, tree-to-tree (`frozenAt` timestamp label; never the operator checkout); `409` if not in flight or before the first checkpoint (stated reason) |
| GET | `/api/conversations/:id/entries` | A.5 bounded transcript excerpt (≤ 2,000 entries; storage-mode lock-per-read; `404` unknown id, `409` while a run owns the lock) |
| GET | `/api/project/sources` | M5 read-only source viewers' data — M5-a: config + PRD; M5-b: PROMPT.md (fixed root path) + `evals/recipes.toml` (the engine gate loader's verdict; absence = defined empty-gates state). Raw text + verdicts; static files, no lock, ≤ 5 MiB text, `binary` labeled; there is NO mutation route for these files (§5). M1-P01: reads are canonical-root/root-relative and no-follow — a symlinked/escaping/oversized source returns `refused:{code,message}` with no `text` (not plain absence) |
| GET | `/api/artifacts` | artifact list (same as readout); M1-P01: fstat on the pinned no-follow directory handle — a symlinked/special entry is never listed and no link-target metadata is read |
| GET | `/api/artifacts/:name` | artifact text; allowlisted names, size cap; M1-P01: the bytes come from the no-follow host boundary (a symlinked artifact is `404`, never the link target) |
| GET | `/api/artifacts/:name?download=1` | the same artifact as an attachment, streamed from the ONE pinned safe-read handle: `404` absent, `409` with the typed refusal code (`symlink`/`hardlink`/`not-regular`/`too-large`/`unreadable`/`unsafe-root`) and NO bytes when the read is refused |
| GET | `/api/tasks/:id/diff?download=1` | the stored task patch as an attachment from the same pinned handle (`404` when no artifact is listed; the refusal contract above applies) |

Action body shapes:

```ts
{ kind: "plan", prd?: string }
{ kind: "run", approve: true, tasks?: string[] }
{ kind: "stop", target?: "job" }
{ kind: "stop", target: "attached", pid: number }   // §7.2.1; one re-verified SIGINT
{ kind: "handoff", note: string }
{ kind: "verify", task: string }
{ kind: "export" }
```

Rules:

- One mutating job at a time. `plan`/`run`/`verify`/`export` need the lock; if
  the lock is held or a job is active, `409` with the holder PID/phase.
- `handoff` is allowed during a run; it spawns the CLI, whose writer publishes
  one atomically written note file under `.orch/handoffs/inbox/` — no inline
  writer, no shared queue file (M0-P17).
- `stop` acts on a job launched by this server (`target: "job"`, the
  default), or — with `target: "attached"` — on the terminal-started run
  whose §7.2.1 verification passes. Anything unverifiable stays unsignalled:
  409 with the plain-words reason of the check that failed.
- Validation is explicit per kind; unknown kinds/fields → `400`. Never pass
  user input to a shell; argv arrays only.
- Job records and logs live under `.orch/ui/` (git-ignored with `.orch`).

### 11.3 SSE behavior

- Watch `.orch/status.json`, `.orch/wave-log.jsonl`, and `.orch/ui/jobs/` with
  `fs.watch` plus a 1s fallback poll (filesystem-dependent).
- Debounce 150ms; send a full `readout` snapshot per change (no patch protocol
  in v1). While a run is active, at least one snapshot every 2s so elapsed
  time is fresh even if the side-car is quiet.
- `heartbeat` every 15s. Reconnect sends a full snapshot. `Last-Event-ID` is
  not required in v1.
- The client replaces its store on each snapshot; local elapsed ticks between
  snapshots.

### 11.4 Artifact access

- Artifact names are validated against `^[A-Za-z0-9._-]+$` and resolved under
  `.orch/artifacts/`; path traversal → `400`.
- Text responses capped at 5 MiB; larger files return metadata + a download
  link. Diffs and gate logs are text; binary patches are labeled.
- M1-P01: every artifact read is root-relative through the canonical project
  root and the no-follow, capped host boundary (`src/util/safe-read.ts`). A
  listing skips symlinked/special entries (it never reports a link target's
  size/mtime); a text read returns `404` for absence/refusal; a `?download=1`
  stream reads from the pinned handle and answers `409` with the typed refusal
  code — never a `stat`-then-open that could follow a project link. The
  `.orch/wave-log.jsonl` tail is bounded (4 MiB / 20k rows, whole tail lines
  only), and the SSE fingerprint uses fstat on pinned entries.
- The UI never executes artifact content.

## 12. Security

- Loopback bind by default; non-loopback binds are the explicit opt-in
  (`--host` / `KIT_UI_HOST`) and keep the full token model (Appendix C.1).
  No TLS anywhere: a raw LAN is plaintext — anyone who can reach the port and
  learn the token acts as you — so Tailscale's encrypted mesh is the supported
  remote shape and the startup banner states the posture in words.
- Random 256-bit token per server start:
  - URL `?token=` is exchanged once for an `HttpOnly; SameSite=Strict` cookie,
    then stripped via `302` + `history.replaceState` on the client.
  - API requires the cookie; state-changing requests additionally require an
    `X-Kit-Token` header (or a same-origin `Origin` + `Sec-Fetch-Site` check).
  - SSE uses the cookie.
- Reject `Origin` values that are not the server's own origin for mutating
  requests.
- No secrets in `localStorage`/`sessionStorage`; no provider keys in the client
  bundle.
- Action allowlist is hard-coded; no generic shell/exec endpoint.
- The server runs as the same user as the CLI; it does not elevate.

## 13. Performance and limits

- Initial page load < 1s on the local machine (built assets, no CDN, no web
  fonts).
- Readout build + transfer typical < 250ms; SSE update visible < 1s.
- Storage-mode readout throttled to ≥1s between scans; side-car mode may update
  faster. Elapsed timers are client-side.
- Event log keeps the newest 2,000 rows in the DOM (virtualized or windowed).
- Diff rendering: lazy per file; first 2,000 lines per file; total 5 MiB; show
  truncation explicitly.
- No polling loops in the browser; one SSE connection plus retry/backoff.

## 14. Packaging and layout

`ui/` is an independent package in the same repository. It is **not** a root
workspace by default, so the kit's dependency footprint and `npm i` stay
unchanged.

```
ui/
  PRD.md
  README.md
  CHANGELOG.md
  package.json            # name: llm-toolkit-001-ui, private, own deps
  package-lock.json       # own lockfile
  vite.config.ts
  index.html
  src/                    # Svelte 5 app
    main.ts
    App.svelte
    lib/
      api.ts
      sse.ts
      stores.ts
      diff.ts
      format.ts
    components/
    styles/
  server/
    cli.ts                # bin: llm-toolkit-ui
    server.ts
    auth.ts
    jobs.ts
    readout.ts
    diff.ts
    static.ts
  test/                   # vitest + server contract tests + e2e
```

Commands:

```bash
npm --prefix ui install
npm --prefix ui run dev        # Vite + API server, for development
npm --prefix ui run build      # static assets into ui/dist
npm --prefix ui test
llm-toolkit-ui [--port 0] [--no-open] [--project .]
```

`llm-toolkit-001 ui` is a convenience forwarder in the kit CLI: it resolves the
`llm-toolkit-ui` bin and spawns it (process boundary, no import), passing the
arguments through. If the UI package is not installed, it prints the install
command and exits 1. The UI package owns the real entry point, so the
sub-product can move or be published independently without a cycle.

Stack: Svelte 5 + Vite + TypeScript, hand-written CSS, no component library, no
router, no state library. Charts are hand-rolled SVG. Icons are inline SVG.

Compatibility: `llm-toolkit-001-ui` declares a compatible kit range; the UI
requires `readout.seam === 1`. Against an older kit without the seam, it runs
in a degraded mode: live task/wave is unknown and per-task diffs are absent,
with a visible warning. The built UI runs on Node >= 22.19, same as the kit.
Installing UI development dependencies and testing with jsdom 31 requires Node
22.22.2+ on 22.x, 24.15.0+ on 24.x, or Node 26 and above.

## 15. Testing and acceptance

### 15.1 Automated

- **Engine seam tests:** wave-start sets `in_progress` + `wave-running` +
  `startedAt`; wave end clears/updates it; status.json carries the new fields;
  plan flushes `planning`; task patch + stats written on `done`; quarantine
  patch unchanged; engine-owned paths excluded; caps/truncation; no behavior
  change when the UI is absent.
- **Server tests:** token exchange + cookie, bad/missing token (401), cross-
  origin mutation (403), action allowlist, argv construction (no shell),
  lock-busy 409, job spawn/exit/reattach/stale, verified attached stop
  (§7.2.1: identity match signals once; every failed check signals nothing),
  artifact path traversal,
  SSE snapshot delivery and heartbeat,
  opt-in LAN bind (Appendix C.1): default loopback unchanged; a wildcard bind
  serves loopback too under the cookie; mutations still triple-checked on a
  LAN bind (cookie + X-Kit-Token + this-machine Host/Origin); foreign
  Host/Origin refused.
- **UI tests:** task table sorting/filtering, plan selection, diff parser
  (hunks, binary, truncation), status strip states, phase switching,
  empty/error states, confirmation dialogs.
- **E2E (faux):** the demo replay end to end through the UI.

### 15.2 Demo acceptance (no API keys)

The acceptance recipe is ALSO a shipped feature: ui 0.10.0 made it the
official demo mode — `llm-toolkit-ui --demo` (or `npm run demo` in `ui/`)
performs exactly the bake below in a temp project, sets `KIT_FAUX=1` +
`KIT_FAUX_SCRIPT=<baked>/smoke.replay` (an already-set script is honored),
prints a DEMO banner with the baked path, and serves the UI over it. Since
M0-P08 the demo is falsifiable at runtime: the bake installs the fixture's ONE
recipe file (three behavioral gates) and copies the reviewed gate bytes
(`examples/demo-prd/smoke-gate.cjs`) to `evals/smoke-gate.cjs` for execution —
`evals/` is a protected review control, so the executed assertion is not
task-writable. UI-side only — existing kit surface (`init`, the faux overlay,
the fixture), no kit change, `readout.seam` stays 1. The raw recipe remains
the documentation of what the mode does:

```bash
cp -r examples/demo-prd /tmp/demo && cd /tmp/demo
cp examples/demo-prd/smoke-gate.cjs /tmp/demo/evals/   # demo setup: reviewed bytes → evals/
npm i <kit repo>
llm-toolkit-001 init . --with-demo
# [roles.*] -> provider "faux", modelId kit-planner|kit-implementer|kit-verifier
# evals/recipes.toml (shipped with the fixture) -> gate-list/gate-query/gate-cli
#   → node evals/smoke-gate.cjs list|query|cli (behavioral: executes the product)
git init -q && git add -- . && git commit -qm base

npm --prefix <kit repo>/ui install
npm --prefix <kit repo>/ui run build
KIT_FAUX=1 KIT_FAUX_SCRIPT=smoke.replay llm-toolkit-001 ui
```

Pass criteria:

1. Plan completes; review shows the demo's tasks and dependencies.
2. Approve & run starts a detached job; the current task/wave and elapsed time
   appear within 2s.
3. Wave 1 fails its gate — the CASE-SENSITIVE `queryList` the scripted wave
   ships is rejected by the executed `gate-query` (behavior, not a grep-able
   token); feedback and the failed gate log are visible; wave 2 starts and
   repairs it from the gate feedback; the run completes.
4. The completed task's diff drawer shows its available candidate artifact.
   A quarantined variant shows the retained candidate and quarantine cause;
   the workspace-recovery label renders the disposal receipt (P15) — the
   status alone never claims rollback.
5. Budget spent, waves, and health match `inspect --json`.
6. Closing the browser does not kill the run; reopening the UI reattaches and
   shows the correct final state.
7. Starting `run --approve --revision <uuid> --tasks <id>…` (the revision the
   review shows) in a terminal while the UI is open shows the same
   live state with an "attached" badge; Stop is disabled until the §7.2.1
   identity check passes, then sends one verified SIGINT (exit 130,
   resumable). A terminal `run --approve` WITHOUT `--revision` is refused by
   the CLI (exit 1) — the same fail-closed contract the UI's server guards.
8. Export produces the same `.orch/artifacts/report.{json,html}` as the CLI.
9. The demo is falsifiable: create a detached view with
   `git worktree add --detach /path/to/result refs/kit/<revision>/accepted`, then
   run `node bin/render.js '/a/-b'` there. It exits 0 and prints exactly `a b`
   (a missing `renderList` export, a case-sensitive query or wrong stdout fails
   an executed gate — M0-P08; Node ≥ 23.6 for type-stripping). The operator
   checkout is unchanged.

### 15.3 Manual checks

- Token in the URL is exchanged and removed from the address bar.
- A second browser without the cookie gets 401.
- A malicious cross-origin POST is rejected.
- Large diff and large gate log stay responsive and say "truncated".
- Sleep/exit-42 state and resume work against the fake clock or a simulated
  replay.
- Keyboard-only operation for drawers, dialogs, and the event filter.

## 16. Milestones (execution option 1: vertical slices)

Each milestone is independently demoable and shippable. The UI seam lands
together with the milestone that consumes it.

### M0 — Walking skeleton (read-only, attach + launch)

- Core seam S1: truthful live wave status (`in_progress`, `wave-running`,
  `startedAt`, wave start/end rows, status.json extras).
- `ui/` package scaffold (Svelte + Vite + server), token/cookie auth, static
  serving, `GET /api/readout`, SSE, degraded-mode handling.
- Minimal page: header status strip, task table, event log tail; attach to a
  terminal-started run; `llm-toolkit-ui` bin + `llm-toolkit-001 ui` forwarder.
- Exit: a terminal-started `run` is visible live within 2s, including current
  task/wave and spend; the UI survives UI-server restart and reattaches.

### M1 — Control

- Detached job runner + job records + reattach/stale handling.
- Actions: plan, approve & run, run selected, stop (UI jobs), handoff, verify,
  export; confirmations; lock-busy errors.
- Plan review screen; planning state; sleep/exit-42 banner + resume; completion
  report.
- Exit: plan → review → approve & run → complete via the UI on the faux demo;
  close/reopen reattaches; stop interrupts gracefully and the next run resumes.

### M2 — Diffs

- Core seam S2: per-task patch + stats artifacts; live diff computation.
- Readout diff refs; diff API + artifact serving.
- Diff drawer (files, hunks, binary/truncated), quarantine patch view, live
  preview; diff access from the task table and completion report.
- Exit: every done/quarantined task in the demo has a correct diff; live diff
  works during a wave; caps and exclusions verified.

### M3 — Polish and hardening

- Health panel, alerts/toasts + tab-title badge, empty/setup/error states,
  keyboard shortcuts, accessibility pass.
- Faux E2E in CI, README/CHANGELOG, manual acceptance checklist.
- Exit: all acceptance criteria above pass; no known security or lock issues;
  docs describe degraded vs full mode and the core seam.

## 17. Risks and mitigations

| risk | mitigation |
| --- | --- |
| Core seam changes loop behavior | M0-P14 intentionally switches the serial driver to frozen candidates/receipts; core tests own that contract, and UI absence must not change it |
| Lock contention with CLI runs | acquire/release per read, retry then degrade to side-cars; never hold the lock |
| Detached jobs orphaned | job record + PID liveness + stale state; stop for UI jobs; clear log path; no auto-kill |
| Side-car drift / stale view | `at` timestamp, "last updated", degraded badge, health checks |
| Huge diffs/logs block the UI | caps, lazy file rendering, truncation notices, virtualized log |
| Localhost attack surface | loopback bind, per-session token/cookie, origin checks, hard-coded action allowlist |
| A LAN bind widens the surface | opt-in `--host` only (the default stays loopback); the per-session token + cookie + same-origin triple is unchanged — only the hostname gate widens, to this machine's names; raw LAN is plaintext and says so, Tailscale is the encrypted path (C.1) |
| Svelte 5 ecosystem churn | core Svelte + Vite only; no UI kit/router/state libs |
| Scope creep into a chat client | the transcript drawer is read-only and bounded (A.5: newest ≤ 2,000 entries, per-entry caps, no pagination, no writing); live token streaming and conversation search stay deferred; the list stays summaries |
| Diff semantics misunderstood | core candidate artifacts are revision-qualified and wave-local; label them as display evidence, not acceptance/rollback. The live route diffs a frozen checkpoint only (P15, ui 0.13.0) — operator-checkout bytes are never attributed to a task |

## 18. Deferred (explicitly not v1)

- Read-only conversation transcript drawer — shipped in ui 0.5.1 (Appendix
  A.5; bounded excerpts, no kit change); the §18 menu caught up at 0.9.0.
  What remains deferred: live token streaming + conversation search.
- Per-wave isolated diffs — shipped in ui 0.8.0 (Appendix A.7; kit 0.2.3).
- Light theme.
- Browser notifications (opt-in Notification API) — shipped in ui 0.10.0:
  a header toggle opts in; new failure rows raise an OS notification while
  the tab is hidden, gated on the browser's permission (asked only by the
  toggle) + the UI's localStorage preference; the in-page toasts +
  tab-title badge stay the always-on channel.
- LAN/Tailscale access with the same token model — shipped in ui 0.9.1
  (Appendix C.1; opt-in `--host`/`KIT_UI_HOST`, default loopback unchanged,
  no TLS; the token/cookie/same-origin model is identical on both binds).
- Multi-project switcher.
- macOS variant B for attached stop — the runner recording `{pid, argv,
  startedAt}` into `status.json` (the Linux `/proc` path ships in
  M5-slice-3, §7.2.1).
- Delivery toggle and config/PRD/router EDIT editors — the read half shipped in M5 (decision D5): `/api/project/sources` serves `.orch/config.toml`, the PRD, PROMPT.md and `evals/recipes.toml` raw + read-only; router.md stays plan-review-only; no editing route exists for any of them.
- Mobile/responsive layouts.

## 19. Decision log

| decision | choice |
| --- | --- |
| user / context | local, single-user control surface |
| core job | supervise and control a live run |
| run relation | launch + attach; terminal runs are first-class |
| launched-run lifetime | detached and reattachable |
| packaging | in-repo `ui/` sub-product, own PRD/package/version |
| read path | in-process `readout()` + watchers, lock held only per read |
| frontend | Svelte 5 + Vite + TypeScript, hand-written CSS |
| project scope | one project per `ui` process |
| actions | plan, approve & run, run selected, stop, handoff, verify, export |
| diffs | per task + quarantine + live preview; cumulative semantics labeled |
| app shape | one phase-aware page + drawers, hash deep links |
| conversations | summaries in the list; bounded read-only transcript excerpts in the drawer (Appendix A.5, shipped 0.5.1; the §18 close-out is 0.9.0) — live token streaming + conversation search stay deferred |
| auth | loopback + per-session token/cookie |
| visual | dense dark operational dashboard |
| alerts | in-page + tab-title badge |
| browser notifications | shipped as an opt-in extension of the alerts surface (ui 0.10.0): a header toggle asks the browser's Notification permission (never on page load) and the UI keeps its own localStorage preference; a new failure row raises an OS notification only while the tab is hidden — the in-page toasts + tab-title badge stay the always-on channel |
| demo mode | §15.2's no-API-keys acceptance recipe is a shipped feature, not just a runbook: `llm-toolkit-ui --demo` bakes `examples/demo-prd` into a temp project (faux roles, init scaffold, the fixture's ONE recipe file wiring three behavioral gates to the reviewed gate bytes copied into `evals/`, git base commit), exports `KIT_FAUX=1` + the replay to its spawned jobs via env inheritance, and serves the UI over it with a stated-words banner (ui 0.10.0; behavioral-gate bake ui 0.12.0/M0-P08; UI-side only — no kit change, `readout.seam` stays 1) |
| execution | vertical slices, walking skeleton first |
| attached stop | verified single-SIGINT for terminal-started runs, shipped in M5-slice-3 (decision D6, 2026-11-08, §7.2.1): live pid + cwd + installed-entry argv match; a failed check is a stated reason and NO signal; never SIGTERM/KILL; Linux-only v1 — macOS needs the deferred status.json runner extra |
| LAN/Tailscale access | shipped as the opt-in bind (`--host <addr>` / `KIT_UI_HOST`, default `127.0.0.1` unchanged, Appendix C.1): the SAME per-session token/cookie/same-origin model serves non-loopback peers — only the Host/Origin hostname gate widens, to any name that is this machine (interfaces incl. Tailscale, or a name resolving to one); no TLS by design — Tailscale's encrypted mesh is the supported remote path, a raw LAN is plaintext and the docs + startup banner say so in words (ui 0.9.1; kit untouched) |
| per-wave isolated diffs | shipped as Appendix A.7 (drafted alongside 0.7.1, implemented at the explicit go-ahead in the same wrap-up): wave start/end rows carry the wave's own git tree (optional additive `treeSha`; failed capture → row without the field, never a failed run; quarantine captures BEFORE the rollback), a tree-to-tree display wrapper with the A.2 exclusions/caps, readout spans echo start/end trees, and `GET /api/tasks/:id/diff?wave=N` + a wave selector in the drawer — the isolated view is labeled, the cumulative default stays, display diffs are never a rollback input (kit 0.2.3; readout.seam stays 1) |

## Appendix A — Core seam (required, additive)

The seam is versioned (`readout.seam = 1`). It must not change existing loop
semantics, config, docs, or CLI output for users who never open the UI.

### A.1 Live wave status

- `StatusPhase` gains `{ phase: "wave-running"; task: string; wave: number;
  startedAt: number }`. `StatusPayloads.phase` already includes
  `wave-running`; add `startedAt?: number`.
- At wave start, before `submitAndAwait`:
  - set the task's router status to `in_progress`;
  - append a wave-log row `{ kind: "wave", task, wave, verb: "start" }` with
    `ts = startedAt`;
  - flush `status.json` with the wave-running phase, task, wave, and
    `startedAt`.
- On every wave outcome (retry, done, quarantined, sleeping, budget):
  - append `{ kind: "wave", task, wave, verb: "end" }` with the outcome in
    `detail`;
  - set the task back to `todo` on retry, or the terminal status otherwise;
  - flush `idle` (or the existing terminal phase) with the message.
- `status.json` also carries `sleepUntil`, `activeAlert`, `consecutiveErrors`,
  `sleepCycleCount`, and `prdPath` when available, so an attached UI can render
  the governor state without storage.
- Planner: flush `{ phase: "planning" }` before the planning conversation;
  keep the existing `planned` commit after.
- `buildTimeline` uses the start/end rows so spans have real start times; rows
  remain append-only and mirrors stay byte-compatible.

### A.2 Diff artifacts (M0-P14 core cutover)

- Each frozen wave candidate gets a revision-qualified flat display artifact:
  `.orch/artifacts/candidate-<revision>-<task>-w<N>.patch` plus `.json` stats.
  The OIDs come from immutable Git trees; no operator-worktree capture or
  temporary index is used by the serial driver.
- The patch is the wave's start tree→candidate delta (create/modify/delete,
  binary and executable mode included), capped at 5 MiB with `truncated: true`
  in stats. Exclude `.orch/**`, `router.md`, and `PROMPT.md`. The artifact is
  never an acceptance, rollback, or publication input.
- Stats are `{task, planRevision, wave, baselineTreeSha, candidateTreeSha,
  generatedAt, files: [{path,status,insertions,deletions,binary}],
  totalInsertions,totalDeletions,bytes,truncated}`. Capture failure remains
  best-effort; receipts and pinned checkpoint trees are authoritative.
- **P15 (shipped, ui 0.13.0):** all task/live diff reads use the requested
  revision/task/wave checkpoint: persisted reads select the current revision's
  newest candidate artifact (legacy artifacts labeled historical — no receipt),
  and the live endpoint diffs the latest frozen checkpoint's immutable trees.
  A working-copy read is gone; operator-checkout edits are never labeled as a
  task change.
- No patch bytes are stored in durable docs or receipts (no DB migration).

### A.3 Readout

- Add `seam: 1`.
- Add `live` from the status side-car (merged in both modes; in storage mode
  the side-car is still the freshest source for elapsed time).
- M0-P14 adds `planRevision`, latest `receiptStates`, and the frozen
  checkpoint `{wave,baseTree,candidateTree,asOf}` to the readout/status side-car.
  P15 (ui 0.13.0) renders them as the four receipt labels and the
  checkpoint-only live diff; the journal remains authoritative.
- Add `tasks[].diff` refs to the latest current-revision candidate artifact and
  the `"diff"` artifact kind.
- In storage mode, read `.orch/status.json` for live fields and health parity;
  do not change the single-owner rule.
- Health: add a `seam` check (present/absent) and a `live` check (startedAt is
  within the expected window when a run holds the lock).

### A.4 CLI forwarder

- `llm-toolkit-001 ui [args…]` builds the host-owned installation descriptor
  (operator host profile + fixed defaults; never the target, cwd, PATH or a
  `KIT_*` value) and spawns the UI entry as ONE fixed literal argv —
  `node ui/bin/llm-toolkit-ui.js` — with the same args and inherited stdio/env
  (M1-P01 step (f)). There is no `ui/node_modules/.bin`, cwd or PATH candidate
  search; an invalid selected entry refuses and never tries another. No import
  of UI code from the kit.
- Missing/unselected UI package: print `npm --prefix ui install` (repo) / the
  package install hint and exit 1. An invalid selected UI entry prints the
  typed refusal reason and exits 1.
- No other core CLI changes.

### A.5 Conversation transcript excerpts (additive, inspector-level)
- The UI may show bounded, read-only transcript excerpts: `inspector.ts` gains `conversationEntries(loop, id, opts)` returning plain JSON-able entry shapes (kind, timestamps, and content fields as strings — no pi-durable types cross the module boundary; the UI server never imports kit.ts).
- Entry caps mirror the summary scan: at most MAX_ENTRY_PAGES_PER_CONV pages × ENTRIES_PER_PAGE entries per request (≤ 2,000), plus a `truncated` flag; no pagination protocol in v1 — the cap is the contract.
- Storage-mode only, lock-per-read: the excerpt is read inside the same brief `openProjectHarness` window the readout uses; side-cars mode answers with the established "conversation detail returns when the lock is free — a run is live" empty state. Never hold the lock between requests.
- Read-only: the callable only scans entries (same BACKGROUND_CONTEXT gated pattern as collectConversations); no writes, no CLI surface change, no behavior change when the UI is absent. Seam version stays `readout.seam = 1` (A.5 is additive surface, not a new seam version — note this choice in the PRD edit).

### A.6 Delivery truth (additive, read-only)
- `KitReadout` gains an additive `delivery` section: `mode` — the configured `delivery.mode` (§4.6: `none | commit | pr`) — and `rows` — the wave log's kind `"delivery"` rows echoed as plain JSON-able shapes (`ts`, `task`, `verb`, `wave?`, `detail?`). Both modes serve it: storage reads the mode from the open config; side-car mode best-effort re-reads `.orch/config.toml` (a static file, not the owned storage) and omits `mode` when the config itself is unreadable, while the outcome rows still come from the wave log.
- Read-only, and deliberately WITHOUT a UI mutation: per §5 delivery stays a config + CLI decision. The CLI's only delivery paths are the config's `delivery.mode` and the `--deliver` run qualifier the `pr` mode requires (a per-run override of what a human typed, not a safe toggle) — exposing either as an action would be the §5 non-goal and a §7.2 action-table change. No config write, no new CLI flag/command, no behavior change when the UI is absent. Delivery/config editing stays deferred to M5 (§18). Seam version stays `readout.seam = 1` (A.6 is additive surface, not a new seam version).
- M0-P14's core delivery rows are emitted after a confirmed `not_requested` or
  `published` receipt; the readout/status also carry the latest receipt-state
  projection. P15 (ui 0.13.0) renders the receipt labels — review, checks,
  workspace recovery, publication — with delivery driving the publication
  label ("not requested"/"pending"/"published"/"failed"/"unknown"). PR creation
  is optional and never merges the PR.

### A.7 — Per-wave isolated diffs (UI shipped 0.8.0; core source updated by M0-P14)

Drafted during the 0.7.1 wrap-up; implemented at the owner's explicit
go-ahead in the same wrap-up (the kit 0.2.3 seam + this UI's 0.8.0 route and
drawer).

- **Core cutover (M0-P14):** each serial wave now pins its start and frozen
  candidate trees under private refs and records both in the stage checkpoint.
  The operator index/worktree is neither sampled nor restored. Scope is
  integration parent→candidate; wave diff/progress is start tree→candidate.
- **Engine facts:** wave start/end rows carry the start tree and frozen
  candidate tree as optional `treeSha` plus revision/checkpoint/receipt-state
  fields. The exact candidate OID is also in `loop.receipts`; a failed freeze
  or uncertain effect stops the driver rather than fabricating an empty tree.
  Quarantine retains the pinned candidate and records confirmed disposal of
  only the owned private lease.
- **Display wrapper:** candidate artifacts use immutable tree-to-tree diffs
  with A.2 exclusions/caps (`.orch/**`, `router.md`, `PROMPT.md`; 5 MiB,
  `truncated: true`). Filenames are flat and revision-qualified. They are
  best-effort display evidence; rollback/recovery uses receipts and private
  refs, never a patch or an operator-working-tree restore.
- **Read path:** wave-log rows and the readout's wave timeline spans pass
  `treeSha` through as plain JSON-able shapes (`startTreeSha`/`endTreeSha`; the
  A.6 echo style). `seam` stays 1: additive surface only.
- **UI (§7.4):** wave rows/readout expose immutable OIDs and the current
  candidate artifact. The existing wave selector compares recorded start and
  candidate trees.
  P15 (shipped, ui 0.13.0) switched the live endpoint to the requested
  revision/task/wave checkpoint: the latest frozen checkpoint's
  base→candidate tree-to-tree diff, 409 with the reason before one exists,
  the freeze timestamp as the label. No UI mutation or rollback-from-patch
  path is added here.
- **Failure posture:** a missing/invalid frozen candidate is not represented
  as an empty diff. The driver leaves the task non-done and returns a stated
  recovery requirement; the last confirmed candidate remains pinned when one
  exists. No UI view may attribute later operator-checkout edits to that task.
- **Non-goals:** no per-wave rollback or wave-level approve/regate, no
  wave-log schema version bump, no UI mutation added by the P15
  receipt-badge/live-diff work (badges and the checkpoint read are read-only
  renderings), and no new UI dependencies.

### A.8 — Revision-bound control and observed outcomes (approved design scope; revision echo/exit 2 shipped by M0-P06, core checkpoints/receipts by M0-P14)

This amendment reserves design scope. **The revision echo/exact confirmation
and policy-stop exit 2 mapping are SHIPPED (M0-P06, ui 0.11.0).** M0-P14 now
ships the core driver cutover, stage checkpoints, receipt outcomes, frozen
candidates, and output-location/PR-preflight changes. **M0-P15 (ui 0.13.0)
SHIPS the receipt-based badges (four separate labels: review, checks,
workspace recovery, publication) and the checkpoint-only live diff.** Cache
metrics remain absent and the launcher keeps its existing resolution chain
until M1-P01. The amendment below authorizes trust hardening before packaging;
it does not claim that hardening is already shipped.

| Reserved design item | Required behavior and activation |
| --- | --- |
| Revision echo and exact confirmation | **SHIPPED (M0-P06, ui 0.11.0):** the UI snapshots the displayed `{planRevision, selected}` tuple when the dialog opens and confirms exactly that tuple (`run --approve --revision <uuid>` plus repeated `--tasks` per id). Empty selection or absent identity rejects/disables rather than becoming run-all; bare `run` is the explicit resume only; a replan behind an open dialog leaves the stale revision for the CLI to refuse under the lock. |
| Policy-stop exit 2 | **SHIPPED (M0-P06, ui 0.11.0):** the UI maps CLI exit 2 to a "stopped short" policy-stop state (toast + job chip + report badge), distinguishes whole-plan completion (durable phase) from selection completion, and never presents exit 0 alone as whole-plan success. |
| Receipt-based badges | **SHIPPED (M0-P15, ui 0.13.0):** review, checks, workspace-recovery, and publication render as four separate labels from the receipt projection (core-shared `receiptLabels()` derivation; the CLI views render the same words). Each label keeps not-requested/pending/unknown/no-receipt states; quarantined does not imply discarded/rolled back; review approval does not imply delivered. |
| Checkpoint diff, not working-copy diff | **SHIPPED (M0-P15, ui 0.13.0):** the UI's live view reads the requested revision/task/wave's frozen tree-to-tree checkpoint and returns a stated 409 before one exists; the freeze timestamp labels the view. Operator-checkout edits are not task changes. |
| Cache metrics with uncertainty | M2-P03 establishes the usage valuation/ledger and M2-P04 activates status/inspect/UI metrics. Uncached input, reads, writes, ratios, source, freshness, and comparable estimated savings must preserve unknown/partial values; no guaranteed cache hit or cash saving is claimed. |
| Trusted launcher resolution | **SHIPPED (M1-P01 step (f)):** the UI/CLI launch and attached-stop use ONE host-owned descriptor/argv identity (`[node, entry]`, or the documented dev-in-kit `[node, ui tsx loader, src/cli.ts]` form) selected and validated from the operator-selected installation; target-local `.bin`, cwd/PATH and `KIT_UI_CLI_BIN` can no longer select the CLI, the server passes a binding of the full launch independently of the job record and the detached runner revalidates it before spawning, and attached-stop verifies `/proc` `exe`/argv against that same prefix. Explicit absolute overrides belong only to the non-project host profile. No sandbox execution, package export, v2 DTO or UI state-writing authority is added by this amendment. **M4-P04** later locates that trusted CLI through installed package metadata and must preserve the M1 trust boundary. |

**Reserved for a separate M4 amendment:** live-plan/sequence side-car facts,
`seam: 2` and nullable read DTOs, the packaged read-only entry point, and
package-only UI consumption require M4-P01's explicit Appendix A amendment and
subsequent activation packets. A.8 does not approve those wire/package changes.

A.8 also does not authorize receipts, workspace isolation, sandboxing, a UI
state writer, automatic merge, or any implementation before its owning packet.
M0-P06's shipped rows stay exactly within that boundary: they read the plan
identity the core readout already exposes (Appendix A seam, no new core reads)
and spawn the same CLI argv a human types — no UI state writes, no
resolution/delivery command.

## Appendix B — Detached job runner

- Job record: `.orch/ui/jobs/<id>.json`
  `{ id, kind, argv, identity, cwd, pid, startedAt, endedAt?, exitCode?,
  status: "running" | "exited" | "failed" | "stale", logPath }`. `identity` is
  the host-owned launch identity recorded at spawn (M1-P01 step (f)):
  `{version, tool, installationRoot, node, entry, loader?, form, argvPrefix,
  source, descriptorSha256}`. The host supplies the project path, job ID
  and an independent digest of the immutable record fields to the detached
  runner. The runner pins the job directory, checks the binding and
  revalidates the selected installation paths before opening the log or
  spawning. It writes lifecycle updates from its verified in-memory record.
- Log: `.orch/ui/jobs/<id>.log`. The detached runner creates it exclusively
  and gives the CLI the opened descriptor for stdout and stderr. The runner
  survives server shutdown and writes the exit result atomically.
- Job observation uses capped no-follow reads. The filename fixes the job ID
  and log location. Log tails read at most 256 KiB and return whole lines.
  HTTP job/log reads return 409 on refusal. SSE reports a refused job-state
  observation as a `job-error` frame.
- On server start, records whose observed process is dead become `stale`.
  The newest 50 records or 14 days of history are retained, excluding active
  records from pruning. Attached runs are discovered using the agreeing
  lock and status PID, then verified independently for Stop.
- Env is inherited from the UI server (including `KIT_FAUX*`, provider keys)
  MINUS executable selectors: `KIT_UI_CLI_BIN`, undocumented `KIT_*` names,
  `NODE_OPTIONS`/`NODE_PATH`, `LD_*`/`DYLD_*` loader variables and
  `BASH_ENV`/`ENV`. The CLI's executable is the recorded absolute argv, never
  anything the environment names. No secrets are written to job records.

## Appendix C — Auth flow

1. `llm-toolkit-ui` generates `token = base64url(32 random bytes)` and starts
   the server on `127.0.0.1:<port>` with `--port 0` by default.
2. It opens `http://127.0.0.1:<port>/?token=<token>` (or prints the URL).
3. `GET /?token=…` validates, sets `kit_ui=<token>` (`HttpOnly`,
   `SameSite=Strict`, `Path=/`, no `Secure` on loopback), responds `302 /` and
   drops the query from the address bar.
4. Static assets: no auth (they are inert); API/SSE: require the cookie.
5. Mutations: require the cookie **and** an `X-Kit-Token` header (the SPA
   obtains the token value from a non-HttpOnly companion cookie set at
   handshake, or a same-origin `GET /api/session` that returns a CSRF token),
   plus `Origin`/`Sec-Fetch-Site` validation. Never accept cross-origin
   mutations.
6. A missing/invalid cookie returns `401` with a plain "reopen the URL printed
   in the terminal" message. Restarting the server invalidates all sessions.
7. The token never appears in logs after the initial URL; the server redacts it
   from access logs.

### C.1 — LAN/Tailscale posture (shipped: ui 0.9.1)

The bind is `127.0.0.1` by default and steps 1–7 above are unchanged. The
owner's LAN/Tailscale deferral ships as an OPT-IN bind switch — `--host <addr>`
(or `KIT_UI_HOST`) — that serves the same control surface to non-loopback
peers under the SAME token model. There is no second auth system and no TLS.

- **What the opt-in keeps, verbatim:** steps 1–7 — the per-session random
  256-bit token, the one-time `?token=` exchange, the
  `HttpOnly; SameSite=Strict` per-session cookie (never `Secure`: there is no
  TLS), the restart invalidates everything rule, and the token never logging.
- **Peer control:** `/api` and SSE require the session cookie from EVERY peer
  in both postures. The loopback-peer refusal (`403 this server is
  loopback-only`) is the default posture's gate only; on an opt-in bind it
  stands down because the bind itself was the opt-in.
- **Mutations:** unchanged triple — session cookie (401 path) + `X-Kit-Token`
  echo + same-origin referral. Only the Host/Origin HOSTNAME gate generalizes:
  it accepts any `http:` hostname on the session port that names THIS machine —
  a loopback or wildcard name, an IP literal of one of our interfaces
  (`os.networkInterfaces()`, LAN and Tailscale addresses included), or a name
  that resolves (`dns.lookup`, cached) to one — so a Tailscale MagicDNS name
  works exactly like `127.0.0.1` does on the default bind. A foreign or
  unresolvable Host/Origin is still refused with the plain reason.
- **Threat posture, in stated words:** there is NO TLS. Over a Tailscale
  tailnet the encrypted mesh carries the traffic and that is the supported
  remote shape. Over a RAW LAN the HTTP — the handshake URL with its token
  included — is PLAINTEXT: anyone who can reach the port and learn the token
  can act as you. Treat the printed URL as a secret, keep it out of chat and
  shell history, and prefer a tailnet (or an SSH tunnel) for anything beyond a
  trusted LAN. The startup banner states this next to the URL.
- **Surface notes:** one listener per process (no second port); a wildcard
  bind prints the machine's first LAN address in the URL (never `0.0.0.0`),
  and loopback still reaches it; the UI remains single-user — no accounts, no
  sharing, no multi-user anything.
- **Non-goals:** no TLS, no extra listener auth, no allowlist of LAN clients,
  no hostname pinning config. The opt-in is the whole switch.

## Appendix D — File/ownership boundaries

- **Core (kit):** `src/engine/waves.ts`, `src/engine/state.ts`,
  `src/engine/harness.ts` (`StatusPayloads`), `src/engine/planner.ts`,
  `src/engine/inspector.ts`, `src/util/git.ts`, `src/cli.ts` (forwarder),
  plus tests. All seam changes are additive.
- **UI sub-product:** everything under `ui/`, its own `package.json`,
  lockfile, tests, version, and CHANGELOG.
- **Runtime:** `.orch/ui/` for job records/logs; `.orch/artifacts/` for
  patches/stats/exports; no other writes.
- **Docs:** root README links to `ui/README.md`; this PRD owns the UI's scope;
  core docs mention only the seam and the `ui` forwarder.
