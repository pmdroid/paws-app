#!/bin/sh
set -eu

base=${PAWS_RUNNER_DOWNLOAD_BASE:-https://get.paws.boo/apt}

die() {
  printf '%s\n' "$1" >&2
  exit 1
}

usage() {
  printf '%s\n' "Usage: curl -fsSL https://get.paws.boo | sudo sh -s -- [--runner [--docker-access | --no-docker-access]] [version]" \
    "Installs paws-control-plane by default, or paws-runner with --runner." \
    "On a new host use --setup for your account or --team-setup for a team with an HTTPS proxy."
}

semver_ok() {
  case $1 in
    *[!0-9.]*) return 1 ;;
  esac
  saved_ifs=$IFS
  IFS=.
  set -f
  set -- $1
  set +f
  IFS=$saved_ifs
  [ $# -eq 3 ] || return 1
  for part do
    case $part in
      0|[1-9]|[1-9][0-9]*) ;;
      *) return 1 ;;
    esac
  done
}

normalize_version() {
  tag=$1
  case $tag in
    v*) tag=${tag#v} ;;
  esac
  semver_ok "$tag" || return 1
  printf '%s\n' "$tag"
}

fetch() {
  pinned=1
  if [ -n "${PAWS_RUNNER_DOWNLOAD_BASE:-}" ]; then
    case $PAWS_RUNNER_DOWNLOAD_BASE in
      http://127.0.0.1|http://127.0.0.1:*|http://localhost|http://localhost:*)
        if [ "${PAWS_RUNNER_ALLOW_HTTP_BASE:-}" != 1 ]; then
          die "Refusing a non-HTTPS download base"
        fi
        pinned=0
        ;;
      https://*)
        ;;
      *)
        die "Download base must use https"
        ;;
    esac
  fi
  if [ "$pinned" -eq 0 ]; then
    curl -fsSL --retry 3 --retry-delay 1 "$@"
  else
    curl --proto '=https' --tlsv1.2 -fsSL --retry 3 --retry-delay 1 "$@"
  fi
}

need() {
  command -v "$1" >/dev/null 2>&1 || die "Missing command: $1"
}

architecture() {
  arch=""
  if command -v dpkg >/dev/null 2>&1; then
    arch=$(dpkg --print-architecture)
  fi
  if [ -z "$arch" ]; then
    case $(uname -m) in
      x86_64) arch=amd64 ;;
      aarch64|arm64) arch=arm64 ;;
      *) die "Unsupported machine: $(uname -m)" ;;
    esac
  fi
  case $arch in
    amd64|arm64) printf '%s\n' "$arch" ;;
    *) die "Unsupported architecture: $arch" ;;
  esac
}

requested=""
docker_access=""
target=""
browser_setup=""
for argument do
  case $argument in
    -h|--help)
      usage
      exit 0
      ;;
    --setup|--team-setup)
      [ -z "$browser_setup" ] || die "Choose only one setup mode"
      browser_setup=$argument
      ;;
    --runner)
      target=runner
      ;;
    --docker-access|--no-docker-access)
      choice=grant
      [ "$argument" = --docker-access ] || choice=deny
      if [ -n "$docker_access" ] && [ "$docker_access" != "$choice" ]; then
        die "Pass only one of --docker-access and --no-docker-access"
      fi
      docker_access=$choice
      ;;
    --version=*)
      [ -z "$requested" ] || { usage >&2; exit 1; }
      requested=${argument#--version=}
      ;;
    -*)
      usage >&2
      exit 1
      ;;
    *)
      [ -z "$requested" ] || { usage >&2; exit 1; }
      requested=$argument
      ;;
  esac
done
if [ -n "$browser_setup" ] && [ "$target" = runner ]; then
  die "Browser setup is a control-plane option"
fi
if [ -z "$target" ]; then
  target=control-plane
  [ -z "$docker_access" ] || die "Docker access is a runner option: add --runner"
fi
if [ "$target" = runner ] && [ -z "$docker_access" ] && [ -n "${PAWS_RUNNER_DOCKER_ACCESS:-}" ]; then
  case $PAWS_RUNNER_DOCKER_ACCESS in
    grant|deny) docker_access=$PAWS_RUNNER_DOCKER_ACCESS ;;
    *) die "PAWS_RUNNER_DOCKER_ACCESS must be grant or deny" ;;
  esac
