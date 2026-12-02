import { spawn, spawnSync } from "node:child_process";
import archiveFs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, copyFile, cp, link, lstat, mkdir, mkdtemp, open, readdir, readFile, rename, symlink, truncate, writeFile, rm, utimes } from "node:fs/promises";
import stagingFs from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { decodeNativeStatus, LeaseLifecycle, type CgroupOps, type LeaseRecord } from "../src/sandbox/lease-lifecycle.ts";
import { parseLocalBundleManifest, verifyLocalFixture, prepareLocalBundle, prepareLocalBundleArchive, scanProjectionManifest, sealedManifestDigest, validateSealedManifest, validateManifestDelta, validateLocalBundle } from "../src/sandbox/manifest.ts";
import { localControlMounts, runLocalLease } from "../src/sandbox/local.ts";
import { inspectCheckpointedWorkspace, resumeTask } from "../src/engine/workspace.ts";
import { createTaskControls } from "../src/engine/controls.ts";
import { createGuestStdioStream, parseGuestHelperArgs } from "../src/sandbox/guest-helper-main.ts";
import * as safeRead from "../src/util/safe-read.ts";
import { PassThrough } from "node:stream";
import { gzipSync, zstdCompressSync } from "node:zlib";
import { buildSync } from "esbuild";

const leaseId = "b29e52e3-e584-4f14-917c-a1e07c92e754";

describe("local control mounts", () => {
	it("mounts whole protected trees readonly and keeps their ancestors pinned", () => {
		const controls = createTaskControls({ root: "/fixture", targetPaths: [] });
		expect(localControlMounts([
			"evals/recipes/smoke.toml", ".github/workflows/ci.yml", ".github/README.md", "PROMPT.md", "src/main.ts",
		], controls)).toEqual([
			{ path: ".github", readonly: false },
			{ path: ".github/workflows", readonly: true },
			{ path: "PROMPT.md", readonly: true },
			{ path: "evals", readonly: true },
		]);
	});

	it("pins the existing ancestors of an absent literal control without mounting a placeholder", () => {
		const controls = createTaskControls({
			root: "/fixture", targetPaths: [], prdPath: "docs/specs/future.md", readOnlyPaths: ["notes/decisions/"],
		});
		expect(localControlMounts(["DOCS/specs/README.md", "notes/README.md", "src/main.ts"], controls)).toEqual([
			{ path: "DOCS", readonly: false },
			{ path: "DOCS/specs", readonly: false },
			{ path: "notes", readonly: false },
		]);
	});
});

describe("standalone guest helper ABI", () => {
	it("admits only the fixed protocol, host lease identity, role, and workspace flags", () => {
		expect(parseGuestHelperArgs(["--protocol=1", `--lease-id=${leaseId}`, "--role=implementer", "--cwd=/work"])).toEqual({
			protocol: 1, leaseId, role: "implementer", cwd: "/work",
		});
		for (const args of [
			["--protocol=2", `--lease-id=${leaseId}`, "--role=implementer", "--cwd=/work"],
			["--protocol=1", `--lease-id=${leaseId}`, "--role=implementer", "--cwd=/tmp"],
			["--protocol=1", `--lease-id=${leaseId}`, "--role=implementer", "--cwd=/work", "--extra=x"],
			["--protocol=1", "--lease-id=not-a-uuid", "--role=implementer", "--cwd=/work"],
		]) expect(() => parseGuestHelperArgs(args)).toThrow();
	});

	it("adapts fragmented stdin and stdout as bounded framed byte streams", async () => {
		const input = new PassThrough();
		const output = new PassThrough();
		const stream = createGuestStdioStream(input, output);
		await expect(stream.read(Number.MAX_SAFE_INTEGER)).rejects.toThrow(/bounded read/);
		input.write(Buffer.from([1, 2, 3, 4]));
		expect(await stream.read(2)).toEqual(new Uint8Array([1, 2]));
		expect(await stream.read(8)).toEqual(new Uint8Array([3, 4]));
		const receivedPromise = new Promise<Buffer>((resolve) => output.once("data", resolve));
		await stream.write(new Uint8Array([5, 6]));
		const received = await receivedPromise;
		expect(received).toEqual(Buffer.from([5, 6]));
		input.end(); output.destroy();
	});
});

function manifest(path = "src/main.ts", bytes = new TextEncoder().encode("export {}\n")) {
	const sha256 = createHash("sha256").update(bytes).digest("hex");
	const files = [{ path, mode: 0o100644 as 0o100644 | 0o100755, bytes, sha256 }];
	const digest = sealedManifestDigest(leaseId, files);
	return { version: 1, leaseId, files, digest };
}

describe("sealed lease manifest", () => {
	it("preserves the canonical digest for empty and unsorted inventories", () => {
		const files = [
			manifest("z.txt", new Uint8Array()).files[0]!,
			{ ...manifest("a/run", Uint8Array.of(0, 255)).files[0]!, mode: 0o100755 as const },
		];
		expect(sealedManifestDigest(leaseId, files)).toBe("66d907bd2e9195d7672f7523fde9d11ae655cacee6ee629adf0185ccb7bd9036");
		expect(sealedManifestDigest(leaseId, [])).toBe("fc7eb224ef93e1424a194501d9ea7d5a141bbd248972e2d5e48d0469d4a03cb7");
	});

	it("validates the complete lease-bound file set and copies its bytes", () => {
		const input = manifest();
		const validated = validateSealedManifest(input, leaseId);
		expect(validated.files[0]?.path).toBe("src/main.ts");
		input.files[0]!.bytes[0] = 0;
		expect(validated.files[0]?.bytes[0]).toBe("e".charCodeAt(0));
	});
	it.each(["../outside", "/absolute", "src/../outside", "src/.orch/lock", "src/.git/config", "a\\b"])("refuses unsafe path %s before import", (path) => {
		expect(() => validateSealedManifest(manifest(path), leaseId)).toThrow();
	});
	it("refuses wrong lease, changed bytes, unsupported modes and aggregate limits", () => {
		const value = manifest();
		expect(() => validateSealedManifest(value, "00000000-0000-4000-8000-000000000000")).toThrow(/identity/);
		value.files[0]!.bytes[0] = 0;
		expect(() => validateSealedManifest(value, leaseId)).toThrow(/digest/);
		const mode = manifest() as any; mode.files[0].mode = 0o120777;
		expect(() => validateSealedManifest(mode, leaseId)).toThrow(/mode/);
		const over = manifest("x", new Uint8Array(2));
		expect(() => validateSealedManifest(over, leaseId, { maxTotalBytes: 1 })).toThrow(/limit/);
	});
});

describe.skipIf(process.platform !== "linux")("host projection scan", () => {
	async function withProjection(run: (root: string) => Promise<void>) {
		const root = await mkdtemp(join(tmpdir(), "kit-projection-"));
		try {
			await run(root);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	}

	it("returns the complete sorted inventory with bytes, digests and Git modes", async () => {
		await withProjection(async (root) => {
			await mkdir(join(root, "dir"));
			await writeFile(join(root, "dir/run"), Buffer.from([0, 255]));
			await chmod(join(root, "dir/run"), 0o700);
			await writeFile(join(root, "dir.txt"), "plain");
			await writeFile(join(root, ".hidden"), "");
			const expected = [
				manifest(".hidden", new Uint8Array()).files[0]!,
				manifest("dir.txt", new TextEncoder().encode("plain")).files[0]!,
				{ ...manifest("dir/run", Uint8Array.of(0, 255)).files[0]!, mode: 0o100755 as const },
			];
			const first = await scanProjectionManifest(root, leaseId);
			expect(validateSealedManifest(first, leaseId).files).toEqual(expected);
			expect(first.files.map((file) => file.path)).toEqual(expected.map((file) => file.path));
			expect(await scanProjectionManifest(root, leaseId)).toEqual(first);
		});
	});

	it("scans deep siblings without reopening each path from the root", async () => {
		await withProjection(async (root) => {
			const deepPath = Array.from({ length: 32 }, () => "z").join("/");
			await mkdir(join(root, deepPath), { recursive: true });
			for (let index = 0; index < 64; index++) {
				await mkdir(join(root, deepPath, `sibling-${index}`));
			}
			await mkdir(join(root, "sibling"));
			await writeFile(join(root, deepPath, "leaf"), "");
			await writeFile(join(root, "sibling", "leaf"), "");

			let openCount = 0;
			let peakOpenCount = 0;
			function countHandles(result: safeRead.SafeReadResult<safeRead.SafeDirectory>) {
				if (result.kind !== "ok") return result;
				const directory = result.value;
				openCount++;
				peakOpenCount = Math.max(peakOpenCount, openCount);
				const openChild = directory.openDirectory.bind(directory);
				const close = directory.close.bind(directory);
				directory.openDirectory = async (name) => countHandles(await openChild(name));
				directory.close = async () => {
					await close();
					openCount--;
				};
				return result;
			}
			const openDirectory = safeRead.openSafeDirectory;
			const observer = vi.spyOn(safeRead, "openSafeDirectory")
				.mockImplementation(async (request) => countHandles(await openDirectory(request)));
			try {
				const result = await scanProjectionManifest(root, leaseId);
				expect(result.files.map((file) => file.path)).toEqual(["sibling/leaf", `${deepPath}/leaf`]);
				expect(observer).toHaveBeenCalledTimes(2);
				expect(peakOpenCount).toBeLessThanOrEqual(2);
				expect(openCount).toBe(0);
			} finally {
				observer.mockRestore();
			}
		});
	});

	it.each(["symlink", "hard link", "FIFO", "unsafe name", "reserved name", "case collision"])("refuses a %s", async (kind) => {
		await withProjection(async (root) => {
			await writeFile(join(root, "file"), "data");
			const path = join(root, "entry");
			switch (kind) {
				case "symlink": await symlink("missing", path); break;
				case "hard link": await link(join(root, "file"), path); break;
				case "FIFO": expect(spawnSync("mkfifo", [path]).status).toBe(0); break;
				case "unsafe name": await writeFile(join(root, "bad name"), ""); break;
				case "reserved name": await mkdir(join(root, ".GIT")); break;
				case "case collision": await mkdir(join(root, "FILE")); break;
			}
			await expect(scanProjectionManifest(root, leaseId)).rejects.toThrow();
		});
	});

	it.each([
		{ change: "truncation", mutate: (path: string) => truncate(path, 2) },
		{
			change: "a same-size overwrite",
			async mutate(path: string) {
				const writer = await open(path, "r+");
				try {
					await writer.write("new!", 0);
				} finally {
					await writer.close();
				}
			},
		},
		{ change: "an executable mode change", mutate: (path: string) => chmod(path, 0o755) },
	])("refuses $change after the file is opened", async ({ mutate }) => {
		await withProjection(async (root) => {
			const path = join(root, "file");
			await writeFile(path, "data");
			await chmod(path, 0o644);
			// Give the overwrite a distinct mtime even on a coarse filesystem.
			await utimes(path, 1, 1);
			const openDirectory = safeRead.openSafeDirectory;
			const observer = vi.spyOn(safeRead, "openSafeDirectory").mockImplementation(async (request) => {
				const result = await openDirectory(request);
				if (result.kind === "ok") {
					const directory = result.value;
					const openFile = directory.openFile.bind(directory);
					directory.openFile = async (name) => {
						const file = await openFile(name);
						if (file.kind === "ok") {
							try {
								await mutate(path);
							} catch (error) {
								await file.value.close();
								throw error;
							}
						}
						return file;
					};
				}
				return result;
			});
			try {
				await expect(scanProjectionManifest(root, leaseId)).rejects.toThrow("file changed during read: file");
			} finally {
				observer.mockRestore();
			}
		});
	});

	it("accepts exact caps and counts empty directories toward the entry limit", async () => {
		await withProjection(async (root) => {
			await mkdir(join(root, "empty"));
			await mkdir(join(root, "nested"));
			await writeFile(join(root, "nested/a"), "ab");
			await writeFile(join(root, "b"), "c");
			const limits = { maxEntries: 4, maxFileBytes: 2, maxTotalBytes: 3 };
			expect((await scanProjectionManifest(root, leaseId, limits)).files).toHaveLength(2);
			await expect(scanProjectionManifest(root, leaseId, { ...limits, maxEntries: 3 })).rejects.toThrow(/entries/);
			await expect(scanProjectionManifest(root, leaseId, { ...limits, maxFileBytes: 1 })).rejects.toThrow(/file size limit/);
			await expect(scanProjectionManifest(root, leaseId, { ...limits, maxTotalBytes: 2 })).rejects.toThrow(/total size limit/);
		});
	});
});

describe("complete manifest inventory and delta", () => {
	function inventory(paths: string[]) {
		const files = paths.map((path) => manifest(path).files[0]!);
		return { version: 1, leaseId, files, digest: sealedManifestDigest(leaseId, files) };
	}
	it("canonicalizes file order with locale-independent ordering", () => {
		const value = inventory(["z.ts", "a.ts", "B.ts"]);
		const result = validateSealedManifest(value, leaseId);
		expect(result.files.map((file) => file.path)).toEqual(["B.ts", "a.ts", "z.ts"]);
		expect(result.digest).toBe(sealedManifestDigest(leaseId, [...value.files].reverse()));
	});
	it.each([
		["src", "src/main.ts"], ["src/main.ts", "src"], ["Src/a.ts", "src/b.ts"],
		["src/Foo", "src/foo/bar.ts"], ["con.txt"], ["a."], ["a".repeat(256)],
	])("rejects impossible or unsafe complete file set %j", (...paths) => {
		expect(() => validateSealedManifest(inventory(paths), leaseId)).toThrow();
	});
	it.each([NaN, -1, Infinity, 0.5, 100_001])("rejects invalid or raised entry cap %s", (maxEntries) => {
		expect(() => validateSealedManifest(inventory([]), leaseId, { maxEntries })).toThrow(/limit/);
	});
	it("accepts exact byte/entry limits and refuses overflow, including implicit directories", () => {
		const value = inventory(["a"]);
		const size = value.files[0]!.bytes.byteLength;
		expect(validateSealedManifest(value, leaseId, { maxEntries: 1, maxFileBytes: size, maxTotalBytes: size }).files).toHaveLength(1);
		expect(() => validateSealedManifest(value, leaseId, { maxFileBytes: size - 1 })).toThrow(/size/);
		expect(() => validateSealedManifest(value, leaseId, { maxTotalBytes: size - 1 })).toThrow(/size/);
		expect(() => validateSealedManifest(inventory(["a", "b"]), leaseId, { maxEntries: 1 })).toThrow(/entry/);
		expect(() => validateSealedManifest(inventory(["a/b"]), leaseId, { maxEntries: 1 })).toThrow(/entry/);
		for (const limits of [{ maxFileBytes: NaN }, { maxFileBytes: 32 * 1024 * 1024 + 1 }, { maxTotalBytes: Infinity }, { maxTotalBytes: 512 * 1024 * 1024 + 1 }]) {
			expect(() => validateSealedManifest(value, leaseId, limits)).toThrow(/limit/);
		}
	});
	it("validates all additions, deletions and mode/content changes using shared controls", () => {
		const controls = createTaskControls({ root: "/project", targetPaths: ["src/"], prdPath: "docs/prd.md" });
		const base = inventory(["src/deleted.ts", "src/mode.ts", "src/content.ts", "docs/prd.md"]);
		const candidate = inventory(["src/added.ts", "src/mode.ts", "src/content.ts", "docs/prd.md"]);
		candidate.files[1]!.mode = 0o100755;
		candidate.files[2] = manifest("src/content.ts", new TextEncoder().encode("changed")).files[0]!;
		candidate.digest = sealedManifestDigest(leaseId, candidate.files);
		expect(validateManifestDelta(base, candidate, leaseId, controls)).toEqual([
			{ path: "src/added.ts", kind: "add" }, { path: "src/content.ts", kind: "modify" },
			{ path: "src/deleted.ts", kind: "delete" }, { path: "src/mode.ts", kind: "modify" },
		]);
		// Hidden paths are not in the projection; absence is not a deletion.
		expect(validateManifestDelta(inventory([]), inventory([]), leaseId, controls)).toEqual([]);
	});
	it.each(["docs/prd.md", "evals/check.sh", "outside.ts"])("refuses protected/out-of-scope deletion of %s", (path) => {
		const controls = createTaskControls({ root: "/project", targetPaths: ["src/"], prdPath: "docs/prd.md" });
		expect(() => validateManifestDelta(inventory([path]), inventory([]), leaseId, controls)).toThrow(/read-only|outside targetPaths/);
	});
	it.each(["docs/prd.md", "evals/check.sh", "outside.ts"])("refuses protected/out-of-scope add and mode changes to %s", (path) => {
		const controls = createTaskControls({ root: "/project", targetPaths: ["src/"], prdPath: "docs/prd.md" });
		const changed = inventory([path]);
		changed.files[0]!.mode = 0o100755;
		changed.digest = sealedManifestDigest(leaseId, changed.files);
		expect(() => validateManifestDelta(inventory([]), changed, leaseId, controls)).toThrow(/read-only|outside targetPaths/);
		expect(() => validateManifestDelta(inventory([path]), changed, leaseId, controls)).toThrow(/read-only|outside targetPaths/);
	});
});

describe("native launcher status ABI", () => {
	function status(event: number, pid: number, detail: number) {
		const bytes = Buffer.alloc(16);
		bytes.write("KLS1");
		bytes[4] = 1;
		bytes[5] = event;
		bytes.writeInt32LE(pid, 8);
		bytes.writeInt32LE(detail, 12);
		return bytes;
	}

	it("binds terminal status to the one placed child", () => {
		const placed = decodeNativeStatus(status(1, 42, 0));
		expect(placed).toEqual({ event: 1, pid: 42, detail: 0 });
		expect(decodeNativeStatus(status(2, 42, 255), placed.pid).event).toBe(2);
		expect(decodeNativeStatus(status(4, 42, 9), placed.pid).event).toBe(4);
		expect(decodeNativeStatus(status(3, 0, 13)).event).toBe(3);
		for (const bytes of [status(2, 43, 0), status(1, 42, 0), status(3, 0, 13), status(4, 42, 65), status(2, 42, -1)]) {
			expect(() => decodeNativeStatus(bytes, placed.pid)).toThrow(/transition/);
		}
	});

	it("refuses malformed status and events that cannot acknowledge placement", () => {
		for (const bytes of [status(1, 0, 0), status(1, 42, 1), status(2, 42, 0), status(3, 0, 0)]) {
			expect(() => decodeNativeStatus(bytes)).toThrow(/transition/);
		}
		const reserved = status(1, 42, 0);
		reserved[6] = 1;
		for (const bytes of [reserved, reserved.subarray(0, 15), Buffer.alloc(16)]) {
			expect(() => decodeNativeStatus(bytes)).toThrow(/header/);
		}
	});
});

describe("durable lease lifecycle", () => {
	async function fixture() {
		const root = await mkdtemp(join(tmpdir(), "kit-lease-lifecycle-"));
		let exists = false;
		let occupied = false;
		const seen: string[] = [];
		const cgroups: CgroupOps = {
			create: async (path) => { exists = true; seen.push(`create:${path}`); },
			writePid: async (_path, pid) => { occupied = true; seen.push(`attach:${pid}`); },
			kill: async () => { seen.push("kill"); occupied = false; },
			populated: async () => occupied,
			remove: async () => { exists = false; seen.push("remove"); },
		};
		return { root, cgroups, seen, exists: () => exists, cleanup: () => rm(root, { recursive: true, force: true }) };
	}
	const digest = "a".repeat(64);
	async function changeRecord(root: string, id: string, extra: Record<string, unknown>) {
		const file = join(root, `${id}.json`);
		await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), ...extra }));
	}
	it.skipIf(process.platform !== "linux")("refuses recovery against a native delegation from a different boot", async () => {
		const f = await fixture();
		try {
			const lease = await LeaseLifecycle.create(f.root, "gate", "/delegated", f.cgroups);
			await changeRecord(f.root, lease.record.id, {
				native: {
					boot: "00000000-0000-0000-0000-000000000000", parent: "1:2",
					launcher: "/opt/kit/bin/kit-local-launcher", targetRoot: "/project", size: 1, digest,
				},
			});
			const reopened = await LeaseLifecycle.reopen(f.root, lease.record.id, f.cgroups);
			await expect(reopened.createCgroup()).rejects.toThrow(/cannot create a launch gate/);
			await expect(reopened.beginLaunch()).rejects.toThrow(/requires the fixed launcher/);
			await expect(reopened.reconcile()).rejects.toThrow(/boot identity changed/);
			expect(reopened.record.phase).toBe("recovery-required");
			expect(f.seen).toEqual([]);
		} finally { await f.cleanup(); }
	});
	it("resumes a kill interrupted in durable fencing without a second launch", async () => {
		const f = await fixture();
		try {
			const lease = await LeaseLifecycle.create(f.root, "implementer", "/delegated", f.cgroups);
			await lease.createCgroup(); await lease.beginLaunch();
			await changeRecord(f.root, lease.record.id, { phase: "fencing" });
			const reopened = await LeaseLifecycle.reopen(f.root, lease.record.id, f.cgroups);
			await reopened.reconcile();
			expect(reopened.record.phase).toBe("fenced");
			expect(f.seen.filter((event) => event === "kill")).toHaveLength(1);
		} finally { await f.cleanup(); }
	});
	it.each(["kill-failed", "still-populated"])("interrupted fencing remains recovery-required when %s", async (failure) => {
		const f = await fixture();
		try {
			const lease = await LeaseLifecycle.create(f.root, "implementer", "/delegated", f.cgroups);
			await lease.createCgroup(); await lease.beginLaunch();
			await changeRecord(f.root, lease.record.id, { phase: "fencing" });
			f.cgroups.kill = async () => { if (failure === "kill-failed") throw new Error("kill failed"); };
			f.cgroups.populated = async () => true;
			const reopened = await LeaseLifecycle.reopen(f.root, lease.record.id, f.cgroups);
			await expect(reopened.fence(0)).rejects.toThrow(/kill|populated/);
			expect(reopened.record.phase).toBe("recovery-required");
			await expect(reopened.beginImport()).rejects.toThrow(/phase/);
			expect((await LeaseLifecycle.reopen(f.root, lease.record.id, f.cgroups)).record.phase).toBe("recovery-required");
		} finally { await f.cleanup(); }
	});
	it.each(["reconcile", "beginImport"] as const)("%s refuses a stale fence and durably blocks import", async (operation) => {
		const f = await fixture();
		try {
			const lease = await LeaseLifecycle.create(f.root, "gate", "/delegated", f.cgroups);
			await lease.createCgroup(); await lease.beginLaunch(); await lease.fence();
			await f.cgroups.writePid(lease.record.cgroupPath, 7777);
			const reopened = await LeaseLifecycle.reopen(f.root, lease.record.id, f.cgroups);
			await expect(reopened[operation]()).rejects.toThrow(/populated/);
			expect(reopened.record.phase).toBe("recovery-required");
			expect((await LeaseLifecycle.reopen(f.root, lease.record.id, f.cgroups)).record.phase).toBe("recovery-required");
		} finally { await f.cleanup(); }
	});
	it.each(["reconcile", "beginImport"] as const)("%s blocks on a missing/unreadable fenced cgroup", async (operation) => {
		const f = await fixture();
		try {
			const lease = await LeaseLifecycle.create(f.root, "gate", "/delegated", f.cgroups);
			await lease.createCgroup(); await lease.beginLaunch(); await lease.fence();
			f.cgroups.populated = async () => { throw new Error("missing cgroup identity"); };
			const reopened = await LeaseLifecycle.reopen(f.root, lease.record.id, f.cgroups);
			await expect(reopened[operation]()).rejects.toThrow(/missing cgroup/);
			expect(reopened.record.phase).toBe("recovery-required");
		} finally { await f.cleanup(); }
	});
	it.each([
		{ cgroupPath: "/delegated/kit-00000000-0000-4000-8000-000000000000" },
		{ cgroupPath: "relative/child" }, { phase: "toString" }, { sequence: -1 },
		{ createdAt: -1 }, { phase: "imported" }, { phase: "imported", manifestDigest: "invalid", resultDigest: digest },
	])("rejects malformed recovery identity before cgroup effects: %j", async (extra) => {
		const f = await fixture();
		try {
			const lease = await LeaseLifecycle.create(f.root, "implementer", "/delegated", f.cgroups);
			await changeRecord(f.root, lease.record.id, extra);
			await expect(LeaseLifecycle.reopen(f.root, lease.record.id, f.cgroups)).rejects.toThrow(/journal/);
			expect(f.seen).toEqual([]);
		} finally { await f.cleanup(); }
	});
	it("reopen after durable intent but before launch proves no cgroup and records not-launched", async () => {
		const f = await fixture();
		try {
			const lease = await LeaseLifecycle.create(f.root, "implementer", "/delegated", f.cgroups);
			const reopened = await LeaseLifecycle.reopen(f.root, lease.record.id, f.cgroups);
			await reopened.reconcile();
			expect(reopened.record.phase).toBe("not-launched");
			expect(f.seen).toEqual([]);
		} finally { await f.cleanup(); }
	});
	it("journals intent before launch and fences an unacknowledged launch after reopen", async () => {
		const f = await fixture();
		try {
			const lease = await LeaseLifecycle.create(f.root, "implementer", "/delegated", f.cgroups);
			expect(lease.record.phase).toBe("intent");
			await lease.createCgroup();
			await lease.beginLaunch();
			const reopened = await LeaseLifecycle.reopen(f.root, lease.record.id, f.cgroups);
			await reopened.reconcile();
			expect(reopened.record.phase).toBe("fenced");
			expect(f.seen).toContain("kill");
		} finally { await f.cleanup(); }
	});
	it("requires an observed empty cgroup before import and never trusts a guest fence claim", async () => {
		const f = await fixture();
		try {
			const lease = await LeaseLifecycle.create(f.root, "gate", "/delegated", f.cgroups);
			await lease.createCgroup(); await lease.beginLaunch(); await lease.attach(4321);
			expect(lease.record.phase).toBe("attached");
			await expect(lease.beginImport()).rejects.toThrow(/phase/);
			await lease.fence();
			expect(lease.record.phase).toBe("fenced");
			await lease.beginImport();
			expect(lease.record.phase).toBe("importing");
		} finally { await f.cleanup(); }
	});
	it("reopen after verified fence preserves the fence and does not import", async () => {
		const f = await fixture();
		try {
			const lease = await LeaseLifecycle.create(f.root, "gate", "/delegated", f.cgroups);
			await lease.createCgroup(); await lease.beginLaunch(); await lease.attach(4324); await lease.fence();
			const reopened = await LeaseLifecycle.reopen(f.root, lease.record.id, f.cgroups);
			await reopened.reconcile();
			expect(reopened.record.phase).toBe("fenced");
			expect(reopened.record.manifestDigest).toBeUndefined();
		} finally { await f.cleanup(); }
	});
	it("keeps import-without-result-receipt recovery-required after reopen", async () => {
		const f = await fixture();
		try {
			const lease = await LeaseLifecycle.create(f.root, "implementer", "/delegated", f.cgroups);
			await lease.createCgroup(); await lease.beginLaunch(); await lease.attach(4322); await lease.fence(); await lease.beginImport();
			const killsBeforeReopen = f.seen.filter((item) => item === "kill").length;
			const reopened = await LeaseLifecycle.reopen(f.root, lease.record.id, f.cgroups);
			await reopened.reconcile();
			expect(reopened.record.phase).toBe("recovery-required");
			expect(reopened.record.recoveryReason).toMatch(/same sealed bytes/);
			expect(f.seen.filter((item) => item === "kill").length).toBe(killsBeforeReopen);
		} finally { await f.cleanup(); }
	});
	it("reconciles the same imported result receipt without launching again", async () => {
		const f = await fixture();
		try {
			const lease = await LeaseLifecycle.create(f.root, "implementer", "/delegated", f.cgroups);
			await lease.createCgroup(); await lease.beginLaunch(); await lease.attach(4323); await lease.fence(); await lease.beginImport(); await lease.recordImported(digest, digest);
			const reopened = await LeaseLifecycle.reopen(f.root, lease.record.id, f.cgroups);
			await reopened.reconcile();
			expect(reopened.record.phase).toBe("complete");
			expect(f.seen.filter((item) => item.startsWith("attach:")).length).toBe(1);
		} finally { await f.cleanup(); }
	});
});

