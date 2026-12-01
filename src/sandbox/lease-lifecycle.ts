import { spawn } from "node:child_process";
import { validateTrustedExecutableFile } from "./host-profile.ts";
import type { Readable, Writable } from "node:stream";
import type { FileHandle } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { constants, readFileSync } from "node:fs";
import fs, { lstat, mkdir, open, readFile, realpath, rm, stat, statfs, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
	buildCandidateTree, candidatePlan, createCandidateRef, directoryIdentity, markLocalCandidate, readCandidateRef, recordLocalCandidateReceipt,
	readCandidateSeal, requireSettledCandidateRef, stageCandidateSeal, syncCandidateDirectory, syncCandidateRef, verifyCandidateProjection, verifySelectedLocalFile,
	type CandidateBinding, type CandidateInput, type CandidateIntent, type CandidateReceipt, type LocalRuntime,
} from "./local.ts";

export type LeasePhase = "intent" | "cgroup-created" | "launching" | "attached" | "fencing" | "fenced" | "importing" | "imported" | "complete" | "not-launched" | "recovery-required";
export type CandidatePublicationMilestone = "sealed" | "import-intent" | "git-committed" | "applied" | "imported";
export type LeaseRole = "planner" | "implementer" | "verifier" | "gate" | "probe";
type NativeIntent = Readonly<{
	boot: string;
	parent: string;
	launcher: string;
	targetRoot: string;
	size: number;
	digest: string;
	child?: string;
	gate?: string;
	gateBirth?: string;
	completed?: true;
}>;

export interface LeaseRecord {
	version: 1;
	id: string;
	role: LeaseRole;
	phase: LeasePhase;
	sequence: number;
	createdAt: number;
	cgroupPath: string;
	native?: NativeIntent;
	manifestDigest?: string;
	resultDigest?: string;
	recoveryReason?: string;
	candidateBinding?: CandidateBinding;
	candidateIntent?: CandidateIntent;
}

export interface CgroupOps {
	create(path: string): Promise<void>;
	writePid(path: string, pid: number): Promise<void>;
	kill(path: string): Promise<void>;
	populated(path: string): Promise<boolean>;
	remove(path: string): Promise<void>;
	/** Trusted S2 gate operation on the pinned cgroup. Must durably revoke launch, kill and observe emptiness. */
	revokeAndFence?(path: string): Promise<void>;
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TERMINAL = new Set<LeasePhase>(["complete", "not-launched", "recovery-required"]);
const NEXT: Readonly<Record<LeasePhase, readonly LeasePhase[]>> = {
	intent: ["cgroup-created", "not-launched", "recovery-required"],
	"cgroup-created": ["launching", "not-launched", "recovery-required"],
	launching: ["attached", "fencing", "recovery-required"],
	attached: ["fencing", "recovery-required"],
	fencing: ["fenced", "recovery-required"],
	fenced: ["importing", "complete", "recovery-required"],
	importing: ["imported", "recovery-required"],
	imported: ["complete", "recovery-required"],
	complete: ["recovery-required"],
	"not-launched": [],
	"recovery-required": [],
};

/** Durable host journal. Guest input is never accepted as a phase or fence observation. */
export class LeaseLifecycle {
	private constructor(private readonly root: string, private recordValue: LeaseRecord, private readonly cgroups: CgroupOps, private readonly native?: LocalRuntime) {}
	get record(): Readonly<LeaseRecord> { return Object.freeze(structuredClone(this.recordValue)); }

	/** A supplied ID is the already checkpointed host task workspace UUID. */
	static async create(root: string, role: LeaseRole, cgroupPath: string, cgroups: CgroupOps = new LinuxCgroupOps(), id: string = randomUUID()): Promise<LeaseLifecycle> {
		if (!isRole(role) || !isCanonicalAbsolutePath(cgroupPath) || !UUID_V4.test(id)) throw new Error("invalid lease intent");
		await ensurePrivateDirectory(root);
		const record: LeaseRecord = { version: 1, id, role, phase: "intent", sequence: 0, createdAt: Date.now(), cgroupPath: join(cgroupPath, `kit-${id}`) };
		const file = join(root, `${id}.json`);
		await withLeaseOwner(id, () => persist(file, record, true));
		return new LeaseLifecycle(root, record, cgroups);
	}

	static async reopen(root: string, id: string, cgroups: CgroupOps = new LinuxCgroupOps()): Promise<LeaseLifecycle> {
		if (!UUID_V4.test(id)) throw new Error("invalid lease UUID");
		await assertPrivateDirectory(root);
		const record = await loadRecord(root, id);
		return new LeaseLifecycle(root, record, cgroups);
	}

	static async createNative(root: string, role: LeaseRole, id: string, runtime: LocalRuntime): Promise<LeaseLifecycle> {
		if (!UUID_V4.test(id) || !isRole(role) || !isCanonicalAbsolutePath(root)) throw new Error("invalid native lease intent");
		const cgroupParent = delegatedCgroupParent();
		const parent = await openCgroupDirectory(cgroupParent);
		let native: NativeIntent;
		try {
			const launcher = runtime.manifest.files.find((entry) => entry.role === "launcher");
			if (!launcher) throw new Error("native launcher pin is missing");
			native = {
				boot: bootId(), parent: await descriptorIdentity(parent), launcher: runtime.launcher,
				targetRoot: runtime.targetRoot, size: launcher.size, digest: launcher.sha256,
			};
		} finally { await parent.close(); }
		await ensurePrivateDirectory(root);
		if (await realpath(root) !== root) throw new Error("native lease state requires a canonical journal directory");
		const record: LeaseRecord = {
			version: 1, id, role, phase: "intent", sequence: 0, createdAt: Date.now(), cgroupPath: join(cgroupParent, `kit-${id}`), native,
		};
		await withLeaseOwner(id, () => persist(join(root, `${id}.json`), record, true));
		return new LeaseLifecycle(root, record, new LinuxCgroupOps(), runtime);
	}

