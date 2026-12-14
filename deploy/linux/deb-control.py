import argparse
import importlib.util
import json
import os
import pathlib
import re
import shlex
import subprocess
import sys
import tempfile
from types import SimpleNamespace


ROOT = pathlib.Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("installer", ROOT / "install.py")
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)
UNITS = ("paws-runner.service",)
RETIRED = ("paws-runner-broker.socket", "paws-runner-broker.service")
RESTART = installer.STATE / "debian-services.json"
SYSTEMD_RUNTIME = pathlib.Path("/run/systemd/system")
EXPORTER = "prometheus-node-exporter.service"
EXPORTER_ARGS = 'ARGS="--web.listen-address=127.0.0.1:9100"'
EXPORTER_LINE = re.compile(r"\s*ARGS\s*=(.*)")
APT_SOURCE = "Types: deb\nURIs: https://get.paws.boo/apt\nSuites: stable\nComponents: main\nSigned-By: /usr/share/keyrings/paws-archive-keyring.gpg\n"


def active_services():
    active = []
    for unit in UNITS:
        result = subprocess.run(["/usr/bin/systemctl", "is-active", unit], env=installer.release.COMMAND_ENV, stdin=subprocess.DEVNULL, capture_output=True, timeout=60)
        # A daemon waiting out RestartSec after a crash is "activating" and exits 3; it is meant to run.
        if result.returncode == 0 or result.stdout.strip() == b"activating":
            active.append(unit)
        elif result.returncode not in (3, 4):
            raise ValueError("Cannot determine runner service state")
    return active


def enabled_services():
    enabled = []
    for unit in UNITS:
        result = subprocess.run(["/usr/bin/systemctl", "is-enabled", unit], env=installer.release.COMMAND_ENV, stdin=subprocess.DEVNULL, capture_output=True, timeout=60)
        if result.returncode == 0 and result.stdout.strip() in (b"enabled", b"enabled-runtime"):
            enabled.append(unit)
    return enabled


def stop(next_version):
    current = installer.release.parse_manifest(installer.release.read_regular(ROOT / "manifest.json", 65536))
    if next_version is not None:
        if not installer.release.SEMVER.fullmatch(next_version) or tuple(map(int, next_version.split("."))) < tuple(map(int, current["version"].split("."))):
            raise ValueError("Runner package downgrades are not allowed")
    installer.refuse_active_executions()
    active = active_services()
    if not RESTART.exists():
        installer.write_atomic(RESTART, json.dumps(active).encode(), 0o600)
    # An upgrade keeps the runner running from /opt/paws-runner/current, which the unpack leaves alone;
    # configure stops it only to switch to the prepared release. A removal stops it here.
    if next_version is None:
        installer.stop_for_install()


def admit():
    """Refuse what configure would refuse, while dpkg can still leave the installed package as it is."""
    incoming = json.loads(installer.release.read_regular(ROOT / "admission.json", 65536))
    try:
        installer.admitted_release(incoming, incoming["releaseKeyFingerprint"], reinstall=True)
    except ValueError as error:
        sys.exit(str(error))