describe.skipIf(process.platform !== "linux")("durable private candidate import", () => {
	async function fixture(run: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>, objectFormat = "sha1", reftable = false) {
		const root = await mkdtemp(join(tmpdir(), "kit-s4-candidate-"));
		try { await run(await setup(root, objectFormat, reftable)); }
		finally { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); }
	}

	async function setup(root: string, objectFormat: string, reftable: boolean) {
		const repo = join(root, "repo");
		const state = join(root, "host");
		await mkdir(repo);
		function git(...args: string[]) {
			const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
			if (result.status !== 0) throw new Error(result.stderr);
			return result.stdout.trim();
		}
		git("init", "--quiet", `--object-format=${objectFormat}`, ...(reftable ? ["--ref-format=reftable"] : []));
		await mkdir(join(repo, "src"));
		await writeFile(join(repo, ".gitignore"), "*.log\n");
		await mkdir(join(repo, "src", "nested"));
		await writeFile(join(repo, "src", "nested", ".gitignore"), "*.cache\n");
		await writeFile(join(repo, "src", "keep"), "old");
		await writeFile(join(repo, "src", "drop"), "remove me");
		await writeFile(join(repo, "src", "swap"), "replace this file with a directory");
		await writeFile(join(repo, "src", "tool"), "unchanged bytes, new mode");
		await writeFile(join(repo, "hidden"), "never exposed");
		git("add", "--", ".");
		const baseTree = git("write-tree");
		const fence = vi.fn(async () => {});
		const populated = vi.fn(async () => false);
		const attach = vi.fn(async () => {});
		const cgroups = {
			create: async () => {}, writePid: attach, kill: async () => {},
			populated, remove: async () => {}, revokeAndFence: fence,
		};
		const workspaceId = randomUUID();
		const lease = await LeaseLifecycle.create(state, "implementer", "/delegated", cgroups, workspaceId);
		expect(lease.record.id).toBe(workspaceId);
		const input = {
			planRevision: leaseId, taskId: "test-s4", baseTree, scopeBaseTree: baseTree,
			controls: { root: repo, targetPaths: ["src/"], deniedPaths: ["hidden"] }, scratch: ["scratch"],
		};
		const materialize = async (path: string) => {
			await cp(join(repo, "src"), join(path, "src"), { recursive: true });
			await copyFile(join(repo, ".gitignore"), join(path, ".gitignore"));
			await mkdir(join(path, "scratch"));
		};
		const projection = await lease.prepareCandidate(input, materialize);
		const journal = join(state, `${lease.record.id}.json`);
		const seal = join(state, `${lease.record.id}.seal`);
		const ref = `refs/kit/${leaseId}/tasks/test-s4/leases/${lease.record.id}/candidate`;
		const resume = (workspaceBackend?: "host" | "local", checkpointedTree?: string) => {
			const identity = {
				planRevision: input.planRevision, definitionSha256: "a".repeat(64), prdSha256: "b".repeat(64),
				baseCommit: null, baseBranch: null, prdPath: "PRD.md",
			};
			return {
				resumeTask: () => resumeTask({ root: repo, oid: baseTree }, identity, input.taskId, workspaceId, { workspaceBackend, checkpointedTree }),
				inspect: () => inspectCheckpointedWorkspace(repo, identity, input.taskId, workspaceId, checkpointedTree, workspaceBackend),
			};
		};
		const reopen = () => LeaseLifecycle.reopen(state, lease.record.id, cgroups);
		const start = async () => { await lease.createCgroup(); await lease.beginLaunch(); };
		const fenceLease = async () => { await start(); await lease.fence(); };
		const refs = () => git("for-each-ref", "--format=%(objectname)", ref);
		return { repo, state, lease, input, projection, journal, seal, ref, git, fence, populated, attach, cgroups, materialize, reopen, start, fenceLease, refs, resume };
	}

	function interruptJournal(path: string, when: (next: LeaseRecord) => boolean, afterRename = false) {
		const renameFile = stagingFs.rename;
		return vi.spyOn(stagingFs, "rename").mockImplementation(async (from, to) => {
			if (to === path && when(JSON.parse(await readFile(from, "utf8")))) {
				if (afterRename) await renameFile(from, to);
				throw new Error("interrupted journal write");
			}
			await renameFile(from, to);
		});
	}

	it.each(["sha1", "sha256"])("publishes the whole %s delta and preserves hidden inputs, checkout and index", async (format) => {
		await fixture(async (f) => {
			const indexBefore = await readFile(join(f.repo, ".git", "index"));
			await writeFile(join(f.projection, "src", "keep"), Buffer.from([0, 255, 1]));
			await chmod(join(f.projection, "src", "tool"), 0o700);
			await rm(join(f.projection, "src", "drop"));
			await rm(join(f.projection, "src", "swap"));
			await mkdir(join(f.projection, "src", "swap"));
			await writeFile(join(f.projection, "src", "swap", "child"), "new child");
			await symlink("/nonexistent", join(f.projection, "scratch", "scratch-symlink"));
			await expect(f.lease.publishCandidate(f.input)).rejects.toThrow(/phase/);
			await f.fenceLease();
			const receipt = await f.lease.publishCandidate(f.input);
			expect(f.fence).toHaveBeenCalledTimes(2);
			expect(f.refs()).toBe(receipt.tree);
			expect(f.git("show", `${receipt.tree}:hidden`)).toBe("never exposed");
			expect(f.git("show", `${receipt.tree}:src/swap/child`)).toBe("new child");
			expect(f.git("ls-tree", "-r", receipt.tree)).toMatch(/100755 blob [a-f0-9]+	src\/tool/);
			expect(f.git("ls-tree", "-r", receipt.tree)).not.toMatch(/src\/drop|scratch/);
			expect(await readFile(join(f.repo, "src", "keep"), "utf8")).toBe("old");
			expect(await readFile(join(f.repo, ".git", "index"))).toEqual(indexBefore);
			expect((await f.reopen()).record.phase).toBe("complete");
			await rm(f.projection, { recursive: true });
			expect(await (await f.reopen()).publishCandidate(f.input)).toEqual(receipt);
			expect(f.fence).toHaveBeenCalledTimes(2);
		}, format);
	});

	it.each(["ignored", "removed-ignore-rule", "protected", "outside", "mode", "replaced-root", "scratch-symlink"])("keeps the result absent on %s refusal", async (violation) => {
		await fixture(async (f) => {
			const input = f.input;
			if (violation === "ignored") await writeFile(join(f.projection, "src", "new.log"), "ignored");
			if (violation === "removed-ignore-rule") {
				await rm(join(f.projection, "src", "nested", ".gitignore"));
				await writeFile(join(f.projection, "src", "nested", "new.cache"), "ignored by base");
			}
			if (violation === "protected") await rm(join(f.projection, ".gitignore"));
			if (violation === "outside") await writeFile(join(f.projection, "escape"), "outside target");
			if (violation === "scratch-symlink") {
				await rm(join(f.projection, "scratch"), { recursive: true });
				await symlink("src", join(f.projection, "scratch"));
			}
			if (violation === "mode") await chmod(join(f.projection, "src", "keep"), 0o4600);
			if (violation === "replaced-root") {
				await rename(f.projection, `${f.projection}-original`);
				await mkdir(f.projection, { mode: 0o700 });
			}
			await f.fenceLease();
			await expect(f.lease.publishCandidate(input)).rejects.toThrow(/ignored output|read-only|outside targetPaths|unsupported projection file mode|projection identity changed|scratch is not a directory/);
			expect(f.refs()).toBe("");
			expect((await f.reopen()).record.candidateIntent).toBeUndefined();
		});
	});

	it.each(["src/reserved.md/child", "src/reserved-parent", "docs/prd.md"])("reserves absent control paths during import of %s", async (path) => {
		await fixture(async (f) => {
			const lease = await LeaseLifecycle.create(f.state, "implementer", "/delegated", f.cgroups);
			const input = {
				...f.input,
				controls: {
					...f.input.controls, targetPaths: [], prdPath: "src/reserved.md",
					readOnlyPaths: ["src/reserved-parent/future.md"],
				},
			};
			const projection = await lease.prepareCandidate(input, f.materialize);
			const target = join(projection, path);
			await mkdir(dirname(target), { recursive: true, mode: 0o700 });
			await writeFile(target, "new file");
			await lease.createCgroup();
			await lease.beginLaunch();
			await lease.fence();
			await expect(lease.publishCandidate(input)).rejects.toThrow(/read-only local control path/);
			expect(lease.record.candidateIntent).toBeUndefined();
			expect(f.git("for-each-ref", "--format=%(refname)", "refs/kit")).not.toMatch(/\/candidate$/m);
		});
	});

	it("rejects tracked scratch masking and an incomplete host projection before launch", async () => {
		await fixture(async (f) => {
			const masked = await LeaseLifecycle.create(f.state, "implementer", "/delegated", f.cgroups);
			await expect(masked.prepareCandidate({ ...f.input, scratch: ["HIDDEN/child"] }, f.materialize))
				.rejects.toThrow(/scratch masks a tracked path/);
			const incomplete = await LeaseLifecycle.create(f.state, "implementer", "/delegated", f.cgroups);
			await expect(incomplete.prepareCandidate(f.input, async (path) => {
				await f.materialize(path);
				await rm(join(path, "src", "keep"));
			})).rejects.toThrow(/differs from its immutable base/);
			expect(f.git("for-each-ref", "--format=%(refname)", "refs/kit").split("\n").filter((ref) => ref.endsWith("/candidate")).join("\n")).toBe("");
		});
	});

	it("checks final ignore precedence across a retained hidden rule and a changed nested rule", async () => {
		await fixture(async (f) => {
			await writeFile(join(f.repo, ".gitignore"), "*.artifact\n");
			await writeFile(join(f.repo, "src", "nested", ".gitignore"), "!report.artifact\n");
			f.git("add", "--", ".gitignore", "src/nested/.gitignore");
			const baseTree = f.git("write-tree");
			const input = {
				...f.input, baseTree, scopeBaseTree: baseTree,
				controls: { ...f.input.controls, deniedPaths: ["hidden", ".gitignore"] },
			};
			const lease = await LeaseLifecycle.create(f.state, "implementer", "/delegated", f.cgroups);
			const projection = await lease.prepareCandidate(input, async (path) => {
				await cp(join(f.repo, "src"), join(path, "src"), { recursive: true });
			});
			await writeFile(join(projection, "src", "nested", ".gitignore"), "*.cache\n");
			await writeFile(join(projection, "src", "nested", "report.artifact"), "new output");
			await lease.createCgroup();
			await lease.beginLaunch();
			await lease.fence();
			await expect(lease.publishCandidate(input)).rejects.toThrow(/new ignored output/);
			expect(f.git("for-each-ref", "--format=%(refname)", "refs/kit").split("\n").filter((ref) => ref.endsWith("/candidate")).join("\n")).toBe("");
			expect(lease.record.candidateIntent).toBeUndefined();
		});
	});

	const gitRefFormat = spawnSync("git", ["rev-parse", "--show-ref-format"], { encoding: "utf8" }).stdout?.trim();
	it.skipIf(gitRefFormat !== "files" && gitRefFormat !== "reftable")("publishes and recovers a reftable ref", async () => {
		await fixture(async (f) => {
			await f.fenceLease();
			const receipt = await f.lease.publishCandidate(f.input);
			expect(f.refs()).toBe(receipt.tree);
			expect(await (await f.reopen()).publishCandidate(f.input)).toEqual(receipt);
		}, "sha1", true);
	});

	it("recovers a pre-seal owner death across Linux processes", async () => {
		await fixture(async (f) => {
			await f.fenceLease();
			const lifecycle = new URL("../src/sandbox/lease-lifecycle.ts", import.meta.url).href;
			const script = `
				import { LeaseLifecycle } from ${JSON.stringify(lifecycle)};
				const [state, id, input] = process.argv.slice(1);
				const lease = await LeaseLifecycle.reopen(state, id, {
					revokeAndFence: async () => {
						process.stdout.write("lock held");
						await new Promise(() => {});
					},
				});
				await lease.publishCandidate(JSON.parse(input));
			`;
			const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, f.state, f.lease.record.id, JSON.stringify(f.input)], {
				cwd: fileURLToPath(new URL("..", import.meta.url)), stdio: ["ignore", "pipe", "pipe"],
			});
			const exited = once(child, "close");
			try {
				const ready = await Promise.race([
					once(child.stdout!, "data").then(([chunk]) => String(chunk)),
					exited.then(() => "process exited before holding the lock"),
				]);
				expect(ready).toBe("lock held");
				await expect(f.lease.publishCandidate(f.input)).rejects.toThrow(/owner is busy/);
			} finally {
				child.kill("SIGKILL");
				await exited;
			}
			expect(f.refs()).toBe("");
			expect((await f.reopen()).record.phase).toBe("fenced");
			const receipt = await (await f.reopen()).publishCandidate(f.input);
			expect(receipt.tree).toBe(f.input.baseTree);
		});
	});

	it("holds writer exclusion across the fresh native fence and scan", async () => {
		await fixture(async (f) => {
			await f.start();
			const stale = await f.reopen();
			await expect(stale.attach(42)).rejects.toThrow(/native placement gate/);
			await f.lease.fence();
			let enter!: () => void;
			const entered = new Promise<void>((ready) => { enter = ready; });
			let release!: () => void;
			const paused = new Promise<void>((ready) => { release = ready; });
			f.fence.mockImplementationOnce(async () => { enter(); await paused; });
			const publication = f.lease.publishCandidate(f.input);
			try {
				await entered;
				await expect(stale.publishCandidate(f.input)).rejects.toThrow(/owner is busy/);
				await expect(stale.attach(42)).rejects.toThrow(/owner is busy/);
				await expect(stale.prepareCandidate(f.input, async () => {})).rejects.toThrow(/owner is busy/);
			} finally { release(); await publication; }
			await expect(stale.attach(42)).rejects.toThrow(/phase is complete/);
			expect(f.attach).not.toHaveBeenCalled();
		});
	});

	it("rechecks native revocation before a rescan after reopen", async () => {
		await fixture(async (f) => {
			await f.fenceLease();
			f.populated.mockResolvedValue(true);
			await expect((await f.reopen()).publishCandidate(f.input)).rejects.toThrow(/populated after revocation/);
			expect(f.refs()).toBe("");
			expect((await f.reopen()).record.phase).toBe("recovery-required");
		});
	});

	it.each([false, true])("reopens across seal installation (rename happened: %s)", async (renamed) => {
		await fixture(async (f) => {
			const file = join(f.projection, "src", "keep");
			await writeFile(file, "original seal");
			await f.fenceLease();
			const renameFile = stagingFs.rename;
			const spy = vi.spyOn(stagingFs, "rename").mockImplementation(async (from, to) => {
				if (to !== f.seal || renamed) await renameFile(from, to);
				if (to === f.seal) throw new Error("interrupted seal installation");
			});
			await expect(f.lease.publishCandidate(f.input)).rejects.toThrow(/interrupted seal installation/);
			spy.mockRestore();
			expect(f.refs()).toBe("");
			const reopened = await f.reopen();
			expect(reopened.record.phase).toBe("fenced");
			expect(reopened.record.candidateIntent).toBeUndefined();
			await writeFile(file, "changed projection");
			const receipt = await reopened.publishCandidate(f.input);
			expect(f.git("show", `${receipt.tree}:src/keep`)).toBe(renamed ? "original seal" : "changed projection");
			expect(f.fence).toHaveBeenCalledTimes(renamed ? 2 : 3);
		});
	});

	it.each(["before-intent", "before-attempt", "after-applied", "before-receipt", "after-receipt", "before-complete"])(
		"reopens the same sealed bytes across an interruption %s", async (point) => {
			await fixture(async (f) => {
				await writeFile(join(f.projection, "src", "keep"), "sealed value");
				await f.fenceLease();
				const spy = interruptJournal(f.journal, (next) => {
					if (point === "before-intent") return next.phase === "importing" && !next.candidateIntent?.attempted;
					if (point === "before-attempt") return next.phase === "importing" && next.candidateIntent?.attempted === true;
					if (point === "after-applied") return next.candidateIntent?.publication === "applied";
					if (point === "before-complete") return next.phase === "complete";
					return next.phase === "imported";
				}, point === "after-receipt" || point === "after-applied");
				await expect(f.lease.publishCandidate(f.input)).rejects.toThrow(/interrupted journal write/);
				spy.mockRestore();
				expect(Boolean(f.refs())).toBe(["after-applied", "before-receipt", "after-receipt", "before-complete"].includes(point));
				const prior = f.refs();
				if (prior) {
					f.git("update-ref", f.ref.replace(/candidate$/, "parent"), f.input.baseTree);
					await expect(f.resume().resumeTask()).rejects.toThrow(/missing a durable receipt/);
				}
				await writeFile(join(f.projection, "src", "keep"), "post-seal change");
				const reopened = await f.reopen();
				await expect(reopened.publishCandidate({ ...f.input, taskId: "redirect" })).rejects.toThrow(/binding/);
				const receipt = await reopened.publishCandidate(f.input);
				expect(f.git("show", `${receipt.tree}:src/keep`)).toBe("sealed value");
				if (prior) {
					expect(receipt.tree).toBe(prior);
					expect((await f.resume().resumeTask()).frozenCandidateTree).toBe(prior);
					expect((await f.resume().inspect()).candidate).toBe(prior);
				}
				expect(f.fence).toHaveBeenCalledTimes(2);
			});
		},
	);

	it.each(["missing", "conflict", "tampered", "symbolic"])("blocks uncertain or conflicting recovery: %s", async (kind) => {
		await fixture(async (f) => {
			await writeFile(join(f.projection, "src", "keep"), "sealed value");
			await f.fenceLease();
			const spy = interruptJournal(f.journal, (next) => kind === "missing"
				? next.phase === "importing" && next.candidateIntent?.attempted === true
				: next.phase === "imported", kind === "missing");
			await expect(f.lease.publishCandidate(f.input)).rejects.toThrow(/interrupted journal write/);
			spy.mockRestore();
			if (kind === "conflict") f.git("update-ref", f.ref, f.input.baseTree);
			if (kind === "symbolic") {
				f.git("update-ref", "refs/kit/other", f.refs());
				f.git("symbolic-ref", f.ref, "refs/kit/other");
			}
			if (kind === "tampered") {
				const file = join(f.seal, "files", "src", "keep");
				await chmod(file, 0o600);
				await writeFile(file, "changed retained content");
			}
			const prior = f.refs();
			await expect((await f.reopen()).publishCandidate(f.input)).rejects.toThrow(/no durable success proof|missing or conflicting|seal digest|symbolic ref/);
			expect((await f.reopen()).record.phase).toBe("recovery-required");
			expect(f.refs()).toBe(prior);
		});
	});

	it.each([false, true])("refuses an identical competing ref (rejection journal interrupted: %s)", async (interrupt) => {
		await fixture(async (f) => {
			await f.fenceLease();
			const renameFile = stagingFs.rename;
			const spy = vi.spyOn(stagingFs, "rename").mockImplementation(async (from, to) => {
				if (to === f.journal) {
					const next: LeaseRecord = JSON.parse(await readFile(from, "utf8"));
					if (next.phase === "recovery-required" && interrupt) throw new Error("interrupted journal write");
					if (next.phase === "importing" && next.candidateIntent?.publication === "pending") {
						f.git("update-ref", f.ref, f.input.baseTree);
					}
				}
				await renameFile(from, to);
			});
			await expect(f.lease.publishCandidate(f.input)).rejects.toThrow(interrupt ? /interrupted journal write/ : /create was rejected/);
			spy.mockRestore();
			expect(f.refs()).toBe(f.input.baseTree);
			if (interrupt) await expect((await f.reopen()).publishCandidate(f.input)).rejects.toThrow(/no durable success proof/);
			expect((await f.reopen()).record.phase).toBe("recovery-required");
			await expect((await f.reopen()).publishCandidate(f.input)).rejects.toThrow(/phase recovery-required/);
		});
	});

	it.each(["files", "reftable"])("keeps recovery pending while a prepared %s transaction holds the ref lock", async (format) => {
		if (format === "reftable" && gitRefFormat !== "files" && gitRefFormat !== "reftable") return;
		await fixture(async (f) => {
			await f.fenceLease();
			const spy = interruptJournal(f.journal, (next) => next.candidateIntent?.publication === "prepared", true);
			await expect(f.lease.publishCandidate(f.input)).rejects.toThrow(/interrupted journal write/);
			spy.mockRestore();
			expect(f.refs()).toBe("");

			const child = spawn("git", ["-C", f.repo, "update-ref", "--stdin"], { stdio: ["pipe", "pipe", "ignore"] });
			const exit = once(child, "close");
			const stdout = createInterface({ input: child.stdout });
			try {
				child.stdin.write(`start\ncreate ${f.ref} ${f.input.baseTree}\nprepare\n`);
				const lines = stdout[Symbol.asyncIterator]();
				expect((await lines.next()).value).toBe("start: ok");
				expect((await lines.next()).value).toBe("prepare: ok");
				await expect((await f.reopen()).publishCandidate(f.input)).rejects.toThrow(/not been confirmed settled/);
			await expect((await f.reopen()).markRecoveryRequired("manual interruption")).rejects.toThrow(/requires publication recovery/);
				expect((await f.reopen()).record.phase).toBe("importing");
			} finally {
				child.stdin.end("abort\n");
				await exit;
				stdout.close();
			}
			await expect((await f.reopen()).publishCandidate(f.input)).rejects.toThrow(/no durable success proof/);
			expect((await f.reopen()).record.phase).toBe("recovery-required");
			expect(f.refs()).toBe("");
		}, "sha1", format === "reftable");
	});

	it("requires recovery if Git applied the ref before the success record was written", async () => {
		await fixture(async (f) => {
			await f.fenceLease();
			const spy = interruptJournal(f.journal, (next) => next.candidateIntent?.publication === "applied");
			await expect(f.lease.publishCandidate(f.input)).rejects.toThrow(/interrupted journal write/);
			spy.mockRestore();
			expect(f.refs()).toBe(f.input.baseTree);
			f.git("update-ref", f.ref.replace(/candidate$/, "parent"), f.input.baseTree);
			await expect(f.resume().resumeTask()).rejects.toThrow(/missing a durable receipt/);
			await expect(f.resume().inspect()).rejects.toThrow(/missing a durable receipt/);
			await expect((await f.reopen()).publishCandidate(f.input)).rejects.toThrow(/no durable success proof/);
			expect((await f.reopen()).record.phase).toBe("recovery-required");
			expect(f.refs()).toBe(f.input.baseTree);
			f.git("update-ref", "-d", `${f.ref}-local`);
			await expect(f.resume().resumeTask()).rejects.toThrow(/missing a durable receipt/);
			await expect(f.resume().inspect()).rejects.toThrow(/missing a durable receipt/);
			await expect(f.resume("local", f.input.baseTree).resumeTask()).rejects.toThrow(/missing a durable receipt/);
			await expect(f.resume("local", f.input.baseTree).inspect()).rejects.toThrow(/missing a durable receipt/);
			await expect(f.resume("host", f.input.baseTree).inspect()).rejects.toThrow(/missing a durable receipt/);
			await expect(f.resume(undefined, f.input.baseTree).inspect()).resolves.toMatchObject({ candidate: f.input.baseTree });
		});
	});

	it("keeps split-index backing state and the checkpointed lease journal intact", async () => {
		await fixture(async (f) => {
			await expect(LeaseLifecycle.create(f.state, "implementer", "/delegated", f.cgroups, f.lease.record.id))
				.rejects.toMatchObject({ code: "EEXIST" });
			expect((await f.reopen()).record.candidateBinding).toEqual(f.lease.record.candidateBinding);
			f.git("config", "core.splitIndex", "true");
			f.git("update-index", "--split-index");
			const gitDir = join(f.repo, ".git");
			const before = (await readdir(gitDir)).filter((name) => name.startsWith("sharedindex."));
			const index = await readFile(join(gitDir, "index"));
			expect(before.length).toBeGreaterThan(0);
			await writeFile(join(f.projection, "src", "keep"), "changed");
			await f.fenceLease();
			await f.lease.publishCandidate(f.input);
			expect((await readdir(gitDir)).filter((name) => name.startsWith("sharedindex."))).toEqual(before);
			expect(await readFile(join(gitDir, "index"))).toEqual(index);
		});
	});

	it("refuses promisor configuration before building or publishing a candidate", async () => {
		await fixture(async (f) => {
			await f.fenceLease();
			f.git("config", "remote.origin.promisor", "true");
			await expect(f.lease.publishCandidate(f.input)).rejects.toThrow(/without promisor configuration/);
			expect(f.refs()).toBe("");
		});
	});

	it("blocks a previously completed lease if its candidate ref disappears", async () => {
		await fixture(async (f) => {
			await f.fenceLease();
			await f.lease.publishCandidate(f.input);
			f.git("update-ref", "-d", f.ref);
			await expect((await f.reopen()).publishCandidate(f.input)).rejects.toThrow(/missing or conflicting/);
			expect((await f.reopen()).record.phase).toBe("recovery-required");
			expect(f.refs()).toBe("");
		});
	});

	it("validates the cumulative result against the integration parent before sealing", async () => {
		await fixture(async (f) => {
			f.git("update-index", "--force-remove", "--", "hidden");
			const input = { ...f.input, scopeBaseTree: f.git("write-tree") };
			const lease = await LeaseLifecycle.create(f.state, "implementer", "/delegated", f.cgroups);
			await lease.prepareCandidate(input, f.materialize);
			await lease.createCgroup();
			await lease.beginLaunch();
			await lease.fence();
			await expect(lease.publishCandidate(input)).rejects.toThrow(/denied task-tree path/);
			expect(f.git("for-each-ref", "--format=%(refname)", "refs/kit").split("\n").filter((ref) => ref.endsWith("/candidate")).join("\n")).toBe("");
			expect((await readdir(f.state)).filter((name) => name.endsWith(".seal"))).toEqual([]);
		});
	});

	it("rejects a premature receipt in the journal before Git sees a create attempt", async () => {
		await fixture(async (f) => {
			await f.fenceLease();
			const spy = interruptJournal(f.journal, (next) => next.phase === "importing" && next.candidateIntent?.attempted === true);
			await expect(f.lease.publishCandidate(f.input)).rejects.toThrow(/interrupted journal write/);
			spy.mockRestore();
			const journal = JSON.parse(await readFile(f.journal, "utf8"));
			await writeFile(f.journal, JSON.stringify({
				...journal, manifestDigest: "a".repeat(64), resultDigest: "b".repeat(64),
			}));
			await expect(f.reopen()).rejects.toThrow(/journal candidate receipt/);
			expect(f.refs()).toBe("");
		});
	});

	it("refuses a pre-existing identical tree without acknowledging a publication", async () => {
		await fixture(async (f) => {
			await f.fenceLease();
			f.git("update-ref", f.ref, f.input.baseTree);
			await expect(f.lease.publishCandidate(f.input)).rejects.toThrow(/already exists before/);
			expect(f.refs()).toBe(f.input.baseTree);
			expect((await f.reopen()).record.candidateIntent?.attempted).toBe(false);
		});
	});
});