	async createCgroup(): Promise<void> {
		await this.withOwner(async () => {
			this.requirePhase("intent");
			if (this.recordValue.native) {
				if (!this.native) throw new Error("a reopened native lease cannot create a launch gate");
				const native = await prepareNativeCgroup(this.root, this.recordValue);
				await this.advance("cgroup-created", { native });
			} else {
				await this.cgroups.create(this.recordValue.cgroupPath);
				await this.advance("cgroup-created");
			}
		});
	}

	async beginLaunch(): Promise<void> {
		await this.withOwner(() => {
			if (this.recordValue.native) throw new Error("native lease requires the fixed launcher");
			return this.advance("launching");
		});
	}

	/** The trusted caller builds Bubblewrap argv and performs namespace admission before writing RPC requests. */
	async runNative<T>(
		argv: readonly string[], timeoutMs: number,
		run: (io: NativeLeaseIO) => Promise<T>,
	): Promise<T> {
		if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) throw new Error("invalid native lease timeout");
		const args = [...argv];
		return await this.withOwner(async () => {
			this.requirePhase("cgroup-created");
			const runtime = this.native;
			if (!runtime || !this.recordValue.native) throw new Error("native launch requires its retained runtime");
			if (this.recordValue.role === "implementer" && !this.recordValue.candidateBinding) {
				throw new Error("native implementer requires a bound candidate projection");
			}
			const launcher = await this.verifyNativeLauncher();
			const bwrap = runtime.manifest.files.find((entry) => entry.role === "bwrap");
			if (!bwrap) throw new Error("native Bubblewrap pin is missing");
			await verifySelectedLocalFile(runtime.bwrap, bwrap);
			await this.advance("launching");
			let admission: Promise<void> | undefined;
			try {
				const result = await withNativeDescriptors(this.root, this.recordValue, (cgroup, gate) =>
					runNativeLauncher(launcher, runtime.bwrap, args, cgroup, gate, timeoutMs, async (io) => {
						const result = await run({
							...io,
							admit: async () => {
								io.signal.throwIfAborted();
								if (admission) throw new Error("native lease admission is single-use");
								admission = this.advance("attached");
								await admission;
								io.signal.throwIfAborted();
							},
						});
						if (!admission) throw new Error("native lease did not complete namespace admission");
						await admission;
						return result;
					}));
				await this.save({ native: { ...this.recordValue.native!, completed: true } });
				return result;
			} finally {
				await admission?.catch(() => undefined);
				// Reload after an uncertain attach journal rename.
				this.recordValue = await loadRecord(this.root, this.recordValue.id);
				await this.fenceOwned(5_000);
			}
		});
	}
	async attach(pid: number): Promise<void> {
		await this.withOwner(async () => {
			this.requirePhase("launching");
			if (this.recordValue.native || this.recordValue.candidateBinding) throw new Error("candidate leases require the native placement gate");
			if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error("invalid launcher pid");
			await this.cgroups.writePid(this.recordValue.cgroupPath, pid);
			await this.advance("attached");
		});
	}

	/** Provision the only host-writable projection before launch. The callback must close every writer before returning. */
	async prepareCandidate(input: CandidateInput, materialize: (projection: string) => Promise<void>): Promise<string> {
		return await this.withOwner(async () => {
			this.requirePhase("intent");
			if (process.platform !== "linux" || this.recordValue.role !== "implementer" || this.recordValue.candidateBinding || (this.recordValue.native ? !this.native : !this.cgroups.revokeAndFence)) {
				throw new Error("candidate preparation requires a fresh implementer lease and a native revocation gate");
			}
			const plan = await candidatePlan(this.root, this.recordValue.id, input);
			await mkdir(plan.projection, { mode: 0o700 });
			const projection = await directoryIdentity(plan.projection);
			await materialize(plan.projection);
			await assertPrivateDirectory(plan.projection);
			if (await directoryIdentity(plan.projection) !== projection) throw new Error("candidate projection identity changed during preparation");
			await verifyCandidateProjection(plan);
			await markLocalCandidate(plan);
			await this.save({ candidateBinding: { digest: plan.digest, projection } });
			return plan.projection;
		});
	}

