import { randomUUID } from "node:crypto";
import { constants, readFileSync } from "node:fs";
import fs, { lstat, mkdir, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
	buildCandidateTree, candidatePlan, createCandidateRef, directoryIdentity, markLocalCandidate, readCandidateRef, recordLocalCandidateReceipt,
	readCandidateSeal, requireSettledCandidateRef, stageCandidateSeal, syncCandidateDirectory, syncCandidateRef, verifyCandidateProjection,
	type CandidateBinding, type CandidateInput, type CandidateIntent, type CandidateReceipt,
} from "./local.ts";

export type LeasePhase = "intent" | "cgroup-created" | "launching" | "attached" | "fencing" | "fenced" | "importing" | "imported" | "complete" | "not-launched" | "recovery-required";
export type LeaseRole = "planner" | "implementer" | "verifier" | "gate" | "probe";
export interface LeaseRecord {
	version: 1;
	id: string;
	role: LeaseRole;
	phase: LeasePhase;
	sequence: number;
	createdAt: number;
	cgroupPath: string;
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
	private constructor(private readonly root: string, private recordValue: LeaseRecord, private readonly cgroups: CgroupOps) {}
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

	async createCgroup(): Promise<void> {
		await this.withOwner(async () => {
			this.requirePhase("intent");
			await this.cgroups.create(this.recordValue.cgroupPath);
			await this.advance("cgroup-created");
		});
	}

	async beginLaunch(): Promise<void> { await this.withOwner(() => this.advance("launching")); }
	async attach(pid: number): Promise<void> {
		await this.withOwner(async () => {
			this.requirePhase("launching");
			if (this.recordValue.candidateBinding) throw new Error("candidate leases require the native placement gate");
			if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error("invalid launcher pid");
			await this.cgroups.writePid(this.recordValue.cgroupPath, pid);
			await this.advance("attached");
		});
	}

	/** Provision the only host-writable projection before launch. The callback must close every writer before returning. */
	async prepareCandidate(input: CandidateInput, materialize: (projection: string) => Promise<void>): Promise<string> {
		return await this.withOwner(async () => {
			this.requirePhase("intent");
			if (process.platform !== "linux" || this.recordValue.role !== "implementer" || this.recordValue.candidateBinding || !this.cgroups.revokeAndFence) {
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
	async publishCandidate(input: CandidateInput): Promise<CandidateReceipt> {
		return await this.withOwner(async () => {
			const { id, phase, candidateBinding: binding } = this.recordValue;
			if (!binding || !["fenced", "importing", "imported", "complete"].includes(phase)) {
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
			} else {
				tree = await buildCandidateTree(plan, sealed.manifest).catch((error: unknown) => this.blockCandidate(error));
			}
			const receipt: CandidateReceipt = { ref: plan.ref, tree, sealDigest: sealed.sealDigest };
			let intent = this.recordValue.candidateIntent;
			if (!intent) {
				if (phase !== "fenced") return await this.blockCandidate(new Error("candidate import intent is missing"));
				intent = { ...receipt, expectedOld: null, attempted: false };
				await this.advance("importing", { candidateIntent: intent });
			}
			if (intent.ref !== receipt.ref || intent.tree !== receipt.tree || intent.sealDigest !== receipt.sealDigest) {
				return await this.blockCandidate(new Error("candidate import intent conflicts with the retained result"));
			}
			if (this.recordValue.manifestDigest !== undefined && this.recordValue.manifestDigest !== sealed.manifest.digest) {
				return await this.blockCandidate(new Error("candidate receipt conflicts with the retained manifest"));
			}
			const observe = () => readCandidateRef(plan).catch((error: unknown) => this.blockCandidate(error));
			if (!intent.attempted) {
				if (await observe() !== undefined) return await this.blockCandidate(new Error("candidate ref already exists before the create attempt"));
				const attempt = { ...intent, attempted: true, publication: "pending" } as const;
				await this.save({ candidateIntent: attempt });
				if (!await createCandidateRef(plan, tree, () => this.save({ candidateIntent: { ...attempt, publication: "prepared" } }))) {
					return await this.blockCandidate(new Error("candidate ref create was rejected by Git"));
				}
				await this.save({ candidateIntent: { ...attempt, publication: "applied" } });
			}
			if (await observe() !== tree) {
				return await this.blockCandidate(new Error("candidate ref is missing or conflicting after the create attempt"));
			}
			await syncCandidateRef(plan);
			if (this.recordValue.phase === "importing") {
				await this.advance("imported", { manifestDigest: sealed.manifest.digest, resultDigest: receipt.sealDigest });
			}
			if (this.recordValue.phase === "imported") await this.advance("complete");
			await recordLocalCandidateReceipt(plan, receipt);
			return Object.freeze(receipt);
		});
	}

	private async revokeCandidate(): Promise<void> {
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
			if (this.recordValue.candidateBinding) await this.revokeCandidate();
			else await this.cgroups.kill(this.recordValue.cgroupPath);
			const deadline = Date.now() + maxWaitMs;
			while (await this.cgroups.populated(this.recordValue.cgroupPath)) {
				if (Date.now() >= deadline) throw new Error("cgroup remained populated after cgroup.kill");
				await new Promise((r) => setTimeout(r, 20));
			}
		} catch (error) {
			await this.markRecovery(`fence failed: ${(error as Error).message}`);
			throw error;
		}
		await this.advance("fenced");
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
			this.requireLegacyImport();
			await this.advance("complete");
		});
	}

	async reconcile(): Promise<Readonly<LeaseRecord>> {
		return await this.withOwner(async () => {
			const phase = this.recordValue.phase;
			if (phase === "intent" || phase === "cgroup-created") {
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
			if (this.recordValue.phase !== "complete" && this.recordValue.phase !== "not-launched") throw new Error("cannot remove cgroup before terminal lifecycle state");
			if (await this.cgroups.populated(this.recordValue.cgroupPath)) throw new Error("cannot remove populated lease cgroup");
			await this.cgroups.remove(this.recordValue.cgroupPath);
		});
	}

	private requireLegacyImport(): void {
		if (this.recordValue.candidateBinding) throw new Error("candidate leases require sealed candidate publication");
	}

	private async withOwner<T>(run: () => Promise<T>): Promise<T> {
		const id = this.recordValue.id;
		return await withLeaseOwner(id, async () => {
			await assertPrivateDirectory(this.root);
			this.recordValue = await loadRecord(this.root, id);
			return await run();
		});
	}

	private async requireCurrentFence(): Promise<void> {
		try {
			if (await this.cgroups.populated(this.recordValue.cgroupPath)) throw new Error("lease cgroup is populated after recorded fence");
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
	return decodeRecord(JSON.parse(await readFile(join(root, `${id}.json`), "utf8")), id);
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
