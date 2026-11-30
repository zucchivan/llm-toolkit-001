#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <linux/fs.h>
#include <openssl/evp.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/mman.h>
#include <sys/random.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

#define PATH_CAP 512
#define RECORD_CAP 2048
#define ID_CAP 96
#define FILE_CAP (256ULL * 1024 * 1024)
#define TREE_CAP (2ULL * 1024 * 1024 * 1024 + 4ULL * 1024 * 1024)
#define DIRECTORY_FLAGS (O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
#define INPUT_FLAGS (O_RDONLY | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC)

static const char *version;
static const char *digest;
static const char *install_parent;
static const char *node_path;
static int node_fd;
static int verifier_fd;
static struct stat node_snapshot;
static uid_t operator_uid;

struct transaction {
	char parent_id[ID_CAP];
	char stage[PATH_CAP];
	char stage_id[ID_CAP];
	char receipt_digest[65];
	char sibling[96];
	char sibling_id[ID_CAP];
};

struct tree_budget {
	unsigned paths;
	unsigned files;
	uint64_t bytes;
};

static void write_all(int fd, const void *contents, size_t length);

static void require(bool condition, const char *message)
{
	if (!condition) {
		fprintf(stderr, "toolchain install refused: %s\n", message);
		exit(EXIT_FAILURE);
	}
}

static bool is_hex(const char *text, size_t length)
{
	return strlen(text) == length && strspn(text, "0123456789abcdef") == length;
}

static bool valid_version(const char *text)
{
	for (int component = 0; component < 3; component++) {
		size_t digits = strspn(text, "0123456789");
		if (!digits || digits > 9 || (*text == '0' && digits != 1)) return false;
		text += digits;
		if (component == 2) return *text == '\0';
		if (*text++ != '.') return false;
	}
	return false;
}

static bool safe_name(const char *text)
{
	const char *allowed = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._+@-";
	size_t len = strlen(text);
	return len > 0 && len <= 255 && strspn(text, allowed) == len &&
		strcmp(text, ".") && strcmp(text, "..");
}

static bool safe_absolute(const char *text)
{
	if (*text != '/' || strlen(text) >= PATH_CAP) return false;
	while (*text) {
		const char *start = ++text;
		size_t len = strcspn(start, "/");
		if (len == 0 || len > 255) return false;
		char part[256];
		memcpy(part, start, len);
		part[len] = '\0';
		if (!safe_name(part)) return false;
		text += len;
	}
	return true;
}

static struct stat file_stat(int fd)
{
	struct stat st;
	require(fstat(fd, &st) == 0, "cannot stat opened resource");
	return st;
}

static bool same_snapshot(struct stat a, struct stat b)
{
	return a.st_dev == b.st_dev && a.st_ino == b.st_ino && a.st_size == b.st_size &&
		a.st_mode == b.st_mode && a.st_uid == b.st_uid && a.st_nlink == b.st_nlink &&
		a.st_mtim.tv_sec == b.st_mtim.tv_sec && a.st_mtim.tv_nsec == b.st_mtim.tv_nsec &&
		a.st_ctim.tv_sec == b.st_ctim.tv_sec && a.st_ctim.tv_nsec == b.st_ctim.tv_nsec;
}

static int open_absolute(const char *path, int flags)
{
	require(safe_absolute(path), "unsafe absolute path");
	int parent = open("/", DIRECTORY_FLAGS);
	require(parent >= 0, "cannot open filesystem root");
	char parts[PATH_CAP];
	strcpy(parts, path + 1);
	char *part = parts;
	for (unsigned depth = 0;; depth++) {
		char *slash = strchr(part, '/');
		if (slash) *slash = '\0';
		int child = openat(parent, part, slash ? DIRECTORY_FLAGS : flags);
		close(parent);
		require(child >= 0, "cannot securely open named resource");
		if (!slash) return child;
		struct stat st = file_stat(child);
		bool sticky_tmp = depth == 0 && !strcmp(part, "tmp") &&
			st.st_uid == 0 && (st.st_mode & S_ISVTX);
		require((st.st_uid == 0 || st.st_uid == operator_uid) &&
			(sticky_tmp || !(st.st_mode & 0022)), "unsafe directory ancestry");
		parent = child;
		part = slash + 1;
	}
}