	/** Publish or recover this lease's one private result using only its durable seal after sealing. */
	async publishCandidate(input: CandidateInput, observe?: (milestone: CandidatePublicationMilestone) => Promise<void>): Promise<CandidateReceipt> {
		return await this.withOwner(async () => {
			const { id, phase, candidateBinding: binding } = this.recordValue;
			if (!binding || !["fenced", "importing", "imported", "complete"].includes(phase) ||
				(this.recordValue.native && !this.recordValue.native.completed)) {
				throw new Error(`cannot publish candidate in lease phase ${phase}`);
			}
			const plan = await candidatePlan(this.root, id, input);
			if (binding.digest !== plan.digest) throw new Error("candidate import binding differs from the prepared lease");
			const interrupted = this.recordValue.candidateIntent;
			if (interrupted?.attempted && interrupted.publication !== "applied" && this.recordValue.resultDigest === undefined) {
				if (interrupted.publication === undefined) throw new Error("legacy candidate attempt requires manual recovery");
				if (interrupted.publication === "prepared") await requireSettledCandidateRef(plan, interrupted.tree.length);
				return await this.blockCandidate(new Error("candidate ref create has no durable success proof"));
			}

			let sealed = await readCandidateSeal(plan, binding).catch((error: unknown) => this.blockCandidate(error));
			let tree: string;
			if (!sealed) {
				if (phase !== "fenced") return await this.blockCandidate(new Error("retained candidate seal is missing"));
				// Repeat native revocation against the exact gate/cgroup before any rescan.
				try { await this.revokeCandidate(); }
				catch (error) { return await this.blockCandidate(error); }
				const staged = await stageCandidateSeal(plan, binding);
				sealed = staged;
				tree = staged.tree;
				await observe?.("sealed");
			} else {
				tree = await buildCandidateTree(plan, sealed.manifest).catch((error: unknown) => this.blockCandidate(error));
			}
			const receipt: CandidateReceipt = { ref: plan.ref, tree, sealDigest: sealed.sealDigest };
			let intent = this.recordValue.candidateIntent;
			if (!intent) {
				if (phase !== "fenced") return await this.blockCandidate(new Error("candidate import intent is missing"));
				intent = { ...receipt, expectedOld: null, attempted: false };
				await this.advance("importing", { candidateIntent: intent });
				await observe?.("import-intent");
			}
			if (intent.ref !== receipt.ref || intent.tree !== receipt.tree || intent.sealDigest !== receipt.sealDigest) {
				return await this.blockCandidate(new Error("candidate import intent conflicts with the retained result"));
			}
			if (this.recordValue.manifestDigest !== undefined && this.recordValue.manifestDigest !== sealed.manifest.digest) {
				return await this.blockCandidate(new Error("candidate receipt conflicts with the retained manifest"));
			}
			const observeRef = () => readCandidateRef(plan).catch((error: unknown) => this.blockCandidate(error));
			if (!intent.attempted) {
				if (await observeRef() !== undefined) return await this.blockCandidate(new Error("candidate ref already exists before the create attempt"));
				const attempt = { ...intent, attempted: true, publication: "pending" } as const;
				await this.save({ candidateIntent: attempt });
				if (!await createCandidateRef(plan, tree, () => this.save({ candidateIntent: { ...attempt, publication: "prepared" } }))) {
					return await this.blockCandidate(new Error("candidate ref create was rejected by Git"));
				}
				await observe?.("git-committed");
				await this.save({ candidateIntent: { ...attempt, publication: "applied" } });
				await observe?.("applied");
			}
			if (await observeRef() !== tree) {
				return await this.blockCandidate(new Error("candidate ref is missing or conflicting after the create attempt"));
			}
			await syncCandidateRef(plan);
			if (this.recordValue.phase === "importing") {
				await this.advance("imported", { manifestDigest: sealed.manifest.digest, resultDigest: receipt.sealDigest });
				await observe?.("imported");
			}
			if (this.recordValue.phase === "imported") await this.advance("complete");
			await recordLocalCandidateReceipt(plan, receipt);
			return Object.freeze(receipt);
		});
	}

	private async revokeCandidate(): Promise<void> {
		if (this.recordValue.native) {
			await this.revokeNative();
			return;
		}
		if (!this.cgroups.revokeAndFence) throw new Error("candidate lease requires the native revocation gate");
		await this.cgroups.revokeAndFence(this.recordValue.cgroupPath);
		if (await this.cgroups.populated(this.recordValue.cgroupPath)) throw new Error("candidate cgroup is populated after revocation");
	}

	private async blockCandidate(error: unknown): Promise<never> {
		const reason = `candidate recovery required: ${error instanceof Error ? error.message : String(error)}`.slice(0, 512);
		if (this.recordValue.phase !== "recovery-required") await this.advance("recovery-required", { recoveryReason: reason });
		throw error;
	}

	async fence(maxWaitMs = 5_000): Promise<void> {
		await this.withOwner(() => this.fenceOwned(maxWaitMs));
	}

	private async fenceOwned(maxWaitMs: number): Promise<void> {
		if (!Number.isSafeInteger(maxWaitMs) || maxWaitMs < 0) throw new Error("invalid fence timeout");
		if (this.recordValue.phase !== "launching" && this.recordValue.phase !== "attached" && this.recordValue.phase !== "fencing") throw new Error(`cannot fence lease in ${this.recordValue.phase}`);
		// A persisted kill intent is not a kill receipt. Repeating cgroup.kill on
		// the same child is safe and required after an interrupted fence.
		if (this.recordValue.phase !== "fencing") await this.advance("fencing");
		try {
			if (this.recordValue.native || this.recordValue.candidateBinding) await this.revokeCandidate();
			else await this.cgroups.kill(this.recordValue.cgroupPath);
			const deadline = Date.now() + maxWaitMs;
			while (!this.recordValue.native && await this.cgroups.populated(this.recordValue.cgroupPath)) {
				if (Date.now() >= deadline) throw new Error("cgroup remained populated after cgroup.kill");
				await new Promise((r) => setTimeout(r, 20));
			}
		} catch (error) {
			await this.markRecovery(`fence failed: ${(error as Error).message}`);
			throw error;
		}
		await this.advance("fenced");
	}

