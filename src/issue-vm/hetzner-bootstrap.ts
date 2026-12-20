import { isIP } from "node:net";

const ISSUE_VM_ID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const VERSION = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const FQDN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const PRIVATE_NAMES =
  /(?:^|\.)(?:ts\.net|local|localhost|internal|lan|home|intranet|onion|invalid|test|example)$/i;
const MAX_ISSUE_ENROLLMENT_MS = 10 * 60_000;
const RUNNER = "/opt/paws-runner/bin/paws-runner";
const HOMES = "/var/lib/paws-agent/.paws-accounts";
const UNIT = "paws-runner.service";
const CONFIG = "/etc/paws-runner/config.json";
const DROP_IN = `/etc/systemd/system/${UNIT}.d/80-paws-issue-vm-mount.conf`;
const MOUNT_CHECK = "/usr/local/libexec/paws-check-issue-account-mount";

/**
 * Issuance and consumption must be fenced to this create claim server-side.
 * This metadata guards host wiring mistakes; it cannot attest an opaque token.
 * Do not pass a member/VM-host token or any API, subscription, or tailnet key.
 */
export type HetznerIssueVmEnrollment = Readonly<{
  purpose: "issue-vm";
  issueVmId: string;
  generation: number;
  token: string;
  expiresAt: number;
}>;

export type HetznerIssueVmBootstrap = Readonly<{
  issueVmId: string;
  generation: number;
  enrollment: HetznerIssueVmEnrollment;
  /** Operator-attested public HTTPS origins. Never derived from a repository. */
  controlPlaneUrl: string;
  runnerApiUrl: string;
  /** Version of the exact trusted runner package in the prebuilt image. */
  runnerVersion: string;
  now: number;
}>;

function publicOrigin(value: string) {
  try {
    const url = new URL(value);
    if (
      value.length <= 260 &&
      url.protocol === "https:" &&
      (value === url.origin || value === `${url.origin}/`) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.pathname === "/" &&
      FQDN.test(url.hostname) &&
      !isIP(url.hostname) &&
      !PRIVATE_NAMES.test(url.hostname)
    ) {
      return url.origin;
    }
  } catch {
    // Never include supplied endpoints or credentials in errors.
  }
  throw new Error("Hetzner issue VMs need operator-configured public HTTPS origins.");
}

/** No installer or fallback: this proves the image retained the issue-VM mount. */
const CHECK_MOUNT = `#!/bin/sh
set -eu
homes=${HOMES}
[ -d "$homes" ] && [ ! -L "$homes" ] && [ "$(realpath "$homes")" = "$homes" ]
uid=$(id -u paws-runner)
gid=$(id -g paws-agent)
options=$(findmnt -nr -o OPTIONS --mountpoint "$homes" --types tmpfs)
[ "$(stat -c %u:%g:%a -- "$homes")" = "$uid:$gid:770" ]
for wanted in nosuid nodev noexec; do
  case ",$options," in
    *",$wanted,"*) ;;
    *) exit 1 ;;
  esac
done
`;

/**
 * First boot for an operator-trusted, sealed issue-VM image. The image must
 * already have the shipped, pinned Paws runner package, rootless Docker, and
 * the hardened setup from deploy/issue-vm/provision.sh. A generic Linux image
 * is not sufficient; do not install from guest-selected URLs or weaken setup.
 * The one-time enrollment value can remain visible to the cloud project or in
 * cloud-init metadata, so host expiry and single-use are a security boundary.
 */
