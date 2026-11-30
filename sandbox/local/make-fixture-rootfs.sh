#!/bin/bash -p
set -euo pipefail
umask 077

if (( $# != 7 )) || [[ "$1" != /* ]]; then
    echo "usage: make-fixture-rootfs.sh TRUSTED_NODE INSTALL_PARENT BUNDLE_VERSION MANIFEST_SHA256 INSTALLED_LOCK LOCK_SHA256 OUTPUT_PARENT" >&2
    exit 2
fi

script_dir=${BASH_SOURCE[0]%/*}
if [[ "$script_dir" == "${BASH_SOURCE[0]}" ]]; then
    script_dir=.
fi
unset CDPATH
cd -P -- "$script_dir"

exec -c "$1" ./compose-toolchain.ts fixture-rootfs \
    --install "$2" --version "$3" --digest "$4" --lock "$5" --lock-digest "$6" --output-parent "$7" </dev/null
