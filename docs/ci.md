# Continuous integration

Run the relevant local checks before reporting a change ready. Open or update a
pull request when the task authorizes GitHub delivery.

## Local verification

Run the relevant checks from the repository root with Node 24.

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
(cd sandbox/local/launcher && RUSTUP_AUTO_INSTALL=1 cargo test --locked)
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
using scripted model replies. The job also syntax-checks the sandbox shell
scripts and runs the Rust launcher's locked test suite.

The scripted tests need no provider keys. Native tests that require specific
bundle tooling or a delegated cgroup remain part of the host-specific
verification. [Native setup and verification](../sandbox/local/README.md)

Standard hosted runners are free for this public repository. GitHub Actions
uses a read-only token and SHA-pinned actions. Dependabot proposes monthly
action and npm updates, with CLI and UI npm updates grouped separately.
[GitHub Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions)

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

For initial setup, let the workflow pass on a PR before adding the required
check. If another PR lands first, update your branch and wait for the new run.
Keep the ruleset's required check name in sync if you rename the job.
[GitHub rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets)
