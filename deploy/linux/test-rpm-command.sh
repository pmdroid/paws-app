set -euo pipefail
repo=$1
shift
if [[ ! -f "$repo" ]]; then exec "$@"; fi

log=$(mktemp)
trap 'rm -f "$log"' EXIT
if "$@" 2>&1 | tee "$log"; then exit 0; else status=$?; fi

# Retry only Fedora updates metadata drift, never a Paws package or signing failure.
# Keep the official metalink and its checksums, but request a different set of mirrors.
if tail -n 1 "$log" | grep -Eq '^Failed to download metadata \(metalink: "https://mirrors\.fedoraproject\.org/metalink\?repo=updates-released-f[0-9]+&arch=[[:alnum:]_]+"\) for repository "updates": Usable URL not found$' &&
   grep -Fq "Downloading successful, but checksum doesn't match" "$log"; then
  sed -i '/^metalink=https:\/\/mirrors\.fedoraproject\.org\/metalink?repo=updates-released-f\$releasever&arch=\$basearch$/s/$/\&country=DE/' "$repo"
  "$@"
else
  exit "$status"
fi
