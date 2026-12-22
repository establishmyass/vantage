#!/usr/bin/env bash
# For development: tests and builds here, then installs the result on a server with install.sh.
# If the new version does not become healthy, the previous one is put back.
#
#   VANTAGE_SSH='ssh -i ~/.ssh/key root@server' VANTAGE_DOMAIN=vantage.example.com deploy/deploy.sh
#
# The installer ends by printing the access token. VANTAGE_2FA=off passes through to it, and counts only on a first install.
set -euo pipefail
: "${VANTAGE_SSH:?Set VANTAGE_SSH to the command that opens a root shell on the server}"
podman=${PODMAN:-podman}
cd "$(dirname "$0")/.."

remote() { eval "$VANTAGE_SSH \"\$@\""; }

echo '== Testing'
$podman build -q -f deploy/Containerfile --target test -t vantage-test . >/dev/null
# With the same privileges as deploy/vantage.container, so a missing one shows up here and not on the server.
$podman run --rm --read-only --cap-drop=all --cap-add=SETUID,SETGID,CHOWN,KILL --security-opt=no-new-privileges vantage-test

echo '== Building'
$podman build -q -f deploy/Containerfile -t localhost/vantage:next . >/dev/null

echo '== Sending'
dir=$(remote mktemp -d </dev/null)
trap 'remote "rm -rf $dir" </dev/null' EXIT
tar cz install.sh deploy | remote "tar xz -C $dir"
$podman save localhost/vantage:next | gzip -1 | remote "cat > $dir/image.tar.gz"

echo '== Installing'
remote "VANTAGE_SOURCE=$dir VANTAGE_IMAGE=$dir/image.tar.gz VANTAGE_DOMAIN=${VANTAGE_DOMAIN:-} VANTAGE_2FA=${VANTAGE_2FA:-on} bash $dir/install.sh" </dev/null