static void hex_digest(const unsigned char *bytes, size_t size, char output[65])
{
	require(size == 32, "wrong SHA-256 length");
	for (size_t i = 0; i < size; i++) snprintf(output + i * 2, 3, "%02x", bytes[i]);
}

static void digest_bytes(const void *data, size_t size, char output[65])
{
	unsigned char bytes[EVP_MAX_MD_SIZE];
	unsigned int measured = 0;
	require(EVP_Digest(data, size, bytes, &measured, EVP_sha256(), NULL) == 1, "SHA-256 failed");
	hex_digest(bytes, measured, output);
}

static int open_pinned_tool(const char *path, const char *expected, bool executable, struct stat *snapshot, int copy)
{
	require(is_hex(expected, 64), "invalid setup tool digest");
	int fd = open_absolute(path, INPUT_FLAGS);
	struct stat before = file_stat(fd);
	require(S_ISREG(before.st_mode) && before.st_nlink == 1 && (before.st_uid == 0 || before.st_uid == operator_uid) &&
		!(before.st_mode & 07022) && (!executable || (before.st_mode & 0100)) &&
		before.st_size > 0 && (uint64_t)before.st_size <= FILE_CAP, "unsafe setup tool");
	EVP_MD_CTX *context = EVP_MD_CTX_new();
	require(context && EVP_DigestInit_ex(context, EVP_sha256(), NULL) == 1, "cannot initialize tool measurement");
	unsigned char buffer[65536];
	off_t offset = 0;
	while (offset < before.st_size) {
		size_t chunk = (uint64_t)(before.st_size - offset) < sizeof(buffer) ?
			(size_t)(before.st_size - offset) : sizeof(buffer);
		ssize_t count = pread(fd, buffer, chunk, offset);
		require(count > 0 && EVP_DigestUpdate(context, buffer, (size_t)count) == 1, "cannot measure setup tool");
		if (copy >= 0) write_all(copy, buffer, (size_t)count);
		offset += count;
	}
	unsigned char bytes[EVP_MAX_MD_SIZE];
	unsigned int length = 0;
	require(EVP_DigestFinal_ex(context, bytes, &length) == 1, "cannot finish setup tool measurement");
	EVP_MD_CTX_free(context);
	char measured[65];
	hex_digest(bytes, length, measured);
	require(!strcmp(measured, expected) && same_snapshot(before, file_stat(fd)), "setup tool pin changed");
	*snapshot = before;
	return fd;
}

static _Noreturn void exec_verifier(int tree, int lock, char *const args[])
{
	require(lseek(verifier_fd, 0, SEEK_SET) == 0, "cannot rewind sealed verifier");
	int execution = fcntl(node_fd, F_DUPFD_CLOEXEC, 10);
	int input = fcntl(tree, F_DUPFD_CLOEXEC, 10);
	int script = fcntl(verifier_fd, F_DUPFD_CLOEXEC, 10);
	int held_lock = lock < 0 ? -1 : fcntl(lock, F_DUPFD_CLOEXEC, 10);
	if (execution < 0 || input < 0 || script < 0 || dup2(input, 3) != 3 ||
		dup2(script, STDIN_FILENO) != STDIN_FILENO ||
		(lock >= 0 && (held_lock < 0 || dup2(held_lock, 4) != 4)))
		_exit(126);
	char *const env[] = { "LC_ALL=C", NULL };
	fexecve(execution, args, env);
	_exit(126);
}

static void verify_tree(int tree)
{
	require(same_snapshot(file_stat(node_fd), node_snapshot), "pinned Node changed");
	pid_t child = fork();
	require(child >= 0, "cannot start read-only inventory verifier");
	if (child == 0) {
		char *const args[] = { (char *)node_path, "--input-type=module", "-", "verify-tree-fd",
			"--version", (char *)version, "--digest", (char *)digest, NULL };
		exec_verifier(tree, -1, args);
	}
	int status;
	pid_t result;
	do { result = waitpid(child, &status, 0); } while (result < 0 && errno == EINTR);
	require(result == child && WIFEXITED(status) && WEXITSTATUS(status) == 0,
		"complete bundle inventory or manifest failed verification");
	require(same_snapshot(file_stat(node_fd), node_snapshot), "pinned Node changed during verification");
}

static void insist_private(int fd)
{
	struct stat st = file_stat(fd);
	require(S_ISDIR(st.st_mode) && st.st_uid == operator_uid && (st.st_mode & 07777) == 0700,
		"directory must be operator-owned and private");
}

