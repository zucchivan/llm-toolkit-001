# Local toolchain release and upgrade runbook

Use this runbook to change guest Node or another bundled asset, install the
result on a development machine or VPS, and keep the previous version
available for recovery. A bundle release is prepared once. Intake,
installation, host qualification, and selection are performed on each host.

The current kit provides offline composition, intake, native installation,
and fixture building. Production local sandbox use requires the later
containment and cutover gates. Use this runbook for offline setup and
qualification until those gates are met. See the [implementation status](README.md#implementation-dispatch).

## Plan the change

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

Use a private working directory outside the kit and target checkouts.
Record exact sources, hashes, local paths, commands, privileges, and
decisions there. Use mode `0700` for directories and `0600` for private
records. The release evidence for distribution should contain portable
identities and proofs. Keep raw host evidence, paths, and signing material
in the operator-controlled workspace.

Run the command examples from a trusted kit checkout in a dedicated Bash
shell with `set -euo pipefail`, `set -o noclobber`, and `umask 077`. Fill
the named variables from the reviewed private plan. Use canonical absolute
paths, fresh output paths, and approved tools. Run the offline phases in an
offline environment. Space depends on the inventory. Allow for two
composition trees, two emitted archives, one intake stage, one install
copy, and one guest fixture if all are kept at once.

## Prepare a release once

### Review the source change and its effects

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

### Compose and measure two trees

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
cmp -- "$release_work/inspection-a.jsonl" "$release_work/inspection-b.jsonl"
```

Independently walk both composition trees. Check every regular file's
root-relative path, type, mode, size, and SHA-256 against the complete map,
then compare the sorted observations byte-for-byte. Refuse an extra or
missing entry, a symlink, an unexpected hard link, or a changing file.
Retain the measurements and any closure review results. The
[independent inventory measurement](../../docs/engineering-plan/evidence/M1-P03.md#independent-inventory-measurement)
gives a reference procedure for two retained trees.

### Sign the release record and emit the archives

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
cmp -- "$release_work/tree-a/manifest.json" "$release_work/tree-b/manifest.json"
cmp -- "$release_work/bundle-a.tar" "$release_work/bundle-b.tar"
sha256sum -- "$release_work/bundle-a.tar" "$release_work/bundle-b.tar"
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
python3 - "$input_plan" "$member_map" "$release_evidence" \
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
  cmp -- "$release_work/expected-manifest.json" "$release_work/tree-$run/manifest.json"
done
sha256sum -- "$release_work/expected-manifest.json"
```

## Install on each host

For each workstation or VPS, review an unprivileged x86_64 Linux host
against the bundle ABI. Check host glibc, trusted Node and installer tools,
safe paths, and a filesystem supporting no-replace rename, directory
sync, and creation time. For eventual live use, qualify Bubblewrap,
namespaces, the native launcher, and delegated cgroup v2 on that host.
Installation or fixture success does not establish those runtime capabilities.

Transfer one approved archive and obtain the immutable signed evidence and
reviewed digests through an approved channel. Portable bundle and lock
bytes can be reused across compatible hosts. Build or verify the
[native installer and bundled verifier](README.md#build-and-exercise-the-offline-installer)
for the receiving host using the pinned source and reviewed local inputs.
Record the exact tool digests and destination and obtain host-specific
approval for intake and publication. Keep the existing install parent and
older versions in place on an upgrade. Never transfer an install receipt
as authority for the receiving host.

Set `offline_archive` and `reviewed_archive_sha256` from the reviewed
release, `reviewed_manifest_sha256` from the independent manifest decision,
and `bundle_version` to the exact release version. Use a fresh private
`stage_receipt` and the approved absolute path for `trusted_node`. Then
verify the archive and run offline intake.

```bash
printf '%s  %s\n' "$reviewed_archive_sha256" "$offline_archive" |
  sha256sum --strict --check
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
  sha256sum --strict --check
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
cmp -- "$publication_result" "$install_parent/.install-$bundle_version/receipt.json"
/usr/bin/env -i LC_ALL=C "$trusted_node" "$setup_dir/verifier.mjs" \
  verify-tree-fd --version "$bundle_version" --digest "$reviewed_manifest_sha256" \
  3< "$install_parent/$bundle_version"
```

`publication_result` must be a fresh private file. Keep the transaction
records under the original install parent. After an interrupted publication,
use the [documented recovery command](README.md#build-and-exercise-the-offline-installer)
with the same pins. A missing or conflicting destination after a recorded
attempt requires investigation.

## Generate, approve, and build the fixture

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

Create a fresh canonical JSON lock outside Git. Set `schemaVersion` to
`1` and `selection` to an object containing `bundleVersion`,
`manifestSha256`, `nodeVersion`, and `inventorySha256`. Use the exact
guest Node version from the manifest source row without its leading `v`.
Sort object keys, encode compact JSON with one final LF, and measure the
whole file as `reviewed_fixture_lock_sha256`. Set mode `0600`.
Review the candidate lock, its digest, and the private output parent before
enrolling it for the fixture build. The checked-in null lock is a template.

Obtain `reviewed_node_version` from the measured manifest and
`reviewed_inventory_sha256` from the independent walk. To prepare the lock
for review, set `installed_fixture_lock` to a fresh absolute filename in a
private directory. This writes the candidate and prints its hash.

```bash
python3 - "$installed_fixture_lock" "$bundle_version" "$reviewed_manifest_sha256" \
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
install and target checkouts. Use a fresh private `fixture_receipt`.

```bash
printf '%s  %s\n' "$reviewed_installer_sha256" "$setup_dir/install-toolchain" |
  sha256sum --strict --check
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
See [fixture builder details](README.md#build-an-offline-fixture-rootfs).

## Select, roll back, and clean up

After host qualification and the real containment gates, review the
exact host profile change, including the toolchain `manifestSha256`,
trusted executable bindings and affected project selections. Preserve the
previous reviewed profile and installed version. Change selection
explicitly and record which hosts and projects were changed. Do this
separately from local fixture enrollment. See the
[planned rollout criteria](README.md#implementation-dispatch).

If qualification fails before selection, leave the prior selection in place.
If rollback is needed after selection, confirm the prior installation and
receipt still match their reviewed pins and that affected leases and
recovery records have been reconciled. Review and restore the prior host
selection. A fixture lock belongs to its exact bundle selection, so use the
prior lock with the prior bundle. Retain the failed version's evidence and
transaction records for investigation.

After recording the byte comparison, dispose of the duplicate archive if
one verified copy is retained. The receiving caller owns disposal of the
exact intake stage and fixture output once they are out of use. Preserve
private residue from an unresolved transaction. Retire installed versions,
receipts, and tool inputs only when no active selection or recovery
references them and the required backups have been verified. See
[stage lifecycle](bundle-format.md#private-offline-preparation) and
[install recovery](README.md#build-and-exercise-the-offline-installer).
