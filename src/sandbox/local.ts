/** Host-only local lease admission, candidate staging and Git publication. */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs, { lstat, mkdir, mkdtemp, open, readdir, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DEFAULT_CONFIG } from "../config.ts";
import { assertAdmissiblePath, createTaskControls, isReadOnlyPath, shouldProjectPath, type TaskControls, type TaskControlsInput } from "../engine/controls.ts";
import { assertGitOid, diffTrees, gitBytes, gitText, readBlob, readTreeEntries, resolveTree, runGit } from "../util/git-objects.ts";
import { openSafeFile, requireSafeRead } from "../util/safe-read.ts";
import { assertManifestPath, MANIFEST_MAX_TOTAL_BYTES, parseLocalBundleManifest, scanProjectionManifest, verifyLocalFixture, type SealedManifest } from "./manifest.ts";
import { buildGitEnvironment, currentTrustedInstallation, gitHardeningArgs, requireTrustedTool, selectInstallation } from "./trusted-exec.ts";
import { admitBackend, BASE_GUEST_ENV, isInsideOrEqual, resolveProjectGrant } from "./policy.ts";
import type { HostProfile } from "./types.ts";
import { LeaseLifecycle, type CandidatePublicationMilestone, type LeaseRole } from "./lease-lifecycle.ts";
import { GuestEnv } from "./guest-env.ts";
import {
	createGuestStdioStream, LOCAL_CONTROL_LIBRARY, LOCAL_NAMESPACE_NAMES,
} from "./guest-helper-main.ts";

export type LocalRuntimeInput = Readonly<{
	profile: HostProfile;
	targetRoot: string;
	bundleVersion: string;
	manifestBytes: Uint8Array;
	fixtureLockPath: string;
	fixtureLockSha256: string;
}>;

export interface LocalRuntime {
	readonly rootfs: string;
	readonly targetRoot: string;
	readonly launcher: string;
	readonly bwrap: string;
	readonly manifest: ReturnType<typeof parseLocalBundleManifest>;
	readonly fixture: Awaited<ReturnType<typeof verifyLocalFixture>>;
}

export async function selectLocalRuntime(input: LocalRuntimeInput): Promise<LocalRuntime> {
	if (process.platform !== "linux" || process.arch !== "x64" || !process.getuid?.() || process.getuid() !== process.geteuid?.()) {
		throw new Error("local containment requires unprivileged Linux x64");
	}
	const { targetRoot, profile, manifestBytes, bundleVersion } = input;
	if (await realpath(targetRoot) !== targetRoot) throw new Error("local target must be canonical");
	const grant = resolveProjectGrant(profile, targetRoot);
	if (!grant.ok) throw new Error(grant.message);
	const admission = admitBackend(profile, grant.value, { backend: "local" });
	if (!admission.ok) throw new Error(admission.message);
	const { rootfs, manifestSha256, deps } = admission.value.toolchain;
	if (!rootfs || await realpath(rootfs) !== rootfs || isInsideOrEqual(targetRoot, rootfs, "linux") ||
		isInsideOrEqual(rootfs, targetRoot, "linux") || deps || isInsideOrEqual(targetRoot, input.fixtureLockPath, "linux")) {
		throw new Error("local runtime requires a canonical offline rootfs outside the target, with dependencies in the bundle");
	}
	const manifest = parseLocalBundleManifest(manifestBytes, { bundleVersion, manifestSha256 });
	const header = process.report.getReport() as { header?: { glibcVersionRuntime?: string } };
	const glibc = header.header?.glibcVersionRuntime;
	if (!glibc || !/^\d+\.\d+(?:\.\d+)?$/.test(glibc) ||
		glibc.localeCompare(manifest.abi.hostMinGlibc, "en", { numeric: true }) < 0) {
		throw new Error("local host glibc does not satisfy the bundle ABI");
	}
	const installation = selectInstallation({ installation: profile.installation });
	const [launcher, bwrap, helper] = await Promise.all([
		requireTrustedTool(installation, "localLauncher", { targetRoot }),
		requireTrustedTool(installation, "bwrap", { targetRoot }),
		requireTrustedTool(installation, "helper", { targetRoot }),
	]);
	for (const [path, role] of [[launcher.path, "launcher"], [bwrap.path, "bwrap"], [helper.path, "helper"]] as const) {
		const file = manifest.files.find((entry) => entry.role === role);
		if (!file) throw new Error("local bundle tool is absent");
		await verifySelectedLocalFile(path, file);
	}
	if (!manifest.files.some((file) => file.role === "library" && file.path === `guest${LOCAL_CONTROL_LIBRARY}`)) {
		throw new Error("local bundle lacks the guest control isolation library");
	}
	const fixture = await verifyLocalFixture(rootfs, manifest, manifestSha256, input.fixtureLockPath, input.fixtureLockSha256);
	return { launcher: launcher.path, bwrap: bwrap.path, rootfs, targetRoot, manifest, fixture };
}

