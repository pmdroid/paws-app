import argparse
import importlib.util
import json
import os
import pathlib
import shlex
import subprocess
import sys


ROOT = pathlib.Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("installer", ROOT / "install.py")
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)
SYSTEMD_RUNTIME = pathlib.Path("/run/systemd/system")
APT_SOURCE = "Types: deb\nURIs: https://get.paws.boo/apt\nSuites: stable\nComponents: main\nSigned-By: /usr/share/keyrings/paws-archive-keyring.gpg\n"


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


def prepare_vm():
    configure_user_namespaces()
    configure_runtime_path()
    installer.configure_docker_access("grant")
    installer.configure_runner_linger()


def configure():
    """The package's postinst: the account, its folders and the role's files, then what this machine needs once."""
    image = os.environ.get("PAWS_RUNNER_BUILD_IMAGE") == "1"
    if image and (SYSTEMD_RUNTIME.exists() or installer.RUNNER_CONFIG.exists()):
        raise ValueError("Image installation requires a fresh root filesystem without a running systemd")
    docker = installer.docker_access_choice()
    role = installer.machine_role()
    # Why: A VM host runs no agents, so it gets no Docker for them, no linger, no user namespaces and no agent installer.
    agents = role == installer.release.ISSUE_VM
    write_apt_source()
    configure_runtime_path()
    installer.set_up_host(role)
    report = {"installed": True, "version": installer.installed_version(), "role": role}
    if image:
        # Why: No systemd runs while an image is built. The first boot's prepare-vm sets up Docker, linger and user namespaces.
        installer.release.command(["/usr/bin/systemctl", "--root=/", "enable", "paws-runner-packages.path", "paws-runner-agents.path"])
        installer.write_atomic(installer.STATE / "image-installed", b"", 0o600)
        print(json.dumps(report))
        return
    installer.release.command(["/usr/bin/systemctl", "daemon-reload"])
    if agents:
        report["docker"] = installer.configure_docker_access(docker)
        report["linger"] = installer.configure_runner_linger()
        configure_user_namespaces()
        try:
            installer.release.command(["/usr/bin/systemctl", "enable", "--now", "--", "paws-runner-packages.path"])
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            print(f"Warning: Could not enable paws-runner-packages.path: {error}", file=sys.stderr)
        installer.release.command(["/usr/bin/systemctl", "enable", "--now", "--", "paws-runner-agents.path"])
    # Why: try-restart leaves a runner that is not enrolled yet stopped. A VM host's vm-host update, which builds the base disk for this release, goes before it.
    installer.release.command(["/usr/bin/systemctl", "try-restart", "--", "paws-runner.service"])
    print(json.dumps(report))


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
    parser.add_argument("operation", choices=("configure", "prepare-vm"))
    arguments = parser.parse_args()
    if arguments.operation == "configure":
        configure()
    else:
        prepare_vm()

if __name__ == "__main__":
    main()