static void identity(int fd, char buffer[ID_CAP])
{
	struct statx info;
	unsigned int requested = STATX_INO | STATX_BTIME;
	require(statx(fd, "", AT_EMPTY_PATH | AT_STATX_SYNC_AS_STAT, requested, &info) == 0 &&
		(info.stx_mask & requested) == requested, "filesystem cannot report stable creation identity");
	int length = snprintf(buffer, ID_CAP, "%u:%u:%" PRIu64 ":%" PRId64 ":%u",
		info.stx_dev_major, info.stx_dev_minor, (uint64_t)info.stx_ino,
		(int64_t)info.stx_btime.tv_sec, info.stx_btime.tv_nsec);
	require(length > 0 && length < ID_CAP, "identity exceeds limit");
}

static void check_identity(int fd, const char *expected)
{
	char observed[ID_CAP];
	identity(fd, observed);
	require(!strcmp(observed, expected), "recovery-required: recorded directory identity changed");
}

static void check_parent_path(const char *expected)
{
	int fd = open_absolute(install_parent, DIRECTORY_FLAGS);
	insist_private(fd);
	check_identity(fd, expected);
	close(fd);
}

static void sync_fd(int fd)
{
	require(fsync(fd) == 0, "durability sync failed");
}

static void write_all(int fd, const void *contents, size_t length)
{
	const unsigned char *bytes = contents;
	while (length > 0) {
		ssize_t count = write(fd, bytes, length);
		if (count < 0 && errno == EINTR) continue;
		require(count > 0, "write failed");
		bytes += count;
		length -= (size_t)count;
	}
}

static void copy_file(int input, int output, struct stat before)
{
	unsigned char buffer[65536];
	off_t offset = 0;
	while (offset < before.st_size) {
		size_t limit = (uint64_t)(before.st_size - offset) < sizeof(buffer) ?
			(size_t)(before.st_size - offset) : sizeof(buffer);
		ssize_t count = read(input, buffer, limit);
		if (count < 0 && errno == EINTR) continue;
		require(count > 0, "stage file truncated");
		write_all(output, buffer, (size_t)count);
		offset += count;
	}
	require(same_snapshot(before, file_stat(input)), "stage file changed during copy");
	require(fchmod(output, before.st_mode & 07777) == 0, "cannot set exact file mode");
	sync_fd(output);
}