	private async verifyNativeLauncher(): Promise<string> {
		const binding = this.recordValue.native;
		if (!binding) throw new Error("native launcher binding is missing");
		await validateTrustedExecutableFile(binding.launcher, "localLauncher", { targetRoot: binding.targetRoot });
		await verifySelectedLocalFile(binding.launcher, { size: binding.size, mode: 0o755, sha256: binding.digest });
		return binding.launcher;
	}

	private async revokeNative(): Promise<void> {
		const launcher = await this.verifyNativeLauncher();
		await withNativeDescriptors(this.root, this.recordValue, async (cgroup, gate) => {
			const child = spawn(launcher, [...NATIVE_ARGS, "--fence"], {
				cwd: "/", env: {}, stdio: ["ignore", "ignore", "ignore", cgroup.fd, "ignore", "ignore", gate.fd],
			});
			child.on("error", () => { /* Close reports the unsuccessful spawn. */ });
			const timer = setTimeout(() => child.kill("SIGKILL"), 12_000);
			try {
				if (await new Promise<number | null>((done) => child.once("close", done)) !== 0 ||
					await nativePopulated(cgroup) || (await readGate(gate))[4] !== 3) {
					throw new Error("native revoke-and-fence did not confirm an empty revoked lease");
				}
			} finally { clearTimeout(timer); }
		});
	}

	async beginImport(): Promise<void> {
		await this.withOwner(async () => {
			this.requirePhase("fenced");
			this.requireLegacyImport();
			await this.requireCurrentFence();
			await this.advance("importing");
		});
	}

	async recordImported(manifestDigest: string, resultDigest: string): Promise<void> {
		await this.withOwner(async () => {
			this.requirePhase("importing");
			this.requireLegacyImport();
			if (!isDigest(manifestDigest) || !isDigest(resultDigest)) throw new Error("invalid import receipt digest");
			await this.advance("imported", { manifestDigest, resultDigest });
		});
	}

	async complete(): Promise<void> {
		await this.withOwner(async () => {
			if (this.recordValue.native) {
				if (this.recordValue.role === "implementer" || !this.recordValue.native.completed) {
					throw new Error("native lease has no completed read-only operation");
				}
				this.requirePhase("fenced");
				await this.requireCurrentFence();
			} else this.requireLegacyImport();
			await this.advance("complete");
		});
	}

	async reconcile(): Promise<Readonly<LeaseRecord>> {
		return await this.withOwner(async () => {
			const phase = this.recordValue.phase;
			if (this.recordValue.native && (phase === "intent" || phase === "cgroup-created")) {
				try {
					if (phase === "cgroup-created") await this.revokeNative();
					else await withNativeParent(this.recordValue, async (parent) => {
						const child = await lstat(descriptorChild(parent, basename(this.recordValue.cgroupPath)))
							.catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? undefined : Promise.reject(error));
						if (child) throw new Error("native cgroup exists without a durable identity");
					});
					await this.advance("not-launched");
				} catch (error) {
					await this.markRecovery("native pre-launch observations are uncertain");
					throw error;
				}
			} else if (phase === "intent" || phase === "cgroup-created") {
				const exists = await lstat(this.recordValue.cgroupPath).then(() => true, (e: NodeJS.ErrnoException) => e.code === "ENOENT" ? false : Promise.reject(e));
				if (!exists) await this.advance("not-launched");
				else await this.markRecovery("cgroup exists without a trusted launch acknowledgement");
			} else if (phase === "launching" || phase === "attached" || phase === "fencing") {
				await this.fenceOwned(5_000);
			} else if (phase === "fenced") {
				await this.requireCurrentFence();
			} else if (!this.recordValue.candidateBinding) {
				if (phase === "importing") await this.markRecovery("import receipt missing after import intent; reconcile only from the same sealed bytes");
				else if (phase === "imported") await this.advance("complete");
			}
			return this.record;
		});
	}

	async markRecoveryRequired(reason: string): Promise<void> { await this.withOwner(() => this.markRecovery(reason)); }

	private async markRecovery(reason: string): Promise<void> {
		if (TERMINAL.has(this.recordValue.phase)) return;
		const intent = this.recordValue.candidateIntent;
		if (this.recordValue.phase === "importing" && intent?.attempted && (intent.publication === undefined || intent.publication === "prepared")) {
			throw new Error("candidate Git transaction requires publication recovery");
		}
		await this.advance("recovery-required", { recoveryReason: reason.slice(0, 512) });
	}

	async removeFencedCgroup(): Promise<void> {
		await this.withOwner(async () => {
			if (this.recordValue.native) throw new Error("native lease resources are retained for operator recovery");
			if (this.recordValue.phase !== "complete" && this.recordValue.phase !== "not-launched") throw new Error("cannot remove cgroup before terminal lifecycle state");
			if (await this.cgroups.populated(this.recordValue.cgroupPath)) throw new Error("cannot remove populated lease cgroup");
			await this.cgroups.remove(this.recordValue.cgroupPath);
		});
	}

	private requireLegacyImport(): void {
		if (this.recordValue.native || this.recordValue.candidateBinding) throw new Error("candidate leases require sealed candidate publication");
	}

	private async withOwner<T>(run: () => Promise<T>): Promise<T> {
		const id = this.recordValue.id;
		return await withLeaseOwner(id, async () => {
			await assertPrivateDirectory(this.root);
			this.recordValue = await loadRecord(this.root, id);
			if (this.recordValue.native && await realpath(this.root) !== this.root) {
				throw new Error("native lease state is not canonical");
			}
			return await run();
		});
	}

	private async requireCurrentFence(): Promise<void> {
		try {
			if (this.recordValue.native) await this.revokeNative();
			else if (await this.cgroups.populated(this.recordValue.cgroupPath)) throw new Error("lease cgroup is populated after recorded fence");
		} catch (error) {
			await this.markRecovery(`fence observation failed: ${(error as Error).message}`);
			throw error;
		}
	}

	private requirePhase(phase: LeasePhase): void { if (this.recordValue.phase !== phase) throw new Error(`lease phase is ${this.recordValue.phase}, expected ${phase}`); }
	private async advance(phase: LeasePhase, extra: Partial<LeaseRecord> = {}): Promise<void> {
		if (!NEXT[this.recordValue.phase].includes(phase)) throw new Error(`invalid lease transition ${this.recordValue.phase} -> ${phase}`);
		await this.save({ ...extra, phase });
	}

	private async save(extra: Partial<LeaseRecord>): Promise<void> {
		const next = { ...this.recordValue, ...extra, sequence: this.recordValue.sequence + 1 };
		await persist(join(this.root, `${next.id}.json`), next);
		this.recordValue = next;
	}
}