export async function verifySelectedLocalFile(path: string, file: { size: number; mode: number; sha256: string }): Promise<void> {
	const measured = requireSafeRead(await openSafeFile({ root: dirname(path), path: basename(path) }));
	try {
		if (measured.size !== file.size || (measured.mode & 0o7777) !== file.mode) {
			throw new Error("local artifact size or mode differs from the bundle");
		}
		const bytes = requireSafeRead(await measured.readBytes({ maxBytes: file.size, requireUnchanged: true }));
		if (createHash("sha256").update(bytes).digest("hex") !== file.sha256) {
			throw new Error("local artifact digest differs from the bundle");
		}
	} finally {
		await measured.close();
	}
}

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

export class LocalContainmentUnavailable extends Error {
	readonly code = "containment-unavailable";
	constructor(cause: unknown) {
		super("local containment unavailable", { cause });
	}
}

export interface LocalLeaseInput extends LocalRuntimeInput {
	/** UUID already recorded by the host workspace checkpoint. */
	readonly leaseId: string;
	readonly role: LeaseRole;
	readonly state: string;
	readonly candidate: CandidateInput;
	readonly timeoutMs: number;
	/** Commit this identity to host engine state and resolve only after durable acknowledgement. */
	readonly checkpointBackend: (value: { leaseId: string; workspaceBackend: "local" }) => Promise<void>;
}

const LOCAL_SCRATCH = new Set(["coverage", "dist", "build", ".cache"]);

/** Host-only observation points for deterministic crash testing of the native adapter. */
export type LocalLeaseMilestone = "cgroup-created" | "placed" | "fenced" | CandidatePublicationMilestone;
type ObserveLocalLease = (milestone: LocalLeaseMilestone) => Promise<void>;

export async function runLocalLease<T>(
	input: LocalLeaseInput, work: (env: GuestEnv, signal: AbortSignal) => Promise<T>,
	observe?: ObserveLocalLease,
): Promise<{ value: T; receipt?: CandidateReceipt }> {
	let lease: LeaseLifecycle;
	let admitted = false;
	let value: T;
	const candidate = structuredClone(input.candidate);
	const { leaseId, role, state, targetRoot, timeoutMs, checkpointBackend } = input;
	const runtime = await selectLocalRuntime(input).catch((error: unknown) => { throw new LocalContainmentUnavailable(error); });
	try {
		if (candidate.controls.root !== targetRoot || resolve(state) !== state ||
			isInsideOrEqual(runtime.rootfs, state, "linux") || isInsideOrEqual(state, runtime.rootfs, "linux") ||
			isInsideOrEqual(targetRoot, state, "linux")) throw new Error("unsafe local workspace binding");
		if (candidate.scratch?.some((path) => !LOCAL_SCRATCH.has(path))) throw new Error("unapproved local scratch mount");
		lease = await LeaseLifecycle.createNative(state, role, leaseId, runtime);
		const plan = await candidatePlan(state, leaseId, candidate);
		const base = await baseEntries(plan);
		const materialize = async (directory: string) => await materializeLocalProjection(plan, base, runtime, directory);
		if (role === "implementer") await lease.prepareCandidate(candidate, materialize);
		else {
			await mkdir(plan.projection, { mode: 0o700 });
			await materialize(plan.projection);
			await verifyCandidateProjection(plan);
		}
		const { argv, readonly, pinned } = localBubblewrapArgs(plan, base, runtime, role);
		const hostNamespaces = await Promise.all(LOCAL_NAMESPACE_NAMES.map((name) => readlink(`/proc/self/ns/${name}`)));
		await checkpointBackend({ leaseId, workspaceBackend: "local" });
		await lease.createCgroup();
		await observe?.("cgroup-created");
		value = await lease.runNative(argv, timeoutMs, async ({ input, output, signal, admit }) => {
			const stream = createGuestStdioStream(input, output);
			const env = new GuestEnv({
				stream, leaseId, role, cwd: "/work",
				validateHandshake: (proof) => validateLocalHandshake(proof, hostNamespaces, readonly, pinned, runtime),
			});
			await env.ready;
			await observe?.("placed");
			await admit();
			admitted = true;
			return await work(env, signal);
		});
	} catch (error) {
		if (admitted) throw error;
		throw new LocalContainmentUnavailable(error);
	}
	await observe?.("fenced");
	if (role === "implementer") {
		const receipt = await lease.publishCandidate(candidate, observe);
		return { value, receipt };
	}
	await lease.complete();
	return { value };
}

