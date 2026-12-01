/** Host-only S4 candidate staging and Git publication. Called under the lease owner lock. */
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { assertAdmissiblePath, createTaskControls, shouldProjectPath, type TaskControls, type TaskControlsInput } from "../engine/controls.ts";
import { assertGitOid, diffTrees, gitBytes, gitText, readRef, readTreeEntries, resolveTree, runGit } from "../util/git-objects.ts";
import { openSafeFile } from "../util/safe-read.ts";
import { assertManifestPath, scanProjectionManifest, type SealedManifest } from "./manifest.ts";

export interface CandidateInput {
	readonly planRevision: string;
	readonly taskId: string;
	/** Full start tree, including inputs deliberately hidden from the projection. */
	readonly baseTree: string;
	/** Integration parent used to check cumulative task scope. */
	readonly scopeBaseTree: string;
	readonly controls: TaskControlsInput;
	readonly scratch?: readonly string[];
}

export interface CandidateReceipt {
	readonly ref: string;
	readonly tree: string;
	readonly sealDigest: string;
}

export type CandidateIntent = CandidateReceipt & { readonly expectedOld: null; readonly attempted: boolean };
export type CandidateBinding = { readonly digest: string; readonly projection: string };

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TASK_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const FSYNC = ["-c", "core.fsync=loose-object,reference", "-c", "core.fsyncMethod=fsync"];

