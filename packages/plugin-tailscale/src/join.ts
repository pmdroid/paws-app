import type { NetworkJoin } from "../../../src/plugins/api";

export const PINNED_TAILSCALE_VERSION = "1.104.2";

export const PINNED_TAILSCALE = {
  amd64: {
    version: PINNED_TAILSCALE_VERSION,
    sha256: "512f613ed7d04fc7282f7dc5bd76aa105aae28168fbb9357eb749ebcbc29f0ae",
    platform: "amd64",
    url: `https://pkgs.tailscale.com/stable/tailscale_${PINNED_TAILSCALE_VERSION}_amd64.tgz`,
  },
  arm64: {
    version: PINNED_TAILSCALE_VERSION,
    sha256: "5776aaa901b5ef1916e66be5bb54b9f481cd399c9c28db123a8cab620efa237b",
    platform: "arm64",
    url: `https://pkgs.tailscale.com/stable/tailscale_${PINNED_TAILSCALE_VERSION}_arm64.tgz`,
  },
} as const;
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

const TAILSCALE_BINARY = "/usr/bin/tailscale";
const TAILSCALED_BINARY = "/usr/sbin/tailscaled";
const TAILSCALED_SERVICE = "tailscaled.service";
const EXE_DEV_RESOLVER = "169.254.169.254";
const RESOLVED_UPSTREAM_CONF = "/etc/systemd/resolved.conf.d/paws-upstream.conf";
const APT_DPKG_OPTIONS = "-o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold";

const TAILNET_PROBE_COMMAND = `sudo sh -c ${shellQuote(
  [
    `printf 'Version=%s\\n' "$(${TAILSCALE_BINARY} version 2>/dev/null | head -n 1)"`,
    `${TAILSCALE_BINARY} status --json --peers=false 2>/dev/null || true`,
  ].join("; "),
)}`;

type TailnetProbe = { version: string; backend: string };

function parseTailnetProbe(stdout: string): TailnetProbe {
  const newline = stdout.indexOf("\n");
  const first = newline === -1 ? stdout : stdout.slice(0, newline);
  const version = first.startsWith("Version=") ? first.slice("Version=".length).trim() : "";
  return {
    version,
    backend: parseTailscaleStatus(newline === -1 ? "" : stdout.slice(newline + 1)),
  };
}

function parseTailscaleStatus(json: string): string {
  try {
    const status: unknown = JSON.parse(json);
    const state = (status as { BackendState?: unknown } | null)?.BackendState;
    if (typeof state === "string") return state;
  } catch {
    return "";
  }
  return "";
}

const TAILSCALED_START_COMMAND = `sudo sh -c ${shellQuote(
  [
    `systemctl enable --now ${TAILSCALED_SERVICE} >/dev/null 2>&1`,
    "i=0",
    `until out=$(${TAILSCALE_BINARY} status --json --peers=false 2>/dev/null); do i=$((i+1)); if [ "$i" -ge 15 ]; then { journalctl -u ${TAILSCALED_SERVICE} --no-pager --lines=3 --output=cat; systemctl status ${TAILSCALED_SERVICE} --no-pager --lines=0 | head -n 3; } >&2 2>&1; exit 4; fi; sleep 2; done`,
    `printf '%s\\n' "$out"`,
  ].join("; "),
)}`;

function tailscaleInstallCommand(
  release: (typeof PINNED_TAILSCALE)[keyof typeof PINNED_TAILSCALE],
): string {
  const { version, sha256, platform } = release;
  const name = `tailscale_${version}_${platform}`;
  const url = `https://pkgs.tailscale.com/stable/${name}.tgz`;
  const script = [
    "set -eu",
    `tgz=$(mktemp); dir=$(mktemp -d); trap 'rm -rf "$tgz" "$dir"' EXIT`,
    `curl --proto '=https' --tlsv1.2 -fsSL --retry 3 --retry-delay 1 -o "$tgz" ${shellQuote(url)}`,
    `printf '%s  %s\\n' ${shellQuote(sha256)} "$tgz" | sha256sum --strict --check -`,
    `tar -xzf "$tgz" -C "$dir" --strip-components=1 ${name}/tailscale ${name}/tailscaled ${name}/systemd/tailscaled.service ${name}/systemd/tailscaled.defaults`,
    `install -o root -g root -m 0755 "$dir/tailscaled" ${TAILSCALED_BINARY}`,
    `install -o root -g root -m 0755 "$dir/tailscale" ${TAILSCALE_BINARY}`,
    `install -o root -g root -m 0644 "$dir/systemd/tailscaled.service" /etc/systemd/system/${TAILSCALED_SERVICE}`,
    `[ -e /etc/default/tailscaled ] || install -o root -g root -m 0644 "$dir/systemd/tailscaled.defaults" /etc/default/tailscaled`,
    "systemctl daemon-reload",
    `systemctl enable ${TAILSCALED_SERVICE}`,
    `systemctl restart ${TAILSCALED_SERVICE}`,
  ].join("\n");
  return `sudo sh -c ${shellQuote(script)}`;
}

