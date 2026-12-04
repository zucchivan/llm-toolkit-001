# AGENTS.md

## Repository shape

`llm-toolkit-001` is a durable agent implementation loop (CLI under `src/`,
docs under `docs/`). The web UI is a **sub-product** under `ui/` with its own
PRD (`ui/PRD.md`), package, lockfile, tests, version, and CHANGELOG.

Keep the boundary: UI work follows `ui/PRD.md`; core changes for the UI are
limited to the additive seam in `ui/PRD.md` Appendix A. Do not fold UI scope
into the loop kit's scope.

## Optional session handoff

Use `$next-prompt` only when the user explicitly requests a paste-ready prompt
for a fresh session. See [the skill](.agents/skills/next-prompt/SKILL.md).

## Working defaults

- Commit small, coherent changes locally as you finish them when you are
  confident in the change and the relevant checks pass. Keep unrelated edits
  out of each commit.
- Push only when the user explicitly asks you to push.
- Use standard GitHub-hosted Ubuntu for build and test verification. Local
  source, diff, and workflow checks are fine. Record pending hosted checks
  before calling work ready. Open or update a pull request only when the task
  authorizes GitHub delivery. See [CI verification](docs/ci.md).
- Do not revert uncommitted changes you did not create; inspect `git status`
  first and build on top.
- Keep the CLI as the engine/automation interface; the UI invokes it, never
  reimplements the wave driver, gates, verifier, governor, or delivery.
- The core's dependency footprint stays unchanged unless the PRD's seam
  explicitly requires it; UI dependencies live in `ui/package.json`.
- For UI work, read `ui/PRD.md` before planning, and update `ui/CHANGELOG.md`
  for shipped milestones.

## Private paths and review evidence

- Keep real workstation paths, home-directory layouts, checkout and scratch
  locations, local account identifiers, and private artifact or repository
  locators out of Git. This applies to docs, examples, commands, copied logs,
  generated evidence, and commit messages, including in private repositories.
- Use repository-relative paths, caller-supplied variables, or clearly
  synthetic examples in tracked files. Published interface paths and fixed
  guest paths are fine. Keep exact local commands, unsigned working evidence
  and artifact maps in an operator-controlled directory outside all Git
  worktrees, using mode `0700` for the directory and `0600` for sensitive
  files. Use content digests to bind portable release records to that evidence.
- Enable the versioned staged-path check once per clone with
  `git config --local core.hooksPath .githooks`. For uncommitted handoffs
  involving docs, logs, commands, or evidence, run
  `.githooks/pre-commit --worktree`. CI scans new commits on pull requests
  and pushes. Check private locators before sharing.

## Storage awareness

- Treat disk space as limited. Before creating large temporary datasets,
  repeated runtime copies, or build artifacts, check whether existing data can
  be reused and avoid unnecessary duplicates.
- Keep generated files in clearly named, project-scoped temporary locations
  when practical.
- Do not delete, prune, or overwrite existing files unless the user explicitly
  asks.