export interface NativeLeaseIO {
	readonly input: Readable;
	readonly output: Writable;
	readonly signal: AbortSignal;
	admit(): Promise<void>;
}

const NATIVE_ARGS = ["--protocol=1", "--cgroup-fd=3", "--gate-fd=6"];
const BOOT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const CGROUP2_MAGIC = 0x63677270;
const DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const GATE_FLAGS = constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function bootId(): string {
	const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
	if (!BOOT_ID.test(boot)) throw new Error("host boot identity is unavailable");
	return boot;
}

function isIdentity(value: unknown): value is string {
	return typeof value === "string" && /^\d{1,20}:\d{1,20}$/.test(value);
}

function descriptorChild(directory: FileHandle, name: string): string {
	return `/proc/self/fd/${directory.fd}/${name}`;
}

async function descriptorIdentity(handle: FileHandle): Promise<string> {
	const { dev, ino } = await handle.stat({ bigint: true });
	return `${dev}:${ino}`;
}

async function openCgroupDirectory(path: string): Promise<FileHandle> {
	const handle = await open(path, DIRECTORY_FLAGS);
	try {
		if ((await statfs(`/proc/self/fd/${handle.fd}`)).type !== CGROUP2_MAGIC) throw new Error("native cgroup is not on cgroup v2");
		return handle;
	} catch (error) {
		await handle.close();
		throw error;
	}
}

async function withNativeParent<T>(record: LeaseRecord, run: (parent: FileHandle) => Promise<T>): Promise<T> {
	const path = dirname(record.cgroupPath);
	if (!record.native || record.native.boot !== bootId() || path !== delegatedCgroupParent() || await realpath(path) !== path) {
		throw new Error("delegated cgroup parent or boot identity changed");
	}
	const parent = await openCgroupDirectory(path);
	try {
		if (await descriptorIdentity(parent) !== record.native.parent) throw new Error("delegated cgroup parent was replaced");
		return await run(parent);
	} finally { await parent.close(); }
}

function gatePath(root: string, id: string): string { return join(root, `${id}.gate`); }

async function prepareNativeCgroup(root: string, record: LeaseRecord): Promise<NativeIntent> {
	return await withNativeParent(record, async (parent) => {
		const path = descriptorChild(parent, basename(record.cgroupPath));
		await mkdir(path, { mode: 0o700 });
		const cgroup = await openCgroupDirectory(path);
		try {
			const { dev, ino } = await cgroup.stat({ bigint: true });
			const bytes = Buffer.alloc(24);
			bytes.write("KLG1");
			bytes[4] = 1;
			bytes.writeBigUInt64LE(dev, 8);
			bytes.writeBigUInt64LE(ino, 16);
			const gate = await open(gatePath(root, record.id), GATE_FLAGS | constants.O_CREAT | constants.O_EXCL, 0o600);
			try {
				await gate.writeFile(bytes);
				await gate.sync();
				await syncCandidateDirectory(root);
				await readGate(gate);
				const { birthtimeNs } = await gate.stat({ bigint: true });
				if (birthtimeNs <= 0n) throw new Error("native launch gate creation identity is unavailable");
				return { ...record.native!, child: `${dev}:${ino}`, gate: await descriptorIdentity(gate), gateBirth: String(birthtimeNs) };
			} finally { await gate.close(); }
		} finally { await cgroup.close(); }
	});
}

async function readGate(gate: FileHandle): Promise<Buffer> {
	const info = await gate.stat();
	const bytes = Buffer.alloc(24);
	if (!info.isFile() || info.uid !== process.geteuid?.() || info.nlink !== 1 || (info.mode & 0o7777) !== 0o600 ||
		info.size !== 24 || (await gate.read(bytes, 0, bytes.length, 0)).bytesRead !== 24 ||
		bytes.toString("ascii", 0, 4) !== "KLG1" || ![1, 2, 3].includes(bytes[4]!) || bytes.subarray(5, 8).some(Boolean)) {
		throw new Error("native launch gate is malformed");
	}
	return bytes;
}