/** Reconcile the original UUID using the retained installation and reviewed pins. */
export async function recoverLocalLease(
	state: string, leaseId: string, candidate?: CandidateInput,
): Promise<{ phase: string; receipt?: CandidateReceipt }> {
	const boundInput = candidate && structuredClone(candidate);
	const lease = await LeaseLifecycle.reopen(state, leaseId);
	if (!lease.record.native) throw new Error("this is not a native local lease");
	const recovered = await lease.reconcile();
	if (recovered.native?.completed) {
		if (recovered.role === "implementer") {
			if (!boundInput) throw new Error("native candidate recovery requires the original binding");
			const receipt = await lease.publishCandidate(boundInput);
			return { phase: lease.record.phase, receipt };
		}
		if (recovered.phase === "fenced") await lease.complete();
	}
	return { phase: lease.record.phase };
}

async function materializeLocalProjection(
	plan: CandidatePlan, base: Awaited<ReturnType<typeof baseEntries>>, runtime: LocalRuntime, directory: string,
): Promise<void> {
	if (base.projected.size > 100_000) throw new Error("local projection entry limit exceeded");
	for (const path of plan.scratch) {
		if (isLocalControl(path, plan.controls) || plan.controlParents.has(path)) {
			throw new Error("local scratch overlaps a protected control path");
		}
	}
	let total = 0;
	for (const { path, oid, mode } of base.projected.values()) {
		const bytes = await readBlob(plan.root, oid);
		total += bytes.length;
		if (total > MANIFEST_MAX_TOTAL_BYTES) throw new Error("local projection exceeds its byte limit");
		const target = join(directory, path);
		await mkdir(dirname(target), { recursive: true, mode: 0o700 });
		await writeFile(target, bytes, { flag: "wx", mode: mode === "100755" ? 0o700 : 0o600 });
	}
	for (const path of plan.scratch) await mkdir(join(directory, path), { mode: 0o700 });
	if (runtime.fixture.dependencies) {
		const lock = runtime.manifest.files.find((file) => file.path === "guest/work/package-lock.json" && file.role === "lockfile");
		if (!lock || runtime.manifest.files.some((file) => file.role === "dependency" && file.path.startsWith("guest/work/node_modules/") &&
			file.lockfile !== lock.path)) throw new Error("local dependencies require the reviewed project lockfile");
		await verifySelectedLocalFile(join(directory, "package-lock.json"), { ...lock, mode: 0o600 });
		await mkdir(join(directory, "node_modules"), { mode: 0o700 });
	}
}

/** Plan the control mounts from the exact files and directories in the projection. */
export function localControlMounts(paths: Iterable<string>, controls: TaskControls): { path: string; readonly: boolean }[] {
	const directories = new Map<string, string>();
	const readonlyPaths = new Set<string>();
	const pinnedParents = new Set<string>();
	const parents = localControlParents(controls);
	for (const path of paths) {
		if (isLocalControl(path, controls) || parents.has(path.toLowerCase())) readonlyPaths.add(path);
		for (let parent = dirname(path); parent !== "." && !directories.has(parent.toLowerCase()); parent = dirname(parent)) {
			directories.set(parent.toLowerCase(), parent);
		}
	}
	for (const path of directories.values()) {
		if (isLocalControl(path, controls)) readonlyPaths.add(path);
	}
	for (const path of readonlyPaths) {
		for (const parent of pathPrefixes(path).slice(1)) pinnedParents.add(parent);
	}
	// A literal control can be absent while its existing ancestors still need
	// protection. The fenced delta check reserves the absent name itself.
	for (const prefix of parents) {
		const parent = directories.get(prefix);
		if (parent) pinnedParents.add(parent);
	}
	return [...new Set([...readonlyPaths, ...pinnedParents])].sort()
		.filter((path) => !pathPrefixes(path).slice(1).some((parent) => readonlyPaths.has(parent)))
		.map((path) => ({ path, readonly: readonlyPaths.has(path) }));
}

