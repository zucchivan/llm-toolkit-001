import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	closeSync, constants, fchmodSync, fstatSync, linkSync, mkdirSync, mkdtempSync, openSync, opendirSync, readSync,
	renameSync, rmSync, writeFileSync, writeSync,
} from "node:fs";
import { open as openAsync, type FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, posix, resolve } from "node:path";
import { setImmediate as yieldToSignals } from "node:timers/promises";
import { constants as zlibConstants, crc32, inflateRawSync, zstdDecompressSync } from "node:zlib";
import { validateLocalBundle, validateLocalBundleInventory } from "../../src/sandbox/manifest.ts";

type Manifest = ReturnType<typeof validateLocalBundle>;
type FileRecord = Manifest["files"][number];
type Asset = { path: string; kind: "file"; mode: number; bytes: Buffer };
type InputKind = "raw" | "tar-gzip" | "tar-xz" | "deb";
type Compression = "gz" | "xz" | "zst";
type Input = { id: string; file: string; kind: InputKind; size: number; sha256: string };
type InputPlan = { bundleVersion: string; abi: Manifest["abi"]; inputs: Input[] };
type Projection = FileRecord & { input: string; member: string; resolvedMember?: string };
type Member = { type: "file"; bytes: Buffer; mode: number } | { type: "alias"; target: string } | { type: "directory" };

const MiB = 1024 * 1024;
const inputLimit = 64 * MiB;
const decodedLimit = 256 * MiB;
const decodedTotalLimit = 4096 * MiB;
const bundleLimit = 2048 * MiB;
// The map also contains vendor member names, which can be longer than ustar paths.
const mapLimit = 16 * MiB;
const block = 512;
const digestPattern = /^[a-f0-9]{64}$/;
const versionPattern = /^(?:0|[1-9][0-9]{0,8})(?:\.(?:0|[1-9][0-9]{0,8})){2}$/;
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function requireCondition(condition: unknown, message: string): asserts condition {
	if (!condition) throw new Error(message);
}

function sha256(bytes: Uint8Array) {
	return createHash("sha256").update(bytes).digest("hex");
}

function stable(before: ReturnType<typeof fstatSync>, after: ReturnType<typeof fstatSync>) {
	return before.dev === after.dev && before.ino === after.ino && before.mode === after.mode &&
		before.size === after.size && before.nlink === after.nlink && before.mtimeMs === after.mtimeMs &&
		before.ctimeMs === after.ctimeMs;
}

function readRegular(path: string, cap: number, device?: number): { bytes: Buffer; mode: number } {
	const fd = openSync(path, readFlags);
	try {
		const before = fstatSync(fd);
		requireCondition(before.isFile() && before.nlink === 1 && before.uid === process.getuid?.() &&
			!(before.mode & 0o7022) && (device === undefined || before.dev === device),
			"expected trusted single-link regular file");
		requireCondition(before.size <= cap, "file exceeds byte cap");
		const bytes = Buffer.alloc(before.size);
		for (let offset = 0; offset < bytes.length;) {
			const count = readSync(fd, bytes, offset, Math.min(65536, bytes.length - offset), offset);
			requireCondition(count > 0, "file ended during read");
			offset += count;
		}
		requireCondition(stable(before, fstatSync(fd)), "file changed during read");
		return { bytes, mode: before.mode & 0o7777 };
	} finally {
		closeSync(fd);
	}
}

function absolute(path: string) {
	requireCondition(isAbsolute(path) && path === resolve(path) && !path.includes("\0"), "expected canonical absolute path");
	return path;
}

function fdChild(fd: number, name: string) {
	requireCondition(name !== "." && name !== ".." && name.length > 0 && !name.includes("/"), "invalid child name");
	return `/proc/self/fd/${fd}/${name}`;
}

function inDirectory<T>(path: string, run: (fd: number) => T): T {
	const fd = openSync(path, directoryFlags);
	try { return run(fd); }
	finally { closeSync(fd); }
}

function openAbsoluteParent(path: string): { fd: number; name: string } {
	const parts = absolute(path).split("/").slice(1);
	const leaf = parts.pop();
	requireCondition(leaf, "expected absolute file or directory");
	let fd = openSync("/", directoryFlags);
	try {
		for (const [depth, part] of parts.entries()) {
			const child = openSync(fdChild(fd, part), directoryFlags);
			const previous = fd;
			fd = child;
			closeSync(previous);
			const st = fstatSync(fd);
			const stickyTmp = depth === 0 && part === "tmp" && st.uid === 0 && (st.mode & 0o1000) !== 0;
			requireCondition((st.uid === 0 || st.uid === process.getuid?.()) &&
				(stickyTmp || !(st.mode & 0o022)), "unsafe setup path ancestry");
		}
		return { fd, name: leaf };
	} catch (error) {
		closeSync(fd);
		throw error;
	}
}

function inAbsoluteParent<T>(path: string, run: (fd: number, name: string) => T): T {
	const { fd, name } = openAbsoluteParent(path);
	try { return run(fd, name); }
	finally { closeSync(fd); }
}

function readJson(path: string, cap = 4 * MiB): unknown {
	return inAbsoluteParent(path, (fd, name) => JSON.parse(readRegular(fdChild(fd, name), cap).bytes.toString("utf8")));
}

function object(value: unknown): Record<string, unknown> {
	requireCondition(value !== null && typeof value === "object" && !Array.isArray(value), "expected JSON object");
	return value as Record<string, unknown>;
}

function closed(row: Record<string, unknown>, allowed: readonly string[]) {
	requireCondition(Object.keys(row).every((key) => allowed.includes(key)), "unexpected JSON field");
}

function inputPlan(path: string): InputPlan {
	const plan = object(readJson(path));
	closed(plan, ["bundleVersion", "abi", "inputs"]);
	requireCondition(typeof plan.bundleVersion === "string" && versionPattern.test(plan.bundleVersion) &&
		Array.isArray(plan.inputs) && plan.inputs.length > 0 && plan.inputs.length <= 1024, "invalid input plan");
	const seen = new Set<string>();
	const inputs = plan.inputs.map((value: unknown): Input => {
		const row = object(value);
		closed(row, ["id", "file", "kind", "size", "sha256"]);
		const { id, file, kind, size, sha256: digest } = row;
		requireCondition(typeof id === "string" && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(id) && !seen.has(id) &&
			typeof file === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/.test(file) &&
			(kind === "raw" || kind === "tar-gzip" || kind === "tar-xz" || kind === "deb") &&
			typeof size === "number" && Number.isSafeInteger(size) && size > 0 && size <= inputLimit &&
			typeof digest === "string" && digestPattern.test(digest), "invalid input identity");
		seen.add(id);
		return { id, file, kind, size, sha256: digest };
	});
	return { bundleVersion: plan.bundleVersion, abi: object(plan.abi) as Manifest["abi"], inputs };
}