async function withNativeDescriptors<T>(
	root: string, record: LeaseRecord, run: (cgroup: FileHandle, gate: FileHandle) => Promise<T>,
): Promise<T> {
	return await withNativeParent(record, async (parent) => {
		const cgroup = await openCgroupDirectory(descriptorChild(parent, basename(record.cgroupPath)));
		try {
			const binding = record.native!;
			if (await descriptorIdentity(cgroup) !== binding.child) throw new Error("native lease cgroup was replaced");
			const gate = await open(gatePath(root, record.id), GATE_FLAGS);
			try {
				if (await descriptorIdentity(gate) !== binding.gate ||
					String((await gate.stat({ bigint: true })).birthtimeNs) !== binding.gateBirth) {
					throw new Error("native lease gate was replaced");
				}
				const bytes = await readGate(gate);
				if (`${bytes.readBigUInt64LE(8)}:${bytes.readBigUInt64LE(16)}` !== binding.child) {
					throw new Error("native lease gate belongs to another cgroup");
				}
				return await run(cgroup, gate);
			} finally { await gate.close(); }
		} finally { await cgroup.close(); }
	});
}

async function nativePopulated(cgroup: FileHandle): Promise<boolean> {
	const events = await open(descriptorChild(cgroup, "cgroup.events"), constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const buffer = Buffer.alloc(4097);
		const { bytesRead } = await events.read(buffer, 0, buffer.length, 0);
		const text = buffer.toString("ascii", 0, bytesRead);
		const lines = text.split("\n").filter((line) => line.startsWith("populated "));
		if (bytesRead >= buffer.length || !text.endsWith("\n") || lines.length !== 1 || !/^populated [01]$/.test(lines[0]!)) {
			throw new Error("native cgroup population is uncertain");
		}
		return lines[0] === "populated 1";
	} finally { await events.close(); }
}

/** Decode the trusted supervisor channel independently of guest stdio. */
export function decodeNativeStatus(record: Buffer, placedPid?: number): { event: number; pid: number; detail: number } {
	if (record.length !== 16 || record.toString("ascii", 0, 4) !== "KLS1" || record[4] !== 1 || record.readUInt16LE(6) !== 0) {
		throw new Error("invalid native launcher status header");
	}
	const event = record[5]!;
	const pid = record.readInt32LE(8);
	const detail = record.readInt32LE(12);
	const valid = placedPid === undefined
		? (event === 1 && pid > 1 && detail === 0) || (event === 3 && pid === 0 && detail > 0)
		: pid === placedPid && ((event === 2 && detail >= 0 && detail <= 255) ||
			(event === 3 && detail > 0) || (event === 4 && detail > 0 && detail <= 64));
	if (!valid) throw new Error("invalid native launcher status transition");
	return { event, pid, detail };
}

async function runNativeLauncher<T>(
	launcher: string, bwrap: string, args: readonly string[], cgroup: FileHandle, gate: FileHandle, timeoutMs: number,
	run: (io: Omit<NativeLeaseIO, "admit">) => Promise<T>,
): Promise<T> {
	const child = spawn(launcher, [...NATIVE_ARGS, "--", bwrap, ...args], {
		cwd: "/", env: {}, stdio: ["pipe", "pipe", "pipe", cgroup.fd, "pipe", "pipe", gate.fd],
	});
	// Node's tuple typing describes only the first two extra descriptors.
	const stdio: readonly (Readable | Writable | null | undefined)[] = child.stdio;
	const status = stdio[4] as Readable;
	const owner = stdio[5] as Writable;
	const abort = new AbortController();
	const fail = (reason: unknown) => abort.abort(reason);
	const timer = setTimeout(() => fail(new Error("native lease timed out")), timeoutMs);
	const closed = new Promise<void>((done) => child.once("close", () => done()));
	child.on("error", fail);
	owner.on("error", fail);
	owner.on("close", () => fail(new Error("native owner channel closed")));
	child.stdin!.on("error", fail);
	child.stdin!.on("finish", () => fail(new Error("native guest control input closed")));
	child.stdout!.on("error", fail);
	child.stdout!.on("end", () => fail(new Error("native guest control output closed")));
	child.stderr!.on("error", fail);
	child.stderr!.resume(); // Drain diagnostics with constant memory.
	let resolvePlacement!: () => void;
	const placed = new Promise<void>((resolve) => { resolvePlacement = resolve; });
	let placedPid: number | undefined;
	const observe = async () => {
		let partial = Buffer.alloc(0);
		let terminal = false;
		for await (const bytes of status) {
			if (terminal || partial.length + bytes.length > (placedPid === undefined ? 32 : 16)) {
				throw new Error("native launcher status exceeded its bound");
			}
			partial = Buffer.concat([partial, bytes]);
			while (partial.length >= 16) {
				if (terminal) throw new Error("extra native launcher status");
				const row = decodeNativeStatus(partial.subarray(0, 16), placedPid);
				partial = partial.subarray(16);
				if (row.event === 1) placedPid = row.pid;
				else terminal = true;
			}
			if (terminal) throw new Error("native launcher terminated before lease completion");
			if (placedPid !== undefined) resolvePlacement();
		}
		throw new Error("native launcher status closed before lease completion");
	};
	void observe().catch(fail);
	const lost = new Promise<never>((_, reject) => {
		const onAbort = () => reject(abort.signal.reason);
		abort.signal.addEventListener("abort", onAbort, { once: true });
		if (abort.signal.aborted) onAbort();
	});
	try {
		await Promise.race([placed, lost]);
		if ((await readGate(gate))[4] !== 2 || !await nativePopulated(cgroup)) {
			throw new Error("native placement did not leave a spent gate and populated cgroup");
		}
		abort.signal.throwIfAborted();
		const result = await Promise.race([run({ input: child.stdout!, output: child.stdin!, signal: abort.signal }), lost]);
		abort.signal.throwIfAborted();
		return result;
	} finally {
		clearTimeout(timer);
		owner.destroy();
		child.stdin!.destroy();
		child.stdout!.destroy();
		status.destroy();
		fail(new Error("native lease transport closed"));
		// Owner EOF drives the native fence. The lifecycle also invokes --fence
		// independently even if the original supervisor failed or was killed.
		const reap = setTimeout(() => child.kill("SIGKILL"), 12_000);
		void closed.then(() => clearTimeout(reap));
	}
}