function testBundle() {
	// These are synthetic identities and payloads. No entry is a usable asset pin.
	const roles = [
		["guest/bin/node", "node", 0o755],
		["guest/bin/sh", "shell", 0o755],
		["guest/bin/test-tool", "utility", 0o755],
		["guest/etc/test-config", "rootfs", 0o644],
		["guest/lib/ld-test.so", "loader", 0o755],
		["guest/lib/libtest.so", "library", 0o644],
		["guest/opt/helper/main.js", "helper", 0o644],
		["guest/opt/helper/support.js", "helper-import", 0o644],
		["host/bwrap", "bwrap", 0o755],
		["host/launcher", "launcher", 0o755],
	] as const;
	const assets = roles.map(([path, , mode]) => ({
		path, kind: "file" as const, mode, bytes: Buffer.from(`synthetic ${path}`),
	}));
	const manifest = {
		abi: { guest: "gnu", guestGlibc: "2.38", guestProtocol: 1, host: "gnu", hostMinGlibc: "2.37", launcherProtocol: 1 },
		bundleVersion: "0.0.1",
		files: roles.map(([path, role, mode], index) => ({
			mode, path, role, sha256: bundleSha256(assets[index]!.bytes),
			size: assets[index]!.bytes.byteLength, source: "test-source",
		})),
		platform: "linux-x64",
		releaseSource: "test-source",
		schemaVersion: 1,
		sources: [{
			evidence: {
				method: "signed-release", sha256: bundleSha256("synthetic evidence"),
				signer: "test-only-key", uri: "https://bundle.example.invalid/test-0.0.1.sig",
			},
			id: "test-source", sha256: bundleSha256("synthetic source"),
			uri: "https://bundle.example.invalid/test-0.0.1.tar", version: "0.0.1",
		}],
	};
	return { manifest, assets };
}