function bundlePath(path: string, projection: boolean) {
	requireCondition(path.length <= 512 && /^[A-Za-z0-9._+@/-]+$/.test(path) &&
		(!projection || /^(guest|host)\//.test(path)) &&
		path.split("/").every((part) => part.length > 0 && part.length <= 255 && !part.endsWith(".") &&
			!/^(?:\.git|\.orch|(?:aux|con|nul|prn|com[1-9]|lpt[1-9])(?:\..*)?)$/i.test(part)),
		"unsafe projected path");
}

function mapFiles(path: string, plan: InputPlan, bundle: boolean): Projection[] {
	const value = readJson(path, mapLimit);
	requireCondition(Array.isArray(value) && value.length > 0 && value.length <= 16384, "invalid member map count");
	const prefixes = new Map<string, string>();
	const inputs = new Map(plan.inputs.map((input) => [input.id, input]));
	let total = 0;
	return value.map((item: unknown) => {
		const row = object(item);
		closed(row, ["path", "role", "source", "mode", "size", "sha256", "lockfile", "input", "member", "resolvedMember"]);
		const { path, source, mode, size, sha256: digest, input, member, resolvedMember } = row;
		const from = typeof input === "string" ? inputs.get(input) : undefined;
		requireCondition(typeof path === "string" && typeof source === "string" &&
			/^[a-z0-9][a-z0-9._-]{0,63}$/.test(source) && from &&
			(from.kind === "raw" || source === input) &&
			(mode === 0o644 || mode === 0o755) && typeof size === "number" && Number.isSafeInteger(size) &&
			size >= 0 && size <= decodedLimit && typeof digest === "string" && digestPattern.test(digest) &&
			typeof row.role === "string" && (row.lockfile === undefined || typeof row.lockfile === "string") &&
			typeof member === "string" && member.length <= 4096 &&
			(resolvedMember === undefined || (typeof resolvedMember === "string" && resolvedMember.length <= 4096)),
			"invalid member projection");
		if (from.kind === "raw") {
			requireCondition(member === "." && (resolvedMember ?? member) === "." &&
				size === from.size && digest === from.sha256, "raw projection does not match the input plan");
		}
		bundlePath(path, bundle);
		total += size;
		requireCondition(total <= bundleLimit, "projection exceeds aggregate byte cap");
		const parts = path.split("/");
		for (let index = 0; index < parts.length; index++) {
			const leaf = index === parts.length - 1;
			const name = parts.slice(0, index + 1).join("/");
			const spelling = leaf ? name : name + "/";
			const key = name.toLowerCase();
			const known = prefixes.get(key);
			requireCondition(known === undefined || (!leaf && spelling === known), "projected path collision");
			prefixes.set(key, spelling);
			requireCondition(prefixes.size <= 65536, "projection exceeds path cap");
		}
		if (bundle) splitUstarName(path);
		return row as unknown as Projection;
	}).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

function inventoryRow({ input: _input, member: _member, resolvedMember: _resolved, ...row }: Projection): FileRecord {
	return row;
}

function gzip(bytes: Buffer, cap: number) {
	requireCondition(bytes.length >= 18 && bytes[0] === 31 && bytes[1] === 139 && bytes[2] === 8 &&
		(bytes[3]! & 0xe0) === 0, "invalid gzip header");
	const flags = bytes[3]!;
	let offset = 10;
	if (flags & 4) {
		requireCondition(offset + 2 <= bytes.length - 8, "truncated gzip extra");
		offset += 2 + bytes.readUInt16LE(offset);
	}
	for (const flag of [8, 16]) {
		if (!(flags & flag)) continue;
		const end = bytes.indexOf(0, offset);
		requireCondition(end >= offset && end - offset <= 4096, "invalid gzip text field");
		offset = end + 1;
	}
	if (flags & 2) {
		requireCondition(offset + 2 <= bytes.length &&
			(crc32(bytes.subarray(0, offset)) & 0xffff) === bytes.readUInt16LE(offset), "invalid gzip header checksum");
		offset += 2;
	}
	requireCondition(offset < bytes.length - 8, "truncated gzip");
	const result = inflateRawSync(bytes.subarray(offset), { info: true, maxOutputLength: cap }) as unknown as {
		buffer: Buffer; engine: { bytesWritten: number };
	};
	requireCondition(offset + result.engine.bytesWritten + 8 === bytes.length, "gzip contains extra compressed streams or data");
	requireCondition(result.buffer.length === bytes.readUInt32LE(bytes.length - 4) &&
		crc32(result.buffer) === bytes.readUInt32LE(bytes.length - 8), "gzip payload size or checksum mismatch");
	return result.buffer;
}

function xz(bytes: Buffer, cap: number) {
	const decoder = spawnSync("/usr/bin/python3.10", ["-I", "-B", "-S", "-X", "pycache_prefix=/dev/null", "-c", [
		"import lzma,sys",
		"cap = int(sys.argv[1])",
		"stream = lzma.LZMADecompressor(format=lzma.FORMAT_XZ, memlimit=268435456)",
		"data = stream.decompress(sys.stdin.buffer.read(), max_length=cap+1)",
		"if len(data) > cap or not stream.eof or stream.unused_data:",
		"    raise SystemExit('xz exceeds limits, is truncated, or contains another stream')",
		"sys.stdout.buffer.write(data)",
	].join("\n"), String(cap)], {
		env: { LC_ALL: "C" }, input: bytes, maxBuffer: cap, timeout: 120_000,
	});
	requireCondition(decoder.status === 0, "invalid or over-limit xz stream");
	return decoder.stdout;
}

function zstd(bytes: Buffer, cap: number) {
	requireCondition(bytes.length >= 8 && bytes.readUInt32LE(0) === 0xfd2fb528, "invalid Zstandard frame");
	const descriptor = bytes[4]!;
	requireCondition((descriptor & 0x1b) === 0, "unsupported Zstandard frame flags or dictionary");
	const singleSegment = (descriptor & 0x20) !== 0;
	const contentSizeFlag = descriptor >>> 6;
	const sizeWidth = contentSizeFlag ? 1 << contentSizeFlag : Number(singleSegment);
	const sizeOffset = singleSegment ? 5 : 6;
	let offset = sizeOffset + sizeWidth;
	requireCondition(offset <= bytes.length, "truncated Zstandard frame header");
	if (sizeWidth) {
		const decodedSize = sizeWidth === 8 ? bytes.readBigUInt64LE(sizeOffset) :
			BigInt(bytes.readUIntLE(sizeOffset, sizeWidth) + (sizeWidth === 2 ? 256 : 0));
		requireCondition(decodedSize <= BigInt(cap), "Zstandard content exceeds byte cap");
	}
	for (;;) {
		requireCondition(offset + 3 <= bytes.length, "truncated Zstandard block");
		const header = bytes.readUIntLE(offset, 3);
		const type = (header >>> 1) & 3;
		const size = header >>> 3;
		requireCondition(type !== 3 && size <= 128 * 1024, "unsupported Zstandard block");
		offset += 3 + (type === 1 ? 1 : size);
		if (header & 1) break;
	}
	requireCondition(offset + (descriptor & 4 ? 4 : 0) === bytes.length,
		"Zstandard contains extra frames, trailing data or a truncated block");
	return zstdDecompressSync(bytes, {
		maxOutputLength: cap, params: { [zlibConstants.ZSTD_d_windowLogMax]: 28 },
	});
}

function zeroes(bytes: Buffer) {
	return bytes.every((byte) => byte === 0);
}

function ascii(bytes: Buffer) {
	requireCondition(bytes.every((byte) => byte >= 32 && byte <= 126), "unsupported non-ASCII vendor metadata");
	return bytes.toString("ascii");
}

function textField(bytes: Buffer) {
	const end = bytes.indexOf(0);
	requireCondition(end < 0 || zeroes(bytes.subarray(end)), "nonzero bytes after tar text terminator");
	return ascii(end < 0 ? bytes : bytes.subarray(0, end));
}

function vendorTarPrefix(header: Buffer) {
	// Some npm archives store two octal timestamps in the tail of an empty ustar prefix.
	const prefix = header.subarray(345, 476);
	const timestamps = header.subarray(476, 500).toString("latin1");
	if (zeroes(prefix) && /^(?:[0-7]{11}\0){2}$/.test(timestamps)) return "";
	return textField(header.subarray(345, 500));
}

function octal(bytes: Buffer) {
	const field = bytes.toString("latin1");
	requireCondition(/^ *[0-7]+[\0 ]*$/.test(field), "invalid tar octal field");
	const number = Number.parseInt(field, 8);
	requireCondition(Number.isSafeInteger(number), "unsupported tar number");
	return number;
}

function vendorPath(path: string, directory = false) {
	requireCondition(!path.startsWith("/"), "unsafe absolute vendor path");
	const canonical = path.replace(/^(?:\.\/)+/, "").replace(directory ? /\/$/ : /$^/, "");
	if (directory && (canonical === "" || canonical === ".")) return ".";
	requireCondition(canonical.length <= 4096 && !canonical.includes("\\") &&
		canonical.split("/").every((part) => part.length > 0 && part.length <= 255 && part !== "." && part !== ".."),
		"unsafe vendor path");
	return canonical;
}

function aliasTarget(path: string, target: string, hard: boolean) {
	requireCondition(target.length > 0 && !target.includes("\\"), "invalid archive alias");
	const joined = target.startsWith("/") ? target.slice(1) :
		hard ? target : posix.join(posix.dirname(path), target);
	return vendorPath(posix.normalize(joined).replace(/\/$/, ""));
}

// Legacy node-tar records these fields as metadata. Only path, linkpath and size
// can affect member interpretation, and their existing validation still applies.
const legacyPaxFields = new Set([
	"NODETAR.depth", "NODETAR.follow", "NODETAR.ignoreFiles.0", "NODETAR.ignoreFiles.1", "NODETAR.ignoreFiles.2",
	"NODETAR.package.name", "NODETAR.package.version", "NODETAR.package.description", "NODETAR.package.main",
	"NODETAR.package.scripts.test", "NODETAR.package.repository", "NODETAR.package.keywords.0",
	"NODETAR.package.keywords.1", "NODETAR.package.keywords.2", "NODETAR.package.keywords.3",
	"NODETAR.package.author", "NODETAR.package.license", "NODETAR.package.devDependencies.mocha",
	"NODETAR.type", "NODETAR.blksize", "NODETAR.blocks", "SCHILY.dev", "SCHILY.nlink", "SCHILY.ino",
]);

function pax(bytes: Buffer) {
	const fields = new Map<string, string>();
	for (let offset = 0; offset < bytes.length;) {
		const space = bytes.indexOf(32, offset);
		requireCondition(space > offset && space - offset <= 7, "malformed PAX metadata size");
		const length = ascii(bytes.subarray(offset, space));
		requireCondition(/^[1-9][0-9]*$/.test(length), "malformed PAX metadata length");
		const end = offset + Number(length);
		requireCondition(end > space + 2 && end <= bytes.length && bytes[end - 1] === 10, "truncated PAX metadata");
		const statement = ascii(bytes.subarray(space + 1, end - 1));
		const separator = statement.indexOf("=");
		const name = statement.slice(0, separator);
		const value = statement.slice(separator + 1);
		requireCondition(separator > 0 && !fields.has(name) &&
			(["path", "linkpath", "mtime", "atime", "ctime", "uid", "gid", "uname", "gname", "size"].includes(name) ||
				legacyPaxFields.has(name)), "unsupported PAX field");
		if (["mtime", "atime", "ctime"].includes(name)) requireCondition(/^-?[0-9]+(?:\.[0-9]+)?$/.test(value), "invalid PAX timestamp");
		if (["size", "uid", "gid"].includes(name)) requireCondition(/^[0-9]+$/.test(value), "invalid PAX number");
		fields.set(name, value);
		offset = end;
	}
	return fields;
}

// These authenticated legacy npm archives each contain one redundant spelling.
const legacyDuplicateArchives = new Set([
	"7dd4a61668a9a4e8d4e903f1a254f94d53dafd3f316f2b9b597c5ad8c79cb57e",
	"960f89e8e5240882f64249d04a538421dd39d62ffacc138544647cc3251bc0e0",
]);
const legacyDuplicatePath = "package/dist/index.js";

function tar(bytes: Buffer, chargeMember?: () => void, allowLegacyDuplicate = false) {
	let duplicate: Extract<Member, { type: "file" }> | undefined;
	const members = new Map<string, Member>();
	let count = 0;
	let metadata = new Map<string, string>();
	for (let offset = 0; offset + 2 * block <= bytes.length;) {
		const header = bytes.subarray(offset, offset + block);
		if (zeroes(header)) {
			requireCondition(!metadata.size && bytes.length % block === 0 && zeroes(bytes.subarray(offset)),
				"nonzero trailing tar data or pending metadata");
			if (allowLegacyDuplicate) {
				const canonical = members.get(legacyDuplicatePath);
				requireCondition(duplicate && canonical?.type === "file" &&
					duplicate.mode === canonical.mode && duplicate.bytes.equals(canonical.bytes),
					"legacy duplicate does not match canonical member");
			}
			for (const path of members.keys()) {
				for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1)) {
					const ancestor = members.get(path.slice(0, slash));
					requireCondition(!ancestor || ancestor.type === "directory", "vendor tar member has a non-directory ancestor");
				}
			}
			return members;
		}
		requireCondition(++count <= 32768, "tar exceeds member-count cap");
		chargeMember?.();
		const magic = header.subarray(257, 265).toString("latin1");
		requireCondition(magic === "ustar\0" + "00" || magic === "ustar  \0", "unsupported vendor tar format");
		const checksum = header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0);
		requireCondition(octal(header.subarray(148, 156)) === checksum, "vendor tar checksum mismatch");
		const headerSize = octal(header.subarray(124, 136));
		const size = metadata.has("size") ? Number(metadata.get("size")) : headerSize;
		requireCondition(Number.isSafeInteger(size) && size >= 0 && size <= decodedLimit, "tar member exceeds byte limit");
		const start = offset + block;
		const end = start + size;
		offset = start + Math.ceil(size / block) * block;
		requireCondition(offset <= bytes.length && zeroes(bytes.subarray(end, offset)), "truncated tar or nonzero padding");
		const payload = bytes.subarray(start, end);
		const type = String.fromCharCode(header[156]!);
		if (type === "x" || type === "L" || type === "K") {
			requireCondition(size > 0 && size <= 65536 && !metadata.has("size"), "invalid vendor tar metadata record");
			const fields = type === "x" ? pax(payload) : new Map([[type === "L" ? "path" : "linkpath", textField(payload)]]);
			requireCondition(fields.size > 0, "empty vendor tar metadata");
			for (const [name, value] of fields) {
				requireCondition(!metadata.has(name), "duplicate vendor tar metadata");
				metadata.set(name, value);
			}
			continue;
		}
		const leaf = textField(header.subarray(0, 100));
		const prefix = magic === "ustar\0" + "00" ? vendorTarPrefix(header) : "";
		const archivePath = metadata.get("path") ?? (prefix ? prefix + "/" + leaf : leaf);
		if (allowLegacyDuplicate && archivePath === "package/./dist/index.js") {
			requireCondition(!duplicate && metadata.size === 0 && (type === "0" || type === "\0") &&
				zeroes(header.subarray(157, 257)), "unexpected legacy duplicate record");
			const mode = octal(header.subarray(100, 108));
			requireCondition(mode <= 0o7777, "invalid vendor file mode");
			duplicate = { type: "file", bytes: payload, mode };
			continue;
		}
		const path = vendorPath(archivePath, type === "5");
		requireCondition(!members.has(path), "duplicate vendor tar member");
		if (type === "0" || type === "\0") {
			requireCondition(!metadata.has("linkpath") && zeroes(header.subarray(157, 257)), "link metadata on regular file");
			const mode = octal(header.subarray(100, 108));
			requireCondition(mode <= 0o7777, "invalid vendor file mode");
			members.set(path, { type: "file", bytes: payload, mode });
		} else if (type === "5" && size === 0 && !metadata.has("linkpath") && zeroes(header.subarray(157, 257))) {
			members.set(path, { type: "directory" });
		} else if ((type === "1" || type === "2") && size === 0) {
			const target = metadata.get("linkpath") ?? textField(header.subarray(157, 257));
			members.set(path, { type: "alias", target: aliasTarget(path, target, type === "1") });
		} else {
			throw new Error("unsupported vendor tar member type");
		}
		metadata = new Map();
	}
	throw new Error("missing vendor tar end blocks");
}