const RESOLVED_SETUP_COMMAND = `sudo sh -c ${shellQuote(
  [
    "set -eu",
    "changed=0",
    `conf=$(printf '[Resolve]\\nDNS=%s\\n' ${EXE_DEV_RESOLVER})`,
    `if [ "$(cat ${RESOLVED_UPSTREAM_CONF} 2>/dev/null)" != "$conf" ]; then install -d -o root -g root -m 0755 /etc/systemd/resolved.conf.d; printf '%s\\n' "$conf" > ${RESOLVED_UPSTREAM_CONF}; chmod 0644 ${RESOLVED_UPSTREAM_CONF}; changed=1; fi`,
    `if ! dpkg-query -W -f='\${db:Status-Status}' systemd-resolved 2>/dev/null | grep -qx installed; then
  DEBIAN_FRONTEND=noninteractive dpkg --force-confdef --force-confold --configure -a || true
  export DEBIAN_FRONTEND=noninteractive
  apt-get update
  apt-get install -y ${APT_DPKG_OPTIONS} systemd-resolved
  changed=1
fi`,
    "systemctl enable --now systemd-resolved.service",
    `if [ "$(readlink /etc/resolv.conf)" != ../run/systemd/resolve/stub-resolv.conf ]; then ln -sfn ../run/systemd/resolve/stub-resolv.conf /etc/resolv.conf; changed=1; fi`,
    `if [ "$changed" = 1 ]; then systemctl restart systemd-resolved.service; if systemctl is-active --quiet ${TAILSCALED_SERVICE}; then systemctl restart ${TAILSCALED_SERVICE}; fi; fi`,
  ].join("\n"),
)}`;

function classifyJoinFailure(output: string): "rejected" | "unapproved" | null {
  if (/invalid key|does not exist|expired/i.test(output)) return "rejected";
  if (/not yet approved/i.test(output)) return "unapproved";
  return null;
}

export const networkJoin = {
  release: PINNED_TAILSCALE,
  probe: {
    command: TAILNET_PROBE_COMMAND,
    parse(output: string) {
      const { version, backend } = parseTailnetProbe(output);
      return { version, member: backend === "Running" };
    },
  },
  install(platform) {
    return {
      name: "tailscale-install",
      command: tailscaleInstallCommand(PINNED_TAILSCALE[platform]),
      detached: true,
      timeoutMs: 300000,
    };
  },
  steps({ name, previewTag }, { quote, secretFile }) {
    if (previewTag && !/^tag:[a-z][a-z0-9-]{0,62}$/.test(previewTag))
      throw new Error("Invalid preview VM tag");
    return [
      {
        name: "resolved-setup",
        onlyProvider: "exe-dev",
        command: RESOLVED_SETUP_COMMAND,
        timeoutMs: 300000,
        detached: true,
      },
      {
        name: "tailscaled-start",
        command: TAILSCALED_START_COMMAND,
        timeoutMs: 90000,
        detached: true,
        joinOnly: true,
        memberAfter: (output) => parseTailscaleStatus(output) === "Running",
      },
      {
        name: "tailnet-join",
        command: `sudo ${TAILSCALE_BINARY} up --auth-key=file:${secretFile} --hostname=${quote(name)}${previewTag ? " --advertise-tags=" + previewTag : ""} --timeout=120s`,
        timeoutMs: 180000,
        detached: true,
        usesSecret: true,
        joinOnly: true,
      },
    ];
  },
  classifyFailure: classifyJoinFailure,
  sealCommands: () => [
    "systemctl stop tailscaled.service 2>/dev/null || true",
    "rm -rf /var/lib/tailscale",
    "install -d -o root -g root -m 0700 /var/lib/tailscale",
  ],
} satisfies Omit<NetworkJoin, "configured" | "credential">;