function bundleSha256(bytes: string | Uint8Array) {
	return createHash("sha256").update(bytes).digest("hex");
}

function admitTestBundle(bytes: Uint8Array, assets: ReturnType<typeof testBundle>["assets"], pin = bundleSha256(bytes)) {
	return validateLocalBundle(bytes, assets, { bundleVersion: "0.0.1", manifestSha256: pin });
}

it.skipIf(process.platform !== "linux" || process.arch !== "x64" || process.getuid?.() === 0)(
	"refuses unselected, in-project and wrong-byte tools before checkpoint or work",
	async () => {
		const directory = await mkdtemp(join(tmpdir(), "kit-local-admission-"));
		try {
			const root = join(directory, "project");
			const rootfs = join(directory, "runtime");
			const state = join(directory, "state");
			await mkdir(root);
			await mkdir(rootfs);
			const { manifest, assets } = testBundle();
			const manifestBytes = bundleBytes({ ...manifest, abi: { ...manifest.abi, hostMinGlibc: "2.1" } });
			const [localLauncher, bwrap, helper] = await Promise.all(["host/launcher", "host/bwrap", "guest/opt/helper/main.js"].map(async (key) => {
				const asset = assets.find((item) => item.path === key)!;
				const path = join(directory, key.split("/").at(-1)!);
				await writeFile(path, asset.bytes, { mode: asset.mode });
				return path;
			}));
			const checkpointBackend = vi.fn(async () => {});
			const work = vi.fn(async () => {});
			const input = {
				targetRoot: root, state, role: "gate" as const, leaseId, timeoutMs: 1000, checkpointBackend,
				candidate: {
					planRevision: leaseId, taskId: "test", baseTree: "0".repeat(40), scopeBaseTree: "0".repeat(40),
					controls: { root, targetPaths: [] },
				},
				bundleVersion: manifest.bundleVersion, manifestBytes,
				fixtureLockPath: join(directory, "fixture.json"), fixtureLockSha256: "0".repeat(64),
				profile: {
					version: 1 as const, projects: [],
					toolchains: { default: { rootfs, manifestSha256: bundleSha256(manifestBytes) } },
					installation: { localLauncher, bwrap, helper },
				},
			};
			const inside = join(root, "bwrap");
			await copyFile(bwrap!, inside);
			for (const [installation, failure] of [
				[{ localLauncher, helper }, /no trusted installation for bwrap/],
				[{ localLauncher, bwrap: inside, helper }, /inside the target checkout/],
			] as const) {
				await expect(runLocalLease({ ...input, profile: { ...input.profile, installation } }, work))
					.rejects.toMatchObject({ code: "containment-unavailable", cause: { message: expect.stringMatching(failure) } });
			}
			const bytes = await readFile(helper!);
			bytes[0] ^= 0xff;
			await writeFile(helper!, bytes);
			await expect(runLocalLease(input, work)).rejects.toMatchObject({
				code: "containment-unavailable", cause: { message: expect.stringMatching(/artifact digest/) },
			});
			expect(checkpointBackend).not.toHaveBeenCalled();
			expect(work).not.toHaveBeenCalled();
			await expect(lstat(state)).rejects.toMatchObject({ code: "ENOENT" });
		} finally { await rm(directory, { recursive: true, force: true }); }
	},
);

describe("offline local bundle validator", () => {
	it("admits exact canonical bytes and refuses a different manifest anchor", () => {
		const { manifest, assets } = testBundle();
		const canonical = Buffer.from(JSON.stringify(manifest) + "\n");
		const pin = bundleSha256(canonical);
		expect(admitTestBundle(canonical, [...assets].reverse(), pin)).toEqual(manifest);
		expect(() => admitTestBundle(canonical, assets, "0".repeat(64))).toThrow(/manifestSha256/);
		expect(() => admitTestBundle(Buffer.concat([canonical, Buffer.from(" ")]), assets, pin)).toThrow(/manifestSha256/);
	});
});

function bundleBytes(manifest: unknown) {
	return Buffer.from(JSON.stringify(manifest, (_key, value) =>
		value && typeof value === "object" && !Array.isArray(value)
			? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]))
			: value,
	) + "\n");
}

describe("local bundle manifest admission", () => {
	it("rejects alternate encodings even when their digest is pinned", () => {
		const { manifest, assets } = testBundle();
		const json = JSON.stringify(manifest);
		for (const alternate of [
			json, json + "\r\n", JSON.stringify(manifest, null, 2) + "\n",
			json.replace('"platform":', '"platform":"linux-x64","platform":') + "\n",
			json.replace('"schemaVersion":1', '"schemaVersion":1e0') + "\n",
			json.replace('"platform"', '"plat\\u0066orm"') + "\n",
			JSON.stringify({ ...manifest, unexpected: 0 }) + "\n",
		]) expect(() => admitTestBundle(Buffer.from(alternate), assets)).toThrow(/canonical|fields/);
		const { abi, ...rest } = manifest;
		expect(() => admitTestBundle(Buffer.from(JSON.stringify({ ...rest, abi }) + "\n"), assets)).toThrow(/canonical/);
	});

	it("refuses invalid or unsupported schema, selection, platform and ABI before consulting assets", () => {
		const { manifest, assets } = testBundle();
		const untouched = new Proxy(assets, {
			get() { throw new Error("asset inventory was consulted"); },
		});
		for (const [change, message] of [
			[{ schemaVersion: 2 }, /schema version/],
			[{ bundleVersion: "latest" }, /explicit selection/],
			[{ platform: "linux-arm64" }, /platform/],
			[{ abi: { ...manifest.abi, guest: "musl" } }, /ABI/],
			[{ abi: { ...manifest.abi, hostMinGlibc: "latest" } }, /ABI/],
			[{ abi: { ...manifest.abi, launcherProtocol: 2 } }, /ABI/],
			[{ abi: { ...manifest.abi, guestProtocol: 2 } }, /ABI/],
			[{ unexpected: true }, /fields/],
		] as const) {
			expect(() => admitTestBundle(bundleBytes({ ...manifest, ...change }), untouched)).toThrow(message);
		}
		const bytes = bundleBytes(manifest);
		expect(() => validateLocalBundle(bytes, untouched, {
			bundleVersion: "0.0.2", manifestSha256: bundleSha256(bytes),
		})).toThrow(/explicit selection/);
		for (const invalid of [Buffer.from("{"), Buffer.from([0xff]), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), bytes])]) {
			expect(() => admitTestBundle(invalid, untouched)).toThrow(/UTF-8 JSON/);
		}
		expect(() => admitTestBundle(Buffer.alloc(4 * 1024 * 1024 + 1), untouched)).toThrow(/byte limit/);
	});
});

describe("local bundle inventory and provenance", () => {
	it("rejects unsafe paths, collisions, invalid modes, missing closure and host/guest overlap", () => {
		const { manifest, assets } = testBundle();
		const files = manifest.files;
		const sample = files[0]!;
		const expectFilesRefused = (next: unknown[], reason: RegExp) => {
			expect(() => admitTestBundle(bundleBytes({ ...manifest, files: next }), assets)).toThrow(reason);
		};
		for (const path of ["/guest/a", "guest/../outside", "guest//a", "guest/./a", "guest/a/", "guest/a\\b", "guest/" + "a".repeat(256)]) {
			expectFilesRefused([{ ...sample, path }, ...files.slice(1)], /unsafe path/);
		}
		const withExtra = (extra: Record<string, unknown>) => [...files, { ...sample, role: "rootfs", ...extra }]
			.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
		expectFilesRefused(withExtra({ path: sample.path }), /duplicate/);
		expectFilesRefused(withExtra({ path: "guest/bin" }), /colliding paths/);
		expectFilesRefused(withExtra({ path: "guest/Bin/extra" }), /colliding paths/);
		expectFilesRefused(withExtra({ path: "guest/opt/other-node", role: "node" }), /exactly one node/);
		expectFilesRefused([...files].reverse(), /ordered/);
		expectFilesRefused(files.filter((file) => file.role !== "helper-import"), /helper-import/);
		expectFilesRefused(files.filter((file) => file.role !== "bwrap"), /bwrap/);
		expectFilesRefused([{ ...sample, mode: 0o4755 }, ...files.slice(1)], /mode/);
		expectFilesRefused([{ ...sample, mode: 0o644 }, ...files.slice(1)], /mode/);
		expectFilesRefused([{ ...sample, size: "123" }, ...files.slice(1)], /size/);
		expectFilesRefused([{ ...sample, size: 256 * 1024 * 1024 + 1 }, ...files.slice(1)], /size/);
		expectFilesRefused(files.map((file) => ({ ...file, size: 256 * 1024 * 1024 })), /total size/);
		expectFilesRefused(withExtra({ path: "guest/opt/host", role: "launcher" }), /host\/guest/);
		expectFilesRefused(withExtra({ path: "guest/opt/host", sha256: files.at(-1)!.sha256 }), /host-only bytes/);
		expectFilesRefused(withExtra({ path: "guest/opt/deps", role: "dependency", lockfile: "guest/missing.lock" }), /lockfile/);
		expectFilesRefused(Array.from({ length: 16_385 }, () => ({})), /file count/);
		expectFilesRefused([{ ...sample, source: "missing" }, ...files.slice(1)], /source/);
		expectFilesRefused([{ ...sample, sha256: "XYZ" }, ...files.slice(1)], /SHA-256/);
	});

	it("requires a pinned release source and per-asset provenance with independent evidence", () => {
		const { manifest, assets } = testBundle();
		const source = manifest.sources[0]!;
		for (const [change, reason] of [
			[{ releaseSource: "missing" }, /release source/],
			[{ sources: [{ ...source, version: "latest" }] }, /exact source version/],
			[{ sources: [{ ...source, version: "0.0.2" }] }, /release source/],
			[{ sources: [{ ...source, uri: "https://user:pass@bundle.example.invalid/source" }] }, /source URI/],
			[{ sources: [{ ...source, uri: "https://bundle.example.invalid/releases/latest/file.tar" }] }, /source URI/],
			[{ sources: [{ ...source, evidence: { ...source.evidence, uri: "https://bundle.example.invalid/releases/%6catest/signature" } }] }, /authenticity evidence/],
			[{ sources: [{ ...source, evidence: { ...source.evidence, method: "hash-only" } }] }, /authenticity evidence/],
			[{ sources: [{ ...source, evidence: { ...source.evidence, uri: source.uri } }] }, /authenticity evidence/],
			[{ sources: [{ ...source, evidence: undefined }] }, /source fields/],
		] as const) {
			expect(() => admitTestBundle(bundleBytes({ ...manifest, ...change }), assets)).toThrow(reason);
		}
	});
});

describe("local bundle materialized bytes", () => {
	it("refuses missing, extra, duplicate, substituted and incorrectly typed file observations", () => {
		const { manifest, assets } = testBundle();
		const canonical = bundleBytes(manifest);
		const [first, ...rest] = assets;
		const sparse = new Array<(typeof assets)[number]>(assets.length);
		const empty: typeof assets = [];
		sparse[Symbol.iterator] = empty[Symbol.iterator].bind(empty);
		expect(() => admitTestBundle(canonical, sparse)).toThrow(/file observation/);
		for (const [observed, reason] of [
			[rest, /inventory count/],
			[[...assets, { ...first!, path: "guest/extra" }], /inventory count/],
			[[rest[0]!, ...rest], /unexpected or duplicate/],
			[[{ ...first!, path: "guest/extra" }, ...rest], /unexpected or duplicate/],
			[[{ ...first!, mode: 0o644 }, ...rest], /file mode/],
			[[{ ...first!, bytes: Buffer.alloc(0) }, ...rest], /file size/],
			[[{ ...first!, bytes: Buffer.alloc(first!.bytes.length, 0x41) }, ...rest], /file SHA-256/],
		] as const) {
			expect(() => validateLocalBundle(canonical, observed, {
				bundleVersion: manifest.bundleVersion, manifestSha256: bundleSha256(canonical),
			})).toThrow(reason);
		}
		for (const bad of [
			{ ...first!, kind: "symlink" }, { ...first!, kind: "directory" },
			{ ...first!, bytes: first!.bytes.toString() },
			{ ...first!, bytes: new Uint8Array(new SharedArrayBuffer(first!.bytes.length)) },
		]) {
			const untrusted = [bad, ...rest] as unknown as typeof assets;
			expect(() => admitTestBundle(canonical, untrusted)).toThrow(/file observation/);
		}
	});

	it("binds a dependency and its lockfile without changing caller-owned input", () => {
		const { manifest, assets } = testBundle();
		const lockfile = "guest/opt/test.lock";
		const dependencies = [["guest/opt/test-dependency", "dependency"], [lockfile, "lockfile"]] as const;
		const dependencyFiles = dependencies.map(([path, role]) => {
			const bytes = Buffer.from(`synthetic ${role}`);
			assets.push({ path, kind: "file", mode: 0o644, bytes });
			return { mode: 0o644, path, role, sha256: bundleSha256(bytes), size: bytes.length, source: "test-source",
				...(role === "dependency" ? { lockfile } : {}) };
		});
		const files = [...manifest.files, ...dependencyFiles].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
		const withDependencies = { ...manifest, files };
		const canonical = bundleBytes(withDependencies);
		const snapshot = bundleSha256(canonical);
		const assetDigests = assets.map((asset) => bundleSha256(asset.bytes));
		expect(admitTestBundle(canonical, assets, snapshot)).toEqual(withDependencies);
		const originalLock = assets.at(-1)!;
		const wrongBytes = Buffer.from(originalLock.bytes).fill(0);
		const wrongDigest = bundleSha256(wrongBytes);
		expect(() => admitTestBundle(canonical, [...assets.slice(0, -1), { ...originalLock, bytes: wrongBytes }], snapshot))
			.toThrow(/file SHA-256/);
		expect(bundleSha256(wrongBytes)).toBe(wrongDigest);
		expect(bundleSha256(canonical)).toBe(snapshot);
		expect(assets.map((asset) => bundleSha256(asset.bytes))).toEqual(assetDigests);
	});
});