function deb(bytes: Buffer, decode: (kind: Compression, bytes: Buffer, cap?: number) => Buffer) {
	requireCondition(bytes.subarray(0, 8).equals(Buffer.from("!<arch>\n")), "invalid Debian ar magic");
	const records = new Map<string, Buffer>();
	for (let offset = 8; offset < bytes.length;) {
		const header = bytes.subarray(offset, offset + 60);
		requireCondition(header.length === 60 && header.subarray(58).equals(Buffer.from("`\n")), "truncated Debian ar header");
		const name = ascii(header.subarray(0, 16)).trimEnd().replace(/\/$/, "");
		const sizeField = ascii(header.subarray(48, 58)).trimEnd();
		requireCondition(/^(debian-binary|(?:control|data)\.tar\.(?:xz|gz|zst))$/.test(name) &&
			/^(0|[1-9][0-9]*)$/.test(sizeField) && !records.has(name) && records.size < 3, "unsupported Debian ar member");
		const size = Number(sizeField);
		const start = offset + 60;
		const end = start + size;
		offset = end + (size % 2);
		requireCondition(size <= inputLimit && offset <= bytes.length && (end === offset || bytes[end] === 10), "truncated Debian ar member");
		records.set(name, bytes.subarray(start, end));
	}
	const names = [...records.keys()];
	const [format, control, data] = names;
	requireCondition(names.length === 3 && format === "debian-binary" && records.get(format)?.equals(Buffer.from("2.0\n")) &&
		control && control.startsWith("control.tar.") && data && data.startsWith("data.tar."),
		"invalid Debian archive member layout");
	const controlBytes = decode(control.slice(control.lastIndexOf(".") + 1) as Compression, records.get(control)!);
	const dataBytes = decode(data.slice(data.lastIndexOf(".") + 1) as Compression, records.get(data)!, decodedLimit - controlBytes.length);
	let members = records.size;
	const chargeMember = () => requireCondition(++members <= 32768, "Debian archive exceeds member-count cap");
	tar(controlBytes, chargeMember);
	return tar(dataBytes, chargeMember);
}

