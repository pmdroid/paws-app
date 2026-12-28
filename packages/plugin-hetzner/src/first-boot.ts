import type { VmFirstBootContext, VmRunnerBootstrap } from "../../../src/plugins/api";
import { HetznerVmError } from "./client";

const IMAGE = "ubuntu-24.04";
const CLOUD_INIT_LIMIT = 32 * 1024;
const MAX_ENROLLMENT_TTL_MS = 10 * 60_000;
const VERSION = /^\d+\.\d+\.\d+$/;
const DIGEST = /^[a-f0-9]{64}$/;
const TOKEN = /^[A-Za-z0-9_-]{32,512}$/;
const VM_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export type HetznerFirstBootConfig = Readonly<{
  runnerVersion: string;
  runnerSha256: Readonly<{ amd64?: string; arm64?: string }>;
  controlPlaneUrl: string;
  serverCa: string | null;
  now?: () => number;
}>;

function refuse(message: string): never {
  throw new HetznerVmError("create", "invalid_config", message);
}

function origin(value: string): string {
  if (!/^https:\/\/[a-z0-9.-]+(?::\d+)?\/?$/i.test(value))
    refuse("Hetzner runner endpoints must be trusted, public HTTPS origins.");
  const url = URL.parse(value);
  if (
    !url ||
    !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/i.test(url.hostname) ||
    /\.(?:localhost|local|internal|home|lan)$/i.test(url.hostname)
  )
    refuse("Hetzner runner endpoints must be trusted, public HTTPS origins.");
  return url.origin;
}

