import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, open, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { readHostProfile } from "../src/sandbox/host-profile.ts";
import { isInsideOrEqual } from "../src/sandbox/policy.ts";
import { readSafeFile, requireSafeRead } from "../src/util/safe-read.ts";
import { resolveTree } from "../src/util/git-objects.ts";
import { runLocalLease, type LocalLeaseInput } from "../src/sandbox/local.ts";
import { BACKGROUND_CONTEXT } from "../src/engine/kit.ts";

async function writeCheckpoint(state: string, name: string, value: unknown): Promise<void> {
	const file = await open(join(state, name), "wx", 0o600);
	try { await file.writeFile(JSON.stringify(value)); await file.sync(); } finally { await file.close(); }
	const directory = await open(state, "r");
	try { await directory.sync(); } finally { await directory.close(); }
}

async function privateRecord(path: string, limit: number): Promise<Buffer> {
	if (await realpath(path) !== path) throw new Error("local conformance records require canonical paths");
	const info = await lstat(path);
	if (!info.isFile() || info.uid !== process.getuid?.() || info.nlink !== 1 || (info.mode & 0o7777) !== 0o600) {
		throw new Error("local conformance records must be operator-owned private files");
	}
	return requireSafeRead(await readSafeFile({ root: dirname(path), path: basename(path), maxBytes: limit }));
}

export async function conformanceFixture(path: string | undefined) {
	if (process.platform !== "linux" || process.arch !== "x64" || !path) {
		throw new Error("local conformance requires Linux x64 and KIT_TEST_LOCAL_INPUT with reviewed fixture inputs");
	}
	const input = JSON.parse((await privateRecord(path, 16 * 1024)).toString("utf8"));
	const fields = ["profilePath", "projectRoot", "stateParent", "baseTree", "manifestPath", "bundleVersion",
		"fixtureLockPath", "fixtureLockSha256"] as const;
	if (!input || fields.some((name) => typeof input[name] !== "string" || !input[name])) {
		throw new Error("local conformance requires the complete reviewed fixture inputs");
	}
	const { profilePath, projectRoot, stateParent, baseTree, manifestPath, bundleVersion, fixtureLockPath, fixtureLockSha256 } =
		input as Record<typeof fields[number], string>;
	const checkout = await realpath(process.cwd());
	for (const entry of [path, profilePath, projectRoot, stateParent, manifestPath, fixtureLockPath]) {
		if (await realpath(entry) !== entry || isInsideOrEqual(checkout, entry) ||
			(isInsideOrEqual(projectRoot, entry) && entry !== projectRoot)) {
			throw new Error("local conformance requires private inputs outside the source checkout and fixture project");
		}
	}
	const profile = await readHostProfile(profilePath);
	const grant = profile.projects.find((project) => project.root === projectRoot);
	if (!grant?.backends.includes("local")) throw new Error("local conformance requires explicit enrollment of the disposable project");
	const manifestBytes = await privateRecord(manifestPath, 4 * 1024 * 1024);
	const parent = await lstat(stateParent);
	if (!parent.isDirectory() || parent.uid !== process.getuid?.() || (parent.mode & 0o7777) !== 0o700 ||
		await resolveTree(projectRoot, baseTree) !== baseTree) {
		throw new Error("local conformance requires a private state parent and the exact reviewed fixture tree");
	}
	return {
		async lease(role: LocalLeaseInput["role"], timeoutMs = 30_000): Promise<LocalLeaseInput> {
			const state = await mkdtemp(join(stateParent, "conformance-"));
			const leaseId = randomUUID();
			await writeCheckpoint(state, "workspace-checkpoint.json", { leaseId });
			return {
				profile, targetRoot: projectRoot, bundleVersion, manifestBytes, fixtureLockPath, fixtureLockSha256,
				leaseId, role, timeoutMs, state,
				candidate: {
					planRevision: randomUUID(), taskId: "local-conformance", baseTree, scopeBaseTree: baseTree,
					controls: { root: projectRoot, targetPaths: ["src/"] }, scratch: ["dist"],
				},
				checkpointBackend: (binding) => writeCheckpoint(state, "engine-checkpoint.json", binding),
			};
		},
	};
}

/** Separate controller process for native owner-loss conformance. */
export async function conformanceController(record: string, stop: "intent" | "workload"): Promise<void> {
	const fixture = await conformanceFixture(record);
	const input = await fixture.lease("implementer");
	const ready = () => process.send!({ state: input.state, leaseId: input.leaseId, candidate: input.candidate });
	await runLocalLease({
		...input,
		checkpointBackend: async (binding) => {
			await input.checkpointBackend(binding);
			if (stop === "intent") {
				ready();
				process.on("disconnect", () => {}); // Keep the controller alive until the test kills it.
				await new Promise<void>(() => {});
			}
		},
	}, async (env) => {
		const result = await env.exec(["/opt/kit/bin/node", "-e", `
			const { spawn } = require("node:child_process");
			const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
				detached: true, stdio: "ignore",
			});
			child.once("spawn", () => console.log("descendant started"));
			setInterval(() => {}, 1000);
		`], { onOutput: (text) => { if (text.includes("descendant started")) ready(); } }, BACKGROUND_CONTEXT);
		if (!result.ok) throw result.error;
	});
}
