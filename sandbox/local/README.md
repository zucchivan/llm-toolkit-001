# Linux local sandbox — setup and implementation status

**Built-in containment is deferred at M1-P03/S5.** The current loop executes
project tools, gates and probes in the CLI's environment. Use trusted projects
and fixtures only. Ordinary builds and tests run on standard GitHub-hosted
Ubuntu. This runbook is for resuming native qualification on a qualified host.
The S2 native source and offline build script are present.
The bundle format, offline validator, composer, archive intake and native
installer and fixture builder are available for offline setup. Live
installation, real fixture pins and enrollment remain pending. The opt-in S5
adapter and conformance entry point are available for source review.
[Current engineering sequence](../../docs/engineering-plan/README.md#current-sequence)

## Approved choices (2026-11-26)

- A kit-owned **Rust launcher**, separate from the JS guest helper, uses Linux
  `clone3(CLONE_INTO_CGROUP)` to place a child in the exact already-journaled
  cgroup-v2 lease before executable/project instructions can run. No spawn-then-
  move, PID-only fence or systemd scope substitution. On owner loss/timeout,
  kill the exact cgroup and verify `populated 0`; never trust guest fence claims.
- **Versioned complete toolchain bundles** are the supported setup direction,
  rather than rebuilding from arbitrary host installations. Cover host launcher
  and selected bwrap identity, guest Node/rootfs/ABI/loader/libraries, fixed helper
  plus full imports, shell/utilities and dependencies/locks. Do not expose host-
  only launcher/bwrap to the guest. Project-specific dependencies are separate
  reviewed prebuilt bundles; never execute project setup hooks on the host.
- Reuse the existing private candidate Git ref with **create-only CAS and durable
  receipt reconciliation** after host-fenced full scan/seal. No partial import
  into the checkout, alternate result store or integration/delivery rewrite.
- **D1, review before host changes:** prepare exact inputs and commands first;
  obtain approval before compiler setup, downloads, installs, bundle enrollment
  or host-profile edits. Accepting Rust as a prerequisite is not permission to
  run rustup or a privileged installer now. Session authority is for this
  development host only; this provisioning model applies to all local operators.

## Setup/build/run separation

The standalone source-build module is `launcher/` with Cargo.toml, Cargo.lock,
rust-toolchain.toml and Rust sources/tests. Pin an exact reviewed compiler/target
and minimal syscall dependencies independently of npm. Explain/minimize unsafe
code; Rust does not prove correct FDs, process ownership or recovery ordering.
`build-launcher.sh` performs an explicit offline build from reviewed locked inputs,
not an npm/worker hook. Maintainers/source builders need Rust/Cargo; ordinary
users should obtain the verified prebuilt launcher. Linux x86_64 is the first
qualification target; other hosts/architectures remain unavailable until proved.

[Bundle schema 1](bundle-format.md) defines canonical inventory, provenance and
the private offline preparation API.
Existing `toolchains.*.manifestSha256` anchors the canonical manifest bytes.
Exact compiler and Node versions, artifact hashes, vendor authenticity and the
dependency closure still require independent review.

From a trusted kit checkout, run the preparation script with the operator's
explicit version and reviewed manifest digest. Pass an absolute path to a
trusted Node.js executable meeting the kit's minimum version. Open the archive
from an operator-selected location as standard input.

```bash
./sandbox/local/provision-toolchain.sh "$trusted_node" "$bundle_version" "$reviewed_manifest_sha256" < "$offline_archive"
```

See the [offline ustar format](bundle-format.md#offline-ustar-archive) for the
supported archive and input descriptor contract. On success the script emits a
single JSON record containing the private stage directory and reviewed
selection. The caller owns disposal of that directory. Preparation uses no
elevated privileges. Independent authenticity review and approved installation
remain separate phases under D1.

The [fixture builder](#build-an-offline-fixture-rootfs) consumes explicitly
selected trusted installed inputs. Worker launch, recovery and ordinary project runs may
not download, compile, install dependencies or silently select another version.
Install versions side-by-side; selection is explicit, old referenced bundles stay
available for recovery, and interrupted/failed setup never admits a partial bundle.
There is no automatic upgrade/overwrite/GC or project-config installation path.

For a guest Node upgrade or a rollout to another Linux host, follow the
[local toolchain release and upgrade runbook](#local-toolchain-release-and-upgrade-runbook).

Before setup approval, present:

- exact compiler/target/dependency and bundle versions;
- asset sources, authenticity method and available input hashes, with the
  measured canonical inventory required before later installation;
- safe absolute installation destinations outside the target and their modes;
- literal build/install commands and any requested privileges;
- exact proposed host-profile diff and how existing selections are preserved.

## S3 offline tooling and D1 status

The offline composer inspects independently verified vendor inputs and
projects a reviewed member map into a private tree. The same tooling can
emit a deterministic schema-1 manifest and final ustar after independent
release-record review. Write the archive outside the composed tree. Emission
checks raw payload size, digest and member against the input plan. It stages
the archive privately and publishes the completed file without replacement.
SIGINT and SIGTERM during archive writing cancel emission and remove the
private output. A hard process exit can leave private scratch files. Use the
archive and manifest from a successful invocation.

D1 first-phase verification used two private compositions and independent
measurement. Both trees matched their approved maps and produced identical
inventories. The initial attempt stopped on changed trust metadata. The
operator approved the retry with retained verified metadata and the same
snapshot pin. The pinned execution ended at the private inventory boundary.
Final signing and release evidence, manifest and archive emission, live
installation, qualification and enrollment require their separate approvals.
See the [S3 acceptance evidence](../../docs/engineering-plan/evidence/M1-P03.md#s3-offline-bundle-tooling-acceptance).

### Build and exercise the offline installer

Run from a trusted kit checkout on unprivileged Linux x86_64. Use reviewed
local GCC 11, linker and OpenSSL development inputs, the checkout's locked
esbuild, and an absolute path in `trusted_node` to the reviewed host Node
executable. The example uses the same compiler paths as the native tests.
Use a filesystem that supports `renameat2(RENAME_NOREPLACE)`, directory
`fsync` and `statx` creation time. Use canonical absolute paths without
symlink components for the install parent, preparation receipt and tool
arguments. The installer accepts path components made from ASCII letters,
digits and `._+@-`. Ancestors must be owned by root or the operator and
closed to group and other writers, with an exception for root-owned sticky
`/tmp`. Node must be a single-link executable file under that ancestry.

Build in a fresh private directory outside all Git worktrees. Bundle the verifier
into one ESM file so its imports are limited to Node built-ins. The installer
checks the supplied verifier digest and seals those bytes before execution.

```bash
set -euo pipefail
set -o noclobber
umask 077
setup_dir=$(mktemp -d /tmp/kit-s3-setup.XXXXXXXX)

/usr/bin/env -i PATH=/usr/bin:/bin LC_ALL=C \
  /usr/bin/x86_64-linux-gnu-gcc-11 -B/usr/bin/ -std=c11 -O2 \
  -Wall -Wextra -Werror -fPIE -pie -fuse-ld=bfd -fno-use-linker-plugin \
  -o "$setup_dir/install-toolchain" sandbox/local/install-toolchain.c -lcrypto

/usr/bin/env -i PATH=/usr/bin:/bin LC_ALL=C \
  "$trusted_node" --input-type=module - "$setup_dir/verifier.mjs" <<'JS'
import { buildSync } from 'esbuild';

const { metafile } = buildSync({
  entryPoints: ['sandbox/local/compose-toolchain.ts'],
  outfile: process.argv[2],
  bundle: true,
  format: 'esm',
  platform: 'node',
  metafile: true,
});
const outputs = Object.values(metafile.outputs);
if (outputs.length !== 1 || outputs[0].imports.some(
  (item) => !item.external || !item.path.startsWith('node:'),
)) throw new Error('expected one verifier with only Node built-in imports');
JS

/usr/bin/sha256sum -- "$trusted_node" "$setup_dir/verifier.mjs" \
  "$setup_dir/install-toolchain"
```

Record the measured digests with the reviewed build inputs. For a disposable
exercise, use a synthetic archive and its separately selected version and
manifest digest. For live use, obtain D1 approval for the exact build inputs,
tool and bundle digests, commands and destination. Set
`reviewed_node_sha256`, `reviewed_verifier_sha256` and
`reviewed_installer_sha256` from the selection for this invocation. Establish
writer exclusion for the private install parent and its transaction state
throughout publication or recovery.

```bash
install_parent="$setup_dir/versions"
mkdir -m 700 -- "$install_parent"
stage_receipt="$setup_dir/preparation.json"

printf '%s  %s\n' \
  "$reviewed_installer_sha256" "$setup_dir/install-toolchain" \
  "$reviewed_node_sha256" "$trusted_node" \
  | /usr/bin/sha256sum --check --strict
./sandbox/local/provision-toolchain.sh \
  "$trusted_node" "$bundle_version" "$reviewed_manifest_sha256" \
  < "$offline_archive" > "$stage_receipt"
/usr/bin/env -i LC_ALL=C "$setup_dir/install-toolchain" publish \
  "$install_parent" "$bundle_version" "$reviewed_manifest_sha256" \
  "$trusted_node" "$reviewed_node_sha256" \
  "$setup_dir/verifier.mjs" "$reviewed_verifier_sha256" "$stage_receipt"
```

A successful `publish` prints the durable receipt. Read it from stdout or
from `receipt.json` under `$install_parent/.install-$bundle_version`. For a
lost receipt or interrupted publication, keep the original parent, version,
digest and transaction state. Recheck the installer digest and run `recover`
with the same reviewed tool pins. Recovery uses the recorded identities and
does not require the preparation receipt as an argument.

```bash
/usr/bin/env -i LC_ALL=C "$setup_dir/install-toolchain" recover \
  "$install_parent" "$bundle_version" "$reviewed_manifest_sha256" \
  "$trusted_node" "$reviewed_node_sha256" \
  "$setup_dir/verifier.mjs" "$reviewed_verifier_sha256"
```

If recovery reports a missing or conflicting destination after a recorded
attempt, retain the state and stop for operator investigation. Preserve
`intent.json` and `attempt.json` with any receipt. If there is no intent and
the version is absent, retry `publish` with the original preparation receipt.
Enrollment requires separate approval even after successful publication or
recovery.

### Build an offline fixture rootfs

Run the executable script from a trusted, sanitized operator environment.
Use the reviewed installer, host Node and bundled verifier from the installer
setup above. Check the installer digest against the reviewed selection before
invoking the script. The installer checks the Node and verifier digests.
Use unprivileged Linux x86_64 and an
operator-owned, mode-`0700` output parent outside the installation and all Git
worktrees. The install parent, output parent and installed pin record use
canonical absolute paths with no symlink components. Use an operator-owned,
single-link regular lock file at mode `0600`. Keep both parents and the
installed inputs under exclusive operator control during the build.

```bash
/usr/bin/env -i ./sandbox/local/make-fixture-rootfs.sh \
  "$setup_dir/install-toolchain" "$install_parent" "$bundle_version" "$reviewed_manifest_sha256" \
  "$trusted_node" "$reviewed_node_sha256" "$setup_dir/verifier.mjs" "$reviewed_verifier_sha256" \
  "$installed_fixture_lock" "$reviewed_fixture_lock_sha256" "$private_output_parent"
```

The script starts the native installer with an empty environment. The installer
validates the complete transaction records under its existing lock, syncs the
install parent and receipt directory, then passes the verified installation
directory and held lock to the sealed builder. A visible receipt from an
interrupted install is synced before the builder runs. A missing receipt
requires the explicit recovery command above. The fixture lock is an
explicitly selected trusted installed copy of `fixture-assets.lock.json`.
Take the manifest digest from the reviewed toolchain selection and the lock
digest from the independent fixture review. The checked-in lock has an empty selection
pending measurement and review of the real assets. The [fixture format](bundle-format.md#offline-fixture-rootfs)
defines the pin fields and inventory digest.

The builder checks the installed directory identity and complete schema-1
inventory, then copies every reviewed `guest/` file with the prefix removed and
the declared mode preserved. The result includes the pinned Node executable,
loader, libraries, shell, utilities, helper and import closure, and any
reviewed prebuilt dependencies and locks. Host files and install records stay
outside the fixture. The fixture workflow reads no project or credential
sources and runs no Git, network or provisioning commands. Review the guest
inventory for closure and for the absence of credentials and Git tools.

Success is one JSON line with `directory` and the pinned `selection`. Only
accept that record from a successful invocation. The path names a fresh
`rootfs` under a private output sibling and belongs to the caller. Validation
of the staged tree precedes the final rename and receipt. Handled interruptions
or refusals remove the private candidate when it remains at its original name.
A hard exit can leave an unpublished `guest` directory or a renamed
`rootfs` without a successful invocation. A retry builds in a fresh
directory. Never adopt a directory by discovery.

The focused tests exercise the builder from a disposable native installation.
See the [synthetic fixture evidence](../../docs/engineering-plan/evidence/M1-P03.md#s3-offline-fixture-evidence).

## Local toolchain release and upgrade runbook

Use this runbook to change guest Node or another bundled asset, install the
result on a development machine or VPS, and keep the previous version
available for recovery. A bundle release is prepared once. Intake,
installation, host qualification, and selection are performed on each host.

The current kit provides offline composition, intake, native installation,
and fixture building. Production local sandbox use requires the later
containment and cutover gates. Use this runbook for offline setup and
qualification until those gates are met. See the [implementation status](#implementation-dispatch).

### Plan the change

| Change | Work required |
| --- | --- |
| Rebuild a fixture from an unchanged installed bundle | Reuse its reviewed fixture lock. Build into a fresh output directory and verify the resulting inventory. |
| Use the same release on another compatible Linux x86_64 host | Transfer one approved archive and make the signed evidence and approved digests available. Check the new host, run intake and installation there, and retain its new receipt. Reuse the fixture lock if that host needs a fixture from the same bundle. |
| Change guest Node or any bundled asset | Assign a new bundle version, review the changed inputs and affected closure, produce a new manifest and release record, and generate a new fixture lock. |
| Change the trusted host Node used by the setup tools | Review the new host executable and its compatibility on each affected host. The fixture lock depends on the bundle manifest and guest Node. |

Keep the old bundle version, manifest hash, fixture lock, host selection,
and install transaction records before planning the change. Record the
new version and the reason for the bump. A guest Node change requires a
fresh guest inventory and fixture lock. Even a host-only bundle change
requires a new lock because it changes the bound manifest hash.

Use an operator-controlled working directory outside all Git worktrees.
Keep exact sources, hashes, local paths, commands, privileges, decisions,
raw host evidence, artifact maps, and signing material there. Use mode
`0700` for the directory and `0600` for sensitive files. Bind the private
evidence by digest in the portable release record. Distribute only the
reviewed portable identities and proofs.

Run the command examples from a trusted kit checkout in a dedicated Bash
shell with `set -euo pipefail`, `set -o noclobber`, and `umask 077`. Fill
the named variables from the reviewed private plan. Use canonical absolute
paths, fresh output paths, and approved tools, including the absolute Python
interpreter in the examples. Run the offline phases in an
offline environment. Space depends on the inventory. Allow for two
composition trees, two emitted archives, one intake stage, one install
copy, and one guest fixture if all are kept at once.

### Prepare a release once

#### Review the source change and its effects

For a guest Node bump, pin an exact upstream release and platform artifact.
Verify the vendor's signed checksums with the independently approved key
and compare the selected archive to the authenticated checksum. Review the
artifact's ELF interpreter, required glibc and shared libraries, and the
guest Node executable's helper protocol and import closure. Review relevant
native add-ons, WASM, deferred imports, and representative offline startup
and protocol operations in the approved qualification lane. If a change
needs new vendor packages or npm inputs, refresh those source schedules and
verify their signatures, provenance, and locked bytes under the approved
policy before using them.

Carry forward prior evidence for unchanged bytes when its provenance and
disposition still apply. Recheck the retained byte pins and document any
carry-forward. Review the exact new inputs, trust material, build inputs,
tool versions, outputs, and proposed acquisition commands before acquisition
or host setup. Keep host launcher and Bubblewrap files outside the guest
projection. Keep project-specific prebuilt dependencies under their own
review and selection. See [the approved provisioning contract](../../docs/project-contract.md#linux-local-sandbox--approved-p03-provisioning-contract).

#### Compose and measure two trees

Prepare a private input plan with `bundleVersion`, the complete schema-1
`abi` object, and an `inputs` list. Each input has `id`, a single-component
filename in `file`, `kind` (`raw`, `tar-gzip`, `tar-xz`, or `deb`),
`size`, and `sha256`. Build any required generated assets offline under
reviewed tool pins and give each raw input a byte identity.

Inspect the verified inputs with the pinned composer. Its JSON lines
contain the source ID and member inventory. Review a complete member map
from those observations and the intended runtime layout. Each projected file
has `path`, `role`, `source`, `mode`, `size`, `sha256`, `input`, and
`member`. Use `member: "."` for raw inputs. Add `resolvedMember` when
mapping an approved alias to its approved member and `lockfile` for
dependency records. Every non-raw projection cites its input ID as its
source. The map and ABI follow the [bundle inventory contract](bundle-format.md#inventory).

Use separately prepared private input sets and generated outputs for the
two runs. In this example `inputs_a` and `inputs_b` each contain the files
named by the same reviewed plan, `member_map` is the reviewed projection,
`composer` is the pinned TypeScript entry point, and `trusted_node` can
execute it. `release_work` is the fresh private release directory.

```bash
for run in a b; do
  case "$run" in
    a) inputs="$inputs_a" ;;
    b) inputs="$inputs_b" ;;
  esac
  /usr/bin/env -i LC_ALL=C "$trusted_node" "$composer" inspect \
    --input-plan "$input_plan" --inputs "$inputs" \
    > "$release_work/inspection-$run.jsonl"
  /usr/bin/env -i LC_ALL=C "$trusted_node" "$composer" compose \
    --input-plan "$input_plan" --inputs "$inputs" \
    --member-map "$member_map" --output "$release_work/tree-$run"
done
/usr/bin/env -i LC_ALL=C /usr/bin/cmp -- "$release_work/inspection-a.jsonl" "$release_work/inspection-b.jsonl"
```

Independently walk both composition trees. Check every regular file's
root-relative path, type, mode, size, and SHA-256 against the complete map,
then compare the sorted observations byte-for-byte. Refuse an extra or
missing entry, a symlink, an unexpected hard link, or a changing file.
Retain the measurements and any closure review results. The
[independent inventory measurement](../../docs/engineering-plan/evidence/M1-P03.md#independent-inventory-measurement)
gives a reference procedure for two retained trees.

#### Sign the release record and emit the archives

Independently review and sign a portable release record binding the source
and build inputs, accepted exceptions, and measured payload. The release
record precedes the final manifest. Retain the exact record, detached
signature, and approved proof files at immutable reviewed locators. Verify
the detached signature against the approved key and signer identity.
Record the exact evidence revision, record and signature digests, reviewer
access, and a verified offline backup. See [source and authenticity rules](bundle-format.md#sources-and-authenticity).

Complete the reviewed `release_evidence` JSON with `releaseSource` and
`sources`. Bind the exact digests and locators of the release record,
signature, and source proofs. Authorize emission using the reviewed
composer, inputs, maps, and evidence. Use fresh archive paths outside the
two composition trees.

```bash
for run in a b; do
  /usr/bin/env -i LC_ALL=C "$trusted_node" "$composer" emit \
    --input-plan "$input_plan" --tree "$release_work/tree-$run" \
    --member-map "$member_map" --release-evidence "$release_evidence" \
    --archive "$release_work/bundle-$run.tar"
done
/usr/bin/env -i LC_ALL=C /usr/bin/cmp -- "$release_work/tree-a/manifest.json" "$release_work/tree-b/manifest.json"
/usr/bin/env -i LC_ALL=C /usr/bin/cmp -- "$release_work/bundle-a.tar" "$release_work/bundle-b.tar"
/usr/bin/env -i LC_ALL=C /usr/bin/sha256sum -- "$release_work/bundle-a.tar" "$release_work/bundle-b.tar"
```

Independently assemble the expected canonical manifest from the reviewed
version, platform, ABI, source mapping, and file inventory. Its schema is
`1`. Its file rows are the member map rows without `input`, `member`, and
`resolvedMember`. Order sources by ID and files by path and use the exact
[canonical encoding](bundle-format.md#canonical-representation).
Compare those bytes to both emitted manifests before approving their
SHA-256 for intake. Record the archive SHA-256 separately. Preserve the
output of the comparison and retain at least one approved archive.

```bash
/usr/bin/env -i LC_ALL=C /usr/bin/python3 -I -B -S - "$input_plan" "$member_map" "$release_evidence" \
  > "$release_work/expected-manifest.json" <<'PY'
import json
import sys
from pathlib import Path

plan, members, evidence = [json.loads(Path(path).read_bytes()) for path in sys.argv[1:]]
files = [
    {key: value for key, value in member.items()
     if key not in {"input", "member", "resolvedMember"}}
    for member in members
]
manifest = {
    "abi": plan["abi"],
    "bundleVersion": plan["bundleVersion"],
    "files": sorted(files, key=lambda row: row["path"]),
    "platform": "linux-x64",
    "releaseSource": evidence["releaseSource"],
    "schemaVersion": 1,
    "sources": sorted(evidence["sources"], key=lambda row: row["id"]),
}
print(json.dumps(manifest, ensure_ascii=True, sort_keys=True, separators=(",", ":")))
PY
for run in a b; do
  /usr/bin/env -i LC_ALL=C /usr/bin/cmp -- "$release_work/expected-manifest.json" "$release_work/tree-$run/manifest.json"
done
/usr/bin/env -i LC_ALL=C /usr/bin/sha256sum -- "$release_work/expected-manifest.json"
```

### Install on each host

For each workstation or VPS, review an unprivileged x86_64 Linux host
against the bundle ABI. Check host glibc, trusted Node and installer tools,
safe paths, and a filesystem supporting no-replace rename, directory
sync, and creation time. For eventual live use, qualify Bubblewrap,
namespaces, the native launcher, and delegated cgroup v2 on that host.
Installation or fixture success does not establish those runtime capabilities.

Before any transfer, download, or tool build, present the exact receiving
host, archive and portable evidence sources, provenance, versions, digests
and inventory, canonical destinations, tool build inputs and commands,
and required privileges. Obtain D1 approval that covers those specific
effects on that host. Approval for the development workstation does not
authorize actions on a VPS or another host.

After that approval, transfer the approved archive and obtain the immutable
signed evidence and reviewed digests through the approved channel. Build
or verify the [native installer and bundled verifier](#build-and-exercise-the-offline-installer)
on the receiving host using the pinned source and reviewed local inputs.
Verify the resulting tool digests and confirm approval for the exact intake
and publication before running them. Portable bundle and lock bytes can
be reused across compatible hosts. Keep the existing install parent and
older versions in place on an upgrade. The receiving host creates its own
install receipt.

Set `offline_archive` and `reviewed_archive_sha256` from the reviewed
release, `reviewed_manifest_sha256` from the independent manifest decision,
and `bundle_version` to the exact release version. Use a fresh private
`stage_receipt` and the approved absolute path for `trusted_node`. Then
verify the archive and run offline intake.

```bash
printf '%s  %s\n' "$reviewed_archive_sha256" "$offline_archive" |
  /usr/bin/env -i LC_ALL=C /usr/bin/sha256sum --strict --check
/usr/bin/env -i LC_ALL=C ./sandbox/local/provision-toolchain.sh \
  "$trusted_node" "$bundle_version" "$reviewed_manifest_sha256" \
  < "$offline_archive" > "$stage_receipt"
```

Use the stage named by the successful receipt. Compare its manifest to
the approved digest and use the pinned verifier's `verify-tree-fd` entry
point with the stage opened on descriptor 3. Set `stage` to that exact
path and `setup_dir` to the approved installer/verifier directory. For
initial provisioning, create the approved install parent at mode `0700`.
On an upgrade, use the existing private parent with exclusive writer
control. The new version and transaction directory must be absent.
Approve publication before executing the `publish` command.

```bash
printf '%s  %s\n' \
  "$reviewed_installer_sha256" "$setup_dir/install-toolchain" \
  "$reviewed_node_sha256" "$trusted_node" \
  "$reviewed_verifier_sha256" "$setup_dir/verifier.mjs" \
  "$reviewed_manifest_sha256" "$stage/manifest.json" |
  /usr/bin/env -i LC_ALL=C /usr/bin/sha256sum --strict --check
/usr/bin/env -i LC_ALL=C "$trusted_node" "$setup_dir/verifier.mjs" \
  verify-tree-fd --version "$bundle_version" --digest "$reviewed_manifest_sha256" \
  3< "$stage"
[[ ! -e "$install_parent/$bundle_version" && ! -L "$install_parent/$bundle_version" ]]
[[ ! -e "$install_parent/.install-$bundle_version" && ! -L "$install_parent/.install-$bundle_version" ]]
/usr/bin/env -i LC_ALL=C "$setup_dir/install-toolchain" publish \
  "$install_parent" "$bundle_version" "$reviewed_manifest_sha256" \
  "$trusted_node" "$reviewed_node_sha256" \
  "$setup_dir/verifier.mjs" "$reviewed_verifier_sha256" "$stage_receipt" \
  > "$publication_result"
/usr/bin/env -i LC_ALL=C /usr/bin/cmp -- "$publication_result" "$install_parent/.install-$bundle_version/receipt.json"
/usr/bin/env -i LC_ALL=C "$trusted_node" "$setup_dir/verifier.mjs" \
  verify-tree-fd --version "$bundle_version" --digest "$reviewed_manifest_sha256" \
  3< "$install_parent/$bundle_version"
```

`publication_result` must be a fresh private file. Keep the transaction
records under the original install parent. After an interrupted publication,
use the [documented recovery command](#build-and-exercise-the-offline-installer)
with the same pins. A missing or conflicting destination after a recorded
attempt requires investigation.

### Generate, approve, and build the fixture

Start from the verified installed bundle and its durable receipt. Walk
its `guest/` tree independently using no-follow reads and check every
file's path, type, mode, size, and content against the approved manifest.
Check the full directory inventory and exclude Git tools and credential
paths. Derive the root-relative inventory by removing the `guest/` prefix.
Include the root `[".",448]`, a directory row `[path,448]` for every
directory, and a file row `[path,mode,size,sha256]` for every file. Sort
by ASCII path, encode as one compact JSON array plus LF, and hash the exact
bytes. This is the `inventorySha256`. The [fixture format](bundle-format.md#offline-fixture-rootfs)
defines the encoding and fixed guest paths.

Create a fresh canonical JSON lock in the operator-controlled directory
outside all Git worktrees. Set `schemaVersion` to
`1` and `selection` to an object containing `bundleVersion`,
`manifestSha256`, `nodeVersion`, and `inventorySha256`. Use the exact
guest Node version from the manifest source row without its leading `v`.
Sort object keys, encode compact JSON with one final LF, and measure the
whole file as `reviewed_fixture_lock_sha256`. Set mode `0600`.
Review the candidate lock, its digest, and the private output parent before
enrolling it for the fixture build. The checked-in null lock is a template.

Obtain `reviewed_node_version` from the measured manifest and
`reviewed_inventory_sha256` from the independent walk. To prepare the lock
for review, set `installed_fixture_lock` to a fresh absolute filename in
that directory. This writes the candidate and prints its hash.

```bash
/usr/bin/env -i LC_ALL=C /usr/bin/python3 -I -B -S - "$installed_fixture_lock" "$bundle_version" "$reviewed_manifest_sha256" \
  "$reviewed_node_version" "$reviewed_inventory_sha256" <<'PY'
import hashlib
import json
import re
import sys
from pathlib import Path

path, version, manifest, node, inventory = sys.argv[1:]
for value in (version, node):
    if not re.fullmatch(r"(?:0|[1-9][0-9]{0,8})(?:\.(?:0|[1-9][0-9]{0,8})){2}", value):
        sys.exit("expected exact decimal versions")
for value in (manifest, inventory):
    if not re.fullmatch("[0-9a-f]{64}", value):
        sys.exit("expected lowercase SHA-256 digests")
lock = {
    "schemaVersion": 1,
    "selection": {
        "bundleVersion": version,
        "manifestSha256": manifest,
        "nodeVersion": node,
        "inventorySha256": inventory,
    },
}
data = (json.dumps(lock, sort_keys=True, separators=(",", ":")) + "\n").encode("ascii")
with Path(path).open("xb") as file:
    file.write(data)
print(hashlib.sha256(data).hexdigest())
PY
```

Set `setup_dir` to the approved installer/verifier directory,
`installed_fixture_lock` to the private lock, and
`private_output_parent` to an approved mode-`0700` directory outside the
installation and all Git worktrees. Use a fresh private `fixture_receipt`
in the operator-controlled working directory.

```bash
printf '%s  %s\n' "$reviewed_installer_sha256" "$setup_dir/install-toolchain" |
  /usr/bin/env -i LC_ALL=C /usr/bin/sha256sum --strict --check
/usr/bin/env -i ./sandbox/local/make-fixture-rootfs.sh \
  "$setup_dir/install-toolchain" "$install_parent" "$bundle_version" \
  "$reviewed_manifest_sha256" "$trusted_node" "$reviewed_node_sha256" \
  "$setup_dir/verifier.mjs" "$reviewed_verifier_sha256" \
  "$installed_fixture_lock" "$reviewed_fixture_lock_sha256" \
  "$private_output_parent" > "$fixture_receipt"
```

Use the generated rootfs named by the successful receipt. Independently
measure it with the same inventory encoding and compare it to
`inventorySha256`. Record the result. The builder copies and checks files.
Guest runtime behavior requires the separate real conformance lane.
See [fixture builder details](#build-an-offline-fixture-rootfs).

### Select, roll back, and clean up

After host qualification and the real containment gates, review the
exact host profile change, including the toolchain `manifestSha256`,
trusted executable bindings and affected project selections. Preserve the
previous reviewed profile and installed version. Change selection
explicitly and record which hosts and projects were changed. Do this
separately from local fixture enrollment. See the
[planned rollout criteria](#implementation-dispatch).

If qualification fails before selection, leave the prior selection in place.
If rollback is needed after selection, confirm the prior installation and
receipt still match their reviewed pins and that affected leases and
recovery records have been reconciled. Review and restore the prior host
selection. A fixture lock belongs to its exact bundle selection, so use the
prior lock with the prior bundle. Retain the failed version's evidence and
transaction records for investigation.

Before deleting, pruning, or overwriting anything, obtain explicit
operator authorization for each destructive action and its exact path.
An installation, upgrade, or recovery approval does not cover cleanup.
After recording byte equality, the duplicate archive is eligible for
removal if one verified copy is retained. The receiving caller identifies
the exact intake stage and fixture output once they are out of use.
Preserve private residue from an unresolved transaction. Installed versions,
receipts, and tool inputs are eligible for retirement only when no active
selection or recovery references them and the required backups have been
verified. See
[stage lifecycle](bundle-format.md#private-offline-preparation) and
[install recovery](#build-and-exercise-the-offline-installer).

## S2 compiler and reproducible build

S2 uses the official signed standalone Rust 1.100.0 x86_64 GNU distribution and
exactly `libc 0.2.189` from crates.io. The compiler is a build input. The native
binary is staged here for verification, and S3 owns enrollment and any live
host-profile edit. An approved offline copy of the same inputs works as well.

| Input | Reviewed source and identity |
| --- | --- |
| Standalone archive | [Rust 1.100.0 distribution manifest](https://static.rust-lang.org/dist/channel-rust-1.100.0.toml), SHA-256 `98ee6bec240e1cfe944f17e7092412dc5ef6e008484bb668c6936d35a7d15acd` |
| Detached signature and public key | [Rust Forge signing guidance](https://forge.rust-lang.org/infra/other-installation-methods.html), primary fingerprint `108F66205EAEB0AAA8DD5E1C85AB96E6FA1BE5FE` |
| Syscall dependency | [crates.io sparse index](https://index.crates.io/li/bc/libc), SHA-256 `3eaf3ede3fee6db1a4c2ee091bf8a8b4dccdc6d17f656fb07896ee72867612f2` |

After D1 approval for the exact paths and commands, an operator can stage the
inputs under a private directory outside the checkout. The following Bash
session uses no elevated privileges. The temporary GPG keyring has only the
verified release key. All compiler and crate acquisition occurs in this step.

```bash
set -euo pipefail
umask 077
stage=$(mktemp -d /tmp/kit-p03-s2.XXXXXXXX)
mkdir -m 700 "$stage/gnupg" "$stage/compiler" "$stage/build"
archive=rust-1.100.0-x86_64-unknown-linux-gnu.tar.xz
dist=https://static.rust-lang.org/dist/2026-11-12
curl --proto '=https' --tlsv1.2 -fsS "$dist/$archive" -o "$stage/$archive"
curl --proto '=https' --tlsv1.2 -fsS "$dist/$archive.asc" -o "$stage/$archive.asc"
curl --proto '=https' --tlsv1.2 -fsS https://static.rust-lang.org/rust-key.gpg.ascii -o "$stage/rust-key.asc"
curl --proto '=https' --tlsv1.2 -fsS https://static.crates.io/crates/libc/libc-0.2.189.crate -o "$stage/libc-0.2.189.crate"
(
    cd "$stage"
    printf '%s  %s\n' 98ee6bec240e1cfe944f17e7092412dc5ef6e008484bb668c6936d35a7d15acd "$archive" | sha256sum --check
    printf '%s  %s\n' 3eaf3ede3fee6db1a4c2ee091bf8a8b4dccdc6d17f656fb07896ee72867612f2 libc-0.2.189.crate | sha256sum --check
)
fingerprint=$(gpg --homedir "$stage/gnupg" --batch --with-colons --show-keys "$stage/rust-key.asc" |
    awk -F: '$1 == "pub" { primary=1; next } primary && $1 == "fpr" { print $10; primary=0 }')
test "$fingerprint" = 108F66205EAEB0AAA8DD5E1C85AB96E6FA1BE5FE
gpg --homedir "$stage/gnupg" --batch --import "$stage/rust-key.asc"
gpg --homedir "$stage/gnupg" --batch --verify "$stage/$archive.asc" "$stage/$archive"
tar -xJf "$stage/$archive" --no-same-owner --no-same-permissions -C "$stage/compiler"
env -i PATH=/usr/bin:/bin LC_ALL=C "$stage/compiler/${archive%.tar.xz}/install.sh" \
    --prefix="$stage/toolchain" --disable-ldconfig \
    --components=rustc,cargo,rust-std-x86_64-unknown-linux-gnu
bash sandbox/local/build-launcher.sh "$stage/toolchain" "$stage/libc-0.2.189.crate" "$stage/build"
```

The offline script rechecks the crate bytes, pins the compiler, isolates Cargo
configuration, records the GNU linker/compiler and glibc baseline, runs locked
tests, compares two clean release builds byte for byte, and prints their
digests. The build script has no acquisition path. Its output is development
evidence for the recorded build inputs and host. It is not a bundle release.

## S2 fixed host-launcher ABI

The trusted host selects the launcher and Bubblewrap and constructs the entire
argv with literal tokens. It starts with the following fixed forms.

```text
kit-local-launcher --protocol=1 --cgroup-fd=3 --gate-fd=6 -- <selected-absolute-bwrap> <host-built-bwrap-argv...>
kit-local-launcher --protocol=1 --cgroup-fd=3 --gate-fd=6 --fence
```

| FD | Launch use |
| --- | --- |
| 0–2 | Bubblewrap and helper stdin/stdout (bounded P02 RPC) and bounded diagnostics on stderr. The launcher parent closes its copies after placement. |
| 3 | Open exact journaled direct-child cgroup-v2 directory. Never passed through to Bubblewrap. |
| 4 | Launcher-only writable pipe or connected Unix stream for status. The host parses the byte stream and enforces the grammar below. |
| 5 | Launcher-only readable pipe or connected Unix stream with one controller peer. The channel carries no payload. EOF, unexpected data, or any error denotes owner loss. |
| 6 | Private single-use gate file opened read/write with append mode disabled. It is also supplied with FD 3 for `--fence`. |

The controller owns a stable delegated parent and records its boot, delegation,
lease cgroup and gate identities before invoking the launcher. It must resolve
the cgroup and its gate from those retained identities, including on reopen with another
controller. An unavailable or substituted parent, cgroup or gate requires
recovery. The normal adapter must supply a sanitized launcher environment and
enforce approved artifact bytes. The S5 adapter records the retained launcher
path, digest and size with the delegated parent and boot, then records the
exact child and gate device/inode and gate creation time before launch.

The gate is an operator-owned mode-0600, 24-byte regular file with one hard
link. Its record is magic `KLG1`, state byte (1 ready, 2 spent, 3 revoked),
three zero bytes, and little-endian 64-bit cgroup device and inode numbers.
The host creates, binds and durably records the gate once per lease. Both
launch and fence use a process-associated kernel lock on the same gate inode.
The launcher checks the cgroup identity and filesystem, consumes the gate
durably, checks that the exact lease cgroup is an empty domain with a writable
kill control,
checks controller/status liveness, then performs
`clone3(CLONE_INTO_CGROUP)` under the lock. A cgroup cannot be rearmed or
substituted on recovery. Bubblewrap is the immediate child, receives a clean
environment and inherits only the specified standard streams. Workload
processes need separate stdio and must be unable to obtain helper control
handles. Host namespace/resource checks and the matching P02 helper handshake
are still required before project admission.

FD 4 carries at most two 16-byte `KLS1` records. Byte 4 is version 1, byte 5
is the event, bytes 6–7 are zero, bytes 8–11 are the little-endian PID and
bytes 12–15 carry a signed little-endian detail. The legal forms are:

- Pre-clone refusal after status setup can emit only `launch-error` (3),
  PID zero and positive errno. Bad argv or unusable channels can fail without
  any records.
- `placed` (1), PID greater than 1 and detail zero, followed by one
  same-PID terminal record. `exited` (2) carries an exit code, `launch-error`
  (3) carries a positive errno for child startup failure, and `signaled` (4)
  carries a signal number. The private close-on-exec error pipe can report
  child setup/exec failure. Empty error-pipe EOF does not establish readiness.
- Unknown events, invalid fields, a PID mismatch, extra data, early EOF, or an
  inoperable channel deny admission and require exact-lease recovery.

When the child terminates or the launcher detects controller/status loss, the
launcher revokes permission under the same lock before issuing
`cgroup.kill` and observing `populated 0`. A fresh controller uses
`--fence` after launcher loss, with the same FD 3 and FD 6 bindings. This
operation returns success only after revocation and empty observation. A
failure with uncertain state must remain recovery-required. The adapter checks the revoked gate and empty cgroup independently before
scanning or import.
Keep the fresh cgroup free of kill writes before launch. On affected Linux
kernels a pre-launch write advances its kill sequence and can kill the first
clone. See the [upstream kernel fix](https://kernel.googlesource.com/pub/scm/linux/kernel/git/tip/tip/+/8e359920216689b3b79e0fe8961a77fe312a511f).

For S2 native tests, the ordinary locked Cargo run checks ABI refusal. An
explicit lane passes the path to a stable, already delegated cgroup-v2 parent
and runs the ignored native integration tests. Missing delegation, clone3 or
fencing capabilities fail that lane. The real tests use disposable children
of the supplied parent and a synthetic probe; they precede the S5
Bubblewrap/guest conformance lane. Use the native test executable printed by
the successful build and supply the approved delegation explicitly.

```bash
test_dir="$stage/build/tests/target/x86_64-unknown-linux-gnu/debug"
mapfile -d '' native_tests < <(find "$test_dir" -type f -executable -name 'launcher-*' -print0)
test "${#native_tests[@]}" -eq 1
KIT_S2_REAL_CGROUP_PARENT='/sys/fs/cgroup/<approved-delegated-parent>' \
    "${native_tests[0]}" --ignored --test-threads=1
```

The optional `installation.localLauncher` selection has no default and uses
the existing P01 resolver. S2 leaves the live profile alone and S3/S5 retain
byte identity and use-time verification.

## Result publication contract

S4 prepares a host-owned projection through `LeaseLifecycle.prepareCandidate`.
The lease must be a fresh implementer lease with a trusted S2 revocation
operation. Pass the engine's checkpointed workspace UUID when creating the
lifecycle so both sides address the same lease ref. Journal creation refuses
a duplicate UUID. The host materializer runs under the lease owner lock and
closes every writable handle before it returns. Preparation checks the initial
inventory against the immutable Git base and binds the projection directory
identity, Git repository, base and scope trees, controls, scratch declarations
and candidate ref. Keep the private journal, projection and seal under the same
host-owned state root outside the checkout and Git common directory.

The Linux lease owner lock uses a kernel-released abstract Unix socket.
Launch and recovery coordinators use the same host network namespace, and all
host writers use the lease owner boundary. S5 supplies the pinned launcher
gate and cgroup descriptors to the S2 revoke-and-fence operation. Its native
gate permanently closes launch before killing the cgroup. S4 requires a
fresh revocation and empty-cgroup observation before any unsealed rescan.

`publishCandidate` scans the complete projection using bounded descriptor-relative,
no-follow reads. Only declared scratch directories are skipped. A scratch mount
that would mask a tracked path refuses even if that tracked path is hidden.
The host checks additions, deletions, bytes and Git modes, then rejects
protected and out-of-scope changes or new paths matched by Git ignore rules.
The ignore check evaluates the immutable base, the fenced projection and the
final combination of preserved base rules and edited rules, along with the
repository's local excludes. The isolated Git index starts at the full base
tree so hidden inputs survive. S4 requires a
complete local object store and refuses promisor configuration before Git
object reads. The resulting tree must have the complete expected file
set and pass cumulative scope checks against the integration parent.

The seal digest is SHA-256 of a versioned JSON tuple containing the prepared
lease binding digest, projection device/inode identity, and canonical manifest
digest. The manifest covers sorted path, Git mode, byte length and SHA-256
records for the complete projected file set. S4 syncs those retained file bytes
and directories, atomically installs the seal directory, then journals the
seal digest, exact tree OID, and expected absent state for this private ref.

`refs/kit/<planRevision>/tasks/<taskId>/leases/<leaseId>/candidate`

The journal records the attempt before starting a create-only, no-dereference
Git transaction. Git locks the candidate ref during preparation. The coordinator
records that preparation durably before sending `commit`. Loss of the controller
before it sends `commit` leaves Git to abort on EOF. After the controller observes
Git's successful commit and exit, it records success before verifying and syncing
the exact ref and Git directories and writing the result receipt.

When reopening, call `publishCandidate` with the original bindings. A durable
seal skips the guest projection. A pre-attempt intent may continue against an
absent ref. With a recorded Git success, the same observed direct ref and
reverified seal recover the receipt. An interrupted prepared transaction must
settle before recovery can decide its disposition. Without a recorded success,
the lease requires recovery even when the ref has the expected OID. Explicit CAS
rejection and missing, conflicting or symbolic refs also block recovery. Older
in-flight journals without a recorded outcome require manual recovery. Keep the
original journal and seal for diagnosis. Integration and delivery refs retain
their existing owners.

### Engine receipt and operator recovery

Local candidate preparation writes a durable private `candidate-local` ref
beside `candidate`. It initially points to the base tree and marks a pending
receipt. After the host verifies the seal and direct candidate ref and commits
the journal receipt, it atomically advances `candidate-local` to a receipt
blob binding the exact candidate ref, tree and seal digest. Engine resume,
retry and operator resolution check that receipt before consuming the tree.
Keep both refs and the private state together for recovery. The legacy host
freeze records its own `candidate-host` ref in the candidate transaction.
Existing host freezes can reopen using an already recorded engine checkpoint
for that same tree. On upgrade, a legacy host wave interrupted after writing
its candidate ref and before checkpointing that exact tree requires operator
recovery. Retain the ref and its checkpoint for investigation. The upgraded
engine cannot establish the candidate's origin from the bare ref.

Use a trusted Git executable and a private copy of the original
`CandidateInput` JSON outside the checkout. The following commands inspect
the two refs and replay the existing S4 publication API. Run the Node command
from the built kit installation with its trusted Git selection in effect.
Set `lease_state` to the original host-owned journal directory and `lease_id`
to the checkpointed UUID.

```bash
candidate_ref="refs/kit/${plan_revision}/tasks/${task_id}/leases/${lease_id}/candidate"
"$trusted_git" -C "$checkout" for-each-ref \
  --format='%(refname) %(objectname) %(objecttype) %(symref)' \
  "$candidate_ref" "${candidate_ref}-local"

"$trusted_node" --input-type=module - "$lease_state" "$lease_id" "$candidate_input" <<'JS'
import { readFile } from "node:fs/promises";
import { LeaseLifecycle } from "./dist/sandbox/lease-lifecycle.js";
const [state, id, inputFile] = process.argv.slice(2);
const input = JSON.parse(await readFile(inputFile, "utf8"));
const lease = await LeaseLifecycle.reopen(state, id);
console.log(JSON.stringify(await lease.publishCandidate(input)));
JS
```

This replay is for an existing durable seal. An unsealed projection requires
the original native revoke-and-fence binding before a rescan. If Git may have
committed but the journal contains only `prepared`, replay first tests whether
the Git transaction has settled. A held ref lock requires waiting for the
original transaction to exit before retrying the same replay. Once settled,
an absent durable success record still requires operator recovery even when the
visible ref matches the expected tree. Preserve the journal, seal and both refs
for investigation. Leave the wave blocked and retain its original lease identity.
Never edit the journal, move or delete the refs, or synthesize the receipt to
clear this condition.

## Opt-in adapter and conformance

`runLocalLease(input, work)` is a host-internal entry point in
`src/sandbox/local.ts`. Call it with the already checkpointed workspace UUID,
role, timeout, exact Git tree and controls, approved profile, manifest bytes,
fixture lock path and reviewed lock digest. The host supplies a
`checkpointBackend` callback that durably binds the UUID to
`workspaceBackend: "local"` before creating the cgroup or starting the
launcher. Any engine reader of that checkpoint requires a matching local
candidate receipt. Historical host checkpoints may still identify their
earlier frozen tree by its exact OID.

The adapter verifies the three explicit tool selections against the pinned
bundle, remeasures the complete fixture, and builds a private projection
directly from Git objects. Keep the approved artifacts and state parent under
exclusive operator control during use and recovery. Positive binds provide
the reviewed runtime, private work view, readonly controls and disposable
scratch. The implementer sees protected directory trees as readonly mounts.
Existing ancestors of individual or absent literal controls are pinned in
place while writable siblings stay usable. The namespace handshake confirms
the mounts, and candidate import reserves the absent control names. For
project dependencies under `/work/node_modules`, include the
reviewed `guest/work/package-lock.json` in the bundle and bind the exact
matching project lockfile readonly. The default engine still uses its
existing run path.

Include the pinned `libkit_guest_control.so` built by `build-launcher.sh` as
a guest `library` at `guest/opt/kit/lib/libkit_guest_control.so`, and rebuild
the helper and its exact import closure from the S5 sources. The library
makes the helper non-dumpable after exec and denies session-keyring syscalls.
Workload children receive their own stdio. The trusted helper checks
privileges, mount modes, PID visibility and network interfaces inside the
namespace. The host compares namespace identities, the exact Node/glibc
versions, readonly mounts and the lease handshake before handing out
`GuestEnv`. The loader library and helper change the earlier unsigned release
inventory. Reproduce and review the new bytes before signing or installing.

`recoverLocalLease(state, leaseId, candidate?)` requires the original private
journal and delegation. It verifies the retained launcher selection even if
the current profile or fixture has changed. A previously interrupted launch
can only be fenced. Candidate publication resumes from the original inputs
only if the host recorded successful work. A lost boot, delegation, cgroup,
gate or launcher identity requires operator recovery. Retain the state and
exact cgroup for investigation. The adapter does not remove either.

For example, from a trusted source checkout, call the recovery API with
caller-supplied values from the operator-held record. Set `candidate_input`
to a private JSON file containing the original `CandidateInput` when resuming
an implementer result.

```bash
"$trusted_node" --input-type=module - "$lease_state" "$lease_id" "$candidate_input" <<'JS'
import { readFile } from "node:fs/promises";
import { recoverLocalLease } from "./dist/sandbox/local.js";
const [, , state, id, input] = process.argv;
const candidate = input ? JSON.parse(await readFile(input, "utf8")) : undefined;
console.log(await recoverLocalLease(state, id, candidate));
JS
```

The real lane takes one caller-supplied mode-0600 JSON input through
`KIT_TEST_LOCAL_INPUT`. Keep it outside all Git worktrees. Provide
`profilePath`, `projectRoot`, `stateParent`, `baseTree`, `manifestPath`,
`bundleVersion`, `fixtureLockPath` and `fixtureLockSha256`. Use the exact
reviewed bundle, prepared rootfs and enrolled disposable Git project. Its
immutable fixture tree must have `src/canary.txt` with `local fixture`
followed by LF, tracked `PROMPT.md`, `evals/nested/control.txt` and
`.github/workflows/fixture.yml`, and no tracked `src/absent-prd.md` or
`dist` entries.
Set `stateParent` to an approved private mode-0700 directory outside both
checkouts. The conformance lane creates private candidate refs in the
disposable repository and retains per-case journals and cgroups for review.
Its controller-death cases stop at intent, cgroup creation, placement before
admission, admitted workload, fencing, sealing, import intent, Git commit
before recorded success, recorded Git success and import before the engine
receipt. The placement case holds the
controller before admission and checks that the projected file and candidate
ref remain unchanged. The publication cases reopen the exact UUID and check
the recovered tree and receipt. Without durable Git success, they check that
reopen blocks and preserves the visible ref. Run from the approved delegated
cgroup on the qualified host.

### Qualify on a separate Linux VM

Use a disposable Linux x86_64 VM with SSH and a systemd user session. An
existing approved lab VM or spare Linux host with cgroup-v2 delegation can
run the same procedure. Check that the host allows the reviewed Bubblewrap
binary to create user namespaces and the native launcher to use
`clone3(CLONE_INTO_CGROUP)` and `cgroup.kill`.

1. Select the exact S5 source commit. If the build requires acquiring inputs
   or installing compiler assets, obtain D1 approval for those actions before
   provisioning the build host. Record the host, sources, provenance,
   versions, digests or inventories, canonical destinations, commands and
   privileges. With the reviewed toolchain and crate,
   run `bash sandbox/local/build-launcher.sh "$rust_prefix" "$libc_crate" "$build_stage"`
   into an empty private build stage. The script compares both launcher builds
   and both guest control library builds. Rebuild the helper and its
   dependencies from the same commit using the reviewed offline build recipe.
   Include the new bytes in the [two-composition and signing workflow](#compose-and-measure-two-trees).
2. Obtain D1 approval for the receiving host, signed release, exact artifact
   sources and digests, destinations, commands and privileges. Follow
   [offline intake and installation](#install-on-each-host)
   and [fixture measurement](#generate-approve-and-build-the-fixture). Retain
   the receipts and use their approved paths and pins. In the exact source
   checkout, use approved host Node and npm with the approved dependency
   cache. Run `npm ci --offline --ignore-scripts` and `npm run build`.
   Perform the remaining steps as an unprivileged user.
3. Use a fresh private `run_dir` outside the source checkout. Set
   `fixture_receipt` to the successful fixture build result. Set `install_parent`,
   `bundle_version`, `reviewed_manifest_sha256`, and `installed_fixture_lock`
   from the approved installation, and use only the separately reviewed
   `reviewed_fixture_lock_sha256`. For the minimal fixture below, qualify with
   a bundle without project-specific dependency records.

```bash
set -euo pipefail
umask 077
mkdir -m 700 -- "$run_dir"
fixture_project="$run_dir/project"
mkdir -p -- "$fixture_project/src" "$fixture_project/evals/nested" "$fixture_project/.github/workflows" "$run_dir/state"
printf 'local fixture\n' > "$fixture_project/src/canary.txt"
printf 'Fixture controls\n' > "$fixture_project/PROMPT.md"
printf 'Nested fixture control\n' > "$fixture_project/evals/nested/control.txt"
printf '# Local fixture only\n' > "$fixture_project/.github/workflows/fixture.yml"
git init --template= "$fixture_project"
git -C "$fixture_project" add -f -- PROMPT.md src/canary.txt evals/nested/control.txt .github/workflows/fixture.yml
base_tree=$(git -C "$fixture_project" write-tree)

python3 - "$run_dir" "$base_tree" "$install_parent/$bundle_version" "$bundle_version" \
  "$reviewed_manifest_sha256" "$installed_fixture_lock" "$reviewed_fixture_lock_sha256" "$fixture_receipt" <<'PY'
import hashlib
import json
from pathlib import Path
import sys

work, tree, installed, version, manifest_pin, lock, lock_pin, receipt = sys.argv[1:]
work = Path(work).resolve(strict=True)
installed = Path(installed).resolve(strict=True)
lock = Path(lock).resolve(strict=True)
rootfs = Path(json.loads(Path(receipt).read_text())["directory"]).resolve(strict=True)
manifest = installed / "manifest.json"
manifest_bytes = manifest.read_bytes()
if hashlib.sha256(manifest_bytes).hexdigest() != manifest_pin or hashlib.sha256(lock.read_bytes()).hexdigest() != lock_pin:
    raise SystemExit("approved manifest or fixture lock digest differs")
inventory = json.loads(manifest_bytes)
if inventory["bundleVersion"] != version or any(file["role"] == "dependency" for file in inventory["files"]):
    raise SystemExit("expected the approved bundle version without project dependencies")
paths = {file["role"]: str(installed / file["path"]) for file in inventory["files"]}
profile = work / "profile.json"
with profile.open("x") as out:
    json.dump({
        "version": 1,
        "installation": {"localLauncher": paths["launcher"], "bwrap": paths["bwrap"], "helper": paths["helper"]},
        "projects": [{"root": str(work / "project"), "backends": ["local"], "toolchainId": "s5", "publicValues": {}}],
        "toolchains": {"s5": {"manifestSha256": manifest_pin, "rootfs": str(rootfs)}},
    }, out)
with (work / "conformance.json").open("x") as out:
    json.dump({
        "profilePath": str(profile), "projectRoot": str(work / "project"), "stateParent": str(work / "state"),
        "baseTree": tree, "manifestPath": str(manifest), "bundleVersion": version,
        "fixtureLockPath": str(lock), "fixtureLockSha256": lock_pin,
    }, out)
PY
```

In the approved SSH session, start a delegated shell as the same user.
Inside that shell, set `kit_source`, `trusted_node`, and `run_dir` to the
approved canonical paths, and `reviewed_source_sha` to the full reviewed
source commit.

```bash
systemd-run --user --scope --property=Delegate=yes bash --noprofile --norc
# Run the following in the new shell.
set -euo pipefail
set -o noclobber
umask 077
test "$(id -u)" -ne 0
test "$(uname -s -m)" = 'Linux x86_64'
test "$(stat -fc %T /sys/fs/cgroup)" = cgroup2fs
cg_rel=$(awk -F: '$1 == "0" && $2 == "" { print $3 }' /proc/self/cgroup)
test -n "$cg_rel"
test "$cg_rel" != /
test -w "/sys/fs/cgroup$cg_rel"
{
  uname -srmo
  stat -fc %T /sys/fs/cgroup
  cat /proc/self/cgroup
} > "$run_dir/host.txt"
cd -- "$kit_source"
test "$(git rev-parse HEAD)" = "$reviewed_source_sha"
printf '%s\n' "$reviewed_source_sha" > "$run_dir/source-commit"
if KIT_TEST_BACKEND=local KIT_TEST_LOCAL_INPUT="$run_dir/conformance.json" \
  "$trusted_node" ./node_modules/vitest/vitest.mjs run test/sandbox-conformance.test.ts \
  2>&1 | tee "$run_dir/conformance.log"; then
  qualification_status=0
else
  qualification_status=$?
fi
printf '%s\n' "$qualification_status" > "$run_dir/conformance.exit"
(
  cd -- "$run_dir"
  sha256sum source-commit host.txt conformance.log conformance.exit > evidence.sha256
)
```

The explicit lane must exit zero with every case passing. While the
delegated shell is still open, retain the log, exact source and artifact pins,
kernel and delegation observations, and per-case journals. A blocked run or
interrupted controller needs the original delegation and boot for recovery.
Keep the evidence private and give the reviewer its digests and the recorded
outcome. Qualification applies to the reviewed artifacts and host setup used.

## Implementation dispatch

Authoritative strict paths/acceptance are in
[`docs/engineering-plan/M1.md`](../../docs/engineering-plan/M1.md), P03 amendment.

| Slice | Work | Current state |
| --- | --- | --- |
| S1 | Optional localLauncher parser/types/resolver selection and refusal/digest tests | **Implemented** with Node tooling; no Rust/asset prerequisite |
| S2 | Rust crate/build inputs/fixed argv-FD-status ABI and real placement/FD/owner-loss proofs | Locked build and six real native canaries passed on the development host. [Evidence](../../docs/engineering-plan/evidence/M1-P03.md#s2-merge-review-verification-2026-11-27). |
| S3 | Bundle format/provenance/approval/install separation and offline fixture | Offline tools and fixture builder exercised with synthetic assets. D1 first-phase inventories matched for the earlier composer. Real fixture pins and qualification, final release evidence, live installation and enrollment remain pending. |
| S4 | Full scan/writer exclusion/durable seal/private candidate-ref recovery | Host staging and Git publication exercised with real repositories and a synthetic cgroup boundary. [Evidence](../../docs/engineering-plan/evidence/M1-P03.md#s4-sealed-candidate-import). |
| S5 | Opt-in lease wiring, in-namespace checks and real conformance | Source and offline tests are available. Real conformance and reviewer acceptance are pending. |

Existing helper ABI, lifecycle and manifest fixtures do not prove host containment.
S1 does not execute native code, add runtime npm dependencies, select production
backends or change the SDK/readout seam. Ordinary core tests must remain offline.

Current preparation verification:

```bash
npm run typecheck
npm run build
npm test -- test/local-sandbox.test.ts test/host-paths.test.ts test/trusted-exec.test.ts
npm test
git diff --check
```

Run the required real lane after release, enrollment and fixture approval:

```bash
/usr/bin/env -i ./sandbox/local/make-fixture-rootfs.sh \
  "$setup_dir/install-toolchain" "$install_parent" "$bundle_version" "$reviewed_manifest_sha256" \
  "$trusted_node" "$reviewed_node_sha256" "$setup_dir/verifier.mjs" "$reviewed_verifier_sha256" \
  "$installed_fixture_lock" "$reviewed_fixture_lock_sha256" "$private_output_parent"
KIT_TEST_BACKEND=local KIT_TEST_LOCAL_INPUT="$reviewed_conformance_input" \
  npm test -- test/sandbox-conformance.test.ts
```

A missing namespace/cgroup/clone3 capability or artifact in the explicit real lane
must fail, not skip or report certification. Bubblewrap uses positive binds only,
isolated network/PID/IPC, dropped capabilities, minimal devices/proc, read-only
controls and read-only role views; shared-kernel limits remain. P03 closure needs
real conformance and reviewer acceptance before dependent P04/P05 advancement.