function digest(value: readonly unknown[]): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export async function candidatePlan(state: string, leaseId: string, input: CandidateInput) {
	if (!UUID_V4.test(input.planRevision) || !TASK_ID.test(input.taskId)) throw new Error("invalid candidate ref identity");
	const baseTree = assertGitOid(input.baseTree);
	const scopeBaseTree = assertGitOid(input.scopeBaseTree);
	const controls = createTaskControls(input.controls);
	const root = controls.root;
	const scratch = new Set((input.scratch ?? []).map((path) => {
		assertManifestPath(path);
		return path;
	}).sort());
	if (scratch.size > 1000) throw new Error("too many projection scratch mounts");
	if (await realpath(root) !== root || await realpath(state) !== state) throw new Error("candidate roots must be canonical real paths");
	const stateRelative = relative(root, state);
	if (stateRelative === "" || (!isAbsolute(stateRelative) && !stateRelative.startsWith(`..${sep}`))) {
		throw new Error("candidate state must be outside the target checkout");
	}
	if (await gitText(root, ["rev-parse", "--show-toplevel"]) !== root) throw new Error("candidate requires the exact Git checkout root");
	const commonPath = await gitText(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
	const common = await realpath(commonPath);
	const commonRelative = relative(common, state);
	if (commonRelative === "" || (!isAbsolute(commonRelative) && !commonRelative.startsWith(`..${sep}`))) {
		throw new Error("candidate state must be outside the Git common directory");
	}
	const repoIdentity = await directoryIdentity(common);
	const reported = await gitText(root, ["rev-parse", "--show-ref-format"]);
	// Older Git prints the unknown switch literally and only supports loose/packed refs.
	const refFormat = reported === "--show-ref-format" ? "files" : reported;
	if (refFormat !== "files" && refFormat !== "reftable") throw new Error("unsupported candidate Git ref format");
	const ref = `refs/kit/${input.planRevision}/tasks/${input.taskId}/leases/${leaseId}/candidate`;
	return { root, common, refFormat, state, leaseId, ref, baseTree, scopeBaseTree, controls, scratch,
		projection: join(state, `${leaseId}.projection`),
		seal: join(state, `${leaseId}.seal`),
		digest: digest([1, leaseId, root, common, repoIdentity, refFormat, ref, baseTree, scopeBaseTree,
			controls.targetPaths, controls.deniedPaths, controls.readOnlyPaths, [...scratch]]),
	};
}

type CandidatePlan = Awaited<ReturnType<typeof candidatePlan>>;

export async function directoryIdentity(path: string): Promise<string> {
	const info = await lstat(path, { bigint: true });
	if (!info.isDirectory()) throw new Error("candidate directory identity is unavailable");
	return `${info.dev}:${info.ino}`;
}

export async function syncCandidateDirectory(path: string): Promise<void> {
	const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
	try { await handle.sync(); } finally { await handle.close(); }
}

function pathPrefixes(path: string): string[] {
	const prefixes = [path];
	for (let length = path.lastIndexOf("/"); length > 0; length = path.lastIndexOf("/", length - 1)) {
		prefixes.push(path.slice(0, length));
	}
	return prefixes;
}

async function baseEntries(plan: CandidatePlan) {
	if (await resolveTree(plan.root, plan.baseTree) !== plan.baseTree ||
		await resolveTree(plan.root, plan.scopeBaseTree) !== plan.scopeBaseTree) throw new Error("candidate bases must be exact trees");
	const entries = await readTreeEntries(plan.root, plan.baseTree);
	const scratch = new Set([...plan.scratch].map((path) => path.toLowerCase()));
	const scratchPrefixes = new Set([...scratch].flatMap(pathPrefixes));
	const projected = new Map<string, (typeof entries)[number]>();
	for (const entry of entries) {
		const path = entry.path.toLowerCase();
		// Check masking against the full immutable tree, including denied inputs.
		if (scratchPrefixes.has(path) || pathPrefixes(path).some((prefix) => scratch.has(prefix))) {
			throw new Error("declared scratch masks a tracked path");
		}
		if (!shouldProjectPath(entry.path, plan.controls)) continue;
		assertManifestPath(entry.path);
		if (entry.type !== "blob" || (entry.mode !== "100644" && entry.mode !== "100755")) throw new Error("unsupported projected Git entry");
		projected.set(entry.path, entry);
	}
	return { entries, projected };
}

type CandidateChange = { path: string; mode: "0" | "100644" | "100755"; oid: string; bytes?: Buffer };

function candidateChanges(plan: CandidatePlan, manifest: SealedManifest, base: Awaited<ReturnType<typeof baseEntries>>) {
	const { entries } = base;
	const projected = new Map(base.projected);
	const changes: CandidateChange[] = [];
	const added: string[] = [];
	const tracked = new Set(entries.map((entry) => entry.path));
	for (const file of manifest.files) {
		const before = projected.get(file.path);
		projected.delete(file.path);
		const bytes = Buffer.from(file.bytes.buffer, file.bytes.byteOffset, file.bytes.byteLength);
		const oid = createHash(plan.baseTree.length === 40 ? "sha1" : "sha256")
			.update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
		const mode = file.mode === 0o100755 ? "100755" : "100644";
		if (before?.oid === oid && before.mode === mode) continue;
		assertAdmissiblePath(file.path, plan.controls);
		if (!tracked.has(file.path)) added.push(file.path);
		changes.push({ path: file.path, mode, oid, bytes });
	}
	const removals: CandidateChange[] = [];
	for (const path of projected.keys()) {
		assertAdmissiblePath(path, plan.controls);
		removals.push({ path, mode: "0", oid: "0".repeat(plan.baseTree.length) });
	}
	return { changes: [...removals, ...changes], added, entries };
}

/** Verify that the trusted materializer supplied the complete projected base before launching. */
export async function verifyCandidateProjection(plan: CandidatePlan): Promise<void> {
	const base = await baseEntries(plan);
	const initial = await scanProjectionManifest(plan.projection, plan.leaseId, {}, plan.scratch);
	if (candidateChanges(plan, initial, base).changes.length) throw new Error("prepared candidate projection differs from its immutable base");
}

async function refuseIgnoredOutputs(plan: CandidatePlan, added: readonly string[], workTree: string): Promise<void> {
	if (added.length === 0) return;
	const checked = await runGit(plan.root, [
		"-c", "core.excludesFile=/dev/null", `--work-tree=${workTree}`,
		"check-ignore", "--no-index", "--stdin", "-z",
	], { input: Buffer.from(`${added.join("\0")}\0`), overflow: "refuse", maxOutputBytes: 64 * 1024 });
	if (checked.code === 1 && !checked.signaledBy && !checked.timedOut && !checked.overflowed) return;
	if (checked.code === 0) throw new Error("candidate contains a new ignored output outside declared scratch");
	throw new Error("could not check candidate ignore rules");
}

function sealDigest(binding: CandidateBinding, manifest: SealedManifest): string {
	return digest([1, binding.digest, binding.projection, manifest.digest]);
}

export async function readCandidateSeal(plan: CandidatePlan, binding: CandidateBinding) {
	const info = await lstat(plan.seal).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return undefined;
		throw error;
	});
	if (!info) return undefined;
	if (!info.isDirectory() || (info.mode & 0o077) !== 0) throw new Error("invalid private candidate seal directory");
	const file = await openSafeFile({ root: plan.seal, path: "digest" });
	if (file.kind !== "ok") throw new Error("candidate seal digest is missing or unreadable");
	const record = await file.value.readText({ maxBytes: 65, requireUnchanged: true }).finally(() => file.value.close());
	if (record.kind !== "ok") throw new Error("candidate seal digest is unreadable");
	const manifest = await scanProjectionManifest(join(plan.seal, "files"), plan.leaseId);
	const expected = sealDigest(binding, manifest);
	if (record.value !== `${expected}\n`) throw new Error("retained candidate seal digest or binding mismatch");
	await syncCandidateDirectory(plan.state);
	return { manifest, sealDigest: expected };
}

