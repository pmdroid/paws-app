#!/bin/sh
set -eu

base=${PAWS_RUNNER_DOWNLOAD_BASE:-https://get.paws.boo/apt}

die() {
  printf '%s\n' "$1" >&2
  exit 1
}

usage() {
  printf '%s\n' "Usage: curl -fsSL https://get.paws.boo | sudo sh -s -- [--runner [--docker-access | --no-docker-access]] [version]" \
    "Installs paws-control-plane by default, or paws-runner with --runner."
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
for argument do
  case $argument in
    -h|--help)
      usage
      exit 0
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
  printf '%s\n' "Installed paws-control-plane ${version}" \
    "Set the public URL and TLS paths in /etc/paws/control-plane.env, then run: sudo systemctl restart paws.service"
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
  printf '%s\n' "Installed paws-control-plane ${version}" \
    "Set the public URL and TLS paths in /etc/paws/control-plane.env, then run: sudo systemctl restart paws.service"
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
