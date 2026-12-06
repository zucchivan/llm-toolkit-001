# Continuous integration

Standard GitHub-hosted Ubuntu is the default build and test environment. Run
source, whitespace and private-path checks locally as appropriate. Record the
tested revision, workflow and outcome. Open or update a pull request when the
task authorizes GitHub delivery.

## Verification commands

Run the relevant checks from the repository root with Node 24 on the hosted
runner. These commands also describe how to reproduce a check on an operator's
disposable runner.

```bash
npm ci
npm --prefix ui ci
npm run typecheck
npm run build
npm test
npm --prefix ui run typecheck
npm --prefix ui run check
npm --prefix ui run build
npm --prefix ui test
npm --prefix ui run test:e2e
```

## GitHub Actions

GitHub Actions tests the proposed merge for pull requests to `main`, reruns
when the PR branch changes, and cancels superseded runs. It also checks pushes
to `main` and supports manual runs from the Actions tab. Every PR gets the same
check, including documentation and dependency changes.

`CI checks` runs on a standard Ubuntu 24.04 runner with Node 24. It checks the
PR diff for whitespace errors, installs both npm lockfiles, typechecks and
builds both packages, and runs their test suites. The CLI suite includes the
built-CLI release smoke. The UI suite includes the separate end-to-end command
using scripted model replies. The scripted tests need no provider keys.

Standard hosted runners are free for this public repository. GitHub Actions
uses a read-only token and SHA-pinned actions. Dependabot proposes monthly
action and npm updates, with CLI and UI npm updates grouped separately.
[GitHub Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions)

## Optional sandbox checks

Once the workflow is on the default branch, open **Actions → Sandbox checks**
in the repository. Click **Run workflow**, select the branch to test, check
**Run sandbox script syntax checks and native launcher tests**
(`run_native_sandbox`), then click **Run workflow** in the dropdown.

The checkbox defaults to unchecked, which skips the entire sandbox job.
Pull requests and pushes do not trigger this workflow. An enabled run uses
GitHub-hosted Ubuntu 24.04 to check `sandbox/local/*.sh` with `bash -n` and
run `cargo test --locked` in `sandbox/local/launcher`.

Real sandbox qualification, including tests that require bundle tooling or
a delegated cgroup, remains deferred.
[Native setup and verification](../sandbox/local/README.md)

## Focused hosted loop tests

**Hosted loop tests** runs on `ubuntu-24.04` with Node 24 and the core lockfile.
It checks types, runs the built CLI release smoke, and exercises interrupted
stages, spending admission and skeptic review with scripted fixtures. It runs on
pull requests changing its workflow and can be dispatched manually once the
workflow is on the default branch. The full `CI checks` job remains the required
merge check. [Focused workflow](../.github/workflows/hosted-tests.yml) ·
[Manual workflow runs](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow)

Use the full job for routine evidence and the focused job for targeted runs.
When adding a built-CLI restart case, run both invocations in the same job
against the same disposable fixture and durable state. Keep provider
credentials, private source and raw run state out of the workflows, logs and
artifacts.

Live-model evaluation is deferred. Before authorizing a manual pilot, choose
an available disposable runner and reviewed revision, keep provider credentials
out of project subprocesses, set provider-side spend limits and set
`[delivery]` mode to `"none"`. Publish only reviewed aggregate results. The
CLI and project commands share the job environment under the current host
execution model.

Keep exact private evidence outside all Git worktrees. Public records can name
the tested commit, public runner label, check outcomes and reviewed aggregate
metrics. Keep private repository and artifact locators, local paths,
credentials, raw transcripts and raw logs out of public records.

## Main branch rules

In **Settings → Rules → Rulesets**, create or maintain one active branch ruleset
named **Protect main** with these settings.

| Setting | Value |
| --- | --- |
| Target branches | `main` |
| Bypass list | Empty |
| Restrict deletions | On |
| Block force pushes | On |
| Require a pull request before merging | On, with 0 required approvals |
| Require status checks to pass | `CI checks`, with GitHub Actions as the source |
| Require branches to be up to date before merging | On |

Keep the ruleset's required check name in sync if you rename the job.
[GitHub rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets)