function localBubblewrapArgs(
	plan: CandidatePlan, base: Awaited<ReturnType<typeof baseEntries>>, runtime: LocalRuntime, role: LeaseRole,
): { argv: string[]; readonly: string[]; pinned: string[] } {
	const argv = [
		"--unshare-user", "--disable-userns", "--assert-userns-disabled",
		"--unshare-pid", "--unshare-net", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup",
		"--as-pid-1", "--new-session", "--die-with-parent", "--cap-drop", "ALL",
		"--clearenv", "--chdir", "/work",
	];
	const readonly = ["/", "/proc"];
	const pinned: string[] = [];
	for (const [name, value] of Object.entries({ ...BASE_GUEST_ENV, LD_PRELOAD: LOCAL_CONTROL_LIBRARY })) {
		argv.push("--setenv", name, value);
	}
	for (const path of runtime.fixture.topLevel) {
		argv.push("--ro-bind", join(runtime.rootfs, path), `/${path}`);
		readonly.push(`/${path}`);
	}
	argv.push("--proc", "/proc", "--remount-ro", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
		"--tmpfs", "/home/worker", "--tmpfs", "/run/kit-tmp",
		role === "implementer" ? "--bind" : "--ro-bind", plan.projection, "/work");
	if (role === "implementer") {
		const mounts = localControlMounts(base.projected.keys(), plan.controls);
		if (runtime.fixture.dependencies && !mounts.some(({ path }) => path === "package-lock.json")) {
			mounts.push({ path: "package-lock.json", readonly: true });
		}
		for (const mount of mounts) {
			const guestPath = `/work/${mount.path}`;
			argv.push(mount.readonly ? "--ro-bind" : "--bind", join(plan.projection, mount.path), guestPath);
			if (mount.readonly) readonly.push(guestPath);
			else pinned.push(guestPath);
		}
	} else readonly.push("/work");
	for (const path of plan.scratch) argv.push("--tmpfs", `/work/${path}`);
	if (runtime.fixture.dependencies) {
		argv.push("--ro-bind", join(runtime.rootfs, "work/node_modules"), "/work/node_modules");
		readonly.push("/work/node_modules");
	}
	// Bound argv and the corresponding handshake observation before spawn.
	if (argv.reduce((size, arg) => size + Buffer.byteLength(arg) + 1, 0) > 512 * 1024) {
		throw new Error("local mount arguments exceed the supported bound");
	}
	argv.push("--remount-ro", "/", "--", "/opt/kit/bin/node", "/opt/kit/helper/main.js",
		"--protocol=1", `--lease-id=${plan.leaseId}`, `--role=${role}`, "--cwd=/work");
	return { argv, readonly, pinned };
}

function validateLocalHandshake(
	value: unknown, hostNamespaces: readonly string[], readonly: readonly string[], pinned: readonly string[], runtime: LocalRuntime,
): void {
	const proof = (value as { namespaces?: Readonly<Record<string, string>> }).namespaces;
	if (!proof || LOCAL_NAMESPACE_NAMES.some((name, index) => {
		const link = proof[name];
		return typeof link !== "string" || !new RegExp(`^${name}:\\[\\d+\\]$`).test(link) || link === hostNamespaces[index];
	}) || proof.nodeVersion !== runtime.fixture.nodeVersion || proof.glibc !== runtime.manifest.abi.guestGlibc) {
		throw new Error("local namespace or Node proof differs from the required isolation");
	}
	const mounts = new Set(typeof proof.readonly === "string" ? proof.readonly.split("\n") : []);
	if (readonly.some((path) => !mounts.has(path))) throw new Error("local namespace is missing a required readonly bind");
	const writable = new Set(typeof proof.writableWorkMounts === "string" ? proof.writableWorkMounts.split("\n") : []);
	if (pinned.some((path) => !writable.has(path))) throw new Error("local namespace is missing a pinned control parent");
}

export interface CandidateReceipt {
	readonly ref: string;
	readonly tree: string;
	readonly sealDigest: string;
}

