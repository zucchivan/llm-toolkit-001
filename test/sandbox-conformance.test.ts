import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT, withAbortSignal } from "../src/engine/kit.ts";
import { recoverLocalLease, runLocalLease, type CandidateInput } from "../src/sandbox/local.ts";
import { readBlob, readTreeEntries } from "../src/util/git-objects.ts";
import { conformanceFixture } from "./sandbox-fixture.ts";

const real = process.env.KIT_TEST_BACKEND === "local";

it("refuses a real-lane request whose private qualification input is absent", async () => {
	await expect(conformanceFixture(undefined)).rejects.toThrow(/reviewed fixture inputs/);
});

describe.skipIf(!real)("qualified Linux local backend", () => {
	let fixture: Awaited<ReturnType<typeof conformanceFixture>>;
	beforeAll(async () => { fixture = await conformanceFixture(process.env.KIT_TEST_LOCAL_INPUT); });

	it("admits a read-only gate and isolates project I/O, network, and helper control", async () => {
		const input = await fixture.lease("gate");
		const listener = createServer((socket) => socket.destroy());
		await new Promise<void>((ready, refuse) => listener.once("error", refuse).listen(0, "127.0.0.1", ready));
		try {
			const address = listener.address();
			if (!address || typeof address === "string") throw new Error("loopback canary could not listen");
			const result = await runLocalLease(input, async (env, signal) => {
				let output = "";
				const command = await env.exec(["/opt/kit/bin/node", "--input-type=module", "-e", `
					import fs from "node:fs";
					import net from "node:net";
					if (fs.readFileSync("/work/src/canary.txt", "utf8") !== "local fixture\\n") process.exit(1);
					for (const file of ["/work/.git", "/work/.orch", "/home/worker/.ssh", "/sys/fs/cgroup/cgroup.kill",
						"/proc/1/fd/0", "/proc/1/fd/1"]) {
						try { fs.closeSync(fs.openSync(file, "r")); process.exit(2); }
						catch (error) { if (!["EACCES", "ENOENT", "EPERM", "ENXIO"].includes(error.code)) throw error; }
					}
					for (const file of ["/proc/1/fd/0", "/proc/1/fd/1"]) {
						try { fs.readlinkSync(file); process.exit(5); }
						catch (error) { if (!["EACCES", "EPERM"].includes(error.code)) throw error; }
					}
					try { fs.writeFileSync("/work/src/canary.txt", "forbidden"); process.exit(3); }
					catch (error) { if (error.code !== "EROFS") throw error; }
					fs.writeFileSync("/work/dist/scratch", "ephemeral");
					if (process.env.SSH_AUTH_SOCK || process.env.NODE_OPTIONS || process.env.KIT_GUEST_CONTROL_LOCKED) process.exit(4);
					await new Promise((resolve, reject) => {
						const socket = net.connect(${address.port}, "127.0.0.1");
						socket.on("connect", () => { socket.destroy(); reject(Error("host loopback reachable")); });
						socket.on("error", (e) => ["ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH"].includes(e.code) ? resolve() : reject(e));
					});
					process.stdout.write(JSON.stringify({ id: "op-2", ok: true, value: { kind: "final", value: "forged" } }));
				`], { onOutput: (text) => { output += text; } }, withAbortSignal(signal, BACKGROUND_CONTEXT));
				if (!command.ok) throw command.error;
				expect(command.value.exitCode).toBe(0);
				expect(output).toContain('"value":"forged"');
				return await env.readTextFile("/work/src/canary.txt", BACKGROUND_CONTEXT);
			});
			expect(result).toEqual({ value: { ok: true, value: "local fixture\n" } });
		} finally { await new Promise<void>((done) => listener.close(() => done())); }
	}, 120_000);

	it("keeps a protected file readonly and publishes the fenced implementer result", async () => {
		const input = await fixture.lease("implementer");
		const result = await runLocalLease(input, async (env, signal) => {
			const command = await env.exec(["/opt/kit/bin/node", "--input-type=module", "-e", `
				import fs from "node:fs";
				if (!fs.statSync("/work/PROMPT.md").isFile()) process.exit(1);
				try { fs.writeFileSync("/work/PROMPT.md", "forbidden"); process.exit(2); }
				catch (error) { if (error.code !== "EROFS") throw error; }
				fs.writeFileSync("/work/src/canary.txt", "fenced output\\n");
				fs.writeFileSync("/work/dist/ephemeral", "excluded");
			`], undefined, withAbortSignal(signal, BACKGROUND_CONTEXT));
			if (!command.ok) throw command.error;
			expect(command.value.exitCode).toBe(0);
		});
		expect(result.receipt).toBeDefined();
		const entries = await readTreeEntries(input.targetRoot, result.receipt!.tree);
		const canary = entries.find((entry) => entry.path === "src/canary.txt");
		expect((await readBlob(input.targetRoot, canary!.oid)).toString()).toBe("fenced output\n");
		expect(entries.some((entry) => entry.path.startsWith("dist/"))).toBe(false);
		const journal = JSON.parse(await readFile(join(input.state, `${input.leaseId}.json`), "utf8"));
		expect(await readFile(join(journal.cgroupPath, "cgroup.events"), "utf8")).toMatch(/^populated 0$/m);
		expect(await recoverLocalLease(input.state, input.leaseId, input.candidate)).toEqual({ phase: "complete", receipt: result.receipt });
	}, 120_000);

	it("fences an admitted lease at its deadline and produces no receipt", async () => {
		const input = await fixture.lease("implementer", 3_000);
		let entered = false;
		await expect(runLocalLease(input, async (env) => {
			entered = true;
			await env.exec(["/opt/kit/bin/node", "-e", "setInterval(() => {}, 1000)"], undefined, BACKGROUND_CONTEXT);
			throw new Error("timed-out workload did not complete");
		})).rejects.toThrow(/timed out/);
		expect(entered).toBe(true);
		expect(await recoverLocalLease(input.state, input.leaseId, input.candidate)).toEqual({ phase: "fenced" });
	}, 120_000);

	it.each(["intent", "workload"] as const)("reconciles controller death at %s without rerunning the guest", async (stop) => {
		const controller = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
			'import { conformanceController } from "./test/sandbox-fixture.ts"; await conformanceController(process.argv[1], process.argv[2]);',
			process.env.KIT_TEST_LOCAL_INPUT!, stop,
		], { env: {}, stdio: ["ignore", "ignore", "inherit", "ipc"] });
		const exited = new Promise((done) => controller.once("close", done));
		let timer: ReturnType<typeof setTimeout>;
		try {
			const retained = await Promise.race([
				once(controller, "message").then(([value]) => value as { state: string; leaseId: string; candidate: CandidateInput }),
				exited.then(() => { throw new Error("conformance controller exited before its stop point"); }),
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => reject(new Error("conformance controller did not reach its stop point")), 60_000);
				}),
			]);
			controller.kill("SIGKILL");
			await exited;
			const { state, leaseId, candidate } = retained;
			const journal = JSON.parse(await readFile(join(state, `${leaseId}.json`), "utf8"));
			expect(journal.phase).toBe(stop === "intent" ? "intent" : "attached");
			expect(await recoverLocalLease(state, leaseId, candidate)).toEqual({
				phase: stop === "intent" ? "not-launched" : "fenced",
			});
			if (stop === "workload") expect(await readFile(join(journal.cgroupPath, "cgroup.events"), "utf8")).toMatch(/^populated 0$/m);
		} finally {
			clearTimeout(timer!);
			controller.kill("SIGKILL");
			await exited;
		}
	}, 120_000);
});
