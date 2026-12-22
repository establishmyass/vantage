#!/usr/bin/env bash
# Installs or updates Vantage on a Debian or Ubuntu server. Safe to run again: data, secrets and settings stay.
#
#   curl -fsSL https://raw.githubusercontent.com/establishmyass/vantage/main/install.sh | sudo bash
#
# It asks for what it needs. To run it without questions, set these first:
#   VANTAGE_DOMAIN   the domain that points to this server, or "none" to reach it through an SSH tunnel only
#   VANTAGE_REF      the branch, tag or commit to install (default: main)
#   VANTAGE_REPO     the GitHub repository to install from
#   VANTAGE_SOURCE   a folder with the source, in place of a download
#   VANTAGE_IMAGE    a saved image to use, in place of building one here
#   VANTAGE_FIREWALL "off" to leave the firewall alone, if you run your own
#   VANTAGE_2FA      "off" on the first install to sign in with the access token alone, without a code from an app
set -euo pipefail

say() { printf '\033[1m%s\033[0m\n' "$*"; }
die() { printf '\n%s\n' "$*" >&2; exit 1; }

# Everything is in a function, so a download that breaks off halfway runs nothing.
main() {
  [ "$(id -u)" = 0 ] || die 'Run this as root, for example with sudo.'
  command -v apt-get >/dev/null && command -v systemctl >/dev/null || die 'This installer needs Debian or Ubuntu with systemd.'
  # The script itself arrives on standard input, so questions go to the terminal.
  local tty=''
  if { : </dev/tty; } 2>/dev/null; then tty=/dev/tty; fi

  local conf=/home/vantage/.config/vantage/env domain known='' first=1
  if [ -f "$conf" ]; then first=''; known=$(sed -n 's/^VANTAGE_DOMAIN=//p' "$conf"); fi
  domain=${VANTAGE_DOMAIN:-$known}
  if [ -z "$domain" ] && [ -n "$first" ]; then
    [ -n "$tty" ] || die 'Set VANTAGE_DOMAIN to your domain, or to "none" for access through an SSH tunnel only.'
    say 'Which domain should Vantage use?'
    echo 'Point it to this server first. Leave it empty to reach Vantage through an SSH tunnel only.'
    read -rp '> ' domain <$tty
  fi
  domain=${domain#http*://}; domain=${domain%%/*}; domain=${domain,,}
  if [ "$domain" = none ]; then domain=''; fi
  if [ -n "$domain" ]; then
    [[ $domain =~ ^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]+$ ]] || die "\"$domain\" is not a domain name."
    check_domain "$domain" "$tty"
    check_ports
  fi

  say 'Preparing the server'
  local package missing=()
  for package in podman passt uidmap netavark aardvark-dns curl openssl ufw unattended-upgrades; do
    dpkg -s "$package" >/dev/null 2>&1 || missing+=("$package")
  done
  if [ ${#missing[@]} -gt 0 ]; then
    apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "${missing[@]}" >/dev/null
  fi
  harden "$domain"
  [ -x /usr/libexec/podman/quadlet ] || die "Podman $(podman --version | grep -o '[0-9.]*$') is too old. Debian 13, Ubuntu 24.04 or anything newer will do."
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
  local name
  for name in vantage-access-token vantage-master-key; do
    as-vantage podman secret inspect "$name" >/dev/null 2>&1 || openssl rand -hex 32 | tr -d '\n' | as-vantage podman secret create "$name" - >/dev/null
  done

  local source=${VANTAGE_SOURCE:-}
  if [ -z "$source" ]; then
    say 'Downloading Vantage'
    source=$(mktemp -d)
    trap "rm -rf '$source'" EXIT
    curl -fsSL "https://codeload.github.com/${VANTAGE_REPO:-establishmyass/vantage}/tar.gz/${VANTAGE_REF:-main}" | tar xz --strip-components=1 -C "$source"
  fi

  local next=localhost/vantage:next latest=localhost/vantage:latest previous=localhost/vantage:previous
  if [ -n "${VANTAGE_IMAGE:-}" ]; then
    say 'Loading the image'
    gunzip -c "$VANTAGE_IMAGE" | as-vantage podman load -q >/dev/null
  else
    say 'Building the image, which takes a few minutes'
    local build=/home/vantage/.cache/vantage-build
    as-vantage rm -rf "$build"
    as-vantage mkdir -p "$build"
    tar c -C "$source" --exclude=.git --exclude=node_modules . | as-vantage tar x -C "$build"
    if ! as-vantage podman build -f "$build/deploy/Containerfile" -t "$next" "$build" >/var/log/vantage-build.log 2>&1; then
      tail -n 30 /var/log/vantage-build.log
      die 'The image did not build. All of the output is in /var/log/vantage-build.log.'
    fi
    as-vantage rm -rf "$build"
  fi

  say 'Starting'
  as-vantage mkdir -p /home/vantage/.config/containers/systemd /home/vantage/.config/vantage
  put() { as-vantage tee "/home/vantage/.config/$1" >/dev/null; }
  printf 'VANTAGE_DOMAIN=%s\nVANTAGE_ORIGIN=%s\n' "$domain" "${domain:+https://$domain}" | put vantage/env
  put vantage/Caddyfile < "$source/deploy/Caddyfile"
  put containers/systemd/vantage.container < "$source/deploy/vantage.container"
  # Older versions joined Caddy and Vantage with a network of their own.
  as-vantage rm -f /home/vantage/.config/containers/systemd/vantage.network
  if [ -n "$domain" ]; then
    put containers/systemd/caddy.container < "$source/deploy/caddy.container"
  else
    as-vantage systemctl --user stop caddy.service 2>/dev/null || true
    as-vantage rm -f /home/vantage/.config/containers/systemd/caddy.container
  fi
  if as-vantage podman image exists "$latest"; then as-vantage podman tag "$latest" "$previous"; fi
  as-vantage podman tag "$next" "$latest"
  as-vantage podman untag "$next" "$next"
  as-vantage systemctl --user daemon-reload

  if ! start; then
    as-vantage podman logs --tail 30 vantage 2>&1 || as-vantage journalctl --user -u vantage.service -n 30 --no-pager || true
    if as-vantage podman image exists "$previous"; then
      as-vantage podman tag "$previous" "$latest"
      if start; then die 'The new version did not start. The previous one is running again.'; fi
    fi
    die 'Vantage did not start. The lines above say why.'
  fi
  as-vantage podman image prune -f >/dev/null

  if [ -n "$domain" ]; then
    say "Getting a certificate for $domain"
    as-vantage systemctl --user restart caddy.service
    local live=''
    for _ in $(seq 60); do
      # Asked from here, but with the name and the certificate checked as any browser would.
      if curl -fsS -o /dev/null --resolve "$domain:443:127.0.0.1" "https://$domain/healthz" 2>/dev/null; then live=1; break; fi
      sleep 2
    done
    if [ -z "$live" ]; then
      as-vantage podman logs --tail 15 vantage-caddy 2>&1 || true
      echo "Vantage runs, but https://$domain has no certificate yet. Check that the domain points here and that ports 80 and 443 are open. Caddy keeps trying."
    fi
  fi

  # Free once Caddy has restarted on its new network.
  as-vantage podman network rm vantage >/dev/null 2>&1 || true

  echo
  if [ -n "$domain" ]; then say "Vantage is ready at https://$domain"
  else
    say 'Vantage is ready. From your own computer, open a tunnel:'
    echo '  ssh -N -L 8787:127.0.0.1:8787 root@<this server>'
    echo 'and go to http://127.0.0.1:8787'
  fi
  # Last, so the access token and the two-step sign-in are what stays on the screen.
  local setup=(node src/setup.ts --credentials)
  if [ -n "$first" ] && [ -n "$tty" ]; then setup=(node src/setup.ts); fi
  # On an update the owner's own choice stands.
  if [ -n "$first" ] && [ "${VANTAGE_2FA:-on}" = off ]; then as-vantage podman exec vantage node src/setup.ts --no-2fa >/dev/null; fi
  if [ -n "$tty" ]; then as-vantage podman exec -it vantage "${setup[@]}" <$tty >$tty
  else as-vantage podman exec vantage "${setup[@]}"
  fi || echo 'The setup did not finish. To go on: as-vantage podman exec -it vantage node src/setup.ts'
}

# A start only counts once the health check passes.
start() {
  as-vantage systemctl --user restart vantage.service || return 1
  for _ in $(seq 60); do
    if curl -fsS -o /dev/null http://127.0.0.1:8787/healthz 2>/dev/null; then return 0; fi
    sleep 1
  done
  return 1
}

# Only SSH and the web get in, the kernel ignores tricks other machines can play on its network, and security
# updates install themselves.
harden() {
  {
    echo 'net.ipv4.tcp_syncookies=1'
    local key
    for key in net.ipv4.conf.{all,default}.{accept_redirects,send_redirects,accept_source_route} net.ipv6.conf.{all,default}.{accept_redirects,accept_source_route}; do
      echo "$key=0"
    done
    echo 'net.ipv4.icmp_echo_ignore_broadcasts=1'
    echo 'kernel.kptr_restrict=2'
    echo 'kernel.dmesg_restrict=1'
    # Lets a user without root rights listen on ports 80 and 443.
    [ -z "$1" ] || echo 'net.ipv4.ip_unprivileged_port_start=80'
  } > /etc/sysctl.d/90-vantage.conf
  sysctl -q -e -p /etc/sysctl.d/90-vantage.conf
  [ -f /etc/apt/apt.conf.d/20auto-upgrades ] || printf 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n' > /etc/apt/apt.conf.d/20auto-upgrades

  local passwords=''
  if sshd -T 2>/dev/null | grep -qx 'passwordauthentication yes'; then
    passwords=1
    echo 'SSH takes passwords here. Once you sign in with a key, turn them off with "PasswordAuthentication no" in /etc/ssh/sshd_config.'
  fi
  [ "${VANTAGE_FIREWALL:-on}" != off ] || return 0
  # Every port sshd listens on, and the one this session came in through, so nobody is locked out.
  local ports port
  ports=$({
    sshd -T 2>/dev/null | awk '$1 == "port" { print $2 }'
    ss -ltnpH 2>/dev/null | awk '/"sshd"/ { sub(/.*:/, "", $4); print $4 }'
    [ -z "${SSH_CONNECTION:-}" ] || echo "${SSH_CONNECTION##* }"
  } | sort -un)
  ufw default deny incoming >/dev/null
  ufw default allow outgoing >/dev/null
  # A password can be guessed, so then turn away an address that keeps trying. A key cannot.
  for port in ${ports:-22}; do ufw "$([ -n "$passwords" ] && echo limit || echo allow)" "$port/tcp" comment SSH >/dev/null; done
  if [ -n "$1" ]; then
    for port in 80/tcp 443/tcp 443/udp; do ufw allow "$port" comment Vantage >/dev/null; done
  fi
  ufw --force enable >/dev/null
  local others
  others=$(ufw show added | grep -E '^ufw (allow|limit)' | grep -v -e "comment 'SSH'" -e "comment 'Vantage'" || true)
  if [ -n "$others" ]; then
    printf 'The firewall lets in SSH and the web. These rules were there before and stay:\n%s\nTo close one, run it with "ufw delete" in place of "ufw".\n' "$(sed 's/^/  /' <<<"$others")"
  fi
}

check_domain() {
  local here there answer
  here=$(ip -o addr show scope global | awk '{ sub("/.*", "", $4); print $4 }')
  there=$(getent ahosts "$1" | awk '{ print $1 }' | sort -u || true)
  if [ -n "$there" ] && grep -qxF "$there" <<<"$here"; then return; fi
  if [ -z "$there" ]; then echo "$1 does not point anywhere yet, so it cannot get a certificate."
  else echo "$1 points to $(echo $there), which is not an address of this server. That is fine behind a proxy or a router that forwards to it."; fi
  [ -n "$2" ] || return 0
  read -rp 'Go on anyway? [y/N] ' answer <"$2"
  [[ $answer = [yY]* ]] || die 'Nothing was installed.'
}

check_ports() {
  if systemctl --user -M vantage@ is-active -q caddy.service 2>/dev/null; then return; fi
  local users
  users=$(ss -ltnpH '( sport = :80 or sport = :443 )')
  [ -z "$users" ] || die "Something else already uses port 80 or 443:
$users
Stop it and run this again. Or keep it: install with VANTAGE_DOMAIN=none, and have it forward your domain to 127.0.0.1:8787."
}

main "$@"