export function hetznerIssueVmStartupData(input: HetznerIssueVmBootstrap) {
  const { issueVmId, generation, enrollment, runnerVersion, now } = input;
  if (
    !ISSUE_VM_ID.test(issueVmId) ||
    !Number.isSafeInteger(generation) ||
    generation < 1 ||
    enrollment.purpose !== "issue-vm" ||
    enrollment.issueVmId !== issueVmId ||
    enrollment.generation !== generation ||
    !SECRET.test(enrollment.token) ||
    !Number.isSafeInteger(now) ||
    !Number.isSafeInteger(enrollment.expiresAt) ||
    enrollment.expiresAt <= now + 1_000 ||
    enrollment.expiresAt > now + MAX_ISSUE_ENROLLMENT_MS
  ) {
    throw new Error("Hetzner needs a short-lived enrollment for this issue VM create claim.");
  }
  if (!VERSION.test(runnerVersion) || runnerVersion.length > 40) {
    throw new Error("Hetzner needs an exact pinned release in the issue VM image.");
  }
  const config = JSON.stringify({
    controlPlaneUrl: publicOrigin(input.controlPlaneUrl),
    runnerApiUrl: publicOrigin(input.runnerApiUrl),
  });
  const expirySeconds = Math.floor(enrollment.expiresAt / 1000);
  const vmName = `paws-vm-${issueVmId.toLowerCase()}`;
  return `#!/bin/sh
set +x
set -eu
umask 077
fail() { printf '%s\\n' "$1" >&2; exit 1; }

# No fallback installs or visits to a guest-supplied download site.
[ "$(dpkg-query -W -f='\${db:Status-Status} \${Version}' paws-runner 2>/dev/null)" = 'installed ${runnerVersion}' ] ||
  fail 'The Hetzner image does not have the pinned Paws runner package.'
[ -x ${RUNNER} ] || fail 'The Hetzner image has no runnable Paws runner.'
[ "$(realpath /etc/paws-runner)" = /etc/paws-runner ] &&
  [ -f /etc/paws-runner/issue-vm ] && [ ! -L /etc/paws-runner/issue-vm ] ||
  fail 'The Hetzner image does not have the issue VM marker.'
[ ! -e /var/lib/paws-runner/identity ] && [ ! -L /var/lib/paws-runner/identity ] &&
  [ ! -e ${CONFIG} ] && [ ! -L ${CONFIG} ] ||
  fail 'Refusing an image with a pre-existing runner identity or configuration.'
[ "$(systemctl show --property=ActiveState --value ${UNIT})" = inactive ] ||
  fail 'The runner must not already be active.'
[ "$(systemctl show --property=RuntimeDirectory --value ${UNIT})" = paws-runner/credentials ] &&
  [ "$(systemctl show --property=RuntimeDirectoryMode --value ${UNIT})" = 0700 ] &&
  [ "$(systemctl show --property=RuntimeDirectoryPreserve --value ${UNIT})" = no ] ||
  fail 'The runner credential store is not isolated in /run.'
docker_security=$(/usr/bin/timeout 10s runuser -u paws-agent -- docker --host unix:///run/paws-agent-docker/docker.sock info --format '{{json .SecurityOptions}}' 2>/dev/null) ||
  fail 'The paws-agent rootless Docker daemon is not ready.'
case "$docker_security" in
  *'"name=rootless"'*) ;;
  *) fail 'The paws-agent Docker daemon must run rootless.' ;;
esac
# A new identity is never minted in a guest without the required account mount.
findmnt -rn --mountpoint /run --types tmpfs >/dev/null ||
  fail 'The VM has no volatile /run for the bootstrap token.'
work=$(mktemp -d /run/paws-hetzner-bootstrap.XXXXXX)
trap 'rm -rf -- "$work"' EXIT
trap 'exit 1' HUP INT TERM
cat >"$work/mount-check" <<'PAWS_HETZNER_MOUNT'
${CHECK_MOUNT}PAWS_HETZNER_MOUNT
/usr/bin/timeout 5s /bin/sh "$work/mount-check" ||
  fail 'The issue VM account homes must be a protected tmpfs.'
install -D -o root -g root -m 0755 "$work/mount-check" ${MOUNT_CHECK}
cat >"$work/mount.conf" <<'PAWS_HETZNER_UNIT'
[Unit]
RequiresMountsFor=${HOMES}
[Service]
ExecStartPre=${MOUNT_CHECK}
PAWS_HETZNER_UNIT
install -D -o root -g root -m 0644 "$work/mount.conf" ${DROP_IN}
systemctl daemon-reload

# No token appears in process arguments, CLI output, or the persistent config.
[ "$(date -u +%s)" -lt '${expirySeconds}' ] || fail 'The issue VM enrollment expired.'
cat >"$work/config.json" <<'PAWS_HETZNER_CONFIG'
${config}
PAWS_HETZNER_CONFIG
install -o root -g paws-runner -m 0640 "$work/config.json" ${CONFIG}
cat >"$work/token" <<'PAWS_HETZNER_TOKEN'
${enrollment.token}
PAWS_HETZNER_TOKEN
chmod 0600 "$work/token"
/usr/bin/timeout 60s ${RUNNER} runner enroll --config ${CONFIG} --name ${vmName} --token-file "$work/token" >/dev/null 2>&1 ||
  fail 'Hetzner issue VM enrollment did not complete.'
rm -f -- "$work/token"
systemctl enable --now ${UNIT}
`;
}
