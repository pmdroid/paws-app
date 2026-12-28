#!/bin/sh
set -eu

die() {
  printf '%s\n' "$1" >&2
  exit 1
}

[ "$(id -u)" -eq 0 ] || die "Run provision.sh as root"
if [ $# -ne 1 ] || [ ! -f "$1" ]; then
  die "Usage: provision.sh <image.env>"
fi
. "$1"

arch=$(dpkg --print-architecture)
case $arch in
  amd64) runner_sha256=$PAWS_RUNNER_SHA256_amd64; kind_sha256=$KIND_SHA256_amd64 ;;
  arm64) runner_sha256=$PAWS_RUNNER_SHA256_arm64; kind_sha256=$KIND_SHA256_arm64 ;;
  *) die "Unsupported architecture: $arch" ;;
esac

verify() {
  printf '%s  %s\n' "$3" "$1" | sha256sum -c --quiet - || die "Checksum mismatch for $2"
}

fetch() {
  curl --proto '=https' --tlsv1.2 -fsSL --retry 5 --retry-delay 2 -o "$1" "$2"
  verify "$1" "$2" "$3"
}

printf '%s\n' 'vm.overcommit_memory = 1' > /etc/sysctl.d/90-paws-overcommit.conf
chmod 0644 /etc/sysctl.d/90-paws-overcommit.conf
sysctl -q -p /etc/sysctl.d/90-paws-overcommit.conf

export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get -y -o Dpkg::Options::=--force-confold full-upgrade
apt-get -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold --no-install-recommends install $APT_PACKAGES

workdir=$(mktemp -d)
trap 'rm -rf "$workdir"' EXIT

deb="$workdir/paws-runner_${PAWS_RUNNER_VERSION}_$arch.deb"
fetch "$deb" "https://get.paws.boo/apt/pool/main/p/paws-runner/paws-runner_${PAWS_RUNNER_VERSION}_$arch.deb" "$runner_sha256"
chmod 0644 "$deb"
install -D -o root -g root -m 0644 /dev/null /etc/paws-runner/issue-vm
[ -f /etc/paws-runner/issue-vm ] || die "The issue VM marker is missing"
PAWS_RUNNER_DOCKER_ACCESS=grant apt-get -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold install "$deb"

homes=/var/lib/paws-agent/.paws-accounts
uid=$(id -u paws-runner)
gid=$(id -g paws-runner)
mkdir -p "$homes"
entry="tmpfs $homes tmpfs nosuid,nodev,size=256m,mode=0700,uid=$uid,gid=$gid 0 0"
if ! grep -Fxq -- "$entry" /etc/fstab; then
  printf '%s\n' "$entry" >> /etc/fstab
fi

provided="$(dirname "$1")/kind-linux-$arch"
if [ -f "$provided" ]; then
  cp "$provided" "$workdir/kind"
  verify "$workdir/kind" "$provided" "$kind_sha256"
else
  fetch "$workdir/kind" "https://github.com/kubernetes-sigs/kind/releases/download/$KIND_VERSION/kind-linux-$arch" "$kind_sha256"
fi
install -m 0755 "$workdir/kind" /usr/local/bin/kind

cat > /etc/systemd/system/paws-sleep-check.socket <<'EOF'
[Unit]
Description=Paws sign-in check before the VM host stops this VM

[Socket]
ListenStream=vsock::7101
Accept=yes
MaxConnections=1

[Install]
WantedBy=sockets.target
EOF
cat > /etc/systemd/system/paws-sleep-check@.service <<'EOF'
[Unit]
Description=Paws sign-in check before the VM host stops this VM

[Service]
User=paws-runner
StandardInput=null
StandardOutput=socket
StandardError=socket
ExecStart=/bin/sh -c '/opt/paws-runner/bin/paws-runner runner sleep-check 2>&1; echo "paws-sleep-check-exit=$$?"'
RuntimeMaxSec=50s
EOF
chmod 0644 /etc/systemd/system/paws-sleep-check.socket /etc/systemd/system/paws-sleep-check@.service
systemctl daemon-reload

apt-get -y autoremove --purge
systemctl enable docker.service ssh.service paws-sleep-check.socket

install -d -m 0755 /etc/paws-issue-vm
install -m 0644 "$1" /etc/paws-issue-vm/image.env

[ -x /opt/paws-runner/bin/paws-runner ] || die "paws-runner is not installed"
[ ! -e /etc/paws-runner/config.json ] || die "The image must not hold a runner enrollment"
docker version >/dev/null
kind version >/dev/null
tries=0
until runuser -u paws-runner -- docker --host unix:///run/paws-agent-docker/docker.sock info >/dev/null 2>&1; do
  tries=$((tries + 1))
  [ "$tries" -lt 30 ] || die "paws-runner could not reach its rootless Docker daemon"
  sleep 1
done