static void copy_tree(int source, int destination, dev_t device, size_t prefix, struct tree_budget *budget)
{
	insist_private(source);
	struct stat before = file_stat(source);
	require(before.st_dev == device, "stage crosses a filesystem boundary");
	int listing = openat(source, ".", DIRECTORY_FLAGS);
	require(listing >= 0, "cannot reopen stage directory for enumeration");
	DIR *entries = fdopendir(listing);
	require(entries != NULL, "cannot enumerate stage");
	for (;;) {
		errno = 0;
		struct dirent *item = readdir(entries);
		if (!item) {
			require(errno == 0, "cannot read stage directory");
			break;
		}
		const char *name = item->d_name;
		if (!strcmp(name, ".") || !strcmp(name, "..")) continue;
		size_t length = prefix + strlen(name);
		require(safe_name(name) && length <= 512 && ++budget->paths <= 65537, "stage path limit or invalid name");
		struct stat st;
		require(fstatat(source, name, &st, AT_SYMLINK_NOFOLLOW) == 0 && st.st_dev == device &&
			st.st_uid == operator_uid, "cannot verify stage member");
		if (S_ISDIR(st.st_mode)) {
			int in = openat(source, name, DIRECTORY_FLAGS);
			require(in >= 0 && same_snapshot(st, file_stat(in)), "stage directory substituted");
			require(mkdirat(destination, name, 0700) == 0, "cannot create private directory");
			int out = openat(destination, name, DIRECTORY_FLAGS);
			require(out >= 0, "cannot open private directory");
			copy_tree(in, out, device, length + 1, budget);
			close(in);
			close(out);
		} else {
			mode_t mode = st.st_mode & 07777;
			bool manifest = !prefix && !strcmp(name, "manifest.json");
			require(S_ISREG(st.st_mode) && st.st_nlink == 1 && st.st_size >= 0 && (uint64_t)st.st_size <= FILE_CAP &&
				(manifest ? mode == 0600 && st.st_size <= 4 * 1024 * 1024 : mode == 0644 || mode == 0755) &&
				++budget->files <= 16385, "invalid stage file type, mode or size");
			budget->bytes += (uint64_t)st.st_size;
			require(budget->bytes <= TREE_CAP, "stage exceeds aggregate byte limit");
			int in = openat(source, name, INPUT_FLAGS);
			require(in >= 0 && same_snapshot(st, file_stat(in)), "stage file substituted");
			int out = openat(destination, name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
			require(out >= 0, "cannot create private file");
			copy_file(in, out, st);
			close(in);
			require(close(out) == 0, "cannot close copied file");
		}
	}
	require(closedir(entries) == 0 && same_snapshot(before, file_stat(source)), "stage directory changed during copy");
	sync_fd(destination);
}

static void random_name(const char *prefix, char output[96])
{
	unsigned char nonce[16];
	require(getrandom(nonce, sizeof(nonce), 0) == (ssize_t)sizeof(nonce), "cannot get transaction nonce");
	size_t start = strlen(prefix);
	require(start + 33 <= 96, "internal temporary path limit");
	memcpy(output, prefix, start);
	for (size_t i = 0; i < sizeof(nonce); i++) snprintf(output + start + i * 2, 3, "%02x", nonce[i]);
}

static bool absent(int root, const char *name)
{
	struct stat st;
	if (fstatat(root, name, &st, AT_SYMLINK_NOFOLLOW) == 0) return false;
	require(errno == ENOENT, "cannot determine destination occupancy");
	return true;
}

static void check_private_record(int fd)
{
	struct stat st = file_stat(fd);
	require(S_ISREG(st.st_mode) && st.st_uid == operator_uid && st.st_nlink == 1 &&
		(st.st_mode & 07777) == 0600, "invalid private state or receipt file");
}

static void load_record(int fd, char contents[RECORD_CAP])
{
	check_private_record(fd);
	struct stat before = file_stat(fd);
	require(before.st_size > 0 && before.st_size < RECORD_CAP, "invalid record size");
	size_t used = 0;
	while (used < (size_t)before.st_size) {
		ssize_t count = read(fd, contents + used, (size_t)before.st_size - used);
		if (count < 0 && errno == EINTR) continue;
		require(count > 0, "truncated record");
		used += (size_t)count;
	}
	require(!memchr(contents, '\0', used) && same_snapshot(before, file_stat(fd)), "record changed or contains NUL");
	contents[used] = '\0';
}

static bool read_record(int state, const char *name, char contents[RECORD_CAP])
{
	int fd = openat(state, name, INPUT_FLAGS);
	if (fd < 0 && errno == ENOENT) return false;
	require(fd >= 0, "cannot open durable state record");
	load_record(fd, contents);
	close(fd);
	return true;
}

static void fault_point(const char *point)
{
#ifdef KIT_INSTALL_TEST_FAULTS
	const char *selected = getenv("KIT_INSTALL_TEST_STOP");
	if (selected && !strcmp(selected, point)) _exit(86);
	const char *pause = getenv("KIT_INSTALL_TEST_PAUSE");
	if (pause && !strcmp(pause, point)) raise(SIGSTOP);
#else
	(void)point;
#endif
}

static void persist_record(int state, const char *name, const char *contents)
{
	char private_name[96];
	random_name(".record-", private_name);
	int fd = openat(state, private_name, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, 0600);
	require(fd >= 0, "cannot create private transaction record");
#ifdef KIT_INSTALL_TEST_FAULTS
	if (!strcmp(name, "receipt.json") && getenv("KIT_INSTALL_TEST_FAIL_RECEIPT_WRITE")) {
		int full = open("/dev/full", O_WRONLY | O_CLOEXEC);
		require(full >= 0 && dup2(full, fd) == fd, "cannot inject receipt write failure");
		close(full);
	}
#endif
	write_all(fd, contents, strlen(contents));
	sync_fd(fd);
	require(close(fd) == 0, "cannot close transaction record");
	if (!strcmp(name, "receipt.json")) fault_point("before-receipt-link");
	require(renameat2(state, private_name, state, name, RENAME_NOREPLACE) == 0,
		"cannot publish create-only transaction record");
	if (!strcmp(name, "receipt.json")) fault_point("before-receipt-sync");
	sync_fd(state);
}

static void encode_transaction(const struct transaction *tx, char contents[RECORD_CAP])
{
	int length = snprintf(contents, RECORD_CAP,
		"{\"version\":\"%s\",\"digest\":\"%s\",\"parentPath\":\"%s\",\"parentId\":\"%s\",\"stage\":\"%s\","
		"\"stageId\":\"%s\",\"stageReceiptSha256\":\"%s\",\"sibling\":\"%s\",\"siblingId\":\"%s\"}\n",
		version, digest, install_parent, tx->parent_id, tx->stage, tx->stage_id, tx->receipt_digest, tx->sibling, tx->sibling_id);
	require(length > 0 && length < RECORD_CAP, "transaction record exceeds limit");
}

static void parse_transaction(const char *contents, struct transaction *tx)
{
	char record_version[32], record_digest[65], parent_path[PATH_CAP];
	int fields = sscanf(contents,
		"{\"version\":\"%31[0-9.]\",\"digest\":\"%64[0-9a-f]\",\"parentPath\":\"%511[^\"]\",\"parentId\":\"%95[0-9:-]\",\"stage\":\"%511[^\"]\","
		"\"stageId\":\"%95[0-9:-]\",\"stageReceiptSha256\":\"%64[0-9a-f]\",\"sibling\":\"%95[^\"]\",\"siblingId\":\"%95[0-9:-]\"}",
		record_version, record_digest, parent_path, tx->parent_id, tx->stage, tx->stage_id, tx->receipt_digest,
		tx->sibling, tx->sibling_id);
	require(fields == 9 && !strcmp(record_version, version) && !strcmp(record_digest, digest) &&
		!strcmp(parent_path, install_parent) &&
		is_hex(tx->receipt_digest, 64) && safe_absolute(tx->stage) &&
		safe_name(tx->sibling) && !strncmp(tx->sibling, ".stage-", 7) && is_hex(tx->sibling + 7, 32),
		"recovery-required: invalid or mismatched transaction record");
	char encoded[RECORD_CAP];
	encode_transaction(tx, encoded);
	require(!strcmp(encoded, contents), "recovery-required: noncanonical transaction record");
}

static void receive_stage(const char *path, struct transaction *tx)
{
	char contents[RECORD_CAP];
	int fd = open_absolute(path, INPUT_FLAGS);
	load_record(fd, contents);
	close(fd);
	char receipt_version[32], receipt_digest[65];
	int fields = sscanf(contents, "{\"directory\":\"%511[^\"]\",\"selection\":{\"bundleVersion\":\"%31[0-9.]\","
		"\"manifestSha256\":\"%64[0-9a-f]\"}}", tx->stage, receipt_version, receipt_digest);
	const char *prefix = "/tmp/kit-bundle-stage-";
	require(fields == 3 && !strcmp(receipt_version, version) && !strcmp(receipt_digest, digest) &&
		!strncmp(tx->stage, prefix, strlen(prefix)) && safe_name(tx->stage + strlen("/tmp/")) &&
		strlen(tx->stage) > strlen(prefix), "invalid or mismatched preparation receipt");
	char expected[RECORD_CAP];
	int length = snprintf(expected, sizeof(expected), "{\"directory\":\"%s\",\"selection\":{\"bundleVersion\":\"%s\","
		"\"manifestSha256\":\"%s\"}}\n", tx->stage, version, digest);
	require(length > 0 && length < RECORD_CAP && !strcmp(contents, expected), "invalid preparation receipt bytes");
	digest_bytes(contents, strlen(contents), tx->receipt_digest);
}

static int open_state(int parent, const char *name, bool recover)
{
	if (absent(parent, name)) {
		require(!recover && absent(parent, version), "recovery-required: no state or occupied destination");
		require(mkdirat(parent, name, 0700) == 0 || errno == EEXIST, "cannot create private state");
		sync_fd(parent);
	}
	int state = openat(parent, name, DIRECTORY_FLAGS);
	require(state >= 0, "cannot reopen private state");
	insist_private(state);
	return state;
}

static int take_lock(int state, bool existing)
{
	int flags = O_RDWR | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC;
	int fd = openat(state, "lock", existing ? flags : flags | O_CREAT, 0600);
	require(fd >= 0, "cannot open transaction lock");
	check_private_record(fd);
	require(flock(fd, LOCK_EX) == 0, "cannot lock transaction");
	struct stat named;
	require(fstatat(state, "lock", &named, AT_SYMLINK_NOFOLLOW) == 0 &&
		same_snapshot(named, file_stat(fd)), "lock identity changed");
	sync_fd(fd);
	sync_fd(state);
	return fd;
}

static void check_named_directory(int parent, const char *name, int held, const char *expected)
{
	int named = openat(parent, name, DIRECTORY_FLAGS);
	require(named >= 0, "recovery-required: transaction directory missing or inaccessible");
	check_identity(named, expected);
	require(same_snapshot(file_stat(named), file_stat(held)), "recovery-required: transaction directory changed");
	close(named);
}

static int open_sibling(int parent, const char *name, const char *expected)
{
	int fd = openat(parent, name, DIRECTORY_FLAGS);
	require(fd >= 0, "recovery-required: transaction directory missing or inaccessible");
	insist_private(fd);
	check_identity(fd, expected);
	return fd;
}

static int validate_sibling(int parent, const char *name, const char *expected)
{
	int fd = open_sibling(parent, name, expected);
	verify_tree(fd);
	check_named_directory(parent, name, fd, expected);
	return fd;
}

static void prepare_transaction(int parent, const char *receipt, struct transaction *tx)
{
	receive_stage(receipt, tx);
	int stage = open_absolute(tx->stage, DIRECTORY_FLAGS);
	insist_private(stage);
	identity(stage, tx->stage_id);
	verify_tree(stage);

	random_name(".stage-", tx->sibling);
	require(mkdirat(parent, tx->sibling, 0700) == 0, "cannot allocate private install sibling");
	int sibling = openat(parent, tx->sibling, DIRECTORY_FLAGS);
	require(sibling >= 0, "cannot reopen private sibling");
	insist_private(sibling);
	identity(sibling, tx->sibling_id);
	struct tree_budget budget = {0};
	copy_tree(stage, sibling, file_stat(stage).st_dev, 0, &budget);
	verify_tree(sibling);
	close(sibling);
	close(stage);
	sync_fd(parent);
}

struct install_records {
	char intent[RECORD_CAP];
	bool has_intent;
	bool has_attempt;
	bool has_receipt;
};

static void load_install_records(int parent, int state, struct install_records *records, struct transaction *tx)
{
	char attempt[RECORD_CAP], receipt[RECORD_CAP];
	records->has_intent = read_record(state, "intent.json", records->intent);
	records->has_attempt = read_record(state, "attempt.json", attempt);
	records->has_receipt = read_record(state, "receipt.json", receipt);
	require((!records->has_attempt || records->has_intent) && (!records->has_receipt || records->has_attempt) &&
		(!records->has_attempt || !strcmp(records->intent, attempt)) &&
		(!records->has_receipt || !strcmp(records->intent, receipt)),
		"recovery-required: inconsistent durable install records");
	if (records->has_intent) {
		parse_transaction(records->intent, tx);
		check_identity(parent, tx->parent_id);
	}
}

static void sync_completed_install(int parent, int state, const struct transaction *tx, bool has_receipt)
{
	check_parent_path(tx->parent_id);
	sync_fd(parent);
	// A receipt name may be visible after a prior process died before syncing it.
	if (has_receipt) {
#ifdef KIT_INSTALL_TEST_FAULTS
		if (getenv("KIT_INSTALL_TEST_FAIL_COMPLETION_SYNC")) state = -1;
#endif
		sync_fd(state);
	}
}

static void install(int parent, int state, const char *stage_receipt, bool recover)
{
	struct install_records records;
	struct transaction tx = {0};
	load_install_records(parent, state, &records, &tx);
	if (records.has_intent) {
		if (!recover) {
			struct transaction supplied = {0};
			receive_stage(stage_receipt, &supplied);
			require(!strcmp(supplied.receipt_digest, tx.receipt_digest), "preparation receipt differs from intent");
		}
	} else {
		require(!recover && absent(parent, version), "no install intent or version is occupied");
		identity(parent, tx.parent_id);
		prepare_transaction(parent, stage_receipt, &tx);
		fault_point("before-intent");
		encode_transaction(&tx, records.intent);
		persist_record(state, "intent.json", records.intent);
		fault_point("after-intent");
	}

	if (!records.has_attempt) {
		require(absent(parent, version), "destination version is occupied");
		int sibling = validate_sibling(parent, tx.sibling, tx.sibling_id);
		struct stat verified = file_stat(sibling);
		persist_record(state, "attempt.json", records.intent);
		fault_point("after-attempt");
		check_parent_path(tx.parent_id);
		require(same_snapshot(verified, file_stat(sibling)), "recovery-required: verified sibling changed");
		check_named_directory(parent, tx.sibling, sibling, tx.sibling_id);
		verify_tree(sibling);
		check_named_directory(parent, tx.sibling, sibling, tx.sibling_id);
		require(renameat2(parent, tx.sibling, parent, version, RENAME_NOREPLACE) == 0,
			"recovery-required: no-replace publication failed");
		fault_point("after-rename");
		close(sibling);
	}
	close(validate_sibling(parent, version, tx.sibling_id));
	sync_completed_install(parent, state, &tx, records.has_receipt);
	fault_point("after-parent-sync");
	if (!records.has_receipt) {
		persist_record(state, "receipt.json", records.intent);
		fault_point("after-receipt");
	}
	require(fputs(records.intent, stdout) >= 0 && fflush(stdout) == 0, "could not report durable receipt");
}

static _Noreturn void fixture(int parent, int state, int lock, char *const argv[])
{
	struct install_records records;
	struct transaction tx = {0};
	load_install_records(parent, state, &records, &tx);
	require(records.has_receipt, "recovery-required: installation receipt is missing");
	int tree = open_sibling(parent, version, tx.sibling_id);
	sync_completed_install(parent, state, &tx, true);
	check_named_directory(parent, version, tree, tx.sibling_id);
	require(same_snapshot(file_stat(node_fd), node_snapshot), "pinned Node changed");

	// The sealed builder validates the complete inventory from FD 3 before staging.
	// FD 4 keeps the native transaction lock held until the builder exits.
	char *const args[] = { (char *)node_path, "--input-type=module", "-", "fixture-rootfs-fd",
		"--install", argv[2], "--version", argv[3], "--digest", argv[4], "--lock", argv[9],
		"--lock-digest", argv[10], "--output-parent", argv[11], NULL };
	exec_verifier(tree, lock, args);
}

int main(int argc, char **argv)
{
	operator_uid = getuid();
	require(operator_uid != 0 && operator_uid == geteuid() && getgid() == getegid(),
		"installation requires an unprivileged operator");
	umask(077);
	require(argc >= 2, "expected publish, recover or fixture");
	bool recover = !strcmp(argv[1], "recover");
	bool build_fixture = !strcmp(argv[1], "fixture");
	require((recover && argc == 9) || (!strcmp(argv[1], "publish") && argc == 10) || (build_fixture && argc == 12),
		"usage: install-toolchain publish|recover|fixture PARENT VERSION SHA256 NODE NODE_SHA256 BUNDLED_VERIFIER "
		"VERIFIER_SHA256 [STAGE_RECEIPT | FIXTURE_LOCK LOCK_SHA256 OUTPUT_PARENT]");
	version = argv[3];
	digest = argv[4];
	install_parent = argv[2];
	require(valid_version(version) && is_hex(digest, 64), "invalid reviewed selection");
	node_path = argv[5];
	node_fd = open_pinned_tool(node_path, argv[6], true, &node_snapshot, -1);
	verifier_fd = memfd_create("kit-install-verifier", MFD_CLOEXEC | MFD_ALLOW_SEALING);
	require(verifier_fd >= 0, "cannot allocate private verifier snapshot");
	struct stat verifier_snapshot;
	close(open_pinned_tool(argv[7], argv[8], false, &verifier_snapshot, verifier_fd));
	require(fcntl(verifier_fd, F_ADD_SEALS, F_SEAL_WRITE | F_SEAL_GROW | F_SEAL_SHRINK | F_SEAL_SEAL) == 0,
		"cannot seal verifier snapshot");
	int parent = open_absolute(install_parent, DIRECTORY_FLAGS);
	insist_private(parent);
	char state_name[48];
	snprintf(state_name, sizeof(state_name), ".install-%s", version);
	int state = open_state(parent, state_name, recover || build_fixture);
	int lock = take_lock(state, build_fixture);
	if (build_fixture) fixture(parent, state, lock, argv);
	install(parent, state, recover ? NULL : argv[9], recover);
	close(lock);
	close(state);
	close(parent);
	close(verifier_fd);
	close(node_fd);
	return EXIT_SUCCESS;
}
