/**
 * END-TO-END through the UI server with the REAL kit CLI (faux provider,
 * `npm --prefix ui run test:e2e` sets KIT_FAUX=1):
 *   plan job → readout flips planned → approve & run job → demo waves finish.
 * Mirrors demo acceptance cuts 1–4 (PRD §15.2) at vitest scale: the completed
 * tasks' diff drawer (files/hunks, engine exclusions, cumulative wave label)
 * plus the live in-flight diff inside a gate-stall window.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { execFileSync, spawn } from "node:child_process";
import { join } from "node:path";
import { startServer, type RunningUiServer } from "../server/server.ts";
import { newToken } from "../server/auth.ts";
import { readOnce } from "../server/readout.ts";
import { jobsList, type JobRecord } from "../server/jobs.ts";
import { requireLaunchPrefix, selectInstallation } from "../../src/sandbox/trusted-exec.ts";
import { postAction, actionHeaders, waitFor, trustedNodeFixture } from "./actions-helper.ts";
import { bakeConfiguredDemo } from "./helpers.ts";

const FAUX = process.env["KIT_FAUX"] === "1";

/**
 * A passing gate that stalls 3s while the tree is un-broken — the implementer
 * wave writes src/list.ts first, so the stall gives the live-diff endpoint a
 * tree WITH content while the wave is still in flight.
 */
const SLOW_GATE = `const fs = require("node:fs");
if (fs.existsSync("src/list.ts") && !fs.readFileSync("src/list.ts", "utf8").includes("BROKEN")) {
	const until = Date.now() + 3000;
	while (Date.now() < until) {}
}
`;

async function installSlowGate(root: string): Promise<void> {
	await mkdir(join(root, "evals"), { recursive: true });
	await writeFile(join(root, "slow-gate.cjs"), SLOW_GATE, "utf8");
	await writeFile(join(root, "evals", "recipes.auto.toml"), '[slow-gate]\nargv = ["node", "slow-gate.cjs"]\n', "utf8");
	execFileSync("/usr/bin/git", ["add", "--", "slow-gate.cjs", "evals/recipes.auto.toml"], { cwd: root });
	execFileSync("/usr/bin/git", ["commit", "-qm", "Install slow gate fixture"], { cwd: root });
}

