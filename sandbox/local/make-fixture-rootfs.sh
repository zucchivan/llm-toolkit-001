#!/bin/bash -p
set -euo pipefail
umask 077

if (( $# != 11 )) || [[ "$1" != /* ]]; then
    echo "usage: make-fixture-rootfs.sh TRUSTED_INSTALLER INSTALL_PARENT BUNDLE_VERSION MANIFEST_SHA256 TRUSTED_NODE NODE_SHA256 BUNDLED_VERIFIER VERIFIER_SHA256 INSTALLED_LOCK LOCK_SHA256 OUTPUT_PARENT" >&2
    exit 2
fi

installer=$1
shift
exec -c "$installer" fixture "$@" </dev/null