def tailscale_ipv4():
    try:
        result = subprocess.run(["/usr/bin/tailscale", "ip", "-4"], env=installer.release.COMMAND_ENV, stdin=subprocess.DEVNULL, capture_output=True, timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        return set()
    return set(result.stdout.decode(errors="replace").split()) if result.returncode == 0 else set()


def exporter_previous(lines, addresses):
    found = [index for index, line in enumerate(lines) if EXPORTER_LINE.fullmatch(line.rstrip("\n"))]
    if not found:
        return None, "missing"
    if len(found) > 1:
        return None, None
    value = EXPORTER_LINE.fullmatch(lines[found[0]].rstrip("\n")).group(1).strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
        value = value[1:-1].strip()
    if value == "":
        return found[0], "default"
    match = re.fullmatch(r"--web\.listen-address=(\d+\.\d+\.\d+\.\d+):9100", value)
    if match and match.group(1) in addresses():
        return found[0], "tailscale"
    return None, None


def bind_node_exporter(root=pathlib.Path("/"), command=None, addresses=tailscale_ipv4):
    if not any((root / folder / EXPORTER).exists() for folder in ("usr/lib/systemd/system", "lib/systemd/system")):
        return None
    defaults = root / "etc/default/prometheus-node-exporter"
    try:
        content = defaults.read_bytes()
        mode = os.stat(defaults).st_mode & 0o7777
    except FileNotFoundError:
        content, mode = b"", 0o644
    lines = content.decode("utf-8", errors="surrogateescape").splitlines(keepends=True)
    index, previous = exporter_previous(lines, addresses)
    if previous is None:
        return None
    if index is None:
        if lines and not lines[-1].endswith("\n"):
            lines[-1] += "\n"
        lines.append(EXPORTER_ARGS + "\n")
    else:
        lines[index] = EXPORTER_ARGS + "\n"
    defaults.parent.mkdir(parents=True, exist_ok=True)
    temporary = defaults.with_name(".paws-" + defaults.name)
    temporary.write_bytes("".join(lines).encode("utf-8", errors="surrogateescape"))
    temporary.chmod(mode)
    os.replace(temporary, defaults)
    (command or installer.release.command)(["/usr/bin/systemctl", "restart", "--", EXPORTER])
    event = {"event": "node_exporter_bound", "address": "127.0.0.1:9100", "previous": previous}
    print(json.dumps(event), file=sys.stderr)
    return event


def configure_user_namespaces(root=pathlib.Path("/"), command=None):
    setting = "kernel.apparmor_restrict_unprivileged_userns = 0"
    config = root / "etc/sysctl.d/60-paws-runner-userns.conf"
    try:
        for key, blocked in (("user/max_user_namespaces", "0"), ("kernel/unprivileged_userns_clone", "0")):
            path = root / "proc/sys" / key
            if path.exists() and path.read_text().strip() == blocked:
                print(f"Warning: Sandboxed helper turns cannot start: {key.replace('/', '.')}=0; enable unprivileged user namespaces on the host.", file=sys.stderr)
        path = root / "proc/sys/kernel/apparmor_restrict_unprivileged_userns"
        if not path.exists() or path.read_text().strip() != "1":
            return
        installer.write_atomic(config, (setting + "\n").encode(), 0o644)
        (command or installer.release.command)(["/usr/sbin/sysctl", "--load", str(config)])
        print(f"Enabled unprivileged user namespaces: wrote and loaded {config} ({setting}).", file=sys.stderr)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        print(f"Warning: Could not enable unprivileged user namespaces: {error}. Add '{setting}' to {config} and run sysctl --load {config} on the host.", file=sys.stderr)


RUNTIME_PROFILE = """if [ -n "${PAWS_RUNTIME_PATH:-}" ]; then
  case ":$PAWS_RUNTIME_PATH:" in
    *:[!/]*) ;;
    *)
      case "$PATH:" in
        "$PAWS_RUNTIME_PATH":*) ;;
        *) PATH="$PAWS_RUNTIME_PATH${PATH:+:$PATH}"; export PATH ;;
      esac
      ;;
  esac
fi
"""


def configure_runtime_path(root=pathlib.Path("/")):
    profile = root / "etc/profile.d/paws-runtime.sh"
    try:
        installer.write_atomic(profile, RUNTIME_PROFILE.encode(), 0o644)
    except (OSError, ValueError) as error:
        print(f"Warning: Could not write {profile}: {error}. Login shells on this host may not find the pinned runtimes.", file=sys.stderr)


def apt_source_script(root=""):
    sources = shlex.quote(f"{root}/etc/apt/sources.list.d")
    return f"""  if [ ! -e {sources}/paws.list ] && [ ! -L {sources}/paws.list ] && [ ! -e {sources}/paws.sources ] && [ ! -L {sources}/paws.sources ]; then
    {{ mkdir -p {sources} && printf '%s' '{APT_SOURCE}' > {sources}/.paws.sources.new && chmod 0644 {sources}/.paws.sources.new && mv -f -- {sources}/.paws.sources.new {sources}/paws.sources; }} || {{ rm -f -- {sources}/.paws.sources.new; echo "Warning: Could not add the Paws apt source." >&2; }}
  fi
"""


def apt_source_purge(root, other):
    source = shlex.quote(f"{root}/etc/apt/sources.list.d/paws.sources")
    return f"""  if [ ! -e {shlex.quote(root + other)} ] && [ -f {source} ] && printf '%s' '{APT_SOURCE}' | cmp -s - {source}; then
    rm -f -- {source}
  fi
"""


def write_apt_source(root=""):
    try:
        subprocess.run(["/bin/sh", "-c", "set -eu\n" + apt_source_script(root)], env=installer.release.COMMAND_ENV, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, check=True, timeout=60)
    except (OSError, subprocess.SubprocessError) as error:
        print(f"Warning: Could not add the Paws apt source: {error}", file=sys.stderr)


def configure_image():
    if SYSTEMD_RUNTIME.exists() or installer.RUNNER_CONFIG.exists():
        raise ValueError("Image installation requires a fresh root filesystem without a running systemd")
    write_apt_source()
    configure_runtime_path()
    arguments = SimpleNamespace(manifest=str(ROOT / "manifest.json"), artifact=str(ROOT / "artifact.tar"))
    with tempfile.TemporaryDirectory(prefix="paws-debian-") as temporary:
        manifest, artifact, fingerprint = installer.release.verify_release(arguments, pathlib.Path(temporary))
        _, agents = installer.install(manifest, artifact, fingerprint, offline=True, prepare=lambda: installer.prepare_agents(artifact))
        installer.finish_agents(agents)
    installer.release.command(["/usr/bin/systemctl", "--root=/", "enable", "paws-runner-packages.path", "paws-runner-agents.path"])
    installer.write_atomic(installer.STATE / "image-installed", b"", 0o600)


def prepare_vm():
    configure_user_namespaces()
    configure_runtime_path()
    installer.configure_docker_access("grant")
    installer.configure_agent_linger()


def configure():
    if os.environ.get("PAWS_RUNNER_BUILD_IMAGE") == "1":
        configure_image()
        return
    docker = installer.docker_access_choice()
    applying = installer.applying_configure()
    try:
        bind_node_exporter()
    except (OSError, ValueError) as error:
        print(json.dumps({"event": "node_exporter_skipped", "reason": " ".join(str(error).split())[:300]}), file=sys.stderr)
    write_apt_source()
    configure_runtime_path()
    journal = installer.Journal()
    arguments = SimpleNamespace(**{name: str(ROOT / filename) for name, filename in (("manifest", "manifest.json"), ("artifact", "artifact.tar"))})
    with tempfile.TemporaryDirectory(prefix="paws-debian-") as temporary:
        with journal.phase("verify"):
            manifest, artifact, fingerprint = installer.release.verify_release(arguments, pathlib.Path(temporary))
        defer = lambda: installer.defer_configure(docker, manifest["version"], installer.agents_path_unit(artifact))
        if installer.active_executions():
            print(json.dumps(defer()))
            return
        if not RESTART.exists():
            installer.write_atomic(RESTART, json.dumps(active_services()).encode(), 0o600)
        # The release goes in place and the agents install beside the current ones while the runner keeps
        # running; a failure stops here, naming the agent, with the runner, its release and agents unchanged.
        # install() stops the runner only to switch `current`.
        installed, agents = installer.install(manifest, artifact, fingerprint, reinstall=True, prepare=lambda: installer.prepare_agents(artifact), journal=journal, defer=defer)
        if installed.get("pending"):
            print(json.dumps(installed))
            return
        installed["agents"] = installer.finish_agents(agents)
        # Before the runner starts again, so it comes back without a docker group membership Paws removed.
        installed["docker"] = installer.configure_docker_access(docker)
        installed["linger"] = installer.configure_agent_linger()
        configure_user_namespaces()
    try:
        installer.release.command(["/usr/bin/systemctl", "enable", "--now", "--", "paws-runner-packages.path"])
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        print(f"Warning: Could not enable paws-runner-packages.path: {error}", file=sys.stderr)
    restore()
    installer.clear_pending_configure(applying)
    journal.end("stop-to-start")
    # Agent versions sent from the Runners page install through this path unit (install.py agent-requests).
    installer.release.command(["/usr/bin/systemctl", "enable", "--now", "--", "paws-runner-agents.path"])
    try:
        with journal.phase("prune"):
            installed["pruned"] = installer.prune()
    except (OSError, ValueError) as error:
        # The runner is already running the new release; old versions stay until the next upgrade.
        installed["pruned"] = {"skipped": " ".join(str(error).split())[:300]}
    print(json.dumps(installed))


def restore():
    try:
        active = json.loads(installer.release.read_regular(RESTART, 65536))
    except FileNotFoundError:
        active = []
    if not isinstance(active, list) or any(unit not in {*UNITS, *RETIRED} for unit in active):
        raise ValueError("Invalid runner restart state")
    # Enrollment ends with `systemctl enable --now`, so an enabled runner always starts again,
    # whatever state the upgrade found it in.
    start = [unit for unit in UNITS if unit in active or unit in enabled_services()]
    if start:
        installer.release.command(["/usr/bin/systemctl", "start", "--", *start])
    RESTART.unlink(missing_ok=True)



def control_plane_settings(root=""):
    """Shell that reads PAWS_DATABASE_URL and PAWS_HOME from the environment file without evaluating it."""
    return f"""  read_setting() {{
    awk -v key="$1" '
      function trim(value) {{
        sub(/^[[:space:]]*/, "", value)
        sub(/[[:space:]]*$/, "", value)
        return value
      }}
      {{
        line = trim($0)
        if (line == "" || line ~ /^[#;]/) next
        separator = index(line, "=")
        if (!separator || trim(substr(line, 1, separator - 1)) != key) next
        value = trim(substr(line, separator + 1))
        quote = substr(value, 1, 1)
        if (length(value) >= 2 && (quote == "\\"" || quote == sprintf("%c", 39)) && substr(value, length(value), 1) == quote)
          value = substr(value, 2, length(value) - 2)
        setting = trim(value)
      }}
      END {{ print setting }}
    ' {root}/etc/paws/control-plane.env
  }}
  database_url=
  paws_home=/var/lib/paws
  if [ -f {root}/etc/paws/control-plane.env ]; then
    database_url=$(read_setting PAWS_DATABASE_URL)
    configured_home=$(read_setting PAWS_HOME)
    if [ -n "$configured_home" ]; then paws_home="$configured_home"; fi
  fi
  case "$paws_home" in /*) ;; *) paws_home="/var/lib/paws/$paws_home" ;; esac
  paws_home="{root}$paws_home"
"""


def control_plane_backup(version):
    """Shell that copies local PGlite data to the backups folder, keeping the newest three. `version` names the copy."""
    return f"""  if [ -z "$database_url" ] && [ -d "$paws_home/pglite" ]; then
    backups="$paws_home/backups"
    install -d -m 0700 "$backups"
    staging=$(mktemp -d "$backups/.pglite-XXXXXX")
    destination="$backups/pglite-{version}-$(date -u +%Y%m%dT%H%M%S%NZ)"
    cp -a -- "$paws_home/pglite" "$staging/data"
    touch "$staging/data"
    mv -T -- "$staging/data" "$destination"
    find "$backups" -mindepth 1 -maxdepth 1 -type d -name 'pglite-*' -printf '%T@ %p\\n' > "$staging/list"
    sort -rn "$staging/list" > "$staging/sorted"
    tail -n +4 "$staging/sorted" > "$staging/old"
    cut -d ' ' -f 2- "$staging/old" > "$staging/paths"
    while IFS= read -r old; do rm -rf -- "$old"; done < "$staging/paths"
  fi
"""


def control_plane_scripts(root=""):
    return {
        "preinst": f"""#!/bin/sh
set -eu
if [ "$1" = upgrade ]; then
{control_plane_settings(root)}  staging=
  systemctl stop paws.service
  trap 'status=$?; trap - 0; if [ -n "$staging" ]; then rm -rf -- "$staging" || true; fi; if [ "$status" -ne 0 ]; then systemctl start paws.service || true; fi; exit "$status"' 0
{control_plane_backup("$2")}elif [ "$1" = abort-upgrade ]; then
  systemctl start paws.service
fi
""",
        "postinst": f"""#!/bin/sh
set -eu
if [ "$1" = configure ]; then
  systemd-sysusers {root}/usr/lib/sysusers.d/paws.conf
  systemd-tmpfiles --create {root}/usr/lib/tmpfiles.d/paws.conf
  if [ -f {root}/etc/paws/control-plane.env ]; then
    chown root:paws {root}/etc/paws/control-plane.env
    chmod 0600 {root}/etc/paws/control-plane.env
  fi
  systemctl daemon-reload
  if [ -z "${{2:-}}" ]; then systemctl enable paws.service; fi
{apt_source_script(root)}  if [ -f {root}/etc/paws/control-plane.env ]; then
    systemctl start paws.service
  fi
fi
""",
        "prerm": """#!/bin/sh
set -eu
if [ "$1" = remove ]; then systemctl disable --now paws.service; fi
""",
        "postrm": f"""#!/bin/sh
set -eu
case "$1" in
  remove|purge) systemctl daemon-reload ;;
  abort-upgrade) systemctl start paws.service ;;
esac
if [ "$1" = purge ]; then
{apt_source_purge(root, "/usr/lib/paws-runner-package/deb-control.py")}fi
""",
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("operation", choices=("admit", "configure", "stop", "restore", "prepare-vm"))
    parser.add_argument("--next-version")
    arguments = parser.parse_args()
    if arguments.operation == "admit":
        admit()
    elif arguments.operation == "configure":
        configure()
    elif arguments.operation == "prepare-vm":
        prepare_vm()
    elif arguments.operation == "restore":
        restore()
    else:
        stop(arguments.next_version)


if __name__ == "__main__":
    main()