describe("offline local bundle preparation", () => {
	it.skipIf(process.platform !== "linux")("retains the exact selected manifest and payload bytes in a private stage", async () => {
		const { manifest, assets } = testBundle();
		const bytes = bundleBytes(manifest);
		const selection = { bundleVersion: manifest.bundleVersion, manifestSha256: bundleSha256(bytes) };
		const expectedSelection = { ...selection };
		const expectedManifest = Buffer.from(bytes);
		const expectedAssets = assets.map((asset) => ({ ...asset, bytes: Buffer.from(asset.bytes) }));
		const preparation = prepareLocalBundle(bytes, [...assets].reverse(), selection);
		bytes.fill(0);
		assets.forEach((asset) => asset.bytes.fill(0));
		selection.bundleVersion = "0.0.2";
		selection.manifestSha256 = "0".repeat(64);
		const stage = await preparation;
		try {
			expect(stage.selection).toEqual(expectedSelection);
			expect((await lstat(stage.directory)).mode & 0o777).toBe(0o700);
			const manifestPath = join(stage.directory, "manifest.json");
			expect((await lstat(manifestPath)).mode & 0o777).toBe(0o600);
			expect(await readFile(manifestPath)).toEqual(expectedManifest);
			for (const asset of expectedAssets) {
				const path = join(stage.directory, asset.path);
				const stat = await lstat(path);
				expect(stat.isFile()).toBe(true);
				expect(stat.nlink).toBe(1);
				expect(stat.mode & 0o7777).toBe(asset.mode);
				expect(await readFile(path)).toEqual(asset.bytes);
			}
		} finally {
			await rm(stage.directory, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform !== "linux")("keeps staged directories private and readable under a restrictive umask", async () => {
		const { manifest, assets } = testBundle();
		const bytes = bundleBytes(manifest);
		const previous = process.umask(0o400);
		let directory: string | undefined;
		try {
			const stage = await prepareLocalBundle(bytes, assets, {
				bundleVersion: manifest.bundleVersion, manifestSha256: bundleSha256(bytes),
			});
			directory = stage.directory;
			for (const path of ["guest", "guest/opt", "guest/opt/helper", "host"]) {
				expect((await lstat(join(directory, path))).mode & 0o7777).toBe(0o700);
			}
		} finally {
			process.umask(previous);
			if (directory) await rm(directory, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform !== "linux")("keeps independently selected versions side by side", async () => {
		const { manifest, assets } = testBundle();
		const firstBytes = bundleBytes(manifest);
		const secondVersion = "0.0.2";
		const secondBytes = bundleBytes({
			...manifest, bundleVersion: secondVersion,
			sources: manifest.sources.map((source) => ({ ...source, version: secondVersion })),
		});
		const first = await prepareLocalBundle(firstBytes, assets, {
			bundleVersion: manifest.bundleVersion, manifestSha256: bundleSha256(firstBytes),
		});
		try {
			const second = await prepareLocalBundle(secondBytes, assets, {
				bundleVersion: secondVersion, manifestSha256: bundleSha256(secondBytes),
			});
			try {
				expect(second.directory).not.toBe(first.directory);
				expect(await readFile(join(first.directory, "manifest.json"))).toEqual(firstBytes);
				expect(await readFile(join(second.directory, "manifest.json"))).toEqual(secondBytes);
			} finally {
				await rm(second.directory, { recursive: true, force: true });
			}
		} finally {
			await rm(first.directory, { recursive: true, force: true });
		}
	});

	it("refuses invalid selection and material before allocating staging", async () => {
		const { manifest, assets } = testBundle();
		const bytes = bundleBytes(manifest);
		const selection = { bundleVersion: manifest.bundleVersion, manifestSha256: bundleSha256(bytes) };
		const [first, ...rest] = assets;
		const createStage = vi.spyOn(stagingFs, "mkdtemp");
		try {
			await expect(prepareLocalBundle(bytes, assets, { ...selection, bundleVersion: "0.0.2" }))
				.rejects.toThrow(/explicit selection/);
			await expect(prepareLocalBundle(bytes, assets, { ...selection, manifestSha256: "0".repeat(64) }))
				.rejects.toThrow(/manifestSha256/);
			for (const [file, reason] of [
				[{ ...manifest.files[0]!, path: "guest/../../outside" }, /unsafe path/],
				[{ ...manifest.files[0]!, size: 256 * 1024 * 1024 + 1 }, /file size/],
			] as const) {
				const changed = bundleBytes({ ...manifest, files: [file, ...manifest.files.slice(1)] });
				await expect(prepareLocalBundle(changed, assets, { ...selection, manifestSha256: bundleSha256(changed) }))
					.rejects.toThrow(reason);
			}
			for (const [observed, reason] of [
				[rest, /inventory count/],
				[[{ ...first!, path: "../outside" }, ...rest], /unexpected/],
				[[{ ...first!, bytes: undefined }, ...rest], /file observation/],
				[[{ ...first!, bytes: Buffer.alloc(first!.bytes.length) }, ...rest], /file SHA-256/],
				...["symlink", "hardlink", "fifo", "directory"].map((kind) =>
					[[{ ...first!, kind }, ...rest], /file observation/] as const),
			] as const) {
				await expect(prepareLocalBundle(bytes, observed as typeof assets, selection)).rejects.toThrow(reason);
			}
			const longerBytes = Buffer.concat([first!.bytes, Buffer.from("x")]);
			Object.defineProperty(longerBytes, "byteLength", { value: first!.bytes.length });
			const wrongSize = bundleBytes({
				...manifest, files: [
					{ ...manifest.files[0]!, sha256: bundleSha256(longerBytes) },
					...manifest.files.slice(1),
				],
			});
			const preparation = prepareLocalBundle(wrongSize, [{ ...first!, bytes: longerBytes }, ...rest], {
				...selection, manifestSha256: bundleSha256(wrongSize),
			});
			await expect(preparation.then(async (stage) => {
				await rm(stage.directory, { recursive: true, force: true });
			})).rejects.toThrow(/file size/);
			expect(createStage).not.toHaveBeenCalled();
		} finally {
			createStage.mockRestore();
		}
	});

	it.skipIf(process.platform !== "linux").each(["guest/bin/sh", "manifest.json"])("discards staging when interrupted while opening %s", async (interruptedPath) => {
		const { manifest, assets } = testBundle();
		const bytes = bundleBytes(manifest);
		const selection = { bundleVersion: manifest.bundleVersion, manifestSha256: bundleSha256(bytes) };
		const interruption = new AbortController();
		const reason = new Error("synthetic staging interruption");
		const originalOpen = stagingFs.open;
		let directory: string | undefined;
		let retained: Buffer | undefined;
		const open = vi.spyOn(stagingFs, "open").mockImplementation(async (path, flags, mode) => {
			if (typeof path === "string" && path.endsWith("/" + interruptedPath)) {
				directory = path.slice(0, -interruptedPath.length - 1);
				retained = await readFile(join(directory, "guest/bin/node"));
				interruption.abort(reason);
			}
			return originalOpen(path, flags, mode);
		});
		try {
			await expect(prepareLocalBundle(bytes, assets, selection, interruption.signal)).rejects.toBe(reason);
			expect(retained).toEqual(assets[0]!.bytes);
			expect(directory).toBeDefined();
			await expect(lstat(directory!)).rejects.toMatchObject({ code: "ENOENT" });
		} finally {
			open.mockRestore();
			if (directory) await rm(directory, { recursive: true, force: true });
		}
	});
});

const TAR_BLOCK = 512;

function tarHeader(path: string, size: number, mode = 0o644, type = "0") {
	const header = Buffer.alloc(TAR_BLOCK);
	const octal = (value: number, offset: number, width: number) =>
		header.write(value.toString(8).padStart(width - 1, "0") + "\0", offset, width, "ascii");
	const split = path.length > 100 ? path.lastIndexOf("/") : -1;
	if (split !== -1) header.write(path.slice(0, split), 345, 155, "latin1");
	header.write(path.slice(split + 1), 0, 100, "latin1");
	octal(mode, 100, 8);
	octal(0, 108, 8);
	octal(0, 116, 8);
	octal(size, 124, 12);
	octal(0, 136, 12);
	header.write(type, 156, 1, "ascii");
	header.write("ustar\0" + "00", 257, 8, "ascii");
	tarChecksum(header);
	return header;
}

function tarChecksum(header: Buffer) {
	header.fill(0x20, 148, 156);
	const checksum = header.reduce((sum, byte) => sum + byte, 0);
	header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
}

function tarEntry(path: string, bytes: Buffer, mode = 0o644) {
	return Buffer.concat([tarHeader(path, bytes.length, mode), bytes,
		Buffer.alloc((TAR_BLOCK - bytes.length % TAR_BLOCK) % TAR_BLOCK)]);
}

function archiveBundle() {
	const { manifest, assets } = testBundle();
	const bytes = bundleBytes(manifest);
	const selection = { bundleVersion: manifest.bundleVersion, manifestSha256: bundleSha256(bytes) };
	const manifestEntry = tarEntry("manifest.json", bytes);
	const payloads = assets.map(({ path, bytes, mode }) => tarEntry(path, bytes, mode));
	return { bytes, selection, manifestEntry, assets, payloads };
}

function tarArchive(...entries: Buffer[]) {
	return Buffer.concat([...entries, Buffer.alloc(2 * TAR_BLOCK)]);
}

const unsupportedSetupTestHost = process.platform !== "linux" || process.getuid?.() === 0;

describe.skipIf(unsupportedSetupTestHost)("D1 independent inventory measurement", () => {
	it("accepts matching reviewed trees and refuses identical omissions or substitutions", async () => {
		const packet = await readFile(new URL("../docs/engineering-plan/evidence/M1-P03.md", import.meta.url), "utf8");
		const measurement = packet.match(/^Independently measure both trees and compare the complete regular-file\n[^]*?^```bash\n([^]*?)^```$/m)?.[1];
		expect(measurement).toBeDefined();
		const { manifest, assets } = testBundle();
		const work = await mkdtemp(join(tmpdir(), "kit-d1-inventory-"));
		try {
			const review = join(work, "review");
			await mkdir(review, { mode: 0o700 });
			const variants = ["a", "b"];
			const tree = (variant: string) => join(work, `compose-${variant}`);
			const inventory = (variant: string) => join(review, `inventory-${variant}.tsv`);
			for (const variant of variants) {
				await writeFile(join(review, `member-map-${variant}.json`), JSON.stringify(manifest.files));
				for (const asset of assets) {
					const destination = join(tree(variant), asset.path);
					await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
					await writeFile(destination, asset.bytes);
					await chmod(destination, asset.mode);
				}
			}
			const measure = () => spawnSync("/bin/bash", [
				"--noprofile", "--norc", "-eu", "-o", "pipefail", "-o", "noclobber", "-c", measurement!,
			], { encoding: "utf8", env: { LC_ALL: "C", work, review } });
			const expected = manifest.files.map(({ path, mode, size, sha256 }) =>
				`${path}\t${mode.toString(8).padStart(4, "0")}\t${size}\t${sha256}\n`).sort().join("");
			const accepted = measure();
			expect(accepted.status, accepted.stderr).toBe(0);
			const assertRefused = async () => {
				const refused = measure();
				expect(refused.status).toBe(1);
				expect(refused.stderr).toMatch(/AssertionError\s*$/);
				expect(refused.stdout).toBe("");
				expect(await readFile(inventory("a"), "utf8")).toBe("");
				await expect(lstat(inventory("b"))).rejects.toMatchObject({ code: "ENOENT" });
			};
			const target = "guest/bin/test-tool";
			const original = Buffer.from(assets.find((asset) => asset.path === target)!.bytes);
			const substitute = Buffer.from(original);
			substitute.writeUInt8(original.readUInt8(0) ^ 1, 0);
			for (const variant of variants) {
				expect(await readFile(inventory(variant), "utf8")).toBe(expected);
				await rm(inventory(variant));
				const destination = join(tree(variant), target);
				const before = await lstat(destination);
				await writeFile(destination, substitute);
				const after = await lstat(destination);
				expect({ mode: after.mode, size: after.size }).toEqual({ mode: before.mode, size: before.size });
			}
			await assertRefused();
			await rm(inventory("a"));
			for (const variant of variants) {
				await rm(join(tree(variant), target));
			}
			await assertRefused();
		} finally {
			await rm(work, { recursive: true, force: true });
		}
	});
});

describe.skipIf(unsupportedSetupTestHost)("offline toolchain composer", () => {
	const composer = fileURLToPath(new URL("../sandbox/local/compose-toolchain.ts", import.meta.url));

	it("emits identical archives that the existing intake accepts", async () => {
		const { manifest, assets } = testBundle();
		const launcher = manifest.files.at(-1)!;
		const launcherBytes = assets.at(-1)!.bytes;
		const packed = gzipSync(tarArchive(...assets.slice(0, -1).map(({ bytes }, index) => tarEntry(`package/file-${index}`, bytes))));
		manifest.sources[0]!.sha256 = bundleSha256(packed);
		manifest.sources.unshift({
			...manifest.sources[0]!, id: "build-record", sha256: bundleSha256("signed build record"),
			uri: "https://bundle.example.invalid/build.json",
			evidence: { ...manifest.sources[0]!.evidence, method: "signed-build",
				uri: "https://bundle.example.invalid/build.sig" },
		});
		launcher.source = "build-record";
		await withArchive(packed, async (fd, directory) => {
			const selection = { bundleVersion: manifest.bundleVersion, abi: manifest.abi,
				inputs: [
					{ id: "test-source", file: "bundle.tar", kind: "tar-gzip", size: packed.length, sha256: bundleSha256(packed) },
					{ id: "raw-launcher", file: "launcher", kind: "raw", size: launcherBytes.length, sha256: launcher.sha256 },
				] };
			const map = manifest.files.map((entry, index) => entry === launcher
				? { ...entry, input: "raw-launcher", member: "." }
				: { ...entry, input: entry.source, member: `package/file-${index}` });
			await writeFile(join(directory, "launcher"), launcherBytes, { mode: 0o600 });
			await writeFile(join(directory, "input.json"), JSON.stringify(selection), { mode: 0o600 });
			await writeFile(join(directory, "map.json"), JSON.stringify(map), { mode: 0o600 });
			await writeFile(join(directory, "release.json"), JSON.stringify({
				releaseSource: manifest.releaseSource, sources: manifest.sources,
			}), { mode: 0o600 });
			const invoke = (args: string[], fault?: string) => {
				const preload = fault ? ["--import", "data:text/javascript," + encodeURIComponent(fault)] : [];
				return spawnSync(process.execPath, [...preload, composer, ...args], {
					encoding: "utf8", env: { LC_ALL: "C" }, timeout: 15_000,
				});
			};
			const run = (...args: string[]) => {
				const result = invoke(args);
				expect(result.stderr).toBe("");
				expect(result.status).toBe(0);
			};
			for (const variant of ["a", "b"]) {
				run("compose", "--input-plan", join(directory, "input.json"), "--inputs", directory, "--member-map",
					join(directory, "map.json"), "--output", join(directory, variant));
				const tree = join(directory, variant);
				const archive = join(directory, `${variant}.tar`);
				const emit = (output: string) => ["emit", "--input-plan", join(directory, "input.json"), "--tree", tree,
					"--member-map", join(directory, "map.json"), "--release-evidence", join(directory, "release.json"),
					"--archive", output];
				if (variant === "a") {
					const before = (await stagingFs.readdir(directory)).sort();
					const expectCleanRefusal = async (result: ReturnType<typeof invoke>, reason: RegExp, output: string) => {
						expect(result.status).toBe(1);
						expect(result.stderr).toMatch(reason);
						await expect(lstat(output)).rejects.toMatchObject({ code: "ENOENT" });
						expect((await stagingFs.readdir(tree)).sort()).toEqual(["guest", "host"]);
						expect((await stagingFs.readdir(directory)).sort()).toEqual(before);
					};
					const nestedArchive = join(tree, "guest", "bundle.tar");
					await expectCleanRefusal(invoke(emit(nestedArchive)), /archive output must be outside/, nestedArchive);

					const raw = selection.inputs[1]!;
					for (const stale of [
						{ ...raw, sha256: bundleSha256("another launcher") },
						{ ...raw, size: raw.size + 1 },
					]) {
						await writeFile(join(directory, "input.json"), JSON.stringify({ ...selection, inputs: [selection.inputs[0], stale] }));
						await expectCleanRefusal(invoke(emit(archive)), /raw projection does not match/, archive);
					}
					await writeFile(join(directory, "input.json"), JSON.stringify(selection));
					await writeFile(join(directory, "map.json"), JSON.stringify([
						...map.slice(0, -1), { ...map.at(-1), member: "different-member" },
					]));
					await expectCleanRefusal(invoke(emit(archive)), /raw projection does not match/, archive);
					await writeFile(join(directory, "map.json"), JSON.stringify(map));

					for (const signal of ["SIGINT", "SIGTERM"]) {
						const interrupt = `
							import fs from "node:fs/promises";
							import { syncBuiltinESMExports } from "node:module";
							const open = fs.open;
							fs.open = async (...args) => {
								const file = await open(...args);
								if (!args[0].endsWith("/bundle.tar")) return file;
								const write = file.write.bind(file);
								file.write = async (...args) => {
									const written = await write(...args);
									if (written.bytesWritten !== 512) throw new Error("expected the first archive block");
									await new Promise((resolve, reject) => {
										const timeout = setTimeout(() => reject(new Error("signal was not delivered")), 1000);
										process.once("${signal}", () => { clearTimeout(timeout); resolve(); });
										process.kill(process.pid, "${signal}");
									});
									return written;
								};
								return file;
							};
							syncBuiltinESMExports();
						`;
						await expectCleanRefusal(invoke(emit(archive), interrupt), new RegExp("interrupted by " + signal), archive);
					}

					const partialWrite = `
						import fs from "node:fs";
						import { syncBuiltinESMExports } from "node:module";
						const write = fs.writeFileSync;
						fs.writeFileSync = (path, bytes, options) => {
							if (!path.endsWith("/manifest.json")) return write(path, bytes, options);
							write(path, bytes.subarray(0, 12), options);
							throw new Error("synthetic partial manifest write");
						};
						syncBuiltinESMExports();
					`;
					await expectCleanRefusal(invoke(emit(archive), partialWrite), /synthetic partial manifest write/, archive);

					const scratchCleanup = `
						import fs from "node:fs";
						import { syncBuiltinESMExports } from "node:module";
						const remove = fs.rmSync;
						let failed = false;
						fs.rmSync = (path, options) => {
							if (!failed && path.includes("/.emit-")) {
								failed = true;
								throw new Error("synthetic scratch cleanup failure");
							}
							return remove(path, options);
						};
						syncBuiltinESMExports();
					`;
					await expectCleanRefusal(invoke(emit(archive), scratchCleanup), /synthetic scratch cleanup failure/, archive);

					await writeFile(archive, "existing archive", { flag: "wx", mode: 0o600 });
					const occupied = invoke(emit(archive));
					expect(occupied.status).toBe(1);
					expect(occupied.stderr).toMatch(/EEXIST/);
					expect(await readFile(archive, "utf8")).toBe("existing archive");
					expect((await stagingFs.readdir(tree)).sort()).toEqual(["guest", "host"]);
					await rm(archive);
				}
				run(...emit(archive));
				expect((await lstat(join(tree, "manifest.json"))).nlink).toBe(1);
			}
			const first = await readFile(join(directory, "a.tar"));
			expect(first).toEqual(await readFile(join(directory, "b.tar")));
			expect(first).toEqual(tarArchive(tarEntry("manifest.json", bundleBytes(manifest)),
				...assets.map(({ path, bytes, mode }) => tarEntry(path, bytes, mode))));
			await withArchive(first, async (archiveFd) => {
				const prepared = await prepareLocalBundleArchive(archiveFd, {
					bundleVersion: manifest.bundleVersion, manifestSha256: bundleSha256(bundleBytes(manifest)),
				});
				try {
					expect(await readFile(join(prepared.directory, "manifest.json"))).toEqual(bundleBytes(manifest));
				} finally {
					await rm(prepared.directory, { recursive: true, force: true });
				}
			});
		});
	});

	it("accepts only the reviewed legacy PAX keys and still rejects unsafe PAX paths", async () => {
		const record = (key: string, value: string) => {
			const body = ` ${key}=${value}\n`;
			for (let length = body.length + 1; ; length++) {
				if (String(length).length + body.length === length) return String(length) + body;
			}
		};
		for (const [metadata, failure] of [
			[record("NODETAR.depth", "1") + record("SCHILY.ino", "123"), undefined],
			[record("NODETAR.unreviewed", "1"), /unsupported PAX field/],
			[record("NODETAR.depth", "1") + record("path", "../escape"), /unsafe vendor path/],
		] as const) {
			const payload = Buffer.from(metadata);
			const packed = gzipSync(tarArchive(Buffer.concat([
				tarHeader("pax", payload.length, 0o644, "x"), payload, Buffer.alloc(TAR_BLOCK - payload.length),
			]), tarEntry("package/member", Buffer.from("content"))));
			await withArchive(packed, async (_fd, directory) => {
				const plan = join(directory, "input.json");
				await writeFile(plan, JSON.stringify({ bundleVersion: "0.0.1", abi: testBundle().manifest.abi, inputs: [
					{ id: "test-source", file: "bundle.tar", kind: "tar-gzip", size: packed.length, sha256: bundleSha256(packed) },
				] }), { mode: 0o600 });
				const result = spawnSync(process.execPath, [composer, "inspect", "--input-plan", plan, "--inputs", directory],
					{ encoding: "utf8", env: { LC_ALL: "C" } });
				if (failure) {
					expect(result.status).toBe(1);
					expect(result.stderr).toMatch(failure);
				} else {
					expect(result.stderr).toBe("");
					expect(result.status).toBe(0);
					expect(JSON.parse(result.stdout).inventory[0].path).toBe("package/member");
				}
			});
		}
	});

	it("accepts vendor timestamps in an empty ustar prefix and rejects ambiguous padding", async () => {
		const header = tarHeader("package/member", 0);
		header.write("15270440050\0".repeat(2), 476, 24, "ascii");
		tarChecksum(header);
		const invalid = Buffer.from(header);
		invalid[499] = 0x78;
		tarChecksum(invalid);
		const ambiguous = Buffer.from(header);
		ambiguous.write("package", 345, "ascii");
		tarChecksum(ambiguous);
		for (const [entry, accepted] of [[header, true], [invalid, false], [ambiguous, false]] as const) {
			const packed = gzipSync(tarArchive(entry));
			await withArchive(packed, async (_fd, directory) => {
				const plan = join(directory, "input.json");
				await writeFile(plan, JSON.stringify({ bundleVersion: "0.0.1", abi: testBundle().manifest.abi, inputs: [
					{ id: "test-source", file: "bundle.tar", kind: "tar-gzip", size: packed.length, sha256: bundleSha256(packed) },
				] }), { mode: 0o600 });
				const result = spawnSync(process.execPath, [composer, "inspect", "--input-plan", plan, "--inputs", directory],
					{ encoding: "utf8", env: { LC_ALL: "C" } });
				if (accepted) {
					expect(result.stderr).toBe("");
					expect(result.status).toBe(0);
					expect(JSON.parse(result.stdout).inventory[0].path).toBe("package/member");
				} else {
					expect(result.status).toBe(1);
					expect(result.stderr).toMatch(/nonzero bytes after tar text terminator/);
				}
			});
		}
	});

	it.each([
		{ listed: false, value: "content", mode: 0o644, failure: /unsafe vendor path/ },
		{ listed: true, value: "content", mode: 0o644, failure: undefined },
		{ listed: true, value: "changed", mode: 0o644, failure: /legacy duplicate does not match/ },
		{ listed: true, value: "content", mode: 0o755, failure: /legacy duplicate does not match/ },
	])("checks the legacy duplicate's archive pin, bytes and mode ($listed, $value, $mode)", async ({
		listed, value, mode, failure,
	}) => {
		const canonical = Buffer.from("content");
		const packed = gzipSync(tarArchive(
			tarEntry("package/./dist/index.js", Buffer.from(value), mode),
			tarEntry("package/dist/index.js", canonical),
		));
		const pin = bundleSha256(packed);
		await withArchive(packed, async (_fd, directory) => {
			const plan = join(directory, "input.json");
			await writeFile(plan, JSON.stringify({ bundleVersion: "0.0.1", abi: testBundle().manifest.abi, inputs: [
				{ id: "test-source", file: "bundle.tar", kind: "tar-gzip", size: packed.length, sha256: pin },
			] }), { mode: 0o600 });
			// Substitute one allowlist slot in this process so a synthetic archive can exercise
			// the digest-gated branch without vendoring either upstream tarball.
			const hook = `
				import { registerHooks } from "node:module";
				import { pathToFileURL } from "node:url";
				registerHooks({ load(url, context, nextLoad) {
					const result = nextLoad(url, context);
					if (url !== pathToFileURL(process.argv[1]).href) return result;
					const source = Buffer.from(result.source).toString();
					const reviewedPin = "7dd4a61668a9a4e8d4e903f1a254f94d53dafd3f316f2b9b597c5ad8c79cb57e";
					if (source.split(reviewedPin).length !== 2) throw new Error("Expected one reviewed archive pin");
					return { ...result, source: source.replace(reviewedPin, ${JSON.stringify(pin)}) };
				} });
			`;
			const flags = listed ? ["--import", "data:text/javascript," + encodeURIComponent(hook)] : [];
			const result = spawnSync(process.execPath, [...flags, composer, "inspect", "--input-plan", plan, "--inputs", directory],
				{ encoding: "utf8", env: { LC_ALL: "C" } });
			if (failure) {
				expect(result.status, result.stderr).toBe(1);
				expect(result.stderr).toMatch(failure);
				expect(result.stdout).toBe("");
			} else {
				expect(result.status, result.stderr).toBe(0);
				expect(result.stderr).toBe("");
				expect(JSON.parse(result.stdout).inventory).toEqual([
					expect.objectContaining({ path: "package/dist/index.js", mode: 0o644, sha256: bundleSha256(canonical) }),
				]);
			}
		});
	});

	it("refuses concatenation and unsafe discarded entries without leaving eligible output", async () => {
		const bytes = Buffer.from("synthetic");
		const good = gzipSync(tarArchive(tarEntry("package/member", bytes)));
		const cases = [
			Buffer.concat([good, good]),
			gzipSync(tarArchive(tarEntry("package/member", bytes), tarEntry("../escape", bytes))),
			gzipSync(tarArchive(tarEntry("package/member", bytes), tarEntry("package/member", bytes))),
			gzipSync(tarArchive(tarEntry("package/member", bytes), tarEntry("package/member/child", bytes))),
			gzipSync(tarArchive(tarEntry("package/member/child", bytes), tarEntry("package/member", bytes))),
		];
		for (const packed of cases) {
			await withArchive(packed, async (_fd, directory) => {
				const plan = join(directory, "input.json");
				const map = join(directory, "map.json");
				const output = join(directory, "projected");
				await writeFile(plan, JSON.stringify({ bundleVersion: "0.0.1", abi: testBundle().manifest.abi, inputs: [
					{ id: "test-source", file: "bundle.tar", kind: "tar-gzip", size: packed.length, sha256: bundleSha256(packed) },
				] }), { mode: 0o600 });
				await writeFile(map, JSON.stringify([{ path: "host/launcher", role: "launcher", input: "test-source", source: "test-source",
					mode: 0o755, size: bytes.length, sha256: bundleSha256(bytes), member: "package/member" }]), { mode: 0o600 });
				const result = spawnSync(process.execPath, [composer, "project", "--input-plan", plan, "--inputs", directory,
					"--member-map", map, "--output", output], { encoding: "utf8", env: { LC_ALL: "C" } });
				expect(result.status).toBe(1);
				expect(result.stderr).toMatch(/extra compressed streams|unsafe vendor path|duplicate vendor tar member|non-directory ancestor/);
				await expect(lstat(output)).rejects.toMatchObject({ code: "ENOENT" });
				await expect(lstat(join(directory, "escape"))).rejects.toMatchObject({ code: "ENOENT" });
			});
		}
	});

	it("refuses an incomplete final inventory before allocating a composition", async () => {
		const bytes = Buffer.from("launcher");
		await withArchive(bytes, async (_fd, directory) => {
			const path = join(directory, "plan.json");
			const map = join(directory, "map.json");
			const output = join(directory, "out");
			const pin = bundleSha256(bytes);
			await writeFile(path, JSON.stringify({ bundleVersion: "1.0.0", abi: testBundle().manifest.abi,
				inputs: [{ id: "raw-launcher", file: "bundle.tar", kind: "raw", size: bytes.length, sha256: pin }] }), { mode: 0o600 });
			await writeFile(map, JSON.stringify([{ path: "host/launcher", role: "launcher", source: "raw-launcher",
				input: "raw-launcher", member: ".", mode: 0o755, size: bytes.length, sha256: pin }]), { mode: 0o600 });
			const result = spawnSync(process.execPath, [composer, "compose", "--input-plan", path, "--inputs", directory,
				"--member-map", map, "--output", output], { encoding: "utf8", env: { LC_ALL: "C" } });
			expect(result.status).toBe(1);
			expect(result.stderr).toMatch(/requires exactly one bwrap/);
			await expect(lstat(output)).rejects.toMatchObject({ code: "ENOENT" });
		});
	});

	it("projects a candidate-sized member map larger than a manifest", async () => {
		const bytes = Buffer.from("x");
		const member = "package/" + "vendor".repeat(19);
		const packed = gzipSync(tarArchive(tarEntry("package/member", bytes)));
		await withArchive(packed, async (_fd, directory) => {
			const path = join(directory, "plan.json");
			const map = join(directory, "map.json");
			const output = join(directory, "out");
			await writeFile(path, JSON.stringify({ bundleVersion: "1.0.0", abi: testBundle().manifest.abi,
				inputs: [{ id: "test-source", file: "bundle.tar", kind: "tar-gzip", size: packed.length, sha256: bundleSha256(packed) }] }), { mode: 0o600 });
			const files = Array.from({ length: 12388 }, (_, index) => ({
				path: "node_modules/" + "a".repeat(115) + "/" + index + ".js", input: "test-source",
				source: "test-source", role: "dependency", member: "package/member",
				size: 1, mode: 0o644, sha256: bundleSha256(bytes), lockfile: "guest/opt/kit/" + member,
			}));
			const mapBytes = JSON.stringify(files);
			expect(mapBytes.length).toBeGreaterThan(4 * 1024 * 1024);
			await writeFile(map, mapBytes, { mode: 0o600 });
			const result = spawnSync(process.execPath, [composer, "project", "--input-plan", path, "--inputs", directory,
				"--member-map", map, "--output", output], { encoding: "utf8", env: { LC_ALL: "C" }, timeout: 20_000 });
			expect(result.stderr).toBe("");
			expect(result.status).toBe(0);
			expect(await readFile(join(output, files.at(-1)!.path))).toEqual(bytes);
		});
	}, 30_000);

	it("refuses a complete archive with one member above the vendor count cap", async () => {
		const entries = Array.from({ length: 32769 }, (_, index) => tarEntry("package/file-" + index, Buffer.alloc(0)));
		const packed = gzipSync(tarArchive(...entries));
		await withArchive(packed, async (_fd, directory) => {
			const path = join(directory, "plan.json");
			await writeFile(path, JSON.stringify({ bundleVersion: "1.0.0", abi: testBundle().manifest.abi,
				inputs: [{ id: "test-source", file: "bundle.tar", kind: "tar-gzip", size: packed.length, sha256: bundleSha256(packed) }] }),
			{ mode: 0o600 });
			const result = spawnSync(process.execPath, [composer, "inspect", "--input-plan", path, "--inputs", directory],
				{ encoding: "utf8", env: { LC_ALL: "C" } });
			expect(result.status).toBe(1);
			expect(result.stderr).toMatch(/member-count cap/);
			expect(result.stdout).toBe("");
		});
	}, 30_000);

	it.skipIf(!archiveFs.existsSync("/usr/bin/python3.10"))("reads one complete XZ stream and a bounded Debian archive, resolving a reviewed alias", async () => {
		const file = Buffer.from("verified synthetic member");
		const alias = tarHeader("./usr/bin/tool", 0, 0o755, "2");
		alias.write("../lib/real-tool", 157, "ascii");
		tarChecksum(alias);
		const data = tarArchive(alias, tarEntry("./usr/lib/real-tool", file));
		const xz = spawnSync("/usr/bin/python3.10", ["-I", "-B", "-S", "-c",
			"import lzma,sys; sys.stdout.buffer.write(lzma.compress(sys.stdin.buffer.read()))"], { input: data });
		expect(xz.status).toBe(0);
		function arMember(name: string, payload: Buffer) {
			return Buffer.concat([Buffer.from(name.padEnd(16) + "0".padEnd(12) + "0".padEnd(6) + "0".padEnd(6) +
				"100644".padEnd(8) + String(payload.length).padEnd(10) + "`\n"), payload, Buffer.from(payload.length % 2 ? "\n" : "")]);
		}
		const control = zstdCompressSync(tarArchive(tarEntry("./postinst", Buffer.from("exit 90\n"))));
		const deb = (payload: Buffer) => Buffer.concat([Buffer.from("!<arch>\n"),
			arMember("debian-binary", Buffer.from("2.0\n")), arMember("control.tar.zst", control), arMember("data.tar.zst", payload)]);
		for (const item of [
			{ kind: "tar-xz", payload: xz.stdout, accepted: true },
			{ kind: "deb", payload: deb(zstdCompressSync(data)), accepted: true },
			{ kind: "tar-xz", payload: Buffer.concat([xz.stdout, xz.stdout]), accepted: false },
			{ kind: "deb", payload: deb(Buffer.concat([zstdCompressSync(data), zstdCompressSync(data)])), accepted: false },
		]) {
			await withArchive(item.payload, async (_fd, directory) => {
				const plan = join(directory, "input.json");
				const map = join(directory, "map.json");
				const output = join(directory, "projected");
				await writeFile(plan, JSON.stringify({ bundleVersion: "0.0.1", abi: testBundle().manifest.abi, inputs: [
					{ id: "test-source", file: "bundle.tar", kind: item.kind, size: item.payload.length, sha256: bundleSha256(item.payload) },
				] }), { mode: 0o600 });
				await writeFile(map, JSON.stringify([{ path: "guest/usr/bin/tool", role: "utility", input: "test-source",
					source: "test-source", mode: 0o755, size: file.length, sha256: bundleSha256(file), member: "usr/bin/tool",
					resolvedMember: "usr/lib/real-tool" }]), { mode: 0o600 });
				const result = spawnSync(process.execPath, [composer, "project", "--input-plan", plan, "--inputs", directory,
					"--member-map", map, "--output", output], { encoding: "utf8", env: { LC_ALL: "C" } });
				if (item.accepted) {
					expect(result.stderr).toBe("");
					expect(result.status).toBe(0);
					expect(await readFile(join(output, "guest", "usr", "bin", "tool"))).toEqual(file);
					expect(await stagingFs.readdir(output)).toEqual(["guest"]);
				} else {
					expect(result.status).toBe(1);
					expect(result.stderr).toMatch(/xz stream|extra frames/);
					await expect(lstat(output)).rejects.toMatchObject({ code: "ENOENT" });
				}
			});
		}
	});
});

const fixtureBuilder = fileURLToPath(new URL("../sandbox/local/make-fixture-rootfs.sh", import.meta.url));

function fixtureBundle() {
	const { manifest, assets } = testBundle();
	const nodes = new Map([
		["guest/bin/node", "guest/opt/kit/bin/node"],
		["guest/opt/helper/main.js", "guest/opt/kit/helper/main.js"],
		["guest/opt/helper/support.js", "guest/opt/kit/helper/support.js"],
	]);
	const lockfile = "guest/opt/kit/package-lock.json";
	const dependency = "guest/opt/kit/node_modules/test/index.js";
	const files = [
		...manifest.files.map((file) => ({ ...file, path: nodes.get(file.path) ?? file.path })),
		{ path: lockfile, role: "lockfile", mode: 0o644, source: "test-source" },
		{ path: dependency, role: "dependency", mode: 0o644, source: "test-source", lockfile },
	].sort((a, b) => a.path < b.path ? -1 : 1);
	const observations = [
		...assets.map((asset) => ({ ...asset, path: nodes.get(asset.path) ?? asset.path })),
		...[
			{ path: lockfile, bytes: Buffer.from('{"synthetic":true}\n') },
			{ path: dependency, bytes: Buffer.from("synthetic prebuilt dependency\n") },
		].map((asset) => ({ ...asset, kind: "file" as const, mode: 0o644 })),
	];
	const bytes = bundleBytes({
		...manifest,
		files: files.map((file) => {
			const asset = observations.find(({ path }) => path === file.path)!;
			return { ...file, size: asset.bytes.length, sha256: bundleSha256(asset.bytes) };
		}),
	});
	return { bytes, assets: observations, selection: { bundleVersion: manifest.bundleVersion, manifestSha256: bundleSha256(bytes) } };
}

function expectedFixtureInventory(assets: ReturnType<typeof fixtureBundle>["assets"]) {
	const directories = new Set(["."]);
	const rows = assets.filter(({ path }) => path.startsWith("guest/")).map(({ path, mode, bytes }) => {
		const name = path.slice("guest/".length);
		for (let parent = dirname(name); parent !== "."; parent = dirname(parent)) directories.add(parent);
		return [name, mode, bytes.length, bundleSha256(bytes)];
	});
	return [...rows, ...Array.from(directories, (name) => [name, 0o700])]
		.sort(([a], [b]) => a! < b! ? -1 : 1);
}

async function observeFixture(root: string) {
	const rows: Array<[string, number, ...([] | [number, string])]> = [];
	async function visit(name: string) {
		const path = join(root, name);
		const stat = await lstat(path);
		const mode = stat.mode & 0o7777;
		if (stat.isDirectory()) {
			rows.push([name, mode]);
			for (const child of await readdir(path)) await visit(join(name, child));
		} else {
			expect(stat.isFile()).toBe(true);
			expect(stat.nlink).toBe(1);
			const bytes = await readFile(path);
			rows.push([name, mode, bytes.length, bundleSha256(bytes)]);
		}
	}
	await visit(".");
	return rows.sort(([a], [b]) => a < b ? -1 : 1);
}

const publisherCompiler = "/usr/bin/x86_64-linux-gnu-gcc-11";
const publisherSource = fileURLToPath(new URL("../sandbox/local/install-toolchain.c", import.meta.url));
const publisherPrerequisites = [publisherCompiler, "/usr/include/openssl/evp.h", "/usr/lib/x86_64-linux-gnu/libcrypto.so"];

describe.skipIf(unsupportedSetupTestHost || !publisherPrerequisites.every(archiveFs.existsSync))("native offline publisher", () => {
	let tools: string;
	let binary: string;
	let node: string;
	let nodeHash: string;
	let verifier: string;
	let verifierHash: string;

	beforeAll(async () => {
		tools = await mkdtemp("/tmp/kit-install-test-tools-");
		binary = join(tools, "install-toolchain");
		const build = spawnSync(publisherCompiler, [
			"-B/usr/bin/", "-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", "-fPIE", "-pie", "-fuse-ld=bfd",
			"-fno-use-linker-plugin", "-DKIT_INSTALL_TEST_FAULTS",
			"-o", binary, publisherSource, "-lcrypto",
		], { env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, encoding: "utf8" });
		expect(build.stderr).toBe("");
		expect(build.status).toBe(0);
		node = join(tools, "node");
		await copyFile(process.execPath, node, archiveFs.constants.COPYFILE_FICLONE);
		await chmod(node, 0o755);
		nodeHash = bundleSha256(await readFile(node));
		verifier = join(tools, "verifier.mjs");
		const bundled = buildSync({
			entryPoints: [fileURLToPath(new URL("../sandbox/local/compose-toolchain.ts", import.meta.url))],
			outfile: verifier, bundle: true, format: "esm", platform: "node", metafile: true,
		});
		expect(Object.values(bundled.metafile.outputs).flatMap((output) => output.imports)
			.every((item) => item.external && item.path.startsWith("node:"))).toBe(true);
		await chmod(verifier, 0o600);
		verifierHash = bundleSha256(await readFile(verifier));
	}, 30_000);

	afterAll(async () => {
		if (tools) await rm(tools, { recursive: true, force: true });
	});

	async function withPublisher(run: (fixture: {
		parent: string; stage: string; selection: ReturnType<typeof archiveBundle>["selection"];
		receipt: string; command: (args: string[], fault?: string, env?: NodeJS.ProcessEnv) => ReturnType<typeof spawnSync<string>>;
		argumentsFor: (command: string) => string[];
	}) => Promise<void>, bundle: Pick<ReturnType<typeof archiveBundle>, "bytes" | "assets" | "selection"> = archiveBundle()) {
		const parent = await mkdtemp("/tmp/kit-install-test-destination-");
		const { bytes, assets, selection } = bundle;
		const result = await prepareLocalBundle(bytes, assets, selection);
		try {
			const receipt = join(parent, "wrapper-receipt.json");
			await writeFile(receipt, JSON.stringify(result) + "\n", { mode: 0o600 });
			const argumentsFor = (command: string) => [
				command, parent, selection.bundleVersion, selection.manifestSha256, node, nodeHash, verifier, verifierHash,
				...(command === "publish" ? [receipt] : []),
			];
			await run({
				parent, stage: result.directory, selection, receipt, argumentsFor,
				command: (args, fault, env) => spawnSync(binary, args, {
					encoding: "utf8", env: { LC_ALL: "C", ...(fault ? { KIT_INSTALL_TEST_STOP: fault } : {}), ...env }, timeout: 15_000,
				}),
			});
		} finally {
			await rm(parent, { recursive: true, force: true });
			await rm(result.directory, { recursive: true, force: true });
		}
	}

	type Fixture = {
		parent: string; output: string; lock: string; assets: ReturnType<typeof fixtureBundle>["assets"];
		pins: { schemaVersion: number; selection: { bundleVersion: string; manifestSha256: string; nodeVersion: string; inventorySha256: string } };
		build: (out?: string, options?: { lockDigest?: string; manifestDigest?: string; preload?: string; failCompletionSync?: boolean }) => ReturnType<typeof spawnSync<string>>;
		recover: () => ReturnType<typeof spawnSync<string>>;
	};

	async function withFixture(run: (fixture: Fixture) => Promise<void>, bundle = fixtureBundle(), interruptInstall?: string) {
		await withPublisher(async ({ parent, selection, argumentsFor, command }) => {
			const installed = command(argumentsFor("publish"), interruptInstall);
			expect(installed.status, installed.stderr).toBe(interruptInstall ? 86 : 0);
			const lock = join(parent, "fixture-assets.lock.json");
			const pins = { schemaVersion: 1, selection: {
				...selection, nodeVersion: "0.0.1", inventorySha256: bundleSha256(bundleBytes(expectedFixtureInventory(bundle.assets))),
			} };
			const pinBytes = bundleBytes(pins);
			await writeFile(lock, pinBytes, { mode: 0o600 });
			const output = await mkdtemp("/tmp/kit-fixture-test-output-");
			try {
				const build: Fixture["build"] = (out = output, options = {}) => {
					const digest = options.manifestDigest ?? selection.manifestSha256;
					const lockDigest = options.lockDigest ?? bundleSha256(pinBytes);
					const processOptions = {
						cwd: out, encoding: "utf8" as const, timeout: 15_000,
						env: { PATH: "/no-tools", NODE_OPTIONS: "--invalid-option", BASH_ENV: "/wrong", KIT_FIXTURE: "/wrong" },
					};
					let builderScript = verifier;
					let builderHash = verifierHash;
					if (options.preload) {
						// Pin a test-only bundled builder with a built-in fault injector.
						const preload = "data:text/javascript;base64," + Buffer.from(options.preload).toString("base64");
						const script = Buffer.concat([Buffer.from(`import "${preload}";\n`), archiveFs.readFileSync(verifier)]);
						builderHash = bundleSha256(script);
						builderScript = join(tools, "fixture-" + builderHash + ".mjs");
						if (!archiveFs.existsSync(builderScript)) archiveFs.writeFileSync(builderScript, script, { mode: 0o600, flag: "wx" });
					}
					const args = [parent, selection.bundleVersion, digest, node, nodeHash, builderScript, builderHash, lock, lockDigest, out];
					if (options.failCompletionSync) return command(["fixture", ...args], undefined, { KIT_INSTALL_TEST_FAIL_COMPLETION_SYNC: "1" });
					return spawnSync(fixtureBuilder, [binary, ...args], processOptions);
				};
				await run({ parent, output, lock, assets: bundle.assets, pins, build,
					recover: () => command(argumentsFor("recover")) });
			} finally {
				await rm(output, { recursive: true, force: true });
			}
		}, bundle);
	}

	async function expectFixtureRefusal(output: string, result: ReturnType<Fixture["build"]>, diagnostic: RegExp) {
		expect(result.status, result.stderr || result.error?.message).toBe(1);
		expect(result.stdout).toBe("");
		expect(result.stderr).toMatch(diagnostic);
		expect(await readdir(output)).toEqual([]);
	}

	it("builds two independent identical rootfs inventories from an installed synthetic closure", async () => {
		await withFixture(async ({ output, assets, pins, build }) => {
			const builds = [];
			for (const run of ["one", "two"]) {
				const out = join(output, run);
				await mkdir(out, { mode: 0o700 });
				const built = build(out);
				expect(built.status, built.stderr || built.error?.message).toBe(0);
				expect(built.stderr).toBe("");
				const result = JSON.parse(built.stdout);
				expect(result).toEqual({ directory: expect.stringContaining(out + "/.fixture-"), selection: pins.selection });
				expect(await observeFixture(result.directory)).toEqual(expectedFixtureInventory(assets));
				for (const asset of assets.filter(({ path }) => path.startsWith("guest/"))) {
					expect(await readFile(join(result.directory, asset.path.slice(6)))).toEqual(asset.bytes);
				}
				builds.push(result.directory);
			}
			expect(builds[0]).not.toBe(builds[1]);
		});
	});

	it("measures the installed fixture on runtime admission and refuses substituted bytes or pins", async () => {
		const bundle = fixtureBundle();
		const manifest = parseLocalBundleManifest(bundle.bytes, bundle.selection);
		await withFixture(async ({ lock, pins, build }) => {
			const built = build();
			expect(built.status, built.stderr).toBe(0);
			const { directory } = JSON.parse(built.stdout);
			const pin = bundleSha256(bundleBytes(pins));
			const verify = (lockDigest = pin) => verifyLocalFixture(directory, manifest, bundle.selection.manifestSha256, lock, lockDigest);
			await expect(verify()).resolves.toMatchObject({ nodeVersion: "0.0.1" });
			await expect(verify("0".repeat(64))).rejects.toThrow(/lock digest/);
			const node = join(directory, "opt/kit/bin/node");
			const orig = await readFile(node);
			const changed = Buffer.from(orig);
			changed[0] ^= 0xff;
			await writeFile(node, changed);
			await expect(verify()).rejects.toThrow(/asset changed or differs/);
			await writeFile(node, orig);
			await writeFile(join(directory, "unexpected"), "extra");
			await expect(verify()).rejects.toThrow(/unexpected entry/);
		}, bundle);
	});

	it("refuses missing, unreviewed and mismatched fixture pins", async () => {
		await withFixture(async ({ output, lock, pins, build }) => {
			const wrong = "0".repeat(64);
			await expectFixtureRefusal(output, build(output, { lockDigest: wrong }), /lock digest mismatch/);
			await expectFixtureRefusal(output, build(output, { manifestDigest: wrong }), /mismatched transaction record/);
			await chmod(lock, 0o644);
			await expectFixtureRefusal(output, build(), /unsafe fixture asset lock mode/);
			await rm(lock);
			await expectFixtureRefusal(output, build(), /ENOENT/);
			for (const [selection, diagnostic] of [
				[null, /missing reviewed fixture asset pins/],
				[{ ...pins.selection, manifestSha256: wrong }, /mismatched fixture asset pins/],
				[{ ...pins.selection, inventorySha256: wrong }, /inventory pin mismatch/],
				[{ ...pins.selection, nodeVersion: "0.0.2" }, /pinned guest Node version/],
				[{ ...pins.selection, nodeVersion: undefined }, /invalid or mismatched fixture asset pins/],
			] as const) {
				const bytes = bundleBytes({ ...pins, selection });
				await writeFile(lock, bytes, { mode: 0o600 });
				await expectFixtureRefusal(output, build(output, { lockDigest: bundleSha256(bytes) }), diagnostic);
			}
		});
	});

	it("refuses unpublished, changed and substituted installations", async () => {
		await withFixture(async ({ parent, output, pins: { selection }, build }) => {
			const installed = join(parent, selection.bundleVersion);
			const receipt = join(parent, ".install-" + selection.bundleVersion, "receipt.json");
			await rename(receipt, receipt + ".held");
			await expectFixtureRefusal(output, build(), /installation receipt is missing/);
			await rename(receipt + ".held", receipt);
			const attempt = join(dirname(receipt), "attempt.json");
			await rename(attempt, attempt + ".held");
			await writeFile(attempt, "{}\n", { mode: 0o600 });
			await expectFixtureRefusal(output, build(), /inconsistent durable install records/);
			await rename(attempt + ".held", attempt);

			const lockfile = join(installed, "guest/opt/kit/package-lock.json");
			const original = await readFile(lockfile);
			await writeFile(lockfile, Buffer.alloc(original.length, 0x78));
			await expectFixtureRefusal(output, build(), /SHA-256 mismatch/);
			await writeFile(lockfile, original);
			await chmod(lockfile, 0o755);
			await expectFixtureRefusal(output, build(), /mode/);
			await chmod(lockfile, 0o644);
			await rename(lockfile, lockfile + ".held");
			await symlink(lockfile + ".held", lockfile);
			await expectFixtureRefusal(output, build(), /unsupported tree entry/);
			await rm(lockfile);
			await link(lockfile + ".held", lockfile);
			await expectFixtureRefusal(output, build(), /single-link/);
			await rm(lockfile);
			await rename(lockfile + ".held", lockfile);

			await rename(installed, installed + ".held");
			await cp(installed + ".held", installed, { recursive: true });
			await expectFixtureRefusal(output, build(), /recorded directory identity changed/);
		});
	});

	it("requires recovery when interrupted installation has no receipt", async () => {
		await withFixture(async ({ output, build, recover }) => {
			await expectFixtureRefusal(output, build(), /installation receipt is missing/);
			const recovered = recover();
			expect(recovered.status, recovered.stderr).toBe(0);
			const built = build();
			expect(built.status, built.stderr).toBe(0);
		}, fixtureBundle(), "before-receipt-link");
	});

	it("reconciles an install interrupted before its receipt was synced", async () => {
		await withFixture(async ({ output, build, assets }) => {
			await expectFixtureRefusal(output, build(output, { failCompletionSync: true }), /durability sync failed/);
			const built = build();
			expect(built.status, built.stderr).toBe(0);
			const { directory } = JSON.parse(built.stdout);
			expect(directory).toEqual(expect.stringContaining(output + "/.fixture-"));
			expect(await observeFixture(directory)).toEqual(expectedFixtureInventory(assets));
		}, fixtureBundle(), "before-receipt-sync");
	});

	it.each([
		{ path: "guest/bin/git", role: "utility", mode: 0o755, diagnostic: /Git tools are excluded/ },
		{ path: "guest/home/worker/.ssh/id_ed25519", role: "rootfs", mode: 0o644, diagnostic: /credential paths are excluded/ },
	])("refuses a reviewed bundle that includes $path", async ({ path, role, mode, diagnostic }) => {
		const bundle = fixtureBundle();
		const bytes = Buffer.from("synthetic excluded payload");
		const manifest = JSON.parse(bundle.bytes.toString());
		manifest.files.push({ path, role, mode, size: bytes.length, sha256: bundleSha256(bytes), source: "test-source" });
		manifest.files.sort((a: { path: string }, b: { path: string }) => a.path < b.path ? -1 : 1);
		bundle.assets.push({ path, kind: "file", mode, bytes });
		bundle.bytes = bundleBytes(manifest);
		bundle.selection.manifestSha256 = bundleSha256(bundle.bytes);
		await withFixture(async ({ output, build }) => {
			await expectFixtureRefusal(output, build(), diagnostic);
		}, bundle);
	});

	it("withholds the rootfs on staged corruption or interruption and permits a fresh retry", async () => {
		await withFixture(async ({ output, build }) => {
			const afterFirstWrite = (action: string) => `
				import fs from "node:fs";
				import { syncBuiltinESMExports } from "node:module";
				const write = fs.writeSync;
				let injected = false;
				fs.writeSync = (fd, bytes, ...args) => {
					const written = write(fd, bytes, ...args);
					if (fd > 2 && !injected && fs.readlinkSync("/proc/self/fd/" + fd).includes("/.fixture-")) {
						injected = true;
						${action}
					}
					return written;
				};
				syncBuiltinESMExports();
			`;
			for (const signal of ["SIGINT", "SIGTERM"]) {
				const preload = afterFirstWrite(`process.kill(process.pid, "${signal}");`);
				await expectFixtureRefusal(output, build(output, { preload }), new RegExp("interrupted by " + signal));
			}
			const corrupt = afterFirstWrite("write(fd, Buffer.from('!'), 0, 1, 0);");
			await expectFixtureRefusal(output, build(output, { preload: corrupt }), /staged fixture entry differs/);

			const killed = build(output, { preload: afterFirstWrite('process.kill(process.pid, "SIGKILL");') });
			expect(killed.signal).toBe("SIGKILL");
			expect(killed.stdout).toBe("");
			const residue = await readdir(output);
			expect(residue).toHaveLength(1);
			expect(residue[0]).toMatch(/^\.fixture-/);
			expect(await readdir(join(output, residue[0]!))).toEqual(["guest"]);
			const retry = build();
			expect(retry.status, retry.stderr).toBe(0);
			expect(JSON.parse(retry.stdout).directory).not.toContain(residue[0]!);
		});
	});

	it("preserves a foreign directory substituted at the private staging name", async () => {
		await withFixture(async ({ output, build }) => {
			const preload = `
				import fs from "node:fs";
				import { syncBuiltinESMExports } from "node:module";
				const mkdir = fs.mkdtempSync;
				fs.mkdtempSync = (...args) => {
					const stage = mkdir(...args);
					const open = fs.openSync;
					fs.openSync = (path, ...flags) => {
						const fd = open(path, ...flags);
						if (path === stage) {
							fs.openSync = open;
							syncBuiltinESMExports();
							fs.renameSync(stage, stage + "-original");
							fs.mkdirSync(stage, { mode: 0o700 });
							fs.writeFileSync(stage + "/sentinel", "foreign");
						}
						return fd;
					};
					syncBuiltinESMExports();
					return stage;
				};
				syncBuiltinESMExports();
			`;
			const result = build(output, { preload });
			expect(result.status, result.stderr).toBe(1);
			expect(result.stdout).toBe("");
			expect(result.stderr).toMatch(/stage was substituted/);
			const names = await readdir(output);
			expect(names).toHaveLength(2);
			const foreign = names.find((name) => !name.endsWith("-original"))!;
			expect(await readdir(join(output, foreign))).toEqual(["sentinel"]);
			expect(await readFile(join(output, foreign, "sentinel"), "utf8")).toBe("foreign");
			expect(await readdir(join(output, foreign + "-original"))).toEqual(["guest"]);
		});
	});

	it("withholds success when fixture publication or receipt delivery is interrupted", async () => {
		await withFixture(async ({ output, build }) => {
			const afterRename = (signal: string) => `
				import fs from "node:fs";
				import { syncBuiltinESMExports } from "node:module";
				const rename = fs.renameSync;
				fs.renameSync = (from, to) => {
					rename(from, to);
					if (to.endsWith("/rootfs")) process.kill(process.pid, "${signal}");
				};
				syncBuiltinESMExports();
			`;
			await expectFixtureRefusal(output, build(output, { preload: afterRename("SIGTERM") }), /interrupted by SIGTERM/);
			const failedReceipt = `
				import fs from "node:fs";
				import { syncBuiltinESMExports } from "node:module";
				const write = fs.writeSync;
				fs.writeSync = (fd, ...args) => {
					if (fd === 1) throw new Error("simulated receipt delivery failure");
					return write(fd, ...args);
				};
				syncBuiltinESMExports();
			`;
			await expectFixtureRefusal(output, build(output, { preload: failedReceipt }), /receipt delivery failure/);

			const killed = build(output, { preload: afterRename("SIGKILL") });
			expect(killed.signal).toBe("SIGKILL");
			expect(killed.stdout).toBe("");
			const residue = await readdir(output);
			expect(residue).toHaveLength(1);
			expect(await readdir(join(output, residue[0]!))).toEqual(["rootfs"]);
			const retried = build();
			expect(retried.status, retried.stderr).toBe(0);
			expect(JSON.parse(retried.stdout).directory).not.toContain(residue[0]!);
		});
	});

	it("preserves occupied files, directories and symlinks and refuses a substituted stage", async () => {
		await withPublisher(async ({ parent, stage, selection, argumentsFor, command }) => {
			const versionPath = join(parent, selection.bundleVersion);
			for (const occupy of [
				() => writeFile(versionPath, "sentinel"),
				() => mkdir(versionPath),
				() => symlink("/not-a-bundle", versionPath),
			]) {
				await occupy();
				const before = await lstat(versionPath);
				const refused = command(argumentsFor("publish"));
				expect(refused.status).toBe(1);
				expect(refused.stdout).toBe("");
				expect(refused.stderr).toMatch(/occupied destination/);
				expect((await lstat(versionPath)).ino).toBe(before.ino);
				await rm(versionPath, { recursive: true, force: true });
			}
			const payload = join(stage, "host", "bwrap");
			await rm(payload);
			await symlink("/etc/passwd", payload);
			expect(command(argumentsFor("publish")).stderr).toMatch(/inventory|tree entry/);
			await expect(lstat(versionPath)).rejects.toMatchObject({ code: "ENOENT" });
			await expect(lstat(join(parent, ".install-" + selection.bundleVersion, "intent.json"))).rejects.toMatchObject({ code: "ENOENT" });
		});
	}, 30_000);

	it("refuses malformed and mismatched preparation receipts before intent", async () => {
		await withPublisher(async ({ parent, receipt, selection, argumentsFor, command }) => {
			const original = await readFile(receipt, "utf8");
			for (const invalid of [original.trimEnd(), original.replace(selection.manifestSha256, "0".repeat(64))]) {
				await writeFile(receipt, invalid);
				const result = command(argumentsFor("publish"));
				expect(result.status).toBe(1);
				expect(result.stdout).toBe("");
				expect(result.stderr).toMatch(/invalid.*preparation receipt/);
			}
			await expect(lstat(join(parent, selection.bundleVersion))).rejects.toMatchObject({ code: "ENOENT" });
			await expect(lstat(join(parent, ".install-" + selection.bundleVersion, "intent.json"))).rejects.toMatchObject({ code: "ENOENT" });
		});
	});

	it("refuses a wrong verifier digest before creating transaction state", async () => {
		await withPublisher(async ({ parent, selection, argumentsFor, command }) => {
			const args = argumentsFor("publish");
			args[7] = "0".repeat(64);
			const result = command(args);
			expect(result.status).toBe(1);
			expect(result.stderr).toMatch(/setup tool pin changed/);
			await expect(lstat(join(parent, ".install-" + selection.bundleVersion))).rejects.toMatchObject({ code: "ENOENT" });
			await expect(lstat(join(parent, selection.bundleVersion))).rejects.toMatchObject({ code: "ENOENT" });
		});
	});

	it.each(["before-intent", "after-intent", "after-attempt", "after-rename", "after-parent-sync",
		"before-receipt-link", "before-receipt-sync", "after-receipt"])(
		"recovers only the authorized filesystem state after %s", async (phase) => {
			await withPublisher(async ({ parent, selection, argumentsFor, command }) => {
				const versionPath = join(parent, selection.bundleVersion);
				const interrupted = command(argumentsFor("publish"), phase);
				expect(interrupted.stderr).toBe("");
				expect(interrupted.status).toBe(86);
				const attemptedButAbsent = phase === "after-attempt";
				const result = command(argumentsFor("recover"));
				if (phase === "before-intent" || attemptedButAbsent) {
					expect(result.status).toBe(1);
					expect(result.stdout).toBe("");
					await expect(lstat(versionPath)).rejects.toMatchObject({ code: "ENOENT" });
					if (attemptedButAbsent) {
						expect(command(argumentsFor("publish")).status).toBe(1);
						await expect(lstat(versionPath)).rejects.toMatchObject({ code: "ENOENT" });
					}
					return;
				}
				expect(result.stderr).toBe("");
				expect(result.status).toBe(0);
				const receipt = join(parent, ".install-" + selection.bundleVersion, "receipt.json");
				expect(result.stdout).toBe(await readFile(receipt, "utf8"));
				expect(await readFile(join(versionPath, "manifest.json"))).toEqual(archiveBundle().bytes);
				await rename(versionPath, join(parent, "moved"));
				await cp(join(parent, "moved"), versionPath, { recursive: true });
				const substituted = command(argumentsFor("recover"));
				expect(substituted.status).toBe(1);
				expect(substituted.stdout).toBe("");
				expect(substituted.stderr).toMatch(/identity changed/);
			});
		}, 30_000,
	);

	it("recovers the same published directory after a receipt write fails", async () => {
		await withPublisher(async ({ parent, selection, argumentsFor, command }) => {
			const version = join(parent, selection.bundleVersion);
			const state = join(parent, ".install-" + selection.bundleVersion);
			const failed = command(argumentsFor("publish"), undefined, { KIT_INSTALL_TEST_FAIL_RECEIPT_WRITE: "1" });
			expect(failed.status).toBe(1);
			expect(failed.stdout).toBe("");
			expect(failed.stderr).toMatch(/write failed/);
			const published = await lstat(version, { bigint: true });
			const intent = await readFile(join(state, "attempt.json"), "utf8");
			await expect(lstat(join(state, "receipt.json"))).rejects.toMatchObject({ code: "ENOENT" });

			const recovered = command(argumentsFor("recover"));
			expect(recovered.status).toBe(0);
			expect(recovered.stderr).toBe("");
			expect(recovered.stdout).toBe(intent);
			expect(await readFile(join(state, "receipt.json"), "utf8")).toBe(intent);
			expect(await lstat(version, { bigint: true })).toMatchObject({
				dev: published.dev, ino: published.ino, birthtimeNs: published.birthtimeNs,
			});
		});
	});

	it("serializes competing publishers and returns one durable receipt", async () => {
		await withPublisher(async ({ parent, selection, argumentsFor }) => {
			function run() {
				return new Promise<{ code: number | null; output: string }>((resolve, reject) => {
					const child = spawn(binary, argumentsFor("publish"), { env: { LC_ALL: "C" } });
					let output = "";
					child.stdout.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
					child.on("error", reject);
					child.on("close", (code) => resolve({ code, output }));
				});
			}
			const [first, second] = await Promise.all([run(), run()]);
			expect(first.code).toBe(0);
			expect(second).toEqual(first);
			expect(first.output).toBe(await readFile(join(parent, ".install-" + selection.bundleVersion, "receipt.json"), "utf8"));
			expect((await stagingFs.readdir(parent)).filter((name) => name.startsWith(".stage-"))).toEqual([]);
		});
	}, 30_000);

	it.each(["destination", "sibling", "sibling bytes"])("refuses changed %s after the durable attempt and before rename", async (change) => {
		await withPublisher(async ({ parent, selection, argumentsFor, command }) => {
			const child = spawn(binary, argumentsFor("publish"), {
				env: { LC_ALL: "C", KIT_INSTALL_TEST_PAUSE: "after-attempt" },
			});
			const completed = new Promise<number | null>((resolve, reject) => {
				child.on("error", reject);
				child.on("close", resolve);
			});
			try {
				const statusFile = `/proc/${child.pid}/status`;
				const end = Date.now() + 10_000;
				for (;;) {
					if (/^State:\s+T/m.test(await readFile(statusFile, "utf8"))) break;
					if (Date.now() >= end) throw new Error("native synthetic publisher did not pause");
					await new Promise((resolve) => setTimeout(resolve, 20));
				}
				const occupied = join(parent, selection.bundleVersion);
				if (change === "destination") {
					await writeFile(occupied, "competing destination", { flag: "wx" });
				} else {
					const state = join(parent, ".install-" + selection.bundleVersion);
					const { sibling } = JSON.parse(await readFile(join(state, "intent.json"), "utf8"));
					if (change === "sibling") {
						await rename(join(parent, sibling), join(parent, "moved"));
						await cp(join(parent, "moved"), join(parent, sibling), { recursive: true });
					} else {
						await writeFile(join(parent, sibling, "host", "bwrap"), "changed staged bytes");
					}
				}
				expect(child.kill("SIGCONT")).toBe(true);
				expect(await completed).toBe(1);
				if (change === "destination") expect(await readFile(occupied, "utf8")).toBe("competing destination");
				else await expect(lstat(occupied)).rejects.toMatchObject({ code: "ENOENT" });
				expect(command(argumentsFor("recover")).status).toBe(1);
				await expect(lstat(join(parent, ".install-" + selection.bundleVersion, "receipt.json"))).rejects
					.toMatchObject({ code: "ENOENT" });
			} finally {
				if (child.exitCode === null && child.signalCode === null) {
					child.kill("SIGKILL");
					await completed;
				}
			}
		});
	}, 30_000);
});

async function withArchive(bytes: Buffer, run: (fd: number, directory: string) => Promise<void>) {
	const directory = await mkdtemp(join(tmpdir(), "kit-test-archive-"));
	try {
		const path = join(directory, "bundle.tar");
		await writeFile(path, bytes, { mode: 0o600 });
		const archive = await open(path, "r");
		try {
			await run(archive.fd, directory);
		} finally {
			await archive.close();
		}
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

describe("offline local bundle archive", () => {
	async function refuse(archive: Buffer, reason: RegExp, selection = archiveBundle().selection) {
		await withArchive(archive, async (fd, directory) => {
			const stage = vi.spyOn(stagingFs, "mkdtemp");
			try {
				await expect(prepareLocalBundleArchive(fd, selection)).rejects.toThrow(reason);
				expect(stage).not.toHaveBeenCalled();
				expect(await stagingFs.readdir(directory)).toEqual(["bundle.tar"]);
				expect(await readFile(join(directory, "bundle.tar"))).toEqual(archive);
			} finally {
				stage.mockRestore();
			}
		});
	}

	it.each(["../outside", "/outside", "guest//x", "guest/./x", "guest/.Git/x", "guest/x/", "guest/\\x"])(
		"refuses unsafe paths before staging (%s)", async (path) => {
			await refuse(tarArchive(tarHeader(path, 0)), /unsafe path/);
		},
	);

	it.each([
		["guest/bin/x", "guest/bin/x"],
		["guest/bin/x", "guest/bin/X"],
		["guest/Bin/x", "guest/bin/y"],
		["guest/bin", "guest/bin/x"],
		["guest/bin/x", "guest/bin"],
		["manifest.json", "manifest.json"],
	])("refuses colliding or duplicate paths (%s, %s)", async (first, second) => {
		await refuse(tarArchive(tarHeader(first, 0), tarHeader(second, 0)), /duplicate or colliding/);
	});

	it.each(["1", "2", "3", "4", "5", "6", "7", "x", "g", "L", "S"])(
		"refuses unsupported archive entry type %s", async (kind) => {
			await refuse(tarArchive(tarHeader("guest/file", 0, 0o644, kind)), /entry type or link/);
		},
	);

	it("refuses hidden link data, special modes and invalid header encodings", async () => {
		const link = tarHeader("guest/file", 0);
		link.write("outside", 157);
		tarChecksum(link);
		const numeric = tarHeader("guest/file", 0);
		numeric[124] = 0x80;
		tarChecksum(numeric);
		const text = tarHeader("guest/file", 0);
		text[20] = 0xff;
		tarChecksum(text);
		const checksum = tarHeader("guest/file", 0);
		checksum[0] = 0xff;
		for (const [header, reason] of [
			[link, /entry type or link/],
			[tarHeader("guest/file", 0, 0o4755), /file mode/],
			[numeric, /numeric field/],
			[text, /text field/],
			[checksum, /checksum/],
			[Buffer.alloc(TAR_BLOCK, 1), /ustar header/],
		] as const) await refuse(tarArchive(header), reason);
	});

	it("refuses truncated bodies, incomplete terminators, nonzero padding and trailing data", async () => {
		const body = tarEntry("guest/file", Buffer.from("data"));
		const complete = tarArchive(body);
		const badPadding = Buffer.from(complete);
		badPadding[TAR_BLOCK + 4] = 1;
		for (const [archive, reason] of [
			[complete.subarray(0, -1), /archive length/],
			[tarArchive(tarHeader("guest/file", 1024)), /truncated/],
			[complete.subarray(0, -TAR_BLOCK), /truncated/],
			[badPadding, /padding/],
			[Buffer.concat([complete, Buffer.alloc(TAR_BLOCK)]), /trailing data/],
			[Buffer.concat([complete.subarray(0, -TAR_BLOCK), Buffer.alloc(TAR_BLOCK, 1)]), /terminator/],
		] as const) await refuse(archive, reason);
	});

	it("checks archive, entry, manifest and file caps before materializing payloads", async () => {
		await refuse(tarArchive(tarHeader("manifest.json", 4 * 1024 ** 2 + 1)), /manifest size limit/);
		await refuse(tarArchive(tarHeader("guest/file", 256 * 1024 ** 2 + 1)), /file size limit/);
		const entries = Array.from({ length: 16_385 }, (_, index) => tarHeader("guest/file-" + index, 0));
		await refuse(tarArchive(...entries), /entry limit/);
		const fanout = Array.from({ length: 16_384 }, (_, index) => tarHeader(`guest/a${index}/b/c/d/file`, 0));
		await refuse(tarArchive(...fanout), /path count exceeds/);
	}, 15_000);

	it("refuses sparse archives that overflow aggregate or raw archive bytes", async () => {
		await withArchive(Buffer.alloc(0), async (fd, directory) => {
			const stage = vi.spyOn(stagingFs, "mkdtemp");
			const read = vi.spyOn(archiveFs, "read");
			const file = await open(join(directory, "bundle.tar"), "r+");
			try {
				const maxFile = 256 * 1024 ** 2;
				for (let i = 0; i < 9; i++) {
					await file.write(tarHeader("guest/file-" + i, i === 8 ? 1 : maxFile), 0, TAR_BLOCK, i * (maxFile + TAR_BLOCK));
				}
				await file.truncate(2 * 1024 ** 3 + 12 * TAR_BLOCK);
				await expect(prepareLocalBundleArchive(fd, archiveBundle().selection)).rejects.toThrow(/total size limit/);
				expect(read).toHaveBeenCalledTimes(9);
				read.mockClear();
				await file.truncate(3 * 1024 ** 3);
				await expect(prepareLocalBundleArchive(fd, archiveBundle().selection)).rejects.toThrow(/archive byte limit/);
				expect(read).not.toHaveBeenCalled();
				expect(stage).not.toHaveBeenCalled();
			} finally {
				await file.close();
				read.mockRestore();
				stage.mockRestore();
			}
		});
	});

	it("requires every pinned payload and refuses substituted bytes and selection", async () => {
		const { manifestEntry, payloads, selection, assets } = archiveBundle();
		const good = tarArchive(manifestEntry, ...payloads);
		await refuse(tarArchive(...payloads), /missing manifest/);
		await refuse(tarArchive(manifestEntry, ...payloads.slice(1)), /inventory count/);
		await refuse(tarArchive(manifestEntry, ...payloads, tarHeader("guest/extra", 0)), /inventory count/);
		const first = assets[0]!;
		await refuse(tarArchive(manifestEntry, tarEntry("guest/other", first.bytes, first.mode), ...payloads.slice(1)), /unexpected/);
		await refuse(tarArchive(manifestEntry, tarEntry(first.path, first.bytes), ...payloads.slice(1)), /file mode/);
		await refuse(tarArchive(manifestEntry, tarEntry(first.path, Buffer.alloc(0), first.mode), ...payloads.slice(1)), /file size/);
		const substitute = tarEntry(first.path, Buffer.alloc(first.bytes.length), first.mode);
		await refuse(tarArchive(manifestEntry, substitute, ...payloads.slice(1)), /file SHA-256/);
		await refuse(good, /explicit selection/, { ...selection, bundleVersion: "0.0.2" });
		await refuse(good, /manifestSha256/, { ...selection, manifestSha256: "0".repeat(64) });
	});

	it("interrupts a real archive read before preparing or writing", async () => {
		const { manifestEntry, payloads, selection } = archiveBundle();
		await withArchive(tarArchive(manifestEntry, ...payloads), async (fd, directory) => {
			const cancel = new AbortController();
			const reason = new Error("synthetic archive intake interruption");
			const original = archiveFs.read;
			const read = vi.spyOn(archiveFs, "read").mockImplementation((descriptor, buffer, offset, size, position, callback) =>
				original(descriptor, buffer, offset, size, position, (error, count, bytes) => {
					cancel.abort(reason);
					callback(error, count, bytes);
				}),
			);
			const stage = vi.spyOn(stagingFs, "mkdtemp");
			try {
				await expect(prepareLocalBundleArchive(fd, selection, cancel.signal)).rejects.toBe(reason);
				expect(read).toHaveBeenCalledTimes(1);
				expect(stage).not.toHaveBeenCalled();
				expect(await stagingFs.readdir(directory)).toEqual(["bundle.tar"]);
			} finally {
				read.mockRestore();
				stage.mockRestore();
			}
		});
	});

	it("refuses an archive whose metadata changes after a real read", async () => {
		const { manifestEntry, payloads, selection } = archiveBundle();
		await withArchive(tarArchive(manifestEntry, ...payloads), async (fd, directory) => {
			const original = archiveFs.read;
			const read = vi.spyOn(archiveFs, "read").mockImplementationOnce((descriptor, buffer, offset, size, position, callback) =>
				original(descriptor, buffer, offset, size, position, (error, count, bytes) => {
					utimes(join(directory, "bundle.tar"), 0, 0).then(
						() => callback(error, count, bytes),
						(failure) => callback(failure, count, bytes),
					);
				}),
			);
			const stage = vi.spyOn(stagingFs, "mkdtemp");
			try {
				await expect(prepareLocalBundleArchive(fd, selection)).rejects.toThrow(/changed during intake/);
				expect(stage).not.toHaveBeenCalled();
				expect(await stagingFs.readdir(directory)).toEqual(["bundle.tar"]);
			} finally {
				read.mockRestore();
				stage.mockRestore();
			}
		});
	});

	it.skipIf(process.platform !== "linux")("discards a partially written stage when preparation is interrupted after intake", async () => {
		const { manifestEntry, payloads, selection, assets } = archiveBundle();
		await withArchive(tarArchive(manifestEntry, ...payloads), async (fd, directory) => {
			const cancel = new AbortController();
			const reason = new Error("synthetic archive preparation interruption");
			const original = stagingFs.open;
			let stage: string | undefined;
			const handle = vi.spyOn(stagingFs, "open").mockImplementation(async (path, flags, mode) => {
				if (typeof path === "string" && path.endsWith("/manifest.json")) {
					stage = path.slice(0, -"/manifest.json".length);
					expect(await readFile(join(stage, assets[0]!.path))).toEqual(assets[0]!.bytes);
					cancel.abort(reason);
				}
				return original(path, flags, mode);
			});
			try {
				await expect(prepareLocalBundleArchive(fd, selection, cancel.signal)).rejects.toBe(reason);
				expect(stage).toMatch(/^\/tmp\/kit-bundle-stage-/);
				await expect(lstat(stage!)).rejects.toMatchObject({ code: "ENOENT" });
				expect(await stagingFs.readdir(directory)).toEqual(["bundle.tar"]);
			} finally {
				handle.mockRestore();
				if (stage) await rm(stage, { recursive: true, force: true });
			}
		});
	});

	it.skipIf(process.platform !== "linux")("stages the exact reviewed selection and bytes through the preparation script", async () => {
		const { manifest, assets } = testBundle();
		const rootfsPath = "guest/etc/" + "a".repeat(100) + "/" + "b".repeat(100);
		const selectedManifest = {
			...manifest, files: manifest.files.map((file, index) => index === 3 ? { ...file, path: rootfsPath } : file),
		};
		const namedAssets = assets.map((asset, index) => index === 3 ? { ...asset, path: rootfsPath } : asset);
		const bytes = bundleBytes(selectedManifest);
		const manifestEntry = tarEntry("manifest.json", bytes);
		const payloads = namedAssets.map(({ path, bytes, mode }) => tarEntry(path, bytes, mode));
		const selection = { bundleVersion: manifest.bundleVersion, manifestSha256: bundleSha256(bytes) };
		const script = fileURLToPath(new URL("../sandbox/local/provision-toolchain.sh", import.meta.url));
		await withArchive(tarArchive(...payloads.reverse(), manifestEntry), async (fd, directory) => {
			const run = (digest: string, input: number | "pipe" = fd, output: number | "pipe" = "pipe") => spawnSync(script,
				[process.execPath, selection.bundleVersion, digest], {
					cwd: directory, encoding: "utf8", stdio: [input, output, "pipe"], timeout: 10_000,
					env: { ...process.env, NODE_OPTIONS: "--require=/nonexistent-node-preload" },
				});
			const wrong = run("0".repeat(64));
			expect(wrong.status).toBe(1);
			expect(wrong.stderr).toMatch(/manifestSha256/);
			expect(wrong.stdout).toBe("");
			const pipe = run(selection.manifestSha256, "pipe");
			expect(pipe.status).toBe(1);
			expect(pipe.stderr).toMatch(/regular file descriptor/);
			expect(pipe.stdout).toBe("");
			const listStages = async () => (await stagingFs.readdir("/tmp")).filter((name) => name.startsWith("kit-bundle-stage-")).sort();
			const before = await listStages();
			const full = await open("/dev/full", "w");
			try {
				const failedReceipt = run(selection.manifestSha256, fd, full.fd);
				expect(failedReceipt.status).toBe(1);
				expect(failedReceipt.stderr).toMatch(/ENOSPC/);
				expect(await listStages()).toEqual(before);
			} finally {
				await full.close();
			}
			const good = run(selection.manifestSha256);
			expect(good.stderr).toBe("");
			expect(good.status).toBe(0);
			const result = JSON.parse(good.stdout);
			expect(result.directory).toMatch(/^\/tmp\/kit-bundle-stage-/);
			try {
				expect(result.selection).toEqual(selection);
				expect((await lstat(result.directory)).mode & 0o777).toBe(0o700);
				expect(await readFile(join(result.directory, "manifest.json"))).toEqual(bytes);
				for (const asset of namedAssets) {
					const path = join(result.directory, asset.path);
					expect(await readFile(path)).toEqual(asset.bytes);
					expect((await lstat(path)).mode & 0o7777).toBe(asset.mode);
				}
				expect(await stagingFs.readdir(directory)).toEqual(["bundle.tar"]);
			} finally {
				await rm(result.directory, { recursive: true, force: true });
			}
		});
	});
});
