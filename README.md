# llm-toolkit-001

Command-line tool for running coding agents against a set of requirements in an existing Git repository. It’s meant for work that spans many tasks. You own your loop by choosing the model provider for each role, approving the plan, and setting the spending limit. Once the run starts, you can leave it working and step in when it needs a decision.

The kit uses separate model roles to plan, implement, and verify. It works through approved tasks one at a time, records the checks and review for each accepted Git tree, and saves progress so you can resume an interrupted run.

The kit includes an optional local web UI for following and controlling runs. You can extend it or build your own UI around the same CLI interfaces for run status, task history, diffs, and verification results. [Web UI](#more-ways-to-use-the-kit) · [UI integration contract](ui/PRD.md#appendix-a--core-seam-required-additive)

## Why run one task at a time?

Each task starts from the last accepted change. That avoids having to merge competing edits from concurrent tasks and surfaces integration problems as each change is checked on top of the work already accepted. Agents work from a single known baseline, and human reviewers can see what each task changed and which checks ran on that exact Git tree. Independent tasks also wait their turn, so they can take longer than they would in parallel. Your checkout stays available throughout the run.

Suppose the process stops after review while opening a pull request. The CLI records acceptance and publication separately. On restart it checks what happened to that PR. If it can confirm the outcome, it can continue. If the outcome is uncertain, it stops for recovery before starting the next task. [Result and recovery contract](docs/project-contract.md#m0-p14-serial-candidate-and-result-contract)

**Use trusted projects only.** Coding tools, gate commands, and baseline probes run in the same environment as the CLI. Use a disposable runner you control when you want to keep those runs off your workstation. Built-in Linux containment is deferred. [Hosted testing](docs/ci.md) · [Local sandbox status](sandbox/local/README.md)

## Choose where to spend your model budget

Choose a provider and model for each role in `.orch/config.toml`. You can mix providers in one run and swap the model for any role while keeping the same planning, implementation, and verification workflow.

| Role | Job |
| --- | --- |
| Planner | Reads the requirements and proposes tasks, dependencies, target paths, and acceptance criteria for you to review. |
| Implementer | Edits files for one approved task. A repair attempt gets feedback from the failed check or review. |
| Verifier | Reviews the candidate against each criterion and cites evidence. By default, a fresh second review challenges a primary approval. Both passes use the configured verifier model. |

This example uses the open-weight DeepSeek V4.1 Flash as the implementer. Check your installed provider catalog for model availability. [Shipped defaults](template/.orch/config.toml)

| Role table | `provider` | `modelId` |
| --- | --- | --- |
| `[roles.planner]` | `anthropic` | `claude-opus-5-5` |
| `[roles.implementer]` | `deepseek` | [`deepseek-flash`](https://api-docs.deepseek.com/news/news261017/) |
| `[roles.verifier]` | `openai` | `gpt-6.2-sol` |

**Planned for M2.** New projects will start routine coding on the cheaper implementer. The proposed policy calls on the planner’s more capable model in the following cases.

- **For a repair**, the previous attempt must have changed the candidate and be eligible for retry. An executed project check must have failed, or the verifier must have rejected a criterion with valid evidence. The stronger model gets the next repair attempt. A provider transport error, repeated failure, or inconclusive verdict alone does not qualify.
- **For review**, either pass uses the stronger model when the task has already needed a gate or verifier repair, has no target paths, or has no passing executable check beyond scope. The same rule applies to binary or unmeasurable changes, changes touching more than three files or exceeding 100 added and deleted lines combined, and edits to designated security, migration, or package-management paths.

The policy keeps the same retry and spending limits. Existing configurations keep their fixed model assignments. M2 calls for an evaluation before routing is activated. [Routing rules](docs/engineering-plan/README.md#section-3-data-model-config-schema--seam-changes) · [Evaluation and rollout](docs/engineering-plan/M2.md)

## Try the demo without API keys

In the included demo, the coding model writes a search filter that only matches exact case. The requirement says search should ignore case. A test runs the filter, catches the mistake, and sends the failure back for repair. The next attempt passes.

From the kit checkout, use Node 24 and Git. The CLI supports Node 22.19 and later. The demo itself needs at least 23.6 to run its TypeScript files directly.

```bash
npm ci
npm run build
npm test -- test/m0-release.test.ts
```

The test runs the built CLI against a disposable repository with scripted model replies. It checks the accepted program by invoking `node bin/render.js '/a/-b'` and expecting exactly `a b`. To run the same fixture by hand, follow the offline smoke instructions. [Fixture](examples/demo-prd/README.md) · [Manual walkthrough](docs/project-contract.md#m0-release--migration-checklist-m0-p19)

## Run it on your project

After building the kit, run `npm link` from the kit checkout to put `llm-toolkit-001` on your PATH. Then switch to the trusted Git repository you want to work on.

```bash
llm-toolkit-001 init .
llm-toolkit-001 gates list
```

A **gate** is a check the CLI runs on a proposed change. A new project starts with a scope check. Use `gates list` to see which existing test, build, or lint commands the kit recognizes. For example, it can spot a workspace test script that your root checks miss.

```bash
llm-toolkit-001 gates refresh
llm-toolkit-001 gates probe
```

`refresh` previews the recipes it would write and asks you to approve the changes. Your own recipes belong in `evals/recipes.toml` and take precedence. `probe` asks separately before running the commands, so you can catch a failing baseline before paying for a coding run. [Project adoption](docs/project-contract.md#project-adoption-contract)

Write your requirements in `docs/prd.md`, choose your role models, and supply their credentials through the environment. Commit the project base and reviewed controls you want the run to use, then generate the plan.

```bash
llm-toolkit-001 plan --prd docs/prd.md
```

Read `router.md`. In particular, check whether the acceptance criteria would catch an implementation that looks plausible but behaves incorrectly. To change a task, revise the requirements and run `plan` again. Each plan gets a new revision ID.

```bash
# Replace REVISION with the ID printed by plan.
llm-toolkit-001 run --approve --revision REVISION
```

To approve a subset, add `--tasks TASK_ID` once per task. Include any unfinished dependencies. To resume an existing grant, use a bare `llm-toolkit-001 run`.

## What happens to a change?

The implementer works in a private workspace. At the end of an attempt (a *wave*), the CLI freezes the proposed files into a Git tree. It checks the changed paths, runs the applicable recipes, and gives the verifier the results.

To approve, each review must cover every acceptance criterion and cite a passing executed gate or a line in the candidate. A malformed or inconclusive review requires human attention. Repeated failures and attempts that change nothing can stop the task. [Checks and reviews](docs/concepts.md#stages)

By default, accepted work lives at `refs/kit/REVISION/accepted`. To open it beside your project, substitute the plan revision and choose a fresh directory.

```bash
git worktree add --detach ../kit-result refs/kit/REVISION/accepted
```

Set delivery to `commit` for a named local result branch. Pull-request delivery requires an approved destination and `--deliver` and leaves merging to you. [Result locations](docs/project-contract.md#m0-p14-serial-candidate-and-result-contract) · [PR setup](docs/project-contract.md#pr-publication-m0-p13-activated-by-m0-p14)

## When a run stops

Start with `llm-toolkit-001 inspect --health`. It shows task history, usage, and gate output. During a run, use `llm-toolkit-001 status --follow` in another terminal. For a JSON and HTML report, run `llm-toolkit-001 export`.

| Run exit | What it means |
| --- | --- |
| `0` | The approved selection finished. If you approved a subset, other tasks may still be open. |
| `2` | Work stopped short. Inspect the reason before proceeding. It may be a budget pause, a blocked task, or an operation whose outcome needs recovery. |
| `42` | A rate limit put the task to sleep. Run the CLI again with `run` after the wait. |
| `1` / `130` | Invalid input, a busy lock, or another error / interrupted with Ctrl-C. |

The budget includes planning, coding retries, and both verifier passes. The CLI checks recorded spend before calls and pauses if it cannot price observed usage. A call already in flight can take the final bill above `budgets.sessionUsd`. [Budgets and stopping rules](docs/concepts.md#the-governor-budgets--breakers)

For a quarantined task, `resolve --retry` grants a fresh attempt from the last accepted result. For an inconclusive review, `resolve --accept-tree` lets a human supply evidence for the exact candidate and reruns its gates. Both require the revision, task, and a reason. [Recovery commands and evidence format](docs/project-contract.md#human-resolution-contract-m0-p18)

## More ways to use the kit

- Send context to the next wave with `llm-toolkit-001 handoff "note"`. Inspect a retained candidate with `llm-toolkit-001 verify --task TASK_ID`.
- Follow a run in the browser with the optional local web UI. It has its own installation and release cycle. [Web UI setup](ui/README.md) · [UI requirements](ui/PRD.md)
- Configure gates, optional TypeSafe assessments, and what to keep under `.orch/`. Runtime records are private and ignored by default. [Project contract](docs/project-contract.md) · [Loop concepts](docs/concepts.md)
- GitHub Actions runs CLI typecheck, build, and tests on standard Ubuntu for pull requests to `main`. The focused workflow exercises the scripted release smoke and selected recovery and review tests. [CI and branch rules](docs/ci.md) · [Release checks](docs/project-contract.md#m0-release--migration-checklist-m0-p19) · [Pinned runtime APIs](docs/api-map.md) · [Engineering plan](docs/engineering-plan/README.md)