export type CandidateIntent = CandidateReceipt & {
	readonly expectedOld: null;
	readonly attempted: boolean;
	readonly publication?: "pending" | "prepared" | "applied";
};
export type CandidateBinding = { readonly digest: string; readonly projection: string };

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TASK_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const FSYNC = ["-c", "core.fsync=loose-object,reference", "-c", "core.fsyncMethod=fsync"];
const ISOLATED_INDEX = ["-c", "core.splitIndex=false"];

function digest(value: readonly unknown[]): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export async function candidatePlan(state: string, leaseId: string, input: CandidateInput) {
	const { planRevision, taskId } = input;
	if (!UUID_V4.test(leaseId) || !UUID_V4.test(planRevision) || !TASK_ID.test(taskId)) throw new Error("invalid candidate ref identity");
	const baseTree = assertGitOid(input.baseTree);
	const scopeBaseTree = assertGitOid(input.scopeBaseTree);
	const boundControls = createTaskControls(input.controls);
	// Reserve the kit's default PRD as well as the configured one while
	// retaining the original control digest for existing lease journals.
	const controls: TaskControls = {
		...boundControls,
		readOnlyPaths: [DEFAULT_CONFIG.paths.prd, ...boundControls.readOnlyPaths],
	};
	const root = controls.root;
	if ((input.scratch?.length ?? 0) > 1000) throw new Error("too many projection scratch mounts");
	const scratch = new Set((input.scratch ?? []).map((path) => {
		assertManifestPath(path);
		return path;
	}).sort());
	if (await realpath(root) !== root || await realpath(state) !== state) throw new Error("candidate roots must be canonical real paths");
	const stateRelative = relative(root, state);
	if (stateRelative === "" || (!isAbsolute(stateRelative) && !stateRelative.startsWith(`..${sep}`))) {
		throw new Error("candidate state must be outside the target checkout");
	}
	if (await gitText(root, ["rev-parse", "--show-toplevel"]) !== root) throw new Error("candidate requires the exact Git checkout root");
	// Git can spawn a fetch from otherwise read-only plumbing when an object
	// is absent. S4 works with a complete local object store.
	const promisor = await runGit(root, ["config", "--get-regexp", String.raw`^extensions\.partialclone$|^remote\..*\.promisor$`]);
	if (promisor.code === 0) throw new Error("candidate import requires a complete Git repository without promisor configuration");
	if (promisor.code !== 1 || promisor.stderr || promisor.signaledBy || promisor.timedOut) throw new Error("could not verify offline Git repository configuration");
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
	const ref = `refs/kit/${planRevision}/tasks/${taskId}/leases/${leaseId}/candidate`;
	return { root, common, refFormat, state, leaseId, ref, baseTree, scopeBaseTree, controls, scratch,
		controlParents: localControlParents(controls),
		projection: join(state, `${leaseId}.projection`),
		seal: join(state, `${leaseId}.seal`),
		digest: digest([1, leaseId, root, common, repoIdentity, refFormat, ref, baseTree, scopeBaseTree,
			boundControls.targetPaths, boundControls.deniedPaths, boundControls.readOnlyPaths, [...scratch]]),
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

function localControlParents(controls: TaskControls): Set<string> {
	return new Set(controls.readOnlyPaths
		.filter((path) => !path.includes("*"))
		.flatMap((path) => pathPrefixes(path.toLowerCase().replace(/\/$/, "")).slice(1)));
}

function isLocalControl(path: string, controls: TaskControls): boolean {
	return isReadOnlyPath(path, controls) || isReadOnlyPath(`${path}/`, controls);
}

function assertLocalCandidatePath(path: string, plan: CandidatePlan): void {
	if (plan.controlParents.has(path.toLowerCase()) ||
		pathPrefixes(path).some((prefix) => isLocalControl(prefix, plan.controls))) {
		throw new Error(`read-only local control path: ${JSON.stringify(path)}`);
	}
	assertAdmissiblePath(path, plan.controls);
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
		assertLocalCandidatePath(file.path, plan);
		if (!tracked.has(file.path)) added.push(file.path);
		changes.push({ path: file.path, mode, oid, bytes });
	}
	const removals: CandidateChange[] = [];
	for (const path of projected.keys()) {
		assertLocalCandidatePath(path, plan);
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
	const checked = await runGit(plan.root, [
		"-c", "core.excludesFile=/dev/null", `--work-tree=${workTree}`,
		"check-ignore", "--no-index", "--stdin", "-z",
	], { input: Buffer.from(`${added.join("\0")}\0`), overflow: "refuse", maxOutputBytes: 64 * 1024 });
	if (checked.code === 1 && !checked.signaledBy && !checked.timedOut && !checked.overflowed) return;
	if (checked.code === 0) throw new Error("candidate contains a new ignored output outside declared scratch");
	throw new Error("could not check candidate ignore rules");
}

async function validateCandidateIgnores(plan: CandidatePlan, { added, entries, changes }: ReturnType<typeof candidateChanges>): Promise<void> {
	if (added.length === 0) return;
	await refuseIgnoredOutputs(plan, added, plan.projection);
	const relevant = new Set([".gitignore"]);
	for (const path of added) {
		for (const parent of pathPrefixes(path).slice(1)) relevant.add(`${parent}/.gitignore`);
	}
	const baseRules = new Map<string, { oid: string; bytes?: Buffer }>();
	for (const { path, mode, oid } of entries) {
		if (relevant.has(path) && (mode === "100644" || mode === "100755")) baseRules.set(path, { oid });
	}
	await checkRetainedIgnoreRules(plan, added, baseRules);

	// The published tree retains hidden base rules alongside changed nested rules.
	const editedRules = changes.filter(({ path }) => relevant.has(path));
	if (editedRules.length === 0) return;
	const mergedRules = new Map(baseRules);
	for (const { path, mode, oid, bytes } of editedRules) {
		if (mode === "0") mergedRules.delete(path);
		else mergedRules.set(path, { oid, bytes });
	}
	await checkRetainedIgnoreRules(plan, added, mergedRules);
}

async function checkRetainedIgnoreRules(
	plan: CandidatePlan,
	added: readonly string[],
	rules: ReadonlyMap<string, { oid: string; bytes?: Buffer }>,
): Promise<void> {
	if (rules.size === 0) return;
	const directory = await mkdtemp(join(plan.state, "candidate-ignore-"));
	try {
		let remaining = MANIFEST_MAX_TOTAL_BYTES;
		for (const [path, { oid, bytes: retained }] of rules) {
			assertManifestPath(path);
			const bytes = retained ?? await readBlob(plan.root, oid);
			remaining -= bytes.length;
			if (remaining < 0) throw new Error("candidate Git ignore rules exceed the content limit");
			const destination = join(directory, path);
			await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
			await writeFile(destination, bytes, { flag: "wx", mode: 0o600 });
		}
		await refuseIgnoredOutputs(plan, added, directory);
	} finally { await rm(directory, { recursive: true, force: true }); }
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
	await validateCandidateIgnores(plan, changes);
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
		await fs.rename(temp, plan.seal);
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

async function writeCandidateTree(plan: CandidatePlan, { changes, entries }: ReturnType<typeof candidateChanges>): Promise<string> {
	const objects = join(plan.common, "objects");
	await directoryIdentity(objects);
	for (const entry of await readdir(objects, { withFileTypes: true })) {
		if (/^[a-f0-9]{2}$/.test(entry.name) && !entry.isDirectory()) throw new Error("unsafe candidate Git object directory");
	}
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
		await gitBytes(plan.root, [...ISOLATED_INDEX, "read-tree", plan.baseTree], { env });
		if (changes.length) {
			const input = Buffer.from(changes.map(({ path, mode, oid }) => `${mode} ${oid}\t${path}\0`).join(""));
			await gitBytes(plan.root, [...ISOLATED_INDEX, "update-index", "-z", "--index-info"], { env, input });
		}
		tree = assertGitOid(await gitText(plan.root, [...FSYNC, ...ISOLATED_INDEX, "write-tree"], { env }));
	} finally {
		await rm(index, { force: true });
		await rm(`${index}.lock`, { force: true });
	}

	const actual = await readTreeEntries(plan.root, tree);
	if (actual.length !== expected.size || actual.some(({ path, mode, oid }) => {
		const row = expected.get(path);
		return row?.oid !== oid || row.mode !== mode;
	})) throw new Error("candidate Git tree differs from the complete validated result");
	for (const change of await diffTrees(plan.root, plan.scopeBaseTree, tree)) assertLocalCandidatePath(change.path, plan);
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
	for (const entry of await readdir(objects, { withFileTypes: true })) {
		if (/^[a-f0-9]{2}$/.test(entry.name)) await syncCandidateDirectory(join(objects, entry.name));
	}
	await syncCandidateDirectory(objects);
	return tree;
}

async function candidateRefDirectories(plan: CandidatePlan): Promise<string[]> {
	if (plan.refFormat === "reftable") {
		const directory = join(plan.common, "reftable");
		await directoryIdentity(directory);
		return [plan.common, directory];
	}
	const directories = [plan.common];
	for (const prefix of pathPrefixes(dirname(plan.ref)).reverse()) {
		const directory = join(plan.common, prefix);
		const info = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return undefined;
			throw error;
		});
		if (!info) break;
		if (!info.isDirectory()) throw new Error("unsafe candidate ref directory");
		directories.push(directory);
	}
	return directories;
}