function quote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export function createHetznerFirstBoot(
  image: string,
  pinned: HetznerFirstBootConfig,
): Extract<VmRunnerBootstrap, { kind: "first-boot" }> {
  if (image !== IMAGE) refuse("Hetzner runner installation requires stock Ubuntu 24.04.");
  const { runnerVersion, serverCa } = pinned;
  const { amd64, arm64 } = pinned.runnerSha256;
  if (
    !VERSION.test(runnerVersion) ||
    (amd64 === undefined && arm64 === undefined) ||
    (amd64 !== undefined && !DIGEST.test(amd64)) ||
    (arm64 !== undefined && !DIGEST.test(arm64))
  )
    refuse("Hetzner requires an exact runner release and approved package checksums.");
  if (
    serverCa !== null &&
    (serverCa.length > 12_000 ||
      !/^-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----[\r\n]*$/.test(
        serverCa,
      ))
  )
    refuse("Hetzner requires a bounded PEM server CA.");
  const config = JSON.stringify({
    controlPlaneUrl: origin(pinned.controlPlaneUrl),
    ...(serverCa === null ? {} : { serverCa }),
  });
  const now = pinned.now ?? Date.now;

  return {
    kind: "first-boot",
    runnerVersion,
    plan: () => ({ image, startPoweredOff: true }),
    render(context: VmFirstBootContext) {
      const { name, generation, enrollment, agentsSha256 } = context;
      const ttl = enrollment.expiresAt - now();
      if (
        context.runnerVersion !== runnerVersion ||
        !VM_NAME.test(name) ||
        !Number.isSafeInteger(generation) ||
        generation < 0 ||
        !Number.isSafeInteger(enrollment.expiresAt) ||
        ttl <= 0 ||
        ttl > MAX_ENROLLMENT_TTL_MS ||
        !TOKEN.test(enrollment.token) ||
        (agentsSha256 !== null && !DIGEST.test(agentsSha256))
      )
        refuse("Hetzner runner enrollment does not match the approved release or create deadline.");

      const script = [
        "#!/bin/bash",
        "set -euo pipefail",
        "set +x",
        "umask 077",
        "stage=prepare",
        "work=$(mktemp -d /run/paws-first-boot.XXXXXXXX)",
        "exec 3>&2 1>/dev/null 2>/dev/null",
        /* Security: Keep diagnostics restricted to known stage names, never a command or provider
         * error.
         */
        'trap \'rc=$?; rm -rf -- "$work"; if [ "$rc" -ne 0 ]; then printf "Paws first boot failed: %s\\n" "$stage" >&3; fi; exit "$rc"\' EXIT',
        'test "$(id -u)" = 0',
        'test "$(findmnt -n -o FSTYPE -T "$work")" = tmpfs',
        "arch=$(dpkg --print-architecture)",
        'case "$arch" in',
        ...(amd64 === undefined ? [] : [`amd64) checksum=${amd64} ;;`]),
        ...(arm64 === undefined ? [] : [`arm64) checksum=${arm64} ;;`]),
        "*) exit 1 ;;",
        "esac",
        `release=${runnerVersion}`,
        `expires=${Math.floor(enrollment.expiresAt / 1000)}`,
        'fresh() { test "$(date +%s)" -lt "$expires"; }',
        "bounded() {",
        "    local cap=$1 current budget; shift",
        "    current=$(date +%s) || return 1",
        "    budget=$((expires - current - 5))",
        '    test "$budget" -gt 0 || return 1',
        '    if [ "$cap" -lt "$budget" ]; then budget=$cap; fi',
        '    timeout --kill-after=5 "$budget" "$@"',
        "}",
        "fresh",
        "stage=packages",
        "export DEBIAN_FRONTEND=noninteractive",
        'apt() { bounded 150 apt-get -o DPkg::Lock::Timeout=30 -o Acquire::Retries=1 -o Acquire::http::Timeout=15 -o Acquire::https::Timeout=15 "$@"; }',
        "apt update",
        "apt -y --no-install-recommends install ca-certificates curl docker.io docker-compose-v2 rootlesskit uidmap dbus-user-session slirp4netns fuse-overlayfs",
        "stage=runner",
        "fresh",
        'deb="$work/paws-runner_${release}_$arch.deb"',
        'bounded 90 curl --proto "=https" --proto-redir "=https" --tlsv1.2 -fsSL --retry 1 --retry-max-time 45 --connect-timeout 8 --max-time 45 --max-filesize 250000000 -o "$deb" "https://github.com/pmdroid/paws-app/releases/download/v$release/${deb##*/}"',
        'printf "%s  %s\\n" "$checksum" "$deb" | sha256sum --strict --check --status',
        'test "$(dpkg-deb -f "$deb" Package)" = paws-runner',
        'test "$(dpkg-deb -f "$deb" Version)" = "$release"',
        'test "$(dpkg-deb -f "$deb" Architecture)" = "$arch"',
        "install -D -o root -g root -m 0644 /dev/null /etc/paws-runner/issue-vm",
        'chmod 0644 "$deb"',
        'PAWS_RUNNER_DOCKER_ACCESS=grant apt -y --no-install-recommends install "$deb"',
        'test "$(dpkg-query -W -f=\'${db:Status-Status} ${Version}\' paws-runner)" = "installed $release"',
        "stage=hardening",
        "uid=$(id -u paws-runner); gid=$(id -g paws-agent)",
        "agent_uid=$(id -u paws-agent)",
        'test "$uid" -ne 0; test "$gid" -ne 0; test "$agent_uid" -ne 0; test "$uid" -ne "$agent_uid"',
        "homes=/var/lib/paws-agent/.paws-accounts",
        'install -d -o paws-runner -g paws-agent -m 0770 "$homes"',
        'entry="tmpfs $homes tmpfs nosuid,nodev,size=256m,mode=0770,uid=$uid,gid=$gid 0 0"',
        'grep -Fxq -- "$entry" /etc/fstab || printf "%s\\n" "$entry" >> /etc/fstab',
        'mountpoint -q "$homes" || mount "$homes"',
        'test "$(findmnt -n -o FSTYPE --mountpoint "$homes")" = tmpfs',
        'test "$(stat -c %u:%g:%a "$homes")" = "$uid:$gid:770"',
        'mount_options=",$(findmnt -n -o OPTIONS --mountpoint "$homes"),"',
        'for option in nosuid nodev; do [[ "$mount_options" == *",$option,"* ]]; done',
        "systemctl daemon-reload",
        "unit=paws-runner.service",
        'test "$(systemctl show -p User --value "$unit")" = paws-runner',
        'test "$(systemctl show -p RuntimeDirectory --value "$unit")" = paws-runner/credentials',
        'test "$(systemctl show -p RuntimeDirectoryMode --value "$unit")" = 0700',
        'test "$(systemctl show -p RuntimeDirectoryPreserve --value "$unit")" = no',
        "runtime=/run/paws-runner/credentials",
        'install -d -o paws-runner -g paws-runner -m 0700 "$runtime"',
        'test "$(findmnt -n -o FSTYPE -T "$runtime")" = tmpfs',
        'test "$(stat -c %u:%g:%a "$runtime")" = "$uid:$(id -g paws-runner):700"',
        "for ((tries=0; ; tries++)); do",
        "    if bounded 3 runuser -u paws-agent -- docker --host unix:///run/paws-agent-docker/docker.sock info --format '{{json .SecurityOptions}}' | grep -Fq name=rootless; then break; fi",
        '    test "$tries" -lt 19; fresh; sleep 1',
        "done",
        "stage=enroll",
        "fresh",
        `printf '%s\\n' ${quote(config)} > "$work/config.json"`,
        'install -o root -g paws-runner -m 0640 "$work/config.json" /etc/paws-runner/config.json',
        `printf '%s\\n' ${quote(enrollment.token)} > "$work/token"`,
        `bounded 30 /opt/paws-runner/bin/paws-runner runner enroll --config /etc/paws-runner/config.json --name ${quote(name)} --token-file "$work/token"`,
        'rm -f "$work/token"',
        ...(agentsSha256 === null
          ? []
          : [
              `printf '%s\\n' ${agentsSha256} > "$work/agents.sha256"`,
              'install -o root -g root -m 0644 "$work/agents.sha256" /etc/paws-runner/agents.sha256',
            ]),
        "stage=start",
        'timeout --kill-after=5 30 systemctl enable --now "$unit"',
        'systemctl is-active --quiet "$unit"',
        'printf "Paws first boot completed; waiting for runner check-in.\\n" >&3',
        "",
      ].join("\n");
      if (Buffer.byteLength(script, "utf8") > CLOUD_INIT_LIMIT)
        refuse("Hetzner cloud-init user data exceeds 32 KiB.");
      return script;
    },
  };
}