fi
vm_host=""
if [ "$target" = runner ] && [ -e /etc/paws-runner/vm-host ]; then
  [ ! -e /etc/paws-runner/issue-vm ] || die "Both /etc/paws-runner/vm-host and /etc/paws-runner/issue-vm exist. A machine is a VM host or an issue VM: remove the marker that is wrong, then install again."
  [ "$docker_access" != grant ] || die "A VM host runs no agents, so it gets no Docker access for them"
  vm_host=1
fi
if [ -z "$requested" ] && [ -n "${PAWS_RUNNER_VERSION:-}" ]; then
  requested=$PAWS_RUNNER_VERSION
fi

version=""
if [ -n "$requested" ]; then
  version=$(normalize_version "$requested") || die "Version must look like 1.2.3"
fi

if [ "$(id -u)" -ne 0 ]; then
  options=""
  [ "$target" = control-plane ] || options="--runner"
  [ -z "$requested" ] || options="${options:+$options }$requested"
  if [ -n "$options" ]; then
    die "Run the installer as root: curl -fsSL https://get.paws.boo | sudo sh -s -- ${options}"
  fi
  die "Run the installer as root: curl -fsSL https://get.paws.boo | sudo sh"
fi

# The target account comes from the installer. The browser can never choose a user or home.
if [ -n "$browser_setup" ]; then
  for file in /etc/paws/control-plane.env /var/lib/paws /usr/lib/paws/paws /etc/systemd/user/paws-personal.service; do
    if [ -e "$file" ] || [ -L "$file" ]; then die "Existing installation detected. Use paws setup-link or the normal upgrade command."; fi
  done
  [ -z "${PAWS_DATABASE_URL:-}${PAWS_HOME:-}${PAWS_SIGN_IN:-}${PAWS_PUBLIC_DASHBOARD:-}${PAWS_PUBLIC_URL:-}" ] || die "Use the normal installer for an existing deployment"
  need runuser
  need systemctl
  owner=paws
  paws_home=/var/lib/paws
  if [ "$browser_setup" = --setup ]; then
    owner=${SUDO_USER:-}
    case "$owner" in ""|root|-*|*[!a-zA-Z0-9._-]*) die "Run --setup with sudo from your own account";; esac
    uid=$(id -u "$owner")
    [ "$uid" -gt 0 ] && [ "$uid" = "${SUDO_UID:-}" ] || die "Paws needs the invoking user's account"
    owner_home=$(getent passwd "$owner" | cut -d: -f6)
    case "$owner_home" in /*) ;; *) die "Could not find your home directory";; esac
    paws_home="$owner_home/.paws"
    runtime="/run/user/$uid"
    [ -S "$runtime/bus" ] || die "Log in as the Paws user with a running systemd user session first"
    runuser -u "$owner" -- test ! -e "$paws_home" || die "Your Paws home already exists. Start paws normally."
  fi
fi

finish_setup() {
  if [ -z "$browser_setup" ]; then
    printf '%s\n' "Set the public URL and TLS paths in /etc/paws/control-plane.env, then run: sudo systemctl restart paws.service"
    return
  fi
  systemctl stop paws.service
  if [ "$browser_setup" = --setup ]; then
    systemctl disable paws.service
    install -d -m 0755 /etc/systemd/user
    cat > /etc/systemd/user/paws-personal.service <<'UNIT'
[Unit]
Description=Paws personal workspace
[Service]
ExecStart=/usr/lib/paws/paws
Environment=PAWS_BROWSER_SETUP=personal
WorkingDirectory=%h
UMask=0077
Restart=on-failure
RestartSec=5
[Install]
WantedBy=default.target
UNIT
    runuser -u "$owner" -- env XDG_RUNTIME_DIR="$runtime" systemctl --user daemon-reload
    runuser -u "$owner" -- env XDG_RUNTIME_DIR="$runtime" systemctl --user enable --now paws-personal.service
    recovery="paws setup-link"
  else
    printf '%s\n' 'PAWS_BROWSER_SETUP=team' > /etc/paws/control-plane.env
    systemctl start paws.service
    recovery="sudo -u paws env PAWS_HOME=/var/lib/paws paws setup-link"
  fi
  printf '%s\n' "For remote setup run ssh -L 8788:127.0.0.1:8788 -L 8787:127.0.0.1:8787 <server>"
  printf '%s\n' "To recover the link, run $recovery"
  if [ -t 1 ]; then
    tries=0
    while [ "$tries" -lt 30 ]; do
      if runuser -u "$owner" -- test -s "$paws_home/first-run.link"; then
        runuser -u "$owner" -- env PAWS_HOME="$paws_home" /usr/bin/paws setup-link
        return
      fi
      sleep 1
      tries=$((tries+1))
    done
    die "Paws has not opened the setup page yet. Check the service and run $recovery."
  fi
}

need curl
if ! command -v apt-get >/dev/null 2>&1 && command -v dnf >/dev/null 2>&1; then
  [ "$target" = control-plane ] || die "There is no paws-runner RPM: install the runner on a Debian or Ubuntu host"
  manager=dnf
else
  need apt-get
  manager=apt
fi
arch=$(architecture)
base=${base%/}
case $base in
  *[!a-zA-Z0-9:/._-]*) die "Invalid repository base URL" ;;
esac
workdir=$(mktemp -d)
trap 'rm -rf "$workdir"' EXIT

if [ "$manager" = dnf ]; then
  fetch -o "$workdir/paws.asc" "$base/rpm/paws.asc"
  [ -s "$workdir/paws.asc" ] || die "Empty repository key"
  install -d -m 0755 /etc/yum.repos.d
  printf '%s\n' "[paws]" "name=Paws" "baseurl=$base/rpm" "enabled=1" "gpgcheck=1" "repo_gpgcheck=1" \
    "gpgkey=$base/rpm/paws.asc" "metadata_expire=6h" > /etc/yum.repos.d/paws.repo
  chmod 0644 /etc/yum.repos.d/paws.repo
  printf '%s\n' "Installing paws-control-plane ${version} (${arch})"
  package=paws-control-plane
  [ -z "$version" ] || package="paws-control-plane-$version"
  dnf install -y --refresh "$package"
  printf '%s\n' "Installed paws-control-plane ${version}"
  finish_setup
  exit 0
fi

fetch -o "$workdir/paws.gpg" "$base/paws.gpg"
[ -s "$workdir/paws.gpg" ] || die "Empty repository keyring"
install -d -m 0755 /usr/share/keyrings /etc/apt/sources.list.d
install -m 0644 "$workdir/paws.gpg" /usr/share/keyrings/paws.gpg
packaged=/etc/apt/sources.list.d/paws.sources
# Why: apt reads no source at all when two entries for one repository name different keyrings.
if [ -f "$packaged" ] && grep -Fqx "URIs: $base" "$packaged"; then
  rm -f "$packaged"
fi
printf '%s\n' "deb [signed-by=/usr/share/keyrings/paws.gpg] $base stable main" > /etc/apt/sources.list.d/paws.list
chmod 0644 /etc/apt/sources.list.d/paws.list

if [ "$target" = control-plane ]; then
  printf '%s\n' "Installing paws-control-plane ${version} (${arch})"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update
  package=paws-control-plane
  [ -z "$version" ] || package="paws-control-plane=$version"
  apt-get install -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold "$package"
  printf '%s\n' "Installed paws-control-plane ${version}"
  finish_setup
  exit 0
fi

docker_engine=""
if command -v dockerd >/dev/null 2>&1; then
  docker_engine=1
fi
if [ -z "$docker_access" ] && [ -z "$vm_host" ] && [ -n "$docker_engine" ] \
  && [ ! -e /etc/systemd/user/paws-agent-docker.service ] \
  && ( : < /dev/tty ) 2>/dev/null; then
  printf '%s\n' \
    "Docker Engine is installed on this host. Agent jobs can get rootless Docker: a separate Docker" \
    "daemon that runs as paws-runner, the account agents run as, not as root, without the docker group. It needs" \
    "the rootlesskit, uidmap, slirp4netns and dbus-user-session packages, which this installer adds." > /dev/tty
  printf '%s' "Set up rootless Docker for agent jobs? [y/N] " > /dev/tty
  answer=""
  read -r answer < /dev/tty || answer=""
  case $answer in
    y|Y|yes|YES|Yes) docker_access=grant ;;
    *) docker_access=deny ;;
  esac
fi
if [ -n "$docker_access" ]; then
  export PAWS_RUNNER_DOCKER_ACCESS="$docker_access"
else
  unset PAWS_RUNNER_DOCKER_ACCESS
fi

printf '%s\n' "Installing paws-runner ${version} (${arch})"
export DEBIAN_FRONTEND=noninteractive
apt-get update
# Package configuration can't install these itself: dpkg holds the lock while it runs.
if [ "$docker_access" = grant ] && [ -n "$docker_engine" ]; then
  apt-get install -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold rootlesskit uidmap slirp4netns dbus-user-session
fi
package=paws-runner
[ -z "$version" ] || package="paws-runner=$version"
if [ -n "$docker_access" ]; then
  apt-get install --reinstall -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold "$package"
else
  apt-get install -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold "$package"
fi
printf '%s\n' "Installed paws-runner ${version}"