export class LinuxCgroupOps implements CgroupOps {
	async create(path: string): Promise<void> {
		this.assertDelegatedChild(path);
		await mkdir(path, { mode: 0o700 });
		for (const entry of ["cgroup.kill", "cgroup.events", "cgroup.procs"]) await accessWritable(join(path, entry));
	}
	async writePid(path: string, pid: number): Promise<void> { this.assertDelegatedChild(path); if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error("invalid cgroup process id"); await writeControl(join(path, "cgroup.procs"), `${pid}\n`); }
	async kill(path: string): Promise<void> { this.assertDelegatedChild(path); await writeControl(join(path, "cgroup.kill"), "1\n"); }
	async populated(path: string): Promise<boolean> {
		this.assertDelegatedChild(path);
		const events = await readFile(join(path, "cgroup.events"), "utf8");
		const match = /^populated ([01])$/m.exec(events);
		if (!match) throw new Error("cgroup.events lacks a valid populated value");
		return match[1] === "1";
	}
	async remove(path: string): Promise<void> { this.assertDelegatedChild(path); await rm(path); }
	private assertDelegatedChild(path: string): void {
		const parent = delegatedCgroupParent();
		if (process.platform !== "linux" || !path.startsWith(`${parent}/`) || dirname(path) !== parent || !/^kit-[0-9a-f-]{36}$/.test(basename(path))) {
			throw new Error("cgroup path is not a single child of the current delegated cgroup-v2 subtree");
		}
	}
}

export function delegatedCgroupParent(): string {
	if (process.platform !== "linux") throw new Error("local lease requires Linux cgroup v2");
	const line = requireCgroupLine();
	const relativePath = line.slice(3);
	const root = resolve("/sys/fs/cgroup", `.${relativePath}`);
	if (!root.startsWith("/sys/fs/cgroup/")) throw new Error("current process cgroup path is unsafe");
	return root;
}

// Host coordinators share a Linux network namespace. An abstract socket is a
// kernel-released lock with no stale pathname or PID-based reclamation race.
const localOwners = new Set<string>();
async function withLeaseOwner<T>(id: string, run: () => Promise<T>): Promise<T> {
	if (process.platform !== "linux") {
		// In-process lifecycle fakes remain usable on non-Linux hosts. S4 requires Linux.
		if (localOwners.has(id)) throw new Error("lease owner is busy");
		localOwners.add(id);
		try { return await run(); } finally { localOwners.delete(id); }
	}
	const server = createServer((socket) => socket.destroy());
	await new Promise<void>((ready, refuse) => {
		server.once("error", refuse);
		server.listen({ path: `\0llm-toolkit-lease-${id}`, exclusive: true }, ready);
	}).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "EADDRINUSE") throw new Error("lease owner is busy");
		throw error;
	});
	try { return await run(); }
	finally { await new Promise<void>((done) => server.close(() => done())); }
}