describe.skipIf(!FAUX)("real CLI e2e (KIT_FAUX=1)", () => {
	let root: string;
	let running: RunningUiServer;
	let cookie: string;
	let csrf: string;
	let base: string;
	let entryDir: string;
	let installation: ReturnType<typeof selectInstallation>;

	beforeAll(async () => {
		// Run the real CLI through a private test entry. The trusted launcher
		// checks its mode and Node identity even on shared development checkouts.
		entryDir = await mkdtemp(join(tmpdir(), "ui-e2e-entry-"));
		const entry = join(entryDir, "cli.mjs");
		const loader = import.meta.resolve("tsx/esm/api");
		const cli = new URL("../../src/cli.ts", import.meta.url).href;
		await writeFile(entry, `import { register } from ${JSON.stringify(loader)};\nregister();\nawait import(${JSON.stringify(cli)});\n`, { mode: 0o600 });
		installation = selectInstallation({ execPath: await trustedNodeFixture(), installation: { cli: entry } });
	});

	afterAll(async () => {
		await running?.shutdown().catch(() => {});
		await rm(root, { recursive: true, force: true }).catch(() => {});
		await rm(entryDir, { recursive: true, force: true }).catch(() => {});
	});

	it("plan job → planned readout → run job completes the demo waves (+ per-task diffs)", { timeout: 300_000 }, async () => {
		// project: demo PRD + the fixture's ONE recipe file and reviewed gate
		// bytes, all committed into the baseline by the bake (P15 repair: frozen
		// candidate workspaces must find evals/smoke-gate.cjs in the base tree)
		root = await bakeConfiguredDemo();

		const token = newToken();
		const dist = await mkdtemp(join(tmpdir(), "ui-e2e-dist-"));
		await writeFile(join(dist, "index.html"), "<!doctype html><title>ok</title>", "utf8");
		running = await startServer({ root, token, port: 0, distDir: dist, installation });
		cookie = `kit_ui=${token}; kit_ui_csrf=${token}`;
		csrf = token;
		base = `http://127.0.0.1:${running.port}`;
		const headers = actionHeaders(csrf, base);

		// --- plan through the UI (real CLI, faux planner)
		const plan = await postAction(base, cookie, { kind: "plan", prd: "docs/prd.md" }, headers);
		expect(plan.status, await plan.clone().text()).toBe(202);
		const { jobId } = (await plan.json()) as { jobId: string };
		const planJob = (await waitFor(() => recordOf(root, jobId), (j) => j !== undefined && j.status !== "running", 60_000))! as JobRecord;
		expect(planJob.status).toBe("exited");
		expect(planJob.exitCode).toBe(0);
		expect(planJob.pid).toBeDefined(); // the record carries the CLI pid

		// readout flips to planned; review data (full router) is in storage mode
		const planned = (await waitFor(() => readOnce(root), (s) => s.readout.phase === "planned", 10_000))!;
		expect(planned.mode).toBe("storage");
		expect(planned.readout.tasks.map((t) => t.id).sort()).toEqual(["cli-render", "list-parse", "list-query"]);
		expect(planned.readout.storage?.router.tasks.length).toBe(3);

		// M0-P06 (A.8): the approval carries the reviewed tuple — the plan revision
		// the readout displays plus the explicit task ids (repeated --tasks per id).
		const revision = planned.readout.storage?.router.identity?.planRevision;
		expect(revision).toMatch(/^[0-9a-f-]{36}$/);
		const todoIds = planned.readout.tasks.filter((t) => t.status === "todo").map((t) => t.id).sort();

		// --- approve & run through the UI (real CLI, faux implementer/verifier)
		const run = await postAction(base, cookie, { kind: "run", approve: true, revision: revision!, tasks: todoIds }, headers);
		expect(run.status).toBe(202);
		const { jobId: runId } = (await run.json()) as { jobId: string };

		const runJob = (await waitFor(() => recordOf(root, runId), (j) => j !== undefined && j.status !== "running", 180_000))! as JobRecord;
		expect(runJob.status).toBe("exited");
		expect([0, 42]).toContain(runJob.exitCode ?? -1); // 42 disappears only with a mid-run sleep

		// completed paper trail: everything terminal, real timeline rows
		const final = (await waitFor(() => readOnce(root), (s) => s.readout.tasks.every((t) => t.status === "done" || t.status === "quarantined"), 60_000))!;
		expect(final.readout.tasks.map((t) => t.status).sort()).toEqual(["done", "done", "done"]);
		const waveSpans = final.readout.timeline.map((s) => `${s.task}#w${s.wave}`);
		expect(waveSpans).toContain("list-parse#w1");
		expect(waveSpans).toContain("list-query#w2"); // the deliberate gate-fail wave then the fix
		expect(final.readout.usage.sessionUsd).toBeGreaterThanOrEqual(0);

		// --- M2 cut 4: every done task has a diff ref + served patch data ---
		// P15: the refs are revision-qualified candidate artifacts for the CURRENT
		// plan revision (never legacy names — a replan reusing a task id must not
		// resurrect an old patch)
		for (const task of final.readout.tasks) {
			expect(task.status).toBe("done");
			expect(task.diff?.patch).toMatch(new RegExp(`^candidate-${revision}-${task.id}-w\\d+\\.patch$`));
			expect(task.diff?.stats).toBe(task.diff?.patch.replace(/\.patch$/, ".json"));
			expect(task.diff!.bytes).toBeGreaterThan(0);
			expect(task.diff!.truncated).toBe(false);
			// stats side-car shape: task, wave, baseline, totals; the wave reflects
			// the Cumulative semantics (the terminal wave of each task).
			const statsRaw = await readFile(join(root, ".orch", "artifacts", task.diff!.stats!), "utf8");
			const stats = JSON.parse(statsRaw) as { task: string; wave: number; baselineTreeSha: string; totalInsertions: number; totalDeletions: number; truncated: boolean; files: { path: string; status: string }[] };
			expect(stats.task).toBe(task.id);
			expect(stats.wave).toBeGreaterThan(0);
			expect(stats.baselineTreeSha).toMatch(/^[0-9a-f]{40}$/);
			expect(stats.truncated).toBe(false);
			expect(stats.files.length).toBeGreaterThan(0);
		}
		// readout artifact kinds classify them as "diff"
		expect(final.readout.artifacts.filter((a) => a.kind === "diff").length).toBeGreaterThanOrEqual(6); // 3 patches + 3 stats

		// Drawer data: list-parse's patch carries its file hunks; list-query's
		// cumulative patch (wave 1 shipped the case-sensitive filter, wave 2
		// repaired it) shows query.ts and NO engine paths, and the final state
		// carries the case-insensitive filter the executed gate demanded
		// (M0-P08: a retry proven by behavior, not by a BROKEN token).
		const drawerOf = async (task: string): Promise<{ diff: string; statsJson?: { wave: number } }> => {
			const res = await fetch(`${base}/api/tasks/${task}/diff`, { headers: { cookie } });
			expect(res.status).toBe(200);
			return (await res.json()) as { diff: string; statsJson?: { wave: number } };
		};
		const parseDrawer = await drawerOf("list-parse");
		expect(parseDrawer.diff).toContain("src/list.ts");
		expect(parseDrawer.diff).toContain("+export function parseList");
		expect(parseDrawer.diff).not.toContain("router.md");
		expect(parseDrawer.diff).not.toContain("PROMPT.md");
		expect(parseDrawer.diff).not.toMatch(/diff --git a\/\.orch/u);
		const queryDrawer = await drawerOf("list-query");
		expect(queryDrawer.diff).toContain("src/query.ts");
		expect(queryDrawer.diff).toContain("toLowerCase"); // the wave-2 repair landed
		expect(queryDrawer.statsJson?.wave).toBe(2);

		// revision-qualified candidate artifacts exist per task on disk, byte-sized > 0
		for (const task of final.readout.tasks) {
			expect((await stat(join(root, ".orch", "artifacts", task.diff!.patch!))).size).toBeGreaterThan(0);
		}

		// lock is free again: idempotence — our jobs list keeps BOTH records
		const jobs = await jobsList(root);
		expect(jobs.map((j) => j.kind).sort()).toEqual(["plan", "run"]);

		// --- transcript drawer (0.9.0 §18 close-out): the real CLI seeded real
		// conversations; the bounded A.5 excerpt route serves them through the
		// same cookie session — the drawer's read path end to end.
		const conversations = final.readout.storage?.conversations ?? [];
		const plannerConv = conversations.find((c) => c.role === "planner");
		const implementerConv = conversations.find((c) => c.role === "implementer");
		expect(plannerConv).toBeDefined();
		expect(implementerConv).toBeDefined();
		const excerptRes = await fetch(`${base}/api/conversations/${plannerConv!.id}/entries`, { headers: { cookie } });
		expect(excerptRes.status).toBe(200);
		const excerpt = (await excerptRes.json()) as {
			conversation: number;
			entries: { id: number; kind: string; text: string; toolCalls?: { name: string; input: string }[] }[];
			truncated: boolean;
		};
		expect(excerpt.conversation).toBe(plannerConv!.id);
		expect(excerpt.truncated).toBe(false);
		// the plan JSON the faux planner produced is visible in the excerpt
		expect(excerpt.entries.some((e) => e.kind === "pi.assistant" && e.text.includes("list-parse"))).toBe(true);
		// an implementer conversation from the run job excerpts too (bounded, plain JSON)
		const implRes = await fetch(`${base}/api/conversations/${implementerConv!.id}/entries`, { headers: { cookie } });
		expect(implRes.status).toBe(200);
		const implExcerpt = (await implRes.json()) as { conversation: number; entries: { kind: string; text: string }[]; truncated: boolean };
		expect(implExcerpt.conversation).toBe(implementerConv!.id);
		expect(implExcerpt.entries.length).toBeGreaterThan(0);
		expect(() => JSON.parse(JSON.stringify(implExcerpt))).not.toThrow();
		// the drawer's 404 posture end to end: an id the project has no conversation for
		const nope = await fetch(`${base}/api/conversations/999999/entries`, { headers: { cookie } });
		expect(nope.status).toBe(404);
	});

	it("live diff: exclusions + content mid-wave; 409 for tasks not in flight", { timeout: 300_000 }, async () => {
		// the bake commits the demo gates into the baseline; the slow gate is a
		// generated layer on top (real precedence: the human recipes keep the
		// three behavioral gates): the sleep runs INSIDE list-parse's wave (after
		// src/list.ts is written) so the live-diff window has real content.
		root = await bakeConfiguredDemo();
		await installSlowGate(root);

		const token = newToken();
		const dist = await mkdtemp(join(tmpdir(), "ui-e2e-live-dist-"));
		await writeFile(join(dist, "index.html"), "<!doctype html><title>ok</title>", "utf8");
		running = await startServer({ root, token, port: 0, distDir: dist, installation });
		base = `http://127.0.0.1:${running.port}`;
		cookie = `kit_ui=${token}; kit_ui_csrf=${token}`;
		csrf = token;
		const headers = actionHeaders(csrf, base);

		const plan = await postAction(base, cookie, { kind: "plan", prd: "docs/prd.md" }, headers);
		expect(plan.status, await plan.clone().text()).toBe(202);
		const { jobId } = (await plan.json()) as { jobId: string };
		await waitFor(() => recordOf(root, jobId), (j) => j !== undefined && j.status !== "running", 60_000);

		// M0-P06 (A.8): the run job grants the reviewed revision + explicit ids
		const planned = await readOnce(root);
		const revision = planned.readout.storage?.router.identity?.planRevision!;
		expect(revision).toMatch(/^[0-9a-f-]{36}$/);
		const todoIds = planned.readout.tasks.filter((t) => t.status === "todo").map((t) => t.id).sort();
		const run = await postAction(base, cookie, { kind: "run", approve: true, revision, tasks: todoIds }, headers);
		expect(run.status).toBe(202);
		const { jobId: runJobId } = (await run.json()) as { jobId: string };

		try {
		// Wait INSIDE list-parse's wave (the 3s slow-gate window): a 200 with real
		// content. Early fetches legitimately 409 (no wave running yet).
		await waitFor(
			async () => {
				const res = await fetch(`${base}/api/tasks/list-parse/diff/live`, { headers: { cookie } });
				if (res.status !== 200) return undefined;
				const body = (await res.json()) as { diff: string };
				return body.diff.includes("parseList") ? body : undefined;
			},
			(body) => body !== undefined && body.diff.includes("+export function parseList"),
			120_000,
		);
		} catch (err) {
			const { readdir } = await import("node:fs/promises");
			const jobsDir = join(root, ".orch", "ui", "jobs");
			const jobNames = await readdir(jobsDir).catch(() => []);
			console.error("DBG-JOBS", jobNames.join(","));
			for (const name of jobNames.filter((nm) => nm.endsWith(".json"))) {
				console.error("JOB-REC", await readFile(join(jobsDir, name), "utf8").catch(() => "?"));
			}
			for (const name of jobNames.filter((nm) => nm.endsWith(".log"))) {
				console.error("JOB-LOG-TAIL", (await readFile(join(jobsDir, name), "utf8").catch(() => "?")).slice(-900));
			}
			console.error("STATUS-JSON", await readFile(join(root, ".orch", "status.json"), "utf8").catch(() => "none"));
			const dbg = await readOnce(root);
			console.error("DBG-ROW", JSON.stringify(dbg.readout.timeline));
			const wl = await readFile(join(root, ".orch", "wave-log.jsonl"), "utf8").catch(() => "none");
			console.error("DBG-LOG", wl.slice(-1500));
			const rec = await readFile(join(root, ".orch", "ui", "jobs"), "utf8").catch(() => ({}));
			console.error("DBG-JOBS", JSON.stringify(rec).slice(0, 600));
			throw err;
		}
		const inflight = await fetch(`${base}/api/tasks/list-parse/diff/live`, { headers: { cookie } });
		expect(inflight.status).toBe(200);
		const midWave = (await inflight.json()) as { task: string; wave: number; diff: string; truncated: boolean; stats: { files: unknown[] } };
		expect(midWave.task).toBe("list-parse");
		expect(midWave.diff).toContain("src/list.ts");
		expect(midWave.diff).toContain("+export function parseList");
		// engine-owned paths never leak into the live preview
		expect(midWave.diff).not.toContain("router.md");
		expect(midWave.diff).not.toContain("PROMPT.md");
		expect(midWave.diff).not.toMatch(/diff --git a\/\.orch/u);

		// nothing got persisted by the live compute
		const persisted = await readFile(join(root, ".orch", "artifacts", "task-list-parse.patch"), "utf8").catch(() => "<absent>");
		expect(persisted).toBe("<absent>");

		// a task that is NOT in flight → 409 with the current holder named
		const other = await fetch(`${base}/api/tasks/cli-render/diff/live`, { headers: { cookie } });
		expect(other.status).toBe(409);
		expect((await other.json()) as { currentTask?: string }).toMatchObject({ currentTask: "list-parse" });

		// the wave resolves and the final readout keeps the persisted refs
		const final = await waitFor(() => readOnce(root), (s) => s.readout.tasks.every((t) => t.status === "done" || t.status === "quarantined"), 240_000);
		expect(final.readout.tasks.filter((t) => t.diff).length).toBeGreaterThanOrEqual(3);
		expect((await stat(join(root, ".orch", "artifacts", final.readout.tasks.find((t) => t.id === "list-parse")!.diff!.patch!))).size).toBeGreaterThan(0);
		// The next test reuses this project and assumes no UI job owns Stop.
		await waitFor(() => recordOf(root, runJobId), (job) => job?.status === "exited", 10_000);
	});

	it("attached stop refused: an unverifiable holder is answered with the reason and signal NOTHING (§7.2.1)", async () => {
		// fake a foreign live run: a real sleeper pid owning .orch/lock from the
		// PROJECT cwd (so the check reaches the command line) — its cmd is not
		// this project's installed CLI entry, so the identity check fails
		// BEFORE anything is signalled.
		const foreign = spawn(await trustedNodeFixture(), ["-e", "const t = Date.now() + 30000; while (Date.now() < t) {}"], { cwd: root, stdio: "ignore" });
		const holder = { child: foreign, pid: foreign.pid! };
		try {
			await writeFile(join(root, ".orch", "lock"), `${holder.pid}\n${new Date().toISOString()}\n`, "utf8");
			await writeFile(join(root, ".orch", "status.json"), JSON.stringify({ lockedByPid: holder.pid, phase: "wave-running", ts: Date.now() }), "utf8");

			// the plain default stop keeps the UI-job contract (terminal hint)
			const plain = await postAction(base, cookie, { kind: "stop" }, actionHeaders(csrf, base));
			expect(plain.status).toBe(409);
			expect(((await plain.json()) as { error: string }).error).toMatch(/from its terminal/);

			// the attached target: verification fails on identity — 409, no signal
			const attached = await postAction(base, cookie, { kind: "stop", target: "attached", pid: holder.pid }, actionHeaders(csrf, base));
			expect(attached.status).toBe(409);
			const body = (await attached.json()) as { error: string };
			expect(body.error).toMatch(/command line/);
			expect(body.error).toMatch(/installed CLI entry/);

			const payload = (await (await fetch(`${base}/api/jobs`, { headers: { cookie } })).json()) as { attached?: { pid: number; stop?: { ok: boolean; reason?: string } } };
			expect(payload.attached?.pid).toBe(holder.pid);
			expect(payload.attached?.stop?.ok).toBe(false);
			expect(payload.attached?.stop?.reason).toMatch(/command line/);

			// the holder got NO signal: it is still alive when the test looks again
			await new Promise((r) => setTimeout(r, 300));
			process.kill(holder.pid, 0); // throws ESRCH only if it is gone
		} finally {
			holder.child.kill("SIGKILL");
		}
	});

	it("attached stop verified: the UI SIGINTs the TERMINAL-spawned faux runner once — exit 130, resumable", { timeout: 300_000 }, async () => {
		// a project with a slow gate: wave 1 of list-parse stalls 3s INSIDE the
		// gate — the stop window. The bake committed the demo gates into the
		// baseline; the slow gate layers on top. Plan through the UI first
		// (approve stamp), then spawn the runner like a terminal would: the SAME
		// descriptor/argv launch identity the ui records for its own jobs, cwd =
		// the project root, detached from jobs.
		root = await bakeConfiguredDemo();
		await installSlowGate(root);

		const token = newToken();
		const dist = await mkdtemp(join(tmpdir(), "ui-e2e-stop-dist-"));
		await writeFile(join(dist, "index.html"), "<!doctype html><title>ok</title>", "utf8");
		running = await startServer({ root, token, port: 0, distDir: dist, installation });
		base = `http://127.0.0.1:${running.port}`;
		cookie = `kit_ui=${token}; kit_ui_csrf=${token}`;
		csrf = token;
		const headers = actionHeaders(csrf, base);

		const plan = await postAction(base, cookie, { kind: "plan", prd: "docs/prd.md" }, headers);
		expect(plan.status, await plan.clone().text()).toBe(202);
		const { jobId } = (await plan.json()) as { jobId: string };
		await waitFor(() => recordOf(root, jobId), (j) => j !== undefined && j.status !== "running", 60_000);

		// terminal-spawned run (NOT a UI job record): the SAME host-owned launch
		// identity (M1-P01 step (f): descriptor-selected node + CLI entry, no
		// KIT_UI_CLI_BIN/PATH/target resolution) plus the same revision-qualified
		// argv a human types (M0-P06: --revision + repeated --tasks from the
		// reviewed tuple; the bare/stamp-less form refuses), cwd on the project,
		// the UI server's job layer left out entirely.
		const planned = await readOnce(root);
		const revision = planned.readout.storage?.router.identity?.planRevision!;
		expect(revision).toMatch(/^[0-9a-f-]{36}$/);
		const launch = await requireLaunchPrefix(installation, "cli", { targetRoot: root });
		const child = spawn(launch.argv[0]!, [...launch.argv.slice(1), "run", "--approve", "--revision", revision, "--tasks", "list-parse"], {
			cwd: root,
			stdio: "ignore",
			env: { ...process.env }, // KIT_FAUX=1 + KIT_FAUX_SCRIPT ride the test env
		});
		try {
			// attach: the CLI owns the lock and flushes wave-running promptly
			await waitFor(
				async () => {
					try {
						const payload = JSON.parse(await readFile(join(root, ".orch", "status.json"), "utf8")) as { lockedByPid?: number; phase?: string; task?: { id?: string } };
						return payload.lockedByPid === child.pid && payload.phase === "wave-running" && payload.task?.id === "list-parse";
					} catch {
						return false;
					}
				},
				(ok) => ok,
				120_000,
			);

			// the affordance flips to verified on the jobs payload
			const payload = (await waitFor(async () => {
				const jobs = (await (await fetch(`${base}/api/jobs`, { headers: { cookie } })).json()) as { attached?: { pid: number; stop?: { ok: boolean; command?: string } } };
				const attached = jobs.attached;
				if (!attached || attached.pid !== child.pid) return undefined;
				return attached.stop?.ok ? jobs : undefined;
			}, (p) => p !== undefined, 15_000))! as { attached: { pid: number; stop?: { ok: boolean; command?: string } } };
			expect(payload.attached.stop?.command).toContain("run");

			// the confirm dialog's POST — exactly one re-verified SIGINT
			const stop = await postAction(base, cookie, { kind: "stop", target: "attached", pid: child.pid! }, actionHeaders(csrf, base));
			expect(stop.status).toBe(202);
			expect((await stop.json()) as { kind: string; target: string; pid: number }).toMatchObject({ kind: "stop", target: "attached", pid: child.pid });

			const code = await new Promise<number>((done) => {
				const timer = setTimeout(() => done(-1), 60_000);
				child.once("exit", (c) => {
					clearTimeout(timer);
					done(c ?? -1);
				});
			});
			expect(code).toBe(130); // interrupted — durable state stays resumable

			// and the sheet stays honest afterwards: the attachment is gone once the
			// stale flush is superseded (the record-less run left no job record)
			await waitFor(async () => {
				const jobs = (await (await fetch(`${base}/api/jobs`, { headers: { cookie } })).json()) as { attached?: { pid: number } };
				return jobs.attached === undefined;
			}, (gone) => gone, 15_000);
		} finally {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		}
	});
});


async function recordOf(projectRoot: string, id: string): Promise<JobRecord | undefined> {
	return (await jobsList(projectRoot)).find((j) => j.id === id);
}