export async function readCandidateRef(plan: CandidatePlan): Promise<string | undefined> {
	await candidateRefDirectories(plan);
	return await readDirectRef(plan.root, plan.ref);
}

async function readDirectRef(root: string, ref: string): Promise<string | undefined> {
	const row = await gitText(root, [
		"for-each-ref", "--count=1", "--format=%(refname)%00%(objectname)%00%(symref)", ref,
	]);
	if (row) {
		const [name, oid, symbolic] = row.split("\0");
		if (name !== ref) throw new Error("candidate ref path is occupied");
		if (symbolic) throw new Error("candidate destination is a symbolic ref");
		if (symbolic !== "" || !oid) throw new Error("candidate ref observation failed");
		return assertGitOid(oid);
	}
	// A dangling symref is omitted from for-each-ref. It still occupies the name.
	const symbolic = await runGit(root, ["symbolic-ref", "--quiet", ref]);
	if (symbolic.code === 0) throw new Error("candidate destination is a symbolic ref");
	if (symbolic.code !== 1 || symbolic.signaledBy || symbolic.timedOut) throw new Error("candidate ref observation failed");
	return undefined;
}

/** A pending marker distinguishes a local lease from a legacy host workspace on reopen. */
export async function markLocalCandidate(plan: CandidatePlan): Promise<void> {
	await candidateRefDirectories(plan);
	if (await readDirectRef(plan.root, `${plan.ref}-host`)) throw new Error("local candidate conflicts with a host freeze");
	const marker = `${plan.ref}-local`;
	const existing = await readDirectRef(plan.root, marker);
	if (existing === undefined) {
		await gitBytes(plan.root, [...FSYNC, "-c", "core.logAllRefUpdates=false", "update-ref", "--no-deref", marker, plan.baseTree, "0".repeat(plan.baseTree.length)]);
	} else if (existing !== plan.baseTree) {
		throw new Error("local candidate marker conflicts with the prepared lease");
	}
	await syncCandidateRef(plan);
}

