#!/usr/bin/env bash
# Tests and builds here, then installs or upgrades Vantage on a Debian or Ubuntu server. Safe to run again.
# If the new version does not become healthy, the previous one is put back.
#
#   VANTAGE_SSH='ssh -i ~/.ssh/key root@server' deploy/deploy.sh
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
$podman build -q -f deploy/Containerfile -t localhost/vantage:latest . >/dev/null

echo '== Preparing the server'
remote bash -s <<'REMOTE'
set -euo pipefail
command -v podman >/dev/null || { apt-get update -qq; DEBIAN_FRONTEND=noninteractive apt-get install -y -qq podman passt uidmap; }
id vantage >/dev/null 2>&1 || useradd --create-home --shell /usr/sbin/nologin vantage
loginctl enable-linger vantage
cat > /usr/local/bin/as-vantage <<'WRAPPER'
#!/bin/sh
# Runs a command as the vantage user, with access to its containers and services.
cd / && uid=$(id -u vantage) && exec runuser -u vantage -- env HOME=/home/vantage XDG_RUNTIME_DIR="/run/user/$uid" \
  DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" "$@"
WRAPPER
chmod 755 /usr/local/bin/as-vantage
for _ in $(seq 50); do [ -S "/run/user/$(id -u vantage)/bus" ] && break; sleep 0.2; done
for name in vantage-access-token vantage-master-key; do
  as-vantage podman secret inspect "$name" >/dev/null 2>&1 || openssl rand -hex 32 | tr -d '\n' | as-vantage podman secret create "$name" - >/dev/null
done
if as-vantage podman image exists localhost/vantage:latest; then as-vantage podman tag localhost/vantage:latest localhost/vantage:previous; fi
REMOTE

echo '== Sending the image'
$podman save localhost/vantage:latest | gzip -1 | remote 'gunzip | as-vantage podman load -q'

echo '== Starting'
remote 'as-vantage mkdir -p /home/vantage/.config/containers/systemd && as-vantage tee /home/vantage/.config/containers/systemd/vantage.container >/dev/null' < deploy/vantage.container
remote bash -s <<'REMOTE'
set -euo pipefail
as-vantage systemctl --user daemon-reload
if as-vantage systemctl --user restart vantage.service; then
  as-vantage podman image prune -f >/dev/null
  echo 'Vantage is up and healthy.'
  exit
fi
as-vantage podman logs --tail 30 vantage 2>&1 || as-vantage journalctl --user -u vantage.service -n 30 --no-pager || true
if as-vantage podman image exists localhost/vantage:previous; then
  as-vantage podman tag localhost/vantage:previous localhost/vantage:latest
  as-vantage systemctl --user restart vantage.service && echo 'The new version failed to start. The previous one is running again.'
fi
exit 1
REMOTE