function scanInputs(plan: InputPlan, directory: string, use: (input: Input, members: Map<string, Member>) => void) {
	let compressed = 0;
	let decoded = 0;
	const charge = (amount: number) => {
		decoded += amount;
		requireCondition(decoded <= decodedTotalLimit, "inputs exceed total decoded byte cap");
	};
	const decode = (kind: Compression, bytes: Buffer, limit = decodedLimit) => {
		const cap = Math.min(limit, decodedTotalLimit - decoded);
		requireCondition(cap > 0, "inputs exceed remaining decoded byte cap");
		const result = kind === "gz" ? gzip(bytes, cap) : kind === "xz" ? xz(bytes, cap) : zstd(bytes, cap);
		charge(result.length);
		return result;
	};
	inAbsoluteParent(directory, (parent, leaf) => inDirectory(fdChild(parent, leaf), (fd) => {
		for (const input of plan.inputs) {
			compressed += input.size;
			requireCondition(compressed <= 512 * MiB, "inputs exceed total acquisition byte cap");
			const { bytes } = readRegular(fdChild(fd, input.file), input.size);
			requireCondition(bytes.length === input.size && sha256(bytes) === input.sha256, "input size or pin mismatch");
			if (input.kind === "raw") {
				charge(bytes.length);
				use(input, new Map([[".", { type: "file", bytes, mode: 0o600 }]]));
			} else {
				const entries = input.kind === "deb" ? deb(bytes, decode) :
					tar(decode(input.kind === "tar-xz" ? "xz" : "gz", bytes), undefined,
						input.kind === "tar-gzip" && legacyDuplicateArchives.has(input.sha256));
				use(input, entries);
			}
		}
	}));
}