export async function recordLocalCandidateReceipt(plan: CandidatePlan, receipt: CandidateReceipt): Promise<void> {
	if (await readDirectRef(plan.root, `${plan.ref}-host`)) throw new Error("local candidate conflicts with a host freeze");
	const marker = `${plan.ref}-local`;
	const bytes = Buffer.from(JSON.stringify([1, receipt.ref, receipt.tree, receipt.sealDigest]));
	const oid = await gitText(plan.root, [...FSYNC, "hash-object", "-w", "--no-filters", "--stdin"], { input: bytes });
	const fanout = join(plan.common, "objects", oid.slice(0, 2));
	await syncCandidateDirectory(fanout).catch((error: NodeJS.ErrnoException) => {
		// Git can reuse a previously packed object without creating a loose copy.
		if (error.code !== "ENOENT") throw error;
	});
	await syncCandidateDirectory(join(plan.common, "objects"));
	const pending = await readDirectRef(plan.root, marker);
	if (pending === plan.baseTree || pending === undefined) {
		await gitBytes(plan.root, [...FSYNC, "-c", "core.logAllRefUpdates=false", "update-ref", "--no-deref", marker, oid, pending ?? "0".repeat(oid.length)]);
	} else if (pending !== oid) {
		throw new Error("local candidate receipt marker is missing or conflicting");
	}
	await syncCandidateRef(plan);
}

