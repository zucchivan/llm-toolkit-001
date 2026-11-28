# Linux local sandbox — setup and implementation status

**Approved product design; not yet a shipped/certified backend.** The current
loop still executes project tools/gates/probes on the host. Use trusted projects
and fixtures only. The S2 native source and offline build script are present.
The bundle format, offline validator and private preparation of caller-supplied
offline archives are available. Asset setup, the fixture builder and the
production adapter are later work.
The local adapter stays non-default until M1-P05.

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

Planned `make-fixture-rootfs.sh` consumes explicitly selected trusted installed
inputs and stays offline. Worker launch, recovery and ordinary project runs may
not download, compile, install dependencies or silently select another version.
Install versions side-by-side; selection is explicit, old referenced bundles stay
available for recovery, and interrupted/failed setup never admits a partial bundle.
There is no automatic upgrade/overwrite/GC or project-config installation path.

Before setup approval, present:

- exact compiler/target/dependency and bundle versions;
- asset sources, authenticity method and available input hashes, with the
  measured canonical inventory required before later installation;
- safe absolute installation destinations outside the target and their modes;
- literal build/install commands and any requested privileges;
- exact proposed host-profile diff and how existing selections are preserved.

## S3 first-phase D1 input plan for review

**Operator disposition — signing deferred.** Keep the prepared unsigned
plan and three schedules in the local evidence holding directory. Repository
work and synthetic S3 tests can continue. First-phase acquisition, payload
verification and private composition remain blocked until Ivan independently
reviews and signs the exact inputs, the signature and pins verify, and Ivan
separately approves execution. When resuming, recheck retained inputs, host
pins and Sigstore freshness. Refresh and review any changed signed inputs
before signing.

