/** Standalone stdio entrypoint for the fixed P03 guest helper ABI. */
import { constants } from "node:fs";
import { open, readFile, readdir, readlink, statfs } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { once } from "node:events";
import type { Readable, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { BASE_GUEST_ENV } from "./policy.ts";
import { startGuestHelper } from "./guest-helper.ts";
import { MAX_FRAME_BYTES } from "./protocol.ts";
import type { GuestByteStream, GuestRole } from "./types.ts";

export interface GuestHelperArgs {
	protocol: 1;
	leaseId: string;
	role: GuestRole;
	cwd: "/work";
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ROLES = new Set<GuestRole>(["planner", "implementer", "verifier", "gate", "probe"]);
export const LOCAL_NAMESPACE_NAMES = ["user", "mnt", "pid", "net", "ipc", "uts", "cgroup"] as const;
export const LOCAL_CONTROL_LIBRARY = "/opt/kit/lib/libkit_guest_control.so";
export const LOCAL_CONTROL_MARKER = "KIT_GUEST_CONTROL_LOCKED";
const MAX_CONTROL_READ = MAX_FRAME_BYTES + 4;

/** Parse the exact argv tail emitted by the trusted host; reject reordering extras and duplicates. */
export function parseGuestHelperArgs(argv: readonly string[]): GuestHelperArgs {
	if (argv.length !== 4) throw new Error("invalid guest helper arguments");
	const protocol = "--protocol=1";
	const leasePrefix = "--lease-id=";
	const rolePrefix = "--role=";
	const cwd = "--cwd=/work";
	if (argv[0] !== protocol || !argv[1]?.startsWith(leasePrefix) || !argv[2]?.startsWith(rolePrefix) || argv[3] !== cwd) {
		throw new Error("invalid guest helper arguments");
	}
	const leaseId = argv[1].slice(leasePrefix.length);
	const roleValue = argv[2].slice(rolePrefix.length) as GuestRole;
	if (!UUID_V4.test(leaseId) || !ROLES.has(roleValue)) throw new Error("invalid guest helper identity");
	return { protocol: 1, leaseId, role: roleValue, cwd: "/work" };
}

/** Adapt process stdio without buffering unbounded input or mixing diagnostics into control stdout. */
export function createGuestStdioStream(input: Readable, output: Writable): GuestByteStream {
	let closed = false;
	let failure: Error | undefined;
	input.on("error", (error) => { failure = error; });
	output.on("error", (error) => { failure = error; });
	return {
		async read(maxBytes) {
			if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_CONTROL_READ) throw new Error("invalid bounded read size");
			while (true) {
				if (failure) throw failure;
				const available = input.readableLength;
				const chunk = input.read(available > 0 ? Math.min(maxBytes, available) : maxBytes) as Buffer | null;
				if (chunk !== null) return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength).slice();
				if (input.readableEnded || input.destroyed || closed) return undefined;
				await waitReadable(input);
			}
		},
		async write(bytes) {
			if (closed || failure || output.destroyed || output.writableEnded) throw failure ?? new Error("guest helper output is closed");
			if (bytes.byteLength > MAX_CONTROL_READ) throw new Error("guest helper frame exceeds the control bound");
			if (!bytes.byteLength) return;
			if (!output.write(bytes)) await once(output, "drain");
			if (failure) throw failure;
		},
		async close() {
			if (closed) return;
			closed = true;
			if (!output.writableEnded && !output.destroyed) output.end();
		},
	};
}

function waitReadable(input: Readable): Promise<void> {
	return new Promise((resolvePromise, rejectPromise) => {
		const cleanup = () => {
			input.off("readable", readable);
			input.off("end", ended);
			input.off("close", ended);
			input.off("error", failed);
		};
		const readable = () => { cleanup(); resolvePromise(); };
		const ended = () => { cleanup(); resolvePromise(); };
		const failed = (error: Error) => { cleanup(); rejectPromise(error); };
		input.once("readable", readable);
		input.once("end", ended);
		input.once("close", ended);
		input.once("error", failed);
	});
}