/** Shared by engine resume and operator resolution before exposing a candidate. */
export async function readWorkspaceCandidate(
	root: string, ref: string, checkpointedTree?: string, backend?: "host" | "local",
): Promise<string | undefined> {
	const candidate = await readDirectRef(root, ref);
	const marker = await readDirectRef(root, `${ref}-local`);
	const host = await readDirectRef(root, `${ref}-host`);
	if ((host && (marker || backend === "local")) || (marker && backend === "host")) {
		throw new Error("candidate has conflicting host and local publication records");
	}
	if (backend === "local" && !marker) throw new Error("local candidate is missing a durable receipt; recovery is required");
	if (!marker) {
		if (host && host !== candidate) throw new Error("host freeze record conflicts with the direct candidate ref");
		if (candidate && !host && (backend !== undefined || candidate !== checkpointedTree)) {
			throw new Error("candidate is missing a durable receipt or host checkpoint; recovery is required");
		}
		return candidate;
	}
	if (await gitText(root, ["cat-file", "-t", marker]) !== "blob") {
		throw new Error("local candidate is missing a durable receipt; recovery is required");
	}
	const bytes = await gitBytes(root, ["cat-file", "blob", marker], { maxOutputBytes: 512 });
	const objectId = createHash(marker.length === 40 ? "sha1" : "sha256")
		.update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
	if (objectId !== marker) throw new Error("local candidate receipt object identity mismatch");
	const value: unknown = JSON.parse(bytes.toString("utf8"));
	if (!Array.isArray(value) || value.length !== 4 || value[0] !== 1 || value[1] !== ref ||
		!candidate || value[2] !== candidate || typeof value[3] !== "string" || !/^[a-f0-9]{64}$/.test(value[3])) {
		throw new Error("local candidate receipt conflicts with the direct ref; recovery is required");
	}
	return candidate;
}

/** Git must hold the ref lock before the coordinator makes a commit possible. */
export async function createCandidateRef(plan: CandidatePlan, tree: string, recordPrepared: () => Promise<void>): Promise<boolean> {
	const prepare = `start\noption no-deref\ncreate ${plan.ref} ${assertGitOid(tree)}\nprepare\n`;
	const installation = await currentTrustedInstallation();
	const git = await requireTrustedTool(installation, "git", { targetRoot: plan.root });
	const child = spawn(git.path, [
		...gitHardeningArgs(), ...FSYNC, "-c", "core.logAllRefUpdates=false", "update-ref", "--stdin",
	], { cwd: plan.root, env: buildGitEnvironment(), stdio: ["pipe", "pipe", "ignore"] });
	child.on("error", () => { /* Close reports a failed spawn. */ });
	child.stdin.on("error", () => { /* The exit status reports a closed Git transaction. */ });
	const closed = new Promise<number | null>((done) => child.once("close", done));
	const timeout = setTimeout(() => child.kill("SIGKILL"), 30_000);
	let output = "";
	let commitSent = false;
	try {
		child.stdin.write(prepare);
		for await (const chunk of child.stdout) {
			output += chunk.toString("ascii");
			if (output.length > 64) throw new Error("candidate Git transaction returned unexpected output");
			if (!commitSent && output === "start: ok\nprepare: ok\n") {
				await recordPrepared();
				commitSent = true;
				child.stdin.end("commit\n");
			}
		}
		const code = await closed;
		if (code !== null && code > 0 && !commitSent) return false;
		if (code !== 0 || !commitSent || output !== "start: ok\nprepare: ok\ncommit: ok\n") {
			throw new Error("candidate ref create outcome is uncertain");
		}
		return true;
	} finally {
		child.stdin.destroy();
		await closed;
		clearTimeout(timeout);
	}
}

/** A successful read-only transaction proves no prepared writer still holds the ref lock. */
export async function requireSettledCandidateRef(plan: CandidatePlan, oidLength: number): Promise<void> {
	const observed = await readCandidateRef(plan);
	const expected = observed ?? "0".repeat(oidLength);
	const probe = await runGit(plan.root, ["update-ref", "--stdin"], {
		input: `start\noption no-deref\nverify ${plan.ref} ${expected}\nprepare\nabort\n`, overflow: "refuse",
	});
	if (probe.code !== 0 || probe.stdout !== "start: ok\nprepare: ok\nabort: ok\n" || probe.signaledBy || probe.timedOut || probe.overflowed) {
		throw new Error("candidate Git transaction has not been confirmed settled");
	}
}

/** Git fsyncs the ref contents. Persist the names installed by its rename before acknowledging them. */
export async function syncCandidateRef(plan: CandidatePlan): Promise<void> {
	for (const directory of (await candidateRefDirectories(plan)).reverse()) await syncCandidateDirectory(directory);
}