The JSON block is the exact unsigned `input-plan.json` review envelope,
encoded as UTF-8 with one final LF. It binds the active [evidence and
recipe](../../docs/engineering-plan/evidence/M1-P03.md#d1-command-staging-and-readiness)
and the three exact exported schedules. Ivan's detached signature covers
the explicit retained-launcher statement, the Rust exception and the
scoped npm dispositions. Confirm the independent retained-output
measurements before signing. A verified signature binds the input choices.
Explicit D1 execution approval is separate.

```json
{
  "schemaVersion": 1,
  "purpose": "M1-P03 S3 first-phase D1 input review",
  "bundle": {
    "version": "1.0.0",
    "platform": "linux-x64",
    "abi": "gnu"
  },
  "checkout": {
    "path": "/home/ivan/Projetos/llm-toolkit-001",
    "branch": "feature/m1-p03-s3-bundle",
    "startingCommit": "4d9f513fd26dbc7dfb756fded30ba9cd3a10ef90"
  },
  "recipe": {
    "path": "docs/engineering-plan/evidence/M1-P03.md",
    "sha256": "3f0e2d1f6c0a19c2ba9df46983d9114525e7de2bf18e35e58fcd6ce4bb0f64b5",
    "section": "D1 command staging and readiness",
    "stopBefore": "Later phase reference only"
  },
  "source": {
    "commit": "9d58f8aa10cb25f12c21a8de0686f1c6ad7ea347",
    "tree": "43743ae8c7453ce085bc2e69e75d8e67d51d2c29",
    "sourceTree": "fde7d82d0d38d208a3e42d56cc5a256e97a60916",
    "composerSha256": "4ba88299da3ab91831e0b33fe22ed959b224db84f37eec460d75731226bcfd64",
    "helperCompilerConfigSha256": "f8c15e9c47ea3501580678f5d7439b7b887a29d11397728c7272de2070ad061e",
    "inventoryValidatorSha256": "e8acad76da52f0e198d7537c9e023f0e205535e2ea9f1e9a47588f43f07ca350"
  },
  "host": {
    "uid": 1000,
    "gid": 1000,
    "kernel": "6.8.0-106-generic",
    "architecture": "x86_64",
    "filesystem": "ext4",
    "hostBaselineSha256": "103ee684bb866e5fd0a57983c7342e83da32f52a708eb6057ddfffe5a80a3f59",
    "privilege": "ordinary operator UID only"
  },
  "destinations": {
    "privateRoot": "/home/ivan/.llm-toolkit-001",
    "workspace": "/home/ivan/.llm-toolkit-001/local-setup/1.0.0",
    "signedInputHolding": "/home/ivan/.llm-toolkit-001-d1-evidence",
    "workspaceDirectoryMode": "0700",
    "firstPhaseOutputs": [
      "compose-a",
      "compose-b",
      "review/inventory-a.tsv",
      "review/inventory-b.tsv"
    ]
  },
  "scopes": {
    "authorizeThrough": "two matching independently measured private inventories",
    "network": "only the exact acquisition schedule, with no redirects",
    "maximumAcquisitionBytes": 536870912,
    "maximumCompressedArchiveBytes": 67108864,
    "maximumDecodedArchiveBytes": 268435456,
    "maximumDecodedSelectedInputBytes": 4294967296,
    "maximumArchiveMembers": 32768,
    "excluded": [
      "final manifest or ustar emission",
      "wrapper preparation",
      "live installation or recovery",
      "repository upload",
      "fixture creation",
      "profile or grant enrollment",
      "S4/S5 and later packets",
      "release, merge, and formal PR verification"
    ],
    "executionAuthority": "requires separate explicit first-phase D1 approval",
    "maximumMemberMapBytes": 16777216,
    "maximumVendorInspectionReportBytes": 67108864
  },
  "schedules": {
    "acquisition.tsv": "4c6135b5f6b353af0fa7fbf219741bad8f00271f3878b478839084579a34a462",
    "ubuntu-plan.tsv": "417f8a757b71aa7ec4ed1cff3b89e72ed5110de1cd3e9f5659617678102bb675",
    "npm-plan.json": "f4725060eeb2fa865dc96f7abe73b6bf180974de3857912922e2cc7e00c244ed",
    "lockSha256": "c14b2800bf246396b1d2f2c671508385887f422c36f83cbd923abfc310b77e91"
  },
  "trust": {
    "operatorPrimaryFingerprint": "3096FA058E9A586C1B94283AF39AF1E3F97B4640",
    "operatorPublicExportSha256": "05ca0fe3c0b8fe1615535d112c323f175dbf0c17c42ed3033246be28c316f480",
    "nodePrimaryFingerprint": "5BE8A3F6C8A5C01D106C0AD820B1A390B168D356",
    "ubuntuPrimaryFingerprint": "F6ECB3762474EDA9D21B7022871920D1991BC93C",
    "sigstoreRootVersions": [
      14,
      15,
      16
    ],
    "sigstoreTimestampExpires": "2026-12-04T13:20:10Z",
    "approvedWorkflowRows": 32
  },
  "npmDispositions": {
    "registryOnlyRows": 65,
    "historicalOnlyRows": 27,
    "historicalOnlyRegistryOnlyRows": 25,
    "exactScope": "the pinned npm-plan.json rows and bundle 1.0.0 only",
    "requirements": "registry signatures and tarball SHA-512 for all rows; both attestations for 32; verified pre-expiry publish timestamps for the two attested historical-only rows"
  },
  "retainedLauncher": {
    "disposition": "I independently measured the exact retained output and accept its historical S2 qualification. The build log is unsigned and the original compiler and sysroot closure is incomplete.",
    "selectedCopy": "/tmp/kit-p03-s2-review.ouqhWFyH/release-a/target/x86_64-unknown-linux-gnu/release/kit-local-launcher",
    "corroboratingCopy": "/tmp/kit-p03-s2-review.ouqhWFyH/release-b/target/x86_64-unknown-linux-gnu/release/kit-local-launcher",
    "bytes": 474880,
    "sha256": "14a6313e97c59e03b8267a5f99fd92f15ae885f3d06c01f9fbd636012e21da82",
    "launcherTree": "be5f2a6bd502b23bd1eca05c143642f1081def1b",
    "buildLogSha256": "355c9083230d7dd1f2cbe27433624e4d6a5a58b15cb4a3a93f75557b64c49c9d",
    "rustDistributionSha256": "98ee6bec240e1cfe944f17e7092412dc5ef6e008484bb668c6936d35a7d15acd",
    "rustSignatureSha256": "4571a2a30940036f8251550dfae46e3d16782570a332cc4ab2faffe13f0c9c96",
    "rustPrimaryFingerprint": "108F66205EAEB0AAA8DD5E1C85AB96E6FA1BE5FE",
    "rustPublicKeySha256": "e54b09a439647e006b4831eec9785cbaaf3e07ab371c3a6ee6a68e1bdb9fbc6b"
  },
  "retainedLibcException": {
    "version": "0.2.189",
    "url": "https://static.crates.io/crates/libc/libc-0.2.189.crate",
    "archiveSha256": "3eaf3ede3fee6db1a4c2ee091bf8a8b4dccdc6d17f656fb07896ee72867612f2",
    "cargoLockSha256": "f2e9b054edfe60016f8be988e786067d60bd79d78265b4139fe7c24dca913436",
    "disposition": "historical checksum-only input accepted for the retained launcher in bundle 1.0.0; publisher build provenance remains unestablished"
  },
  "guestIdentity": {
    "uid": 65534,
    "gid": 65534,
    "home": "/home/worker",
    "shell": "/bin/bash",
    "mode": "0644",
    "files": {
      "etc/passwd": "54b724d7fac1d207e6de6a61a99799d67eb37675744b3fe0e6f872ff8e407350",
      "etc/group": "6359c4273958222578e5d134ec462295c4d1c77fad8c8ed88c8d4210f0d3e70e",
      "etc/nsswitch.conf": "616c92fe38aee6d2c529e6e44c58f35e400f26e92860e626fc054cc4345b6d40",
      "etc/os-release": "64e137c5a2a7777968493ff7353b8afd0e7f18ce5ab9bd2c40ddb54e8149a817"
    }
  },
  "stopOn": [
    "input, signature, host baseline or source drift",
    "ambiguous provenance or new dependency",
    "unapproved privilege, path or network requirement",
    "different private inventory or different derived bytes"
  ],
  "deferredEvidenceRemote": "zucchivan/llm-toolkit-001-d1-evidence"
}
```

Authoritative output basenames for review are `input-plan.json`,
`input-plan.json.asc`, `acquisition.tsv`, `ubuntu-plan.tsv` and
`npm-plan.json` in the separate local evidence holding repository. Keep the
signing key in Ivan's existing signing environment. The first-phase recipe
stops before using any final release-evidence URL, publishing a bundle, or
writing a profile. The private GitHub evidence task remains open for the
later release-record phase.

The unsigned `input-plan.json` block is 6,283 bytes and has SHA-256
`3d9bc2dd3e96cdf8894f085bdcfe452102dc4f0bf4576d966b42f1dce36f8938`.
Independently measure both retained S2 launcher copies before signing.
After reviewing the bound record, check the four prepared files in the
local holding directory and sign only the envelope with the operator key.

```bash
set -euo pipefail
umask 077
hold=/home/ivan/.llm-toolkit-001-d1-evidence
launcher=target/x86_64-unknown-linux-gnu/release/kit-local-launcher
/usr/bin/sha256sum -- /tmp/kit-p03-s2-review.ouqhWFyH/release-{a,b}/"$launcher"
printf '%s  %s\n' 3d9bc2dd3e96cdf8894f085bdcfe452102dc4f0bf4576d966b42f1dce36f8938 "$hold/input-plan.json" \
    4c6135b5f6b353af0fa7fbf219741bad8f00271f3878b478839084579a34a462 "$hold/acquisition.tsv" \
    417f8a757b71aa7ec4ed1cff3b89e72ed5110de1cd3e9f5659617678102bb675 "$hold/ubuntu-plan.tsv" \
    f4725060eeb2fa865dc96f7abe73b6bf180974de3857912922e2cc7e00c244ed "$hold/npm-plan.json" |
    /usr/bin/sha256sum --strict --check
[[ ! -e "$hold/input-plan.json.asc" && ! -L "$hold/input-plan.json.asc" ]]
/usr/bin/gpg --armor --detach-sign --local-user 3096FA058E9A586C1B94283AF39AF1E3F97B4640 \
    --output "$hold/input-plan.json.asc" "$hold/input-plan.json"
```

The signed plan binds the three schedule digests. A single signature on the
plan covers those schedule bytes. Verify the detached signature, export
identity and bound input digests before requesting explicit D1 approval.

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
enforce approved artifact bytes. S2 has no production caller.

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
failure with uncertain state must remain recovery-required. The future
adapter independently verifies the fence before scanning or import.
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

After exact-cgroup fencing, exclude reattachment and all other projection writers;
scan the full projection using bounded descriptor-relative no-follow reads. Derive
all additions/deletions/content/mode changes before filtering; protected/scope/
ignored-output/scratch-masking violations refuse with no visible result change.
Hidden base inputs are not deletions. Existing pure manifest/delta validation is
not this scanner and is not a durable seal.

Retain validated host-only sealed bytes bound to lease/base/controls/projection
before import intent. Record the exact destination, expected ref state, seal digest
and tree OID before effects. Construct the tree privately and create-only CAS:

`refs/kit/<planRevision>/tasks/<taskId>/leases/<leaseId>/candidate`

Only identical retained bytes/bindings and the same observed OID can reconcile a
lost result receipt. Conflict or ambiguous/missing post-attempt refs block recovery;
no changed destination, guest rerun or blind recreation. Git ref publication and
the journal receipt are separate ordered durable effects, not a cross-store
transaction. Accepted integration/delivery refs retain their existing owners.

## Implementation dispatch

Authoritative strict paths/acceptance are in
[`docs/engineering-plan/M1.md`](../../docs/engineering-plan/M1.md), P03 amendment.

| Slice | Work | Current state |
| --- | --- | --- |
| S1 | Optional localLauncher parser/types/resolver selection and refusal/digest tests | **Implemented** with Node tooling; no Rust/asset prerequisite |
| S2 | Rust crate/build inputs/fixed argv-FD-status ABI and real placement/FD/owner-loss proofs | Locked build and six real native canaries passed on the development host. [Evidence](../../docs/engineering-plan/evidence/M1-P03.md#s2-merge-review-verification-2026-11-27). |
| S3 | Bundle format/provenance/approval/install separation and offline fixture | Schema 1, offline validator and bounded archive preparation implemented. Exact pins, installation, enrollment and fixture remain pending. |
| S4 | Full scan/writer exclusion/durable seal/private candidate-ref recovery | Pure inventory/delta preparation only |
| S5 | local.ts public lease wiring, in-namespace checks and real conformance | Not implemented; not certified |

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

Future required real lane, **not runnable until its files/assets/prerequisites
exist**:

```bash
bash sandbox/local/make-fixture-rootfs.sh
KIT_TEST_BACKEND=local npm test -- test/sandbox-conformance.test.ts
```

A missing namespace/cgroup/clone3 capability or artifact in the explicit real lane
must fail, not skip or report certification. Bubblewrap uses positive binds only,
isolated network/PID/IPC, dropped capabilities, minimal devices/proc, read-only
controls and read-only role views; shared-kernel limits remain. P03 closure needs
real conformance and reviewer acceptance before dependent P04/P05 advancement.