export async function stageCandidateSeal(plan: CandidatePlan, binding: CandidateBinding) {
	if (await directoryIdentity(plan.projection) !== binding.projection) throw new Error("candidate projection identity changed");
	// Masking must be rejected before attempting to open a guest path.
	const base = await baseEntries(plan);
	const manifest = await scanProjectionManifest(plan.projection, plan.leaseId, {}, plan.scratch);
	const changes = candidateChanges(plan, manifest, base);
	await refuseIgnoredOutputs(plan, changes.added, plan.projection);
	const tree = await writeCandidateTree(plan, changes);
	const value = sealDigest(binding, manifest);
	const temp = join(plan.state, `${plan.leaseId}.seal-${randomUUID()}`);
	await mkdir(temp, { mode: 0o700 });
	try {
		const files = join(temp, "files");
		await mkdir(files, { mode: 0o700 });
		const directories = new Set([files]);
		for (const file of manifest.files) {
			let parent = files;
			for (const part of file.path.split("/").slice(0, -1)) {
				parent = join(parent, part);
				if (!directories.has(parent)) {
					await mkdir(parent, { mode: 0o700 });
					directories.add(parent);
				}
			}
			await writeSyncedFile(join(files, file.path), file.bytes, file.mode === 0o100755 ? 0o500 : 0o400);
		}
		for (const directory of [...directories].reverse()) await syncCandidateDirectory(directory);
		await writeSyncedFile(join(temp, "digest"), `${value}\n`, 0o400);
		await syncCandidateDirectory(temp);
		await rename(temp, plan.seal);
		await syncCandidateDirectory(plan.state);
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
	return { manifest, sealDigest: value, tree };
}

async function writeSyncedFile(path: string, bytes: Uint8Array | string, mode: number): Promise<void> {
	const file = await open(path, "wx", mode);
	try {
		await file.writeFile(bytes);
		await file.chmod(mode);
		await file.sync();
	} finally { await file.close(); }
}

export async function buildCandidateTree(plan: CandidatePlan, manifest: SealedManifest): Promise<string> {
	return await writeCandidateTree(plan, candidateChanges(plan, manifest, await baseEntries(plan)));
}

async function writeCandidateTree(plan: CandidatePlan, { changes, entries }: Awaited<ReturnType<typeof candidateChanges>>): Promise<string> {
	const expected = new Map(entries.map(({ path, mode, oid }) => [path, { mode, oid }]));
	for (const { path, mode, oid, bytes } of changes) {
		if (mode === "0") expected.delete(path);
		else {
			expected.set(path, { mode, oid });
			const stored = await gitText(plan.root, [...FSYNC, "hash-object", "-w", "--no-filters", "--stdin"], { input: bytes });
			if (stored !== oid) throw new Error("candidate Git blob identity mismatch");
		}
	}
	const index = join(plan.state, `${plan.leaseId}.index-${randomUUID()}`);
	const env = { GIT_INDEX_FILE: index };
	let tree: string;
	try {
		await gitBytes(plan.root, ["read-tree", plan.baseTree], { env });
		if (changes.length) {
			const input = Buffer.from(changes.map(({ path, mode, oid }) => `${mode} ${oid}\t${path}\0`).join(""));
			await gitBytes(plan.root, ["update-index", "-z", "--index-info"], { env, input });
		}
		tree = assertGitOid(await gitText(plan.root, [...FSYNC, "write-tree"], { env }));
	} finally {
		await rm(index, { force: true });
		await rm(`${index}.lock`, { force: true });
	}

	const actual = await readTreeEntries(plan.root, tree);
	if (actual.length !== expected.size || actual.some(({ path, mode, oid }) => {
		const row = expected.get(path);
		return row?.oid !== oid || row.mode !== mode;
	})) throw new Error("candidate Git tree differs from the complete validated result");
	for (const change of await diffTrees(plan.root, plan.scopeBaseTree, tree)) assertAdmissiblePath(change.path, plan.controls);
	const names = new Map<string, string>();
	for (const { path } of actual) {
		for (const name of pathPrefixes(path)) {
			const key = name.toLowerCase();
			const prior = names.get(key);
			if (prior !== undefined && prior !== name) throw new Error("candidate Git tree contains case-colliding paths");
			names.set(key, name);
		}
	}
	// Git syncs the object files before linking them into the fan-out. Flush
	// those directory entries as well before issuing an import intent.
	const objects = join(plan.common, "objects");
	for (const entry of await readdir(objects, { withFileTypes: true })) {
		if (/^[a-f0-9]{2}$/.test(entry.name)) await syncCandidateDirectory(join(objects, entry.name));
	}
	await syncCandidateDirectory(objects);
	return tree;
}

export async function readCandidateRef(plan: CandidatePlan): Promise<string | undefined> {
	const symbolic = await runGit(plan.root, ["symbolic-ref", "--quiet", plan.ref]);
	if (symbolic.code === 0) throw new Error("candidate destination is a symbolic ref");
	if (symbolic.code !== 1 || symbolic.signaledBy || symbolic.timedOut) throw new Error("candidate ref observation failed");
	return await readRef(plan.root, plan.ref);
}

export async function createCandidateRef(plan: CandidatePlan, tree: string): Promise<void> {
	await gitBytes(plan.root, [...FSYNC, "update-ref", "--no-deref", plan.ref, tree, "0".repeat(tree.length)]);
}

/** Git fsyncs the ref contents. Persist the names installed by its rename before acknowledging them. */
export async function syncCandidateRef(plan: CandidatePlan): Promise<void> {
	if (plan.refFormat === "reftable") {
		await syncCandidateDirectory(join(plan.common, "reftable"));
	} else {
		// A maintenance pack can move an observed direct ref to packed-refs.
		for (const path of pathPrefixes(dirname(plan.ref))) {
			await syncCandidateDirectory(join(plan.common, path)).catch((error: NodeJS.ErrnoException) => {
				if (error.code !== "ENOENT") throw error;
			});
		}
	}
	await syncCandidateDirectory(plan.common);
}