function memberBytes(file: Projection, members: Map<string, Member>) {
	const visited = new Set<string>();
	let name = file.member;
	for (;;) {
		const item = members.get(name);
		requireCondition(item && item.type !== "directory" && !visited.has(name), "unresolved, cyclic or non-file member");
		if (item.type === "file") {
			requireCondition((file.resolvedMember ?? file.member) === name && item.bytes.length === file.size &&
				sha256(item.bytes) === file.sha256, "projected member disagrees with reviewed identity");
			return item.bytes;
		}
		requireCondition(file.resolvedMember && visited.size < 32, "unreviewed or overdeep archive alias");
		visited.add(name);
		name = item.target;
	}
}

function writeProjected(root: number, path: string, bytes: Buffer, mode: number) {
	const parts = path.split("/");
	const leaf = parts.pop()!;
	function write(fd: number, index: number): void {
		const next = parts[index];
		if (next === undefined) {
			const file = openSync(fdChild(fd, leaf), "wx", 0o600);
			try {
				writeFully(file, bytes);
				fchmodSync(file, mode);
			} finally {
				closeSync(file);
			}
			return;
		}
		const child = fdChild(fd, next);
		try { mkdirSync(child, { mode: 0o700 }); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		inDirectory(child, (dir) => write(dir, index + 1));
	}
	write(root, 0);
}

function compose(plan: InputPlan, specs: Projection[], inputs: string, output: string) {
	const bySource = new Map<string, Projection[]>();
	for (const spec of specs) {
		const picks = bySource.get(spec.input) ?? [];
		picks.push(spec);
		bySource.set(spec.input, picks);
	}
	inAbsoluteParent(output, (parent, leaf) => {
		const path = fdChild(parent, leaf);
		mkdirSync(path, { mode: 0o700 });
		try {
			inDirectory(path, (fd) => scanInputs(plan, inputs, ({ id }, members) => {
				for (const file of bySource.get(id) ?? []) writeProjected(fd, file.path, memberBytes(file, members), file.mode);
			}));
		} catch (error) {
			rmSync(path, { recursive: true, force: true });
			throw error;
		}
	});
}

function measureTree(fd: number, hasManifest: boolean, visit?: (asset: Asset) => void): { files: Asset[]; manifest?: Buffer } {
	const root = fstatSync(fd);
	requireCondition(root.isDirectory() && root.uid === process.getuid?.() &&
		(root.mode & 0o7777) === 0o700, "tree root must be private and owned");
	const files: Asset[] = [];
	const paths: string[] = [];
	const directories = new Set<string>();
	let manifest: Buffer | undefined;
	let entries = 0;
	let size = 0;
	function walk(directory: number, prefix: string) {
		const before = fstatSync(directory);
		const handle = opendirSync(`/proc/self/fd/${directory}`);
		try {
			for (let child = handle.readSync(); child; child = handle.readSync()) {
				const path = prefix + child.name;
				const named = fdChild(directory, child.name);
				if (hasManifest && path === "manifest.json") {
					const checked = readRegular(named, 4 * MiB, root.dev);
					requireCondition(checked.mode === 0o600, "unexpected staged manifest mode");
					manifest = checked.bytes;
					continue;
				}
				requireCondition(++entries <= 65536, "tree exceeds path cap");
				bundlePath(path, !child.isDirectory() || prefix !== "");
				if (child.isDirectory()) {
					inDirectory(named, (sub) => {
						const stat = fstatSync(sub);
						requireCondition(stat.uid === root.uid && stat.dev === root.dev &&
							(stat.mode & 0o7777) === 0o700, "tree directory is not private");
						directories.add(path);
						walk(sub, path + "/");
					});
				} else {
					requireCondition(child.isFile() && paths.length < 16384, "unsupported tree entry");
					const asset = readRegular(named, Math.min(decodedLimit, bundleLimit - size), root.dev);
					size += asset.bytes.length;
					paths.push(path);
					const measured: Asset = { path, kind: "file", ...asset };
					if (visit) visit(measured);
					else files.push(measured);
				}
			}
		} finally {
			handle.closeSync();
		}
		requireCondition(stable(before, fstatSync(directory)), "tree directory changed during measurement");
	}
	walk(fd, "");
	for (const path of paths) {
		let current = dirname(path);
		while (current !== ".") {
			directories.delete(current);
			current = dirname(current);
		}
	}
	requireCondition(!directories.size && (!hasManifest || manifest), "tree contains empty directories or missing manifest");
	return { files, manifest };
}

function canonical(value: unknown): Buffer {
	return Buffer.from(JSON.stringify(value, (_key, item: unknown) => {
		if (!item || typeof item !== "object" || Array.isArray(item)) return item;
		const row = item as Record<string, unknown>;
		return Object.fromEntries(Object.keys(row).sort().map((key) => [key, row[key]]));
	}) + "\n");
}

function fixturePins(path: string, digest: string, bundleVersion: string, manifestSha256: string) {
	const bytes = inAbsoluteParent(path, (parent, name) => readRegular(fdChild(parent, name), 2048).bytes);
	requireCondition(sha256(bytes) === digest, "fixture asset lock digest mismatch");
	const lock = object(JSON.parse(bytes.toString("utf8")));
	closed(lock, ["schemaVersion", "selection"]);
	requireCondition(lock.schemaVersion === 1 && lock.selection != null, "missing reviewed fixture asset pins");
	requireCondition(bytes.equals(canonical(lock)), "noncanonical fixture asset lock");
	const pins = object(lock.selection);
	closed(pins, ["bundleVersion", "manifestSha256", "nodeVersion", "inventorySha256"]);
	const { nodeVersion, inventorySha256 } = pins;
	requireCondition(pins.bundleVersion === bundleVersion && pins.manifestSha256 === manifestSha256 &&
		typeof nodeVersion === "string" && versionPattern.test(nodeVersion) &&
		typeof inventorySha256 === "string" && digestPattern.test(inventorySha256), "invalid or mismatched fixture asset pins");
	return { bundleVersion, manifestSha256, nodeVersion, inventorySha256 };
}

function privateDirectoryIdentity(fd: number) {
	const stat = fstatSync(fd, { bigint: true });
	requireCondition(stat.isDirectory() && stat.uid === BigInt(process.getuid!()) &&
		(stat.mode & 0o7777n) === 0o700n && stat.birthtimeNs > 0n, "expected private operator-owned directory with creation identity");
	// Match the native installer's statx receipt encoding for Linux dev_t.
	const major = (stat.dev >> 8n & 0xfffn) | (stat.dev >> 32n & 0xfffff000n);
	const minor = (stat.dev & 0xffn) | (stat.dev >> 12n & 0xffffff00n);
	const second = 1_000_000_000n;
	return [major, minor, stat.ino, stat.birthtimeNs / second, stat.birthtimeNs % second].join(":");
}

function readInstallationReceipt(parent: number, installPath: string, version: string, digest: string, installed: number) {
	return inDirectory(fdChild(parent, ".install-" + version), (state) => {
		privateDirectoryIdentity(state);
		const device = fstatSync(parent).dev;
		const readRecord = (name: string) => {
			const { bytes, mode } = readRegular(fdChild(state, name), 2047, device);
			requireCondition(mode === 0o600, "unsafe installation record mode");
			return bytes;
		};
		const bytes = readRecord("receipt.json");
		requireCondition(bytes.equals(readRecord("attempt.json")) && bytes.equals(readRecord("intent.json")),
			"inconsistent durable install records");
		const receipt = object(JSON.parse(bytes.toString("utf8")));
		requireCondition(bytes.equals(Buffer.from(JSON.stringify(receipt) + "\n")) &&
			receipt.version === version && receipt.digest === digest && receipt.parentPath === installPath &&
			receipt.parentId === privateDirectoryIdentity(parent) && receipt.siblingId === privateDirectoryIdentity(installed),
			"installation receipt does not match the selected installed object");
		return bytes;
	});
}

function openFixtureDirectory(path: string) {
	requireCondition(path.length <= 512 && path.slice(1).split("/").every((part) => /^[A-Za-z0-9._+@-]{1,255}$/.test(part)),
		"unsafe fixture directory path");
	return inAbsoluteParent(path, (parent, name) => openSync(fdChild(parent, name), directoryFlags));
}

function withInstalledFixtureBundle<T>(
	installPath: string, version: string, digest: string, visit: (installed: number, receipt: Buffer) => T,
) {
	const parent = openFixtureDirectory(installPath);
	try {
		return inDirectory(fdChild(parent, version), (installed) =>
			visit(installed, readInstallationReceipt(parent, installPath, version, digest, installed)));
	} finally {
		closeSync(parent);
	}
}

function fixtureInventory(guest: readonly FileRecord[]) {
	const directories = new Set(["."]);
	const rows: [string, number, ...([] | [number, string])][] = [];
	for (const file of guest) {
		const path = file.path.slice("guest/".length);
		requireCondition(!/(?:^|\/)git-core(?:\/|$)/i.test(path) &&
			!(file.mode === 0o755 && /^(?:git(?:-|$)|git\.exe$)/i.test(posix.basename(path))),
			"Git tools are excluded from the fixture");
		requireCondition(!/(?:^|\/)\.(?:ssh|gnupg|aws|docker|git-credentials|netrc|npmrc|pypirc)(?:\/|$)/i.test(path),
			"credential paths are excluded from the fixture");
		rows.push([path, file.mode, file.size, file.sha256]);
		for (let dir = dirname(path); dir !== "."; dir = dirname(dir)) directories.add(dir);
	}
	for (const dir of directories) rows.push([dir, 0o700]);
	rows.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
	return sha256(canonical(rows));
}

async function buildFixture(installPath: string, version: string, digest: string, lock: string, lockDigest: string, output: string) {
	requireCondition(process.arch === "x64" && versionPattern.test(version) && digestPattern.test(digest) &&
		digestPattern.test(lockDigest), "fixture requires Linux x64 and exact reviewed pins");
	requireCondition(output !== installPath && !output.startsWith(installPath + "/"), "fixture output must be outside the installation");
	const selection = fixturePins(lock, lockDigest, version, digest);
	const cancel = new AbortController();
	const interrupt = (signal: string) => cancel.abort(new Error("fixture build interrupted by " + signal));
	process.on("SIGINT", interrupt);
	process.on("SIGTERM", interrupt);
	let outputFd: number | undefined;
	let scratch: string | undefined;
	let scratchIdentity: string | undefined;
	try {
		outputFd = openFixtureDirectory(output);
		const outputIdentity = privateDirectoryIdentity(outputFd);
		const { files, manifest, receipt } = withInstalledFixtureBundle(installPath, version, digest, (installed, receipt) => {
			const measured = measureTree(installed, true);
			return { files: measured.files, manifest: validateLocalBundle(measured.manifest!, measured.files, selection), receipt };
		});
		const node = manifest.files.find(({ role }) => role === "node");
		const nodeSource = manifest.sources.find(({ id }) => id === node?.source);
		requireCondition(node?.path === "guest/opt/kit/bin/node" &&
			nodeSource?.version.replace(/^v/, "") === selection.nodeVersion &&
			manifest.files.some(({ path, role }) => role === "helper" && path === "guest/opt/kit/helper/main.js"),
			"fixture requires the pinned guest Node version and fixed Node/helper paths");
		const guest = manifest.files.filter(({ path }) => path.startsWith("guest/"));
		requireCondition(fixtureInventory(guest) === selection.inventorySha256, "fixture inventory pin mismatch");

		await yieldToSignals();
		cancel.signal.throwIfAborted();
		scratch = mkdtempSync(fdChild(outputFd, ".fixture-"));
		const stage = openSync(scratch, directoryFlags);
		try {
			scratchIdentity = privateDirectoryIdentity(stage);
			for (const asset of files) {
				if (!asset.path.startsWith("guest/")) continue;
				writeProjected(stage, asset.path, asset.bytes, asset.mode);
				await yieldToSignals();
				cancel.signal.throwIfAborted();
			}
			const expected = new Map(guest.map((file) => [file.path, file]));
			measureTree(stage, false, ({ path, mode, bytes }) => {
				const file = expected.get(path);
				requireCondition(file && file.mode === mode && file.size === bytes.length && file.sha256 === sha256(bytes),
					"staged fixture entry differs from reviewed inventory");
				expected.delete(path);
			});
			requireCondition(expected.size === 0, "staged fixture inventory is incomplete");
			await yieldToSignals();
			cancel.signal.throwIfAborted();

			withInstalledFixtureBundle(installPath, version, digest, (_installed, currentReceipt) => {
				requireCondition(receipt.equals(currentReceipt), "installation receipt changed during fixture build");
			});
			const currentOutput = openFixtureDirectory(output);
			try {
				requireCondition(privateDirectoryIdentity(currentOutput) === outputIdentity, "fixture output parent changed");
				const name = posix.basename(scratch);
				inDirectory(fdChild(currentOutput, name), (currentStage) => {
					requireCondition(privateDirectoryIdentity(currentStage) === scratchIdentity, "fixture stage was substituted");
				});
				renameSync(fdChild(stage, "guest"), fdChild(stage, "rootfs"));
				const result = canonical({ directory: output + "/" + name + "/rootfs", selection });
				requireCondition(writeSync(1, result) === result.length, "incomplete fixture receipt");
			} finally {
				closeSync(currentOutput);
			}
		} finally {
			closeSync(stage);
		}
	} catch (error) {
		if (scratch && scratchIdentity) {
			let currentIdentity: string | undefined;
			try { currentIdentity = inDirectory(scratch, privateDirectoryIdentity); }
			catch { /* Leave an inaccessible or substituted name alone. */ }
			if (currentIdentity === scratchIdentity) rmSync(scratch, { recursive: true, force: true });
		}
		throw error;
	} finally {
		if (outputFd !== undefined) closeSync(outputFd);
		process.off("SIGINT", interrupt);
		process.off("SIGTERM", interrupt);
	}
}

function splitUstarName(path: string): [string, string] {
	if (path.length <= 100) return ["", path];
	let split = path.lastIndexOf("/");
	while (split > 155) split = path.lastIndexOf("/", split - 1);
	requireCondition(split > 0 && path.length - split - 1 <= 100, "path cannot be represented in final ustar");
	return [path.slice(0, split), path.slice(split + 1)];
}

function writeFully(fd: number, bytes: Buffer) {
	for (let offset = 0; offset < bytes.length;) {
		const count = writeSync(fd, bytes, offset, bytes.length - offset);
		requireCondition(count > 0, "short output write");
		offset += count;
	}
}

async function writeArchiveBytes(file: FileHandle, bytes: Buffer, signal: AbortSignal) {
	for (let offset = 0; offset < bytes.length;) {
		signal.throwIfAborted();
		const { bytesWritten } = await file.write(bytes, offset, Math.min(MiB, bytes.length - offset));
		requireCondition(bytesWritten > 0, "short archive write");
		offset += bytesWritten;
	}
}

async function emitRecord(file: FileHandle, path: string, bytes: Buffer, mode: number, signal: AbortSignal) {
	const header = Buffer.alloc(block);
	const [prefix, leaf] = splitUstarName(path);
	const put = (text: string, offset: number) => { header.write(text, offset, "ascii"); };
	const octalField = (number: number, offset: number, width: number) =>
		put(number.toString(8).padStart(width - 1, "0") + "\0", offset);
	put(leaf, 0);
	put(prefix, 345);
	octalField(mode, 100, 8);
	octalField(0, 108, 8);
	octalField(0, 116, 8);
	octalField(bytes.length, 124, 12);
	octalField(0, 136, 12);
	put("0", 156);
	put("ustar\0" + "00", 257);
	header.fill(32, 148, 156);
	put(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0") + "\0 ", 148);
	await writeArchiveBytes(file, header, signal);
	await writeArchiveBytes(file, bytes, signal);
	await writeArchiveBytes(file, Buffer.alloc((block - bytes.length % block) % block), signal);
}

async function emit(plan: InputPlan, spec: Projection[], tree: string, evidence: string, archive: string) {
	const treePath = absolute(tree);
	requireCondition(absolute(archive) !== treePath && !archive.startsWith(treePath + "/"),
		"archive output must be outside the composed tree");
	const release = object(readJson(evidence));
	closed(release, ["releaseSource", "sources"]);
	requireCondition(Array.isArray(release.sources), "invalid release source set");
	const sources = release.sources.map(object).sort((a, b) => String(a.id) < String(b.id) ? -1 : 1);
	const evidenceBySource = new Map(sources.map((source) => [source.id, source]));
	const inputById = new Map(plan.inputs.map((input) => [input.id, input]));
	const candidates = spec.map((file) => {
		const row = inventoryRow(file);
		const archive = inputById.get(file.input)!;
		const record = evidenceBySource.get(row.source);
		requireCondition(record && (archive.kind === "raw" || record.sha256 === archive.sha256),
			"release evidence does not match the projected source");
		return row;
	});
	const manifest = canonical({
		abi: plan.abi, bundleVersion: plan.bundleVersion, files: candidates, platform: "linux-x64",
		releaseSource: release.releaseSource, schemaVersion: 1, sources,
	});
	const cancel = new AbortController();
	const interrupt = (signal: NodeJS.Signals) => cancel.abort(new Error("archive emission interrupted by " + signal));
	process.on("SIGINT", interrupt);
	process.on("SIGTERM", interrupt);
	try {
		const fd = inAbsoluteParent(tree, (parent, leaf) => openSync(fdChild(parent, leaf), directoryFlags));
		try {
			const { files } = measureTree(fd, false);
			validateLocalBundle(manifest, files, { bundleVersion: plan.bundleVersion, manifestSha256: sha256(manifest) });
			const byPath = new Map(files.map((file) => [file.path, file.bytes]));
			const { fd: out, name } = openAbsoluteParent(archive);
			try {
				await publishEmission(fd, out, name, manifest, candidates, byPath, cancel.signal);
			} finally {
				closeSync(out);
			}
		} finally {
			closeSync(fd);
		}
	} finally {
		process.off("SIGINT", interrupt);
		process.off("SIGTERM", interrupt);
	}
}

async function publishEmission(
	tree: number, out: number, name: string, manifest: Buffer, candidates: FileRecord[],
	byPath: Map<string, Buffer>, signal: AbortSignal,
) {
	const scratch = mkdtempSync(fdChild(out, ".emit-"));
	const archivePath = fdChild(out, name);
	const manifestPath = fdChild(tree, "manifest.json");
	const temporaryArchive = scratch + "/bundle.tar";
	let manifestScratch: string | undefined;
	let publishedArchive = false;
	let publishedManifest = false;
	try {
		const target = await openAsync(temporaryArchive, "wx", 0o600);
		try {
			await emitRecord(target, "manifest.json", manifest, 0o644, signal);
			for (const file of candidates) await emitRecord(target, file.path, byPath.get(file.path)!, file.mode, signal);
			await writeArchiveBytes(target, Buffer.alloc(2 * block), signal);
		} finally {
			await target.close();
		}
		signal.throwIfAborted();

		manifestScratch = mkdtempSync(fdChild(tree, ".emit-"));
		const temporaryManifest = manifestScratch + "/manifest.json";
		writeFileSync(temporaryManifest, manifest, { flag: "wx", mode: 0o600 });
		linkSync(temporaryArchive, archivePath);
		publishedArchive = true;
		linkSync(temporaryManifest, manifestPath);
		publishedManifest = true;
		rmSync(manifestScratch, { recursive: true, force: true });
		rmSync(scratch, { recursive: true, force: true });
	} catch (error) {
		const failures = [error];
		const paths = [publishedManifest ? manifestPath : undefined, publishedArchive ? archivePath : undefined,
			manifestScratch, scratch];
		for (const path of paths) {
			if (path === undefined) continue;
			try {
				rmSync(path, { recursive: path === scratch || path === manifestScratch, force: true });
			} catch (cleanupError) {
				failures.push(cleanupError);
			}
		}
		if (failures.length > 1) {
			throw new AggregateError(failures, `could not roll back emission: ${failures.map(String).join(", ")}`);
		}
		throw error;
	}
}

function argumentsFor(values: string[], keys: string[]) {
	requireCondition(values.length === keys.length * 2, "invalid command arguments");
	return keys.map((key, index) => {
		requireCondition(values[index * 2] === "--" + key && values[index * 2 + 1], "invalid command arguments");
		return values[index * 2 + 1]!;
	});
}

async function main([command, ...values]: string[]) {
	requireCondition(process.platform === "linux" && process.getuid?.() !== 0, "requires unprivileged Linux");
	process.umask(0o077);
	if (command === "verify-tree-fd") {
		const [version, digest] = argumentsFor(values, ["version", "digest"]) as [string, string];
		requireCondition(versionPattern.test(version) && digestPattern.test(digest), "invalid reviewed selection");
		const { files, manifest } = measureTree(3, true);
		validateLocalBundle(manifest!, files, { bundleVersion: version, manifestSha256: digest });
	} else if (command === "fixture-rootfs") {
		const [install, version, digest, lock, lockDigest, output] = argumentsFor(values,
			["install", "version", "digest", "lock", "lock-digest", "output-parent"]) as [string, string, string, string, string, string];
		await buildFixture(install, version, digest, lock, lockDigest, output);
	} else if (command === "inspect") {
		const [planPath, inputs] = argumentsFor(values, ["input-plan", "inputs"]) as [string, string];
		scanInputs(inputPlan(planPath), inputs, ({ id }, members) => {
			const inventory = Array.from(members, ([path, item]) => item.type === "file"
				? { path, type: item.type, mode: item.mode, size: item.bytes.length, sha256: sha256(item.bytes) }
				: { path, ...item });
			writeFully(1, canonical({ id, inventory }));
		});
	} else if (command === "compose" || command === "project") {
		const [planPath, inputs, memberMap, output] = argumentsFor(values, ["input-plan", "inputs", "member-map", "output"]) as [string, string, string, string];
		const plan = inputPlan(planPath);
		const specs = mapFiles(memberMap, plan, command === "compose");
		if (command === "compose") {
			validateLocalBundleInventory(plan.abi, specs.map(inventoryRow), specs.map((item) => item.source));
		}
		compose(plan, specs, inputs, output);
	} else if (command === "emit") {
		const [planPath, tree, memberMap, evidence, archive] =
			argumentsFor(values, ["input-plan", "tree", "member-map", "release-evidence", "archive"]) as [string, string, string, string, string];
		const plan = inputPlan(planPath);
		await emit(plan, mapFiles(memberMap, plan, true), tree, evidence, archive);
	} else {
		throw new Error("expected inspect, project, compose, emit, verify-tree-fd or fixture-rootfs");
	}
}

try { await main(process.argv.slice(2)); }
catch (error) {
	process.stderr.write(`toolchain composition refused: ${(error as Error).message}\n`);
	process.exitCode = 1;
}