export async function runGuestHelperMain(
	argv: readonly string[],
	input: Readable,
	output: Writable,
	namespaceProof?: Readonly<Record<string, string>>,
): Promise<void> {
	const identity = parseGuestHelperArgs(argv);
	const helper = startGuestHelper({ stream: createGuestStdioStream(input, output), ...identity, namespaceProof });
	await helper.done;
}

async function observeLocalNamespace(role: GuestRole): Promise<Record<string, string>> {
	const env = { ...BASE_GUEST_ENV, PWD: "/work", [LOCAL_CONTROL_MARKER]: "1" };
	if (process.platform !== "linux" || process.cwd() !== "/work" ||
		Object.entries(env).some(([name, value]) => name !== "PWD" && process.env[name] !== value) ||
		Object.keys(process.env).some((name) => !Object.hasOwn(env, name))) {
		throw new Error("local helper environment or control lock refused");
	}
	delete process.env[LOCAL_CONTROL_MARKER];

	const status = await readFile("/proc/self/status", "utf8");
	for (const capability of ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"]) {
		if (!new RegExp(`^${capability}:\\s+0+$`, "m").test(status)) throw new Error("local helper retained capabilities");
	}
	if (!/^NoNewPrivs:\s+1$/m.test(status)) throw new Error("local helper can gain privileges");
	const pids = (await readdir("/proc")).filter((name) => /^\d+$/.test(name));
	if (process.pid !== 1 || pids.length !== 1 || pids[0] !== "1" ||
		Object.keys(networkInterfaces()).some((name) => name !== "lo")) {
		throw new Error("local helper can observe other processes or network interfaces");
	}
	const [proc, work, kit, scratch] = await Promise.all(["/proc", "/work", "/opt/kit", "/tmp"].map((path) => statfs(path)));
	if (proc?.type !== 0x9fa0 || scratch?.type !== 0x01021994 || kit?.type === 0x63677270 || work?.type === 0x63677270) {
		throw new Error("local helper mounts are missing or unsafe");
	}
	const mounts = await readFile("/proc/self/mountinfo", "utf8");
	const mounted = new Map(mounts.trimEnd().split("\n").map((line) => {
		const [head] = line.split(" - ");
		const fields = head!.split(" ");
		return [fields[4], fields[5]?.split(",")];
	}));
	for (const path of ["/", "/proc", ...(role === "implementer" ? [] : ["/work"])]) {
		if (!mounted.get(path)?.includes("ro")) throw new Error("local helper readonly mount missing");
	}
	for (const path of ["/sys/fs/cgroup/cgroup.procs", "/work/.git", "/work/.orch", "/home/worker/.ssh", "/run/docker.sock"]) {
		try {
			const denied = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
			await denied.close();
			throw new Error("local helper has an undeclared resource");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	const proof = Object.fromEntries(await Promise.all(LOCAL_NAMESPACE_NAMES.map(async (name) =>
		[name, await readlink(`/proc/self/ns/${name}`)])));
	const report = process.report.getReport() as { header?: { glibcVersionRuntime?: string } };
	if (!report.header?.glibcVersionRuntime) throw new Error("local helper must use the reviewed GNU runtime");
	return {
		...proof, nodeVersion: process.versions.node, glibc: report.header.glibcVersionRuntime,
		readonly: [...mounted].filter(([, flags]) => flags?.includes("ro")).map(([path]) => path).join("\n"),
		writableWorkMounts: [...mounted].filter(([path, flags]) => path?.startsWith("/work/") && flags?.includes("rw"))
			.map(([path]) => path).join("\n"),
	};
}

async function main(): Promise<void> {
	try {
		const argv = process.argv.slice(2);
		const { role } = parseGuestHelperArgs(argv);
		const namespaceProof = await observeLocalNamespace(role);
		await runGuestHelperMain(argv, process.stdin, process.stdout, namespaceProof);
	} catch {
		// Fixed, bounded diagnostics only. Control stdout remains protocol-only.
		process.stderr.write("kit guest helper refused startup\n");
		process.exitCode = 2;
	}
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath && pathToFileURL(invokedPath).href === import.meta.url) void main();