async function persist(path: string, value: LeaseRecord, createOnly = false): Promise<void> {
	const temp = `${path}.tmp.${process.pid}.${randomUUID()}`;
	const handle = await open(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
	try {
		try { await handle.writeFile(`${JSON.stringify(value)}
`); await handle.sync(); } finally { await handle.close(); }
		if (createOnly) await fs.link(temp, path);
		else await fs.rename(temp, path);
		if (process.platform === "linux") await syncCandidateDirectory(dirname(path));
	} finally { await rm(temp, { force: true }); }
}

async function loadRecord(root: string, id: string): Promise<LeaseRecord> {
	const file = await open(join(root, `${id}.json`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const info = await file.stat({ bigint: true });
		const buffer = Buffer.alloc(32 * 1024);
		if (!info.isFile() || info.nlink !== 1n || Number(info.mode & 0o7777n) !== 0o600 ||
			(process.getuid && info.uid !== BigInt(process.getuid())) ||
			info.size < 1n || info.size >= BigInt(buffer.length)) {
			throw new Error("lease journal must be a bounded private regular file");
		}
		const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
		const after = await file.stat({ bigint: true });
		if (BigInt(bytesRead) !== info.size || after.ctimeNs !== info.ctimeNs || after.mtimeNs !== info.mtimeNs) {
			throw new Error("lease journal changed during observation");
		}
		return decodeRecord(JSON.parse(buffer.toString("utf8", 0, bytesRead)), id);
	} finally { await file.close(); }
}

async function ensurePrivateDirectory(path: string): Promise<void> {
	const first = await mkdir(path, { recursive: true, mode: 0o700 });
	await assertPrivateDirectory(path);
	if (process.platform !== "linux") return;
	// Each newly created name must survive independently of the files it holds.
	const parent = dirname(resolve(first ?? path));
	for (let directory = dirname(resolve(path)); ; directory = dirname(directory)) {
		await syncCandidateDirectory(directory);
		if (directory === parent) break;
	}
}
async function assertPrivateDirectory(path: string): Promise<void> {
	const info = await lstat(path);
	if (!info.isDirectory() || (info.mode & 0o077) !== 0 || (process.getuid && info.uid !== process.getuid())) {
		throw new Error("lease journal root must be a private real directory");
	}
}
async function accessWritable(path: string): Promise<void> { const info = await stat(path); if (!info.isFile()) throw new Error(`missing cgroup control ${path}`); }
function requireCgroupLine(): string {
	const line = readFileSync("/proc/self/cgroup", "utf8").split("\n").find((row) => row.startsWith("0::"));
	if (!line) throw new Error("unified cgroup-v2 membership is unavailable");
	return line;
}
async function writeControl(path: string, value: string): Promise<void> {
	const handle = await open(path, constants.O_WRONLY);
	try { await handle.writeFile(value); } finally { await handle.close(); }
}
function decodeRecord(value: unknown, id: string): LeaseRecord {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("lease journal record is malformed");
	const row = value as Record<string, unknown>;
	if (row.version !== 1 || row.id !== id || !UUID_V4.test(id) || typeof row.phase !== "string" || !Object.hasOwn(NEXT, row.phase) || !isRole(row.role) || !isCanonicalAbsolutePath(row.cgroupPath) || basename(row.cgroupPath) !== `kit-${id}` || !Number.isSafeInteger(row.sequence) || (row.sequence as number) < 0 || !Number.isSafeInteger(row.createdAt) || (row.createdAt as number) < 0) throw new Error("lease journal identity or schema mismatch");
	if ((row.manifestDigest !== undefined && !isDigest(row.manifestDigest)) || (row.resultDigest !== undefined && !isDigest(row.resultDigest)) ||
		((row.manifestDigest === undefined) !== (row.resultDigest === undefined)) ||
		(row.phase === "imported" && (!isDigest(row.manifestDigest) || !isDigest(row.resultDigest))) ||
		(row.recoveryReason !== undefined && (typeof row.recoveryReason !== "string" || row.recoveryReason.length > 512))) throw new Error("lease journal receipt or recovery schema mismatch");
	const native = row.native as NativeIntent | undefined;
	if (native !== undefined && (!native || !BOOT_ID.test(native.boot) || !isIdentity(native.parent) ||
		!isCanonicalAbsolutePath(native.launcher) || !isCanonicalAbsolutePath(native.targetRoot) ||
		!Number.isSafeInteger(native.size) || native.size <= 0 || !isDigest(native.digest) ||
		(native.completed !== undefined && (native.completed !== true ||
			!["attached", "fencing", "fenced", "importing", "imported", "complete", "recovery-required"].includes(row.phase))) ||
		((native.child !== undefined || native.gate !== undefined || native.gateBirth !== undefined) &&
			(!isIdentity(native.child) || !isIdentity(native.gate) || typeof native.gateBirth !== "string" ||
				!/^[1-9]\d{0,19}$/.test(native.gateBirth))) ||
		(!["intent", "not-launched", "recovery-required"].includes(row.phase) && !native.child))) {
		throw new Error("lease journal native binding is malformed");
	}
	const binding = row.candidateBinding as CandidateBinding | undefined;
	const intent = row.candidateIntent as CandidateIntent | undefined;
	if (binding !== undefined && (!binding || row.role !== "implementer" || !isDigest(binding.digest) ||
		typeof binding.projection !== "string" || !/^\d+:\d+$/.test(binding.projection))) {
		throw new Error("lease journal candidate binding is malformed");
	}
	const receiptPhase = row.phase === "imported" || row.phase === "complete";
	const importPhase = row.phase === "importing" || receiptPhase;
	const hasReceipt = row.manifestDigest !== undefined || row.resultDigest !== undefined;
	if (intent !== undefined) {
		if (!intent || !binding || (!importPhase && row.phase !== "recovery-required") || intent.expectedOld !== null ||
			typeof intent.ref !== "string" || !intent.ref.endsWith(`/leases/${id}/candidate`) ||
			typeof intent.attempted !== "boolean" || typeof intent.tree !== "string" ||
			(intent.publication !== undefined && (!intent.attempted || !["pending", "prepared", "applied"].includes(intent.publication))) ||
			!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(intent.tree) || !isDigest(intent.sealDigest)) {
			throw new Error("lease journal candidate intent is malformed");
		}
	}
	if (binding && ((importPhase && !intent) || (hasReceipt && !receiptPhase && row.phase !== "recovery-required") ||
		(receiptPhase && (!intent?.attempted || (intent.publication !== undefined && intent.publication !== "applied") ||
			!isDigest(row.manifestDigest) || row.resultDigest !== intent.sealDigest)))) {
		throw new Error("lease journal candidate receipt is malformed");
	}
	return row as unknown as LeaseRecord;
}
function isDigest(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/.test(value); }
function isCanonicalAbsolutePath(value: unknown): value is string {
	return typeof value === "string" && isAbsolute(value) && !value.includes("\0") && resolve(value) === value;
}
function isRole(value: unknown): value is LeaseRole { return typeof value === "string" && ["planner", "implementer", "verifier", "gate", "probe"].includes(value); }
