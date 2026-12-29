import ctypes
import fcntl
import importlib.util
import json
import os
import pathlib
import pwd
import re
import grp
import hashlib
import shutil
import stat
import subprocess
import sys
import tempfile
import time


spec = importlib.util.spec_from_file_location("paws_release", pathlib.Path(__file__).with_name("release.py"))
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)
BASE = pathlib.Path("/opt/paws-runner")
STATE = pathlib.Path("/var/lib/paws-runner-install")
DEFAULT_REGISTRY = "https://registry.npmjs.org/"
AGENT_REQUESTS = pathlib.Path("/var/lib/paws-runner/agent-requests.json")
AGENT_STATUS = pathlib.Path("/var/lib/paws-runner-agents/status.json")
AGENT_LIST_LIMIT = 1_048_576
AGENTS_SHA256 = pathlib.Path("/etc/paws-runner/agents.sha256")


def sync_directory(path):
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def sync_filesystem(path):
    """syncfs(2) on the filesystem holding path: one flush for a whole installed agent."""
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        if ctypes.CDLL(None, use_errno=True).syncfs(descriptor) != 0:
            error = ctypes.get_errno()
            raise OSError(error, os.strerror(error), str(path))
    finally:
        os.close(descriptor)


def unsafe_reason(path, info):
    if not stat.S_ISDIR(info.st_mode):
        return f"{path} is not a directory"
    if info.st_uid != 0:
        try:
            owner = pwd.getpwuid(info.st_uid).pw_name
        except KeyError:
            owner = info.st_uid
        return f"{path} is owned by {owner}, not root"
    return f"{path} is writable by its group or by others (mode {stat.S_IMODE(info.st_mode):o})"


def root_directory(path, mode=0o755):
    if not path.is_absolute():
        raise ValueError("Installation path must be absolute")
    current = pathlib.Path("/")
    for part in path.parts[1:]:
        current /= part
        try:
            current.mkdir(mode=mode if current == path else 0o755)
            current.chmod(mode if current == path else 0o755)
            sync_directory(current.parent)
        except FileExistsError:
            pass
        info = current.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise ValueError(f"{unsafe_reason(current, info)}. The Paws runner installs only under directories that root owns and only root can change.")
    path.chmod(mode)
    sync_directory(path)


def write_atomic(path, content, mode, owner=None):
    root_directory(path.parent, 0o700 if path.parent == STATE else 0o755)
    descriptor, temporary = tempfile.mkstemp(prefix=".paws-", dir=path.parent)
    try:
        if owner is not None:
            os.fchown(descriptor, *owner)
        os.fchmod(descriptor, mode)
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        pathlib.Path(temporary).unlink(missing_ok=True)


RUNNER = "paws-runner"
STATE_DIRECTORIES = ("/var/lib/paws-runner", "/var/lib/paws-agent", "/var/lib/paws-runner-spool", "/var/lib/paws-agent-results")
POLKIT_RULE = pathlib.Path("/etc/polkit-1/rules.d/50-paws-runner.rules")
RUNNER_CONFIG = pathlib.Path("/etc/paws-runner/config.json")
ISSUE_VM = pathlib.Path("/etc/paws-runner/issue-vm")
VM_HOST = pathlib.Path("/etc/paws-runner/vm-host")


def machine_role():
    """`vm-host` where /etc/paws-runner/vm-host exists, else `issue-vm`."""
    # Why: An issue VM image is built before its marker exists, so no marker means an issue VM.
    if VM_HOST.exists() and ISSUE_VM.exists():
        raise ValueError(f"Both {VM_HOST} and {ISSUE_VM} exist. A machine is a VM host or an issue VM: remove the marker that is wrong, then install again.")
    return release.VM_HOST if VM_HOST.exists() else release.ISSUE_VM


def validate_state_directories(runner, lstat=os.lstat):
    for path in STATE_DIRECTORIES:
        info = lstat(path)
        if not stat.S_ISDIR(info.st_mode) or (info.st_uid, info.st_gid, info.st_mode & 0o7777) != (runner.pw_uid, runner.pw_gid, 0o700):
            raise ValueError(f"Unsafe runner installation state directory: {path}")


def runner_account():
    """The paws-runner account, once it is one that agents can run as."""
    runner = pwd.getpwnam(RUNNER)
    if runner.pw_uid <= 0 or runner.pw_gid != grp.getgrnam(RUNNER).gr_gid or runner.pw_gid <= 0 or runner.pw_shell != "/usr/sbin/nologin" or runner.pw_dir != "/var/lib/paws-runner":
        raise ValueError("Unsafe runner service account")
    # Security: Agents run as this account, so another group's rights would be theirs. On an issue VM that includes docker.
    allowed = [group.gr_gid for group in grp.getgrall() if group.gr_gid > 0 and (group.gr_name.startswith("paws-") or group.gr_name == DOCKER_GROUP and not ISSUE_VM.exists())]
    if not {runner.pw_gid, *os.getgrouplist(RUNNER, runner.pw_gid)} <= {*allowed}:
        raise ValueError("Runner service account has an unrelated supplemental group")
    return runner


SYSUSERS = pathlib.Path("/usr/lib/sysusers.d/paws-runner.conf")
RUNNER_TMPFILES = pathlib.Path("/usr/lib/tmpfiles.d/paws-runner.conf")
# Why: The package puts these where they belong for the machine's role. Units ship to every machine and refuse to start on the wrong one, but polkit and sysusers have no such condition.
ROLE_FILES = {
    "paws-runner.polkit": POLKIT_RULE,
    "paws-issue-vm.polkit": pathlib.Path("/etc/polkit-1/rules.d/60-paws-issue-vm.rules"),
    "paws-issue-vm-disk.polkit": pathlib.Path("/etc/polkit-1/rules.d/60-paws-issue-vm-disk.rules"),
    "paws-issue-vm.sysusers": pathlib.Path("/etc/sysusers.d/paws-issue-vm.conf"),
}


def installed_version():
    """The runner release the package put in BASE, from the VERSION file that the package build writes."""
    path = BASE / "VERSION"
    version = release.read_regular(path, 64).decode().strip()
    if not release.SEMVER.fullmatch(version):
        raise ValueError(f"{path} does not hold a runner release version")
    return version


def place_role_files(role):
    """Put the role's polkit rules and VM account in place and take away those that belong to the other role."""
    kept = release.role_assets(role) & ROLE_FILES.keys()
    print(json.dumps({"event": "runner_role", "role": role, "files": sorted(str(ROLE_FILES[name]) for name in kept)}), file=sys.stderr)
    for name, target in sorted(ROLE_FILES.items()):
        if name in kept:
            write_atomic(target, release.read_regular(BASE / release.asset_path(name), 65536), 0o644)
        else:
            target.unlink(missing_ok=True)
    if role == release.VM_HOST:
        release.command(["/usr/bin/systemd-sysusers", str(ROLE_FILES["paws-issue-vm.sysusers"])])


def set_up_host(role):
    """The service account, its state folders and the role's files, from what the package put in /usr/lib."""
    release.command(["/usr/bin/systemd-sysusers", str(SYSUSERS)])
    release.command([TMPFILES, "--create", str(RUNNER_TMPFILES)])
    root_directory(pathlib.Path("/etc/paws-runner"))
    validate_state_directories(runner_account())
    place_role_files(role)


# Security: Docker for agents is rootless. The root daemon would make every agent root on this host.
DOCKER_GROUP = "docker"
DOCKER_ACCESS_ENV = "PAWS_RUNNER_DOCKER_ACCESS"
DOCKER_RISK = "Members of the docker group control the Docker daemon, which runs as root: every agent and check this runner executes can then act as root on this host, and the runner's systemd hardening does not contain it."
DOCKER_PATH = "/usr/local/bin:/usr/bin:/usr/sbin:/bin:/sbin"
DOCKER_PREREQUISITES = (("rootlesskit", "rootlesskit"), ("newuidmap", "uidmap"), ("newgidmap", "uidmap"), ("slirp4netns", "slirp4netns"))
DOCKER_LAUNCHER = pathlib.Path("/usr/lib/paws-runner-package/dockerd-rootless.sh")
DOCKER_UNIT = pathlib.Path("/etc/systemd/user/paws-agent-docker.service")
DOCKER_DATA = pathlib.Path("/var/lib/paws-runner-docker")
DOCKER_SUBORDINATE = {"uid": pathlib.Path("/etc/subuid"), "gid": pathlib.Path("/etc/subgid")}
DOCKER_SUBORDINATE_COUNT = 65536
DOCKER_RUNTIME = "/run/paws-agent-docker"
DOCKER_SOCKET = f"{DOCKER_RUNTIME}/docker.sock"
DOCKER_LOGS = "journalctl _SYSTEMD_USER_UNIT=paws-agent-docker.service"
DOCKER_TMPFILES = pathlib.Path("/etc/tmpfiles.d/paws-agent-docker.conf")
USER_DELEGATE = pathlib.Path("/etc/systemd/system/user@.service.d/delegate.conf")
USER_DELEGATE_CONTENT = "[Service]\nDelegate=cpu cpuset io memory pids\n"
LOGINCTL = "/usr/bin/loginctl"
LINGER = pathlib.Path("/var/lib/systemd/linger")
DOCKER_USER_BUS = pathlib.Path("/usr/lib/systemd/user/dbus.socket")
TMPFILES = "/usr/bin/systemd-tmpfiles"
DOCKER_GROUP_GRANT = STATE / "docker-group.json"
SYSTEMCTL = "/usr/bin/systemctl"
USERMOD = "/usr/sbin/usermod"
GPASSWD = "/usr/bin/gpasswd"


def docker_unit_content():
    return f"""[Unit]
Description=Rootless Docker daemon for Paws agent jobs
ConditionUser={RUNNER}

[Service]
Type=simple
Environment=HOME={DOCKER_DATA}
Environment=PATH={DOCKER_PATH}
ExecStart={DOCKER_LAUNCHER} --data-root {DOCKER_DATA}/data --exec-root {DOCKER_RUNTIME}/exec --pidfile {DOCKER_RUNTIME}/docker.pid --host unix://{DOCKER_SOCKET} --exec-opt native.cgroupdriver=systemd
Delegate=yes
KillMode=mixed
Restart=on-failure
RestartSec=5s
LimitNOFILE=infinity
LimitNPROC=infinity
TasksMax=infinity

[Install]
WantedBy=default.target
"""


# Why: Written from the host paths, before a test can point the paths elsewhere.
DOCKER_UNIT_CONTENT = docker_unit_content()


DOCKER_PROBE = r'''
import json, socket, sys
client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
client.settimeout(5)
try:
    client.connect(sys.argv[1])
    client.sendall(b"GET /version HTTP/1.0\r\nHost: docker\r\n\r\n")
    response = b""
    while len(response) < 65536:
        chunk = client.recv(65536)
        if not chunk:
            break
        response += chunk
except PermissionError:
    print("permission-denied")
    sys.exit()
except (OSError, socket.timeout):
    print("daemon-unavailable")
    sys.exit()
head, _, body = response.partition(b"\r\n\r\n")
if not head.startswith(b"HTTP/1.") or head.split(b" ", 2)[1:2] != [b"200"]:
    print("daemon-unavailable")
    sys.exit()
try:
    components = [item.get("Name") for item in json.loads(body).get("Components") or []]
except (ValueError, AttributeError):
    components = []
if "Engine" not in components:
    print("alternative-runtime")
    sys.exit()
try:
    client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    client.settimeout(5)
    client.connect(sys.argv[1])
    client.sendall(b"GET /info HTTP/1.0\r\nHost: docker\r\n\r\n")
    response = b""
    while len(response) < 1048576:
        chunk = client.recv(65536)
        if not chunk:
            break
        response += chunk
    driver = json.loads(response.partition(b"\r\n\r\n")[2]).get("CgroupDriver")
except (OSError, ValueError, AttributeError, socket.timeout):
    driver = None
print("no-cgroups" if driver == "none" else "ready")
'''


def docker_access_choice(environ=os.environ):
    """`grant`, `deny` or None from PAWS_RUNNER_DOCKER_ACCESS. Package configuration never prompts."""
    value = environ.get(DOCKER_ACCESS_ENV, "")
    if value not in ("", "grant", "deny"):
        raise ValueError(f"{DOCKER_ACCESS_ENV} must be grant or deny")
    return value or None


def docker_report(status, message, changed=False, reachable=None):
    report = {"status": status, "changed": changed, "message": message}
    if reachable is not None:
        report["agentJobs"] = {"user": RUNNER, "daemon": DOCKER_UNIT.name, "socket": DOCKER_SOCKET, "reachable": reachable}
    return report


def run_tool(arguments, timeout=60):
    """Run a host tool as root; return None, or what it printed when it failed."""
    result = subprocess.run(arguments, env=release.COMMAND_ENV, stdin=subprocess.DEVNULL, capture_output=True, timeout=timeout)
    if result.returncode != 0:
        return " ".join(result.stderr.decode(errors="replace").split())[:300] or f"{pathlib.Path(arguments[0]).name} exited {result.returncode}"
    return None


def docker_probe(tries=30):
    """What paws-runner sees at the rootless socket, waiting up to `tries` seconds for the daemon."""
    outcome = "daemon-unavailable"
    for _ in range(tries):
        try:
            # Security: An agent shares this account. Without the installer's terminal it can't type into it.
            result = subprocess.run(["/usr/sbin/runuser", "--user", RUNNER, "--", "/usr/bin/env", "-i", "PATH=" + DOCKER_PATH, "LANG=C.UTF-8", "/usr/bin/python3", "-I", "-B", "-c", DOCKER_PROBE, DOCKER_SOCKET], env=release.COMMAND_ENV, stdin=subprocess.DEVNULL, capture_output=True, timeout=30, start_new_session=True)
        except subprocess.TimeoutExpired:
            return outcome
        outcome = result.stdout.decode(errors="replace").strip() if result.returncode == 0 else "daemon-unavailable"
        if outcome != "daemon-unavailable":
            return outcome
        time.sleep(1)
    return outcome


def next_subordinate_start(content):
    """The first 65536-aligned id at or past the end of the highest range in /etc/subuid or /etc/subgid."""
    end = 0
    for line in content.splitlines():
        fields = line.strip().split(":")
        if len(fields) == 3 and fields[1].isdigit() and fields[2].isdigit():
            end = max(end, int(fields[1]) + int(fields[2]))
    if end == 0:
        return 100000
    return -(-end // DOCKER_SUBORDINATE_COUNT) * DOCKER_SUBORDINATE_COUNT


def add_subordinate_ids(account):
    """Give account one 65536-id range in /etc/subuid and /etc/subgid where it has none. Returns the files it changed."""
    added = []
    for kind, path in DOCKER_SUBORDINATE.items():
        try:
            content = path.read_text()
        except FileNotFoundError:
            content = ""
        if any(line.startswith(account + ":") for line in content.splitlines()):
            continue
        start = next_subordinate_start(content)
        failure = run_tool([USERMOD, f"--add-sub{kind}s", f"{start}-{start + DOCKER_SUBORDINATE_COUNT - 1}", account])
        if failure is not None:
            raise ValueError(f"Could not add subordinate {kind}s for {account}: {failure}")
        added.append(str(path))
    return added


def docker_data_directory(owner, path):
    """`install -d -o <owner> -g <owner> -m 0700 path`, refusing a path that is not a directory."""
    created = False
    try:
        path.mkdir(mode=0o700)
        created = True
    except FileExistsError:
        pass
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(descriptor)
        if (info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)) != (owner.pw_uid, owner.pw_gid, 0o700):
            os.fchown(descriptor, owner.pw_uid, owner.pw_gid)
            os.fchmod(descriptor, 0o700)
            created = True
    finally:
        os.close(descriptor)
    return created


def write_if_changed(path, content):
    try:
        if path.read_bytes() == content.encode():
            return False
    except FileNotFoundError:
        pass
    write_atomic(path, content.encode(), 0o644)
    return True


def user_systemctl(*arguments):
    return [SYSTEMCTL, "--user", f"--machine={RUNNER}@", *arguments]


def remove_rootless_docker():
    if not (DOCKER_UNIT.exists() or DOCKER_UNIT.is_symlink()):
        return False
    run_tool(user_systemctl("stop", "--", DOCKER_UNIT.name))
    run_tool([SYSTEMCTL, "--global", "disable", "--", DOCKER_UNIT.name])
    DOCKER_UNIT.unlink()
    DOCKER_TMPFILES.unlink(missing_ok=True)
    return True


def start_rootless_docker(owner):
    """Run the daemon as a user unit: the delegate drop-in, its socket directory, linger, then the unit. Returns (files changed, failure)."""
    name = DOCKER_UNIT.name
    delegate = write_if_changed(USER_DELEGATE, USER_DELEGATE_CONTENT)
    directory = write_if_changed(DOCKER_TMPFILES, f"d {DOCKER_RUNTIME} 0700 {RUNNER} {RUNNER} -\n")
    unit = write_if_changed(DOCKER_UNIT, DOCKER_UNIT_CONTENT)
    if delegate:
        release.command([SYSTEMCTL, "daemon-reload"])
    steps = [
        ([TMPFILES, "--create", str(DOCKER_TMPFILES)], 60),
        ([LOGINCTL, "enable-linger", RUNNER], 60),
        ([SYSTEMCTL, "restart" if delegate else "start", "--", f"user@{owner.pw_uid}.service"], 120),
        (user_systemctl("start", "--", "dbus.socket"), 60),
        ([SYSTEMCTL, "--global", "enable", "--", name], 60),
        *([(user_systemctl("daemon-reload"), 60)] if unit else []),
        (user_systemctl("restart" if unit or delegate else "start", "--", name), 120),
    ]
    for arguments, timeout in steps:
        failure = run_tool(arguments, timeout=timeout)
        if failure is not None:
            return delegate or directory or unit, failure
    return delegate or directory or unit, None


def rootless_docker(choice):
    """Set up, keep or remove the rootless Docker daemon for agent jobs.

    `grant` sets it up when Docker Engine and its rootless tools are installed; `deny`, or a host
    without Docker Engine, removes it. Without a choice an existing setup is kept and refreshed.
    Runs as root after the service account exists. It never installs a package.
    """
    unit = DOCKER_UNIT.name
    try:
        owner = pwd.getpwnam(RUNNER)
    except KeyError:
        return docker_report("missing-account", f"The {RUNNER} service account does not exist; install the runner package first.")
    configured = DOCKER_UNIT.exists()
    if shutil.which("dockerd", path=DOCKER_PATH) is None:
        removed = remove_rootless_docker()
        return docker_report("absent", "Docker Engine is not installed" + ("; removed the rootless Docker daemon for agent jobs." if removed else "; nothing changed."), removed)
    if choice == "deny" or choice is None and not configured:
        removed = remove_rootless_docker()
        intro = "Docker access was declined" if choice == "deny" else "Agent jobs cannot use Docker"
        done = "removed the rootless Docker daemon for agent jobs; its images and data stay" if removed else "nothing changed"
        return docker_report("declined" if choice == "deny" else "opt-in-required", f"{intro}; {done}. To give agent jobs a rootless Docker daemon: sudo {DOCKER_ACCESS_ENV}=grant dpkg-reconfigure paws-runner", removed)
    missing = sorted({package for command, package in DOCKER_PREREQUISITES if shutil.which(command, path=DOCKER_PATH) is None} | (set() if DOCKER_USER_BUS.exists() else {"dbus-user-session"}))
    if missing:
        return docker_report("missing-prerequisites", f"Rootless Docker for agent jobs needs {', '.join(missing)}; nothing changed. Install them (sudo apt-get install {' '.join(missing)}), then reconfigure the runner.")
    try:
        launcher = release.read_regular(DOCKER_LAUNCHER, 1_048_576)
    except FileNotFoundError:
        launcher = None
    if launcher is None or hashlib.sha256(launcher).hexdigest() != release.DOCKERD_ROOTLESS_SHA256:
        return docker_report("missing-launcher", f"{DOCKER_LAUNCHER} is missing or not the launcher this package ships; nothing changed. Reinstall the paws-runner package.")
    changed = bool(add_subordinate_ids(RUNNER))
    changed = docker_data_directory(owner, DOCKER_DATA) or changed
    files, failure = start_rootless_docker(owner)
    changed = changed or files
    if failure is not None:
        return docker_report("start-failed", f"Could not start {unit}: {failure}. Check {DOCKER_LOGS}; agent jobs cannot use Docker until it runs.", changed, False)
    probe = docker_probe()
    if probe == "ready":
        return docker_report("granted" if changed else "ready", ("Set up" if changed else "Kept") + f" a rootless Docker daemon for agent jobs ({unit}, running as {RUNNER} at {DOCKER_SOCKET}); new agent jobs get DOCKER_HOST for it.", changed, True)
    if probe == "no-cgroups":
        return docker_report("no-cgroups", no_cgroups_message(), changed, True)
    if probe == "daemon-unavailable":
        return docker_report("daemon-unavailable", f"{unit} is enabled, but the daemon at {DOCKER_SOCKET} did not answer. Check {DOCKER_LOGS}; agent jobs cannot use Docker until it does.", changed, False)
    return docker_report(probe, f"{unit} is enabled, but {RUNNER} could not use the daemon at {DOCKER_SOCKET} ({probe}). Check {DOCKER_LOGS}.", changed, False)


def no_cgroups_message():
    return f"{DOCKER_UNIT.name} answers at {DOCKER_SOCKET}, but its CgroupDriver is none: containers get no memory, CPU or pids limits and kind cannot start. Rootless Docker gets cgroups only from {RUNNER}'s systemd user manager (linger, dbus-user-session, the systemd cgroup driver, and user@.service delegating cpu cpuset io memory pids); reconfigure the runner with sudo {DOCKER_ACCESS_ENV}=grant dpkg-reconfigure paws-runner."


def docker_check():
    """`install.py docker-check`: whether paws-runner reaches its daemon now, and whether that daemon has cgroups. It changes nothing."""
    probe = docker_probe(tries=1)
    if probe == "no-cgroups":
        return docker_report(probe, no_cgroups_message(), reachable=True)
    if probe == "ready":
        return docker_report(probe, f"{RUNNER} reaches {DOCKER_UNIT.name} at {DOCKER_SOCKET}, and its containers get cgroups.", reachable=True)
    return docker_report(probe, f"{RUNNER} could not use the daemon at {DOCKER_SOCKET} ({probe}).", reachable=False)


def runner_linger():
    try:
        pwd.getpwnam(RUNNER)
    except KeyError:
        return docker_report("missing-account", f"The {RUNNER} service account does not exist; install the runner package first.")
    changed = not (LINGER / RUNNER).exists()
    if changed:
        failure = run_tool([LOGINCTL, "enable-linger", RUNNER], timeout=120)
        if failure is not None:
            return docker_report("enable-failed", f"Could not turn on linger for {RUNNER}: {failure}. Sandboxed helper turns cannot start until {RUNNER} has a systemd user manager: run loginctl enable-linger {RUNNER}.")
    return docker_report("enabled", ("Turned on" if changed else "Kept") + f" linger for {RUNNER}, so its systemd user manager runs and sandboxed helper turns can start.", changed)


def configure_runner_linger():
    try:
        report = runner_linger()
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        report = docker_report("check-failed", f"Could not set up linger for {RUNNER}: {' '.join(str(error).split())[:300]}. Sandboxed helper turns may not start; reconfigure the runner to try again.")
    print("Runner user manager: " + report["message"], file=sys.stderr)
    return report


def docker_group_membership():
    """Undo PAS-1024's grant of the root docker group to paws-runner, but only where Paws recorded adding it."""
    try:
        docker = grp.getgrnam(DOCKER_GROUP)
        runner = pwd.getpwnam("paws-runner")
    except KeyError:
        DOCKER_GROUP_GRANT.unlink(missing_ok=True)
        return None
    member = docker.gr_gid in os.getgrouplist("paws-runner", runner.pw_gid)
    try:
        recorded = json.loads(release.read_regular(DOCKER_GROUP_GRANT, 4096)).get("added") is True
    except FileNotFoundError:
        recorded = False
    if recorded and member:
        failure = run_tool([GPASSWD, "-d", "paws-runner", DOCKER_GROUP])
        if failure is not None:
            return docker_report("group-removal-failed", f"Could not remove paws-runner from the {DOCKER_GROUP} group that Paws added it to: {failure}. Remove it with gpasswd -d paws-runner {DOCKER_GROUP}. {DOCKER_RISK}")
        DOCKER_GROUP_GRANT.unlink()
        return docker_report("group-removed", f"Removed paws-runner from the {DOCKER_GROUP} group that an earlier Paws release added it to; runner work use rootless Docker instead.", True)
    if recorded:
        DOCKER_GROUP_GRANT.unlink()
    if member:
        return docker_report("group-kept", f"paws-runner is in the {DOCKER_GROUP} group, and Paws did not add it, so it was left alone. {DOCKER_RISK} Remove it with gpasswd -d paws-runner {DOCKER_GROUP} if nothing else needs it.")
    return None


def configure_docker_access(choice):
    """`rootless_docker` for an installer: a failed step is reported, not raised, so the runner service still comes back."""
    try:
        group = docker_group_membership()
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        group = docker_report("group-check-failed", f"Could not check paws-runner's {DOCKER_GROUP} group membership: {' '.join(str(error).split())[:300]}.")
    try:
        report = rootless_docker(choice)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        report = docker_report("check-failed", f"Could not set up Docker for runner work: {' '.join(str(error).split())[:300]}. Agent jobs may not be able to use Docker; reconfigure the runner to try again.")
    if group is not None:
        print("Docker access: " + group["message"], file=sys.stderr)
        report["dockerGroup"] = group
    print("Docker access: " + report["message"], file=sys.stderr)
    return report


def prerequisites():
    if os.getuid() != 0:
        raise ValueError("Installation requires root")
    for path in ("/usr/bin/git", "/usr/bin/openssl", "/usr/bin/python3", "/usr/bin/flock", "/usr/sbin/runuser", "/usr/bin/env", "/usr/bin/systemctl", "/usr/bin/systemd-sysusers", "/usr/bin/systemd-tmpfiles"):
        resolved = pathlib.Path(path).resolve(strict=True)
        info = resolved.stat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022 or not info.st_mode & 0o001:
            raise ValueError("Unsafe or missing installation prerequisite")
        for parent in {pathlib.Path(path).parent, *pathlib.Path(path).parents, resolved.parent, *resolved.parents}:
            directory = parent.stat()
            if not stat.S_ISDIR(directory.st_mode) or directory.st_uid != 0 or directory.st_mode & 0o022 or not directory.st_mode & 0o001:
                raise ValueError("Unsafe or inaccessible prerequisite directory")
    if not release.command(["/usr/bin/openssl", "version"]).startswith(b"OpenSSL 3."):
        raise ValueError("OpenSSL 3 is required")
    release.command(["/usr/bin/git", "--version"])
    release.command(["/usr/bin/python3", "--version"])
    if not release.command(["/usr/bin/flock", "--version"]).startswith(b"flock from util-linux "):
        raise ValueError("util-linux flock is required at /usr/bin/flock")
    if not release.command(["/usr/sbin/runuser", "--version"]).startswith(b"runuser from util-linux "):
        raise ValueError("util-linux runuser is required at /usr/sbin/runuser")
    if b"--chdir" not in release.command(["/usr/bin/env", "--help"]):
        raise ValueError("GNU env with --chdir is required at /usr/bin/env")
    release.command(["/usr/bin/systemctl", "--version"])


class AgentInstallError(ValueError):
    """`final` when the same list would fail the same way again."""

    def __init__(self, detail, final=True):
        super().__init__(detail)
        self.final = final


def lock_agents():
    root_directory(STATE, 0o700)
    lock = os.open(STATE / "agents.lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    info = os.fstat(lock)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1 or info.st_mode & 0o7777 != 0o600:
        os.close(lock)
        raise ValueError("Unsafe agent installation lock")
    fcntl.flock(lock, fcntl.LOCK_EX)
    return lock


def installed_package_path(relative):
    """node_modules path of a package root -> its bun.lock key: a/node_modules/@b/c -> a/@b/c."""
    return "/".join(release.package_names(relative.split("/")))


def package_root(parts):
    """True for node_modules-relative parts naming a package folder: a, @s/a, a/node_modules/b."""
    if parts[-1] in ("node_modules", ".bin") or parts[-1].startswith("@"):
        return False
    if len(parts) >= 2 and parts[-2].startswith("@"):
        return len(parts) == 2 or parts[-3] == "node_modules"
    return len(parts) == 1 or parts[-2] == "node_modules"


def real_directory(path):
    try:
        return stat.S_ISDIR(path.lstat().st_mode)
    except FileNotFoundError:
        return False


AGENT_RECORD = ".paws-agent.json"
AGENT_LINKS = {"program": ".paws-program", "review": ".paws-review"}
AGENT_LAUNCHERS = {"program": "plugin-bin", "review": "plugin-review-bin"}
NODE_SHEBANG = re.compile(rb"#!(?:/usr/bin/env node|/usr/(?:local/)?bin/node)[ \t]*\r?\Z")


def program_is_script(root, package, command):
    """Whether an agent's program is a node script. It is a regular file inside its own package: a node script or an ELF executable, never a shell script."""
    folder = root / "node_modules" / package
    try:
        path = (folder / command).resolve(strict=True)
        inside = not folder.is_symlink() and path.is_relative_to(folder.resolve(strict=True)) and path.is_file()
    except OSError:
        inside = False
    if not inside:
        raise AgentInstallError(f"{command} is not a file inside {package}")
    with path.open("rb") as source:
        first = source.readline(256).rstrip(b"\n")
    if NODE_SHEBANG.fullmatch(first):
        return True
    # Security: Without a shebang only an ELF binary may run; /bin/sh would interpret any other text after exec fails.
    if not first.startswith(b"\x7fELF") or not path.stat().st_mode & 0o111:
        raise AgentInstallError(f"{command} is neither a node script nor an executable")
    return False


def start_checksums(root, programs):
    """The sha256 of each file a launcher starts, so an agent that changed after its install is noticed."""
    sums = {}
    for role in programs:
        path = (root / AGENT_LINKS[role]).resolve(strict=True)
        if not path.is_relative_to(root.resolve(strict=True)):
            raise ValueError("A start file is outside its agent's folder")
        digest = hashlib.sha256()
        with path.open("rb") as source:
            while chunk := source.read(1_048_576):
                digest.update(chunk)
        sums[role] = digest.hexdigest()
    return sums


def agent_in_place(base, target, state):
    """Whether everything a finished install put on disk is still there and unchanged."""
    root = base / "plugin-agents" / target["agent"]
    programs = release.agent_programs(target)
    try:
        return (
            state.get("status") == "installed"
            and json.loads(release.read_regular(root / AGENT_RECORD, AGENT_LIST_LIMIT)) == target
            and start_checksums(root, programs) == state.get("start")
            and all(os.access(base / AGENT_LAUNCHERS[role] / target["agent"], os.X_OK) for role in programs)
        )
    except (OSError, ValueError):
        return False


def check_agent_tree(root, locked):
    """The staged install holds only packages of the lockfile, and nothing links out of its folder."""
    modules = root / "node_modules"
    for current, directories, files in os.walk(root, followlinks=False):
        current = pathlib.Path(current)
        for name in [*directories, *files]:
            path = current / name
            if path.is_symlink():
                target = (path.parent / os.readlink(path)).resolve(strict=False)
                if not target.is_relative_to(root.resolve()):
                    raise AgentInstallError(f"{path.relative_to(root)} links outside the agent's folder")
            elif not (path.is_dir() or path.is_file()):
                raise AgentInstallError(f"{path.relative_to(root)} is not a regular file")
        if current.is_relative_to(modules) and current != modules and package_root(current.relative_to(modules).parts):
            key = installed_package_path(current.relative_to(modules).as_posix())
            try:
                version = json.loads(release.read_regular(current / "package.json", 16_777_216)).get("version")
            except (OSError, ValueError, AttributeError):
                version = None
            if key not in locked or version != locked[key][1]:
                raise AgentInstallError(f"{key} is not a package of the lockfile")


def trim_agent_tree(root, programs):
    """Remove what no runner session uses: musl builds a glibc host never loads, and Codex's voice host."""
    modules = root / "node_modules"
    started = {package for package, _ in programs.values()}
    for current, directories, _ in os.walk(modules, followlinks=False):
        current = pathlib.Path(current)
        for name in list(directories):
            path = current / name
            parts = path.relative_to(modules).parts
            # Why: Only whole packages: Codex keeps its own native build under vendor/<triple>-linux-musl.
            musl = name.endswith("-musl") and package_root(parts) and release.package_names(parts)[-1] not in started
            if not path.is_symlink() and (musl or parts[-2:] == ("codex-resources", "voice")):
                shutil.rmtree(path)
                directories.remove(name)
    for link in (modules / ".bin").glob("*"):
        if link.is_symlink() and not link.exists():
            link.unlink()


def normalize_modes(root):
    for current, _, files in os.walk(root, followlinks=False):
        os.chmod(current, 0o755)
        for name in files:
            path = pathlib.Path(current) / name
            if not path.is_symlink():
                os.chmod(path, 0o755 if path.stat().st_mode & 0o111 else 0o644)


def install_packages(target, staging, home, bun, registry):
    """Install the agent's lockfile, and nothing else, without running a script of any package."""
    try:
        lockfile = release.parse_lockfile(target["lockfile"])
        locked = release.locked_packages(lockfile)
        package = lockfile["workspaces"][""]
    except (KeyError, ValueError) as error:
        raise AgentInstallError(f"invalid lockfile: {error}") from error
    (staging / "package.json").write_text(json.dumps(package))
    (staging / "bun.lock").write_text(target["lockfile"])
    try:
        completed = subprocess.run(
            [str(bun), "install", "--frozen-lockfile", "--ignore-scripts", "--production", "--linker=hoisted", "--backend=copyfile", "--no-progress"],
            cwd=staging,
            env={**release.COMMAND_ENV, "HOME": str(home), "BUN_INSTALL_CACHE_DIR": str(home / "cache"), "BUN_CONFIG_REGISTRY": registry},
            stdin=subprocess.DEVNULL,
            capture_output=True,
            timeout=1800,
        )
    except subprocess.TimeoutExpired as error:
        raise AgentInstallError("bun install timed out", final=False) from error
    if completed.returncode != 0:
        output = completed.stderr.decode(errors="replace")
        detail = " ".join(output.splitlines()[-6:])[:400] or f"bun install exited {completed.returncode}"
        raise AgentInstallError(detail, final="integrity check failed" in output.lower())
    check_agent_tree(staging, locked)


def install_agent(target, bun, base, registry):
    """Install one agent beside the others and put its launchers in place. Returns the checksums of the files they start."""
    agent, programs = target["agent"], release.agent_programs(target)
    destination = base / "plugin-agents" / agent
    with tempfile.TemporaryDirectory(prefix=".install-", dir=destination.parent) as temporary:
        staging, home = pathlib.Path(temporary, "agent"), pathlib.Path(temporary, "home")
        staging.mkdir()
        home.mkdir()
        install_packages(target, staging, home, bun, registry)
        launchers = {}
        for role, (package, command) in programs.items():
            launchers[role] = release.agent_launcher(destination / AGENT_LINKS[role], program_is_script(staging, package, command), base)
            (staging / AGENT_LINKS[role]).symlink_to(f"node_modules/{package}/{command}")
        trim_agent_tree(staging, programs)
        (staging / AGENT_RECORD).write_text(json.dumps(target))
        normalize_modes(staging)
        sync_filesystem(staging)
        os.rename(staging, destination)
    sync_directory(destination.parent)
    for role, launcher in launchers.items():
        root_directory(base / AGENT_LAUNCHERS[role])
        write_atomic(base / AGENT_LAUNCHERS[role] / agent, launcher, 0o755)
    return start_checksums(destination, programs)


def remove_agent(base, agent):
    for launchers in AGENT_LAUNCHERS.values():
        (base / launchers / agent).unlink(missing_ok=True)
    folder = base / "plugin-agents" / agent
    if real_directory(folder):
        shutil.rmtree(folder)
    else:
        folder.unlink(missing_ok=True)


def installed_agent_id(folder):
    try:
        return json.loads(release.read_regular(folder / AGENT_RECORD, AGENT_LIST_LIMIT))["id"]
    except (OSError, ValueError, KeyError, TypeError):
        return None


def read_agents_sha256(path=AGENTS_SHA256):
    """Security: Root writes this file while Paws makes the VM. The runner's user can write a list, but not the checksum it must have."""
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError as error:
        raise ValueError("This VM has no agent list from Paws") from error
    try:
        info = os.fstat(descriptor)
        content = os.read(descriptor, 66) if stat.S_ISREG(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022 else b""
    finally:
        os.close(descriptor)
    if not re.fullmatch(rb"[0-9a-f]{64}\n?", content):
        raise ValueError(f"{path} is not a checksum that only root can write")
    return content.decode().strip()


def read_agent_requests(requests=AGENT_REQUESTS, checksum=AGENTS_SHA256):
    """The agents on the list the runner wrote, or None when it has written none."""
    try:
        content = release.read_regular(requests, AGENT_LIST_LIMIT)
    except FileNotFoundError:
        return None
    if hashlib.sha256(content).hexdigest() != read_agents_sha256(checksum):
        raise ValueError("The list of agents is not the one Paws made for this VM")
    return release.parse_agent_list(content)


def read_agent_status(path=AGENT_STATUS):
    try:
        status = json.loads(release.read_regular(path, AGENT_LIST_LIMIT))
        if status["format"] == 1 and all(isinstance(state, dict) for state in status["agents"].values()):
            return {"format": 1, "agents": status["agents"]}
    except (FileNotFoundError, ValueError, KeyError, TypeError, AttributeError):
        pass
    return {"format": 1, "agents": {}}


def error_text(error):
    return " ".join(str(error).split())[:500].rstrip(".") or "the install failed"


def process_agent_requests(bun, base=BASE, registry=DEFAULT_REGISTRY, requests=AGENT_REQUESTS, checksum=AGENTS_SHA256, status_path=AGENT_STATUS):
    """Make the installed agents match the list Paws sent. The runner writes the file again while one of them is missing or damaged."""
    lock = lock_agents()
    try:
        status = read_agent_status(status_path)
        states = status["agents"]
        save = lambda: write_atomic(status_path, json.dumps(status, sort_keys=True).encode(), 0o644)
        try:
            targets = read_agent_requests(requests, checksum)
        except (OSError, ValueError) as error:
            # Invariant: A refused list names nothing, so it must not remove or install anything.
            status["error"] = error_text(error)
            save()
            return status
        if targets is None:
            return status
        wanted = {target["agent"]: target for target in targets}
        folders = base / "plugin-agents"
        root_directory(folders)
        # Why: Removing comes first, so the disk never holds two versions of an agent. A folder left by a stopped install goes too.
        for name in sorted({*states, *(path.name for path in folders.iterdir())}):
            if name not in wanted or installed_agent_id(folders / name) not in (None, wanted[name]["id"]):
                remove_agent(base, name)
            if name not in wanted or states.get(name, {}).get("id") != wanted[name]["id"]:
                states.pop(name, None)
        for agent, target in wanted.items():
            state = states.get(agent, {})
            if state.get("final") or agent_in_place(base, target, state):
                continue
            state = states[agent] = {"id": target["id"], "version": target["version"], "status": "installing"}
            save()
            try:
                remove_agent(base, agent)
                state.update(status="installed", start=install_agent(target, bun, base, registry))
            except (OSError, ValueError) as error:
                state.update(status="failed", error=error_text(error))
                if getattr(error, "final", False):
                    state["final"] = True
            save()
        save()
        return status
    finally:
        os.close(lock)


PACKAGE_REQUESTS = pathlib.Path("/var/lib/paws-runner/package-requests.json")
PACKAGE_STATUS = PACKAGE_REQUESTS.with_name("package-status.json")
PACKAGE_NAME = re.compile(r"[a-z0-9][a-z0-9+.-]{0,99}")
PACKAGE_INDEX_STAMP = STATE / "apt-update"
APT_PERIODIC_STAMP = pathlib.Path("/var/lib/apt/periodic/update-success-stamp")


def package_command(arguments):
    return subprocess.run(
        arguments,
        env={**release.COMMAND_ENV, "DEBIAN_FRONTEND": "noninteractive"},
        cwd="/",
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
        errors="replace",
        timeout=900,
    )


def installed_package(name):
    result = package_command(["/usr/bin/dpkg-query", "-W", "-f=${Status}\t${Version}\n", "--", name])
    for line in result.stdout.splitlines():
        status, _, version = line.partition("\t")
        if status.split()[-2:] == ["ok", "installed"] and version:
            return version[:128]
    return None


def refresh_package_index(stamp):
    for path in (stamp, APT_PERIODIC_STAMP):
        try:
            if time.time() - path.stat().st_mtime < 24 * 60 * 60:
                return None
        except FileNotFoundError:
            continue
    try:
        result = package_command(["/usr/bin/apt-get", "-o", "APT::Update::Error-Mode=any", "update"])
        if result.returncode:
            return f"apt-get update failed (exit {result.returncode})"
        write_atomic(stamp, b"", 0o600)
    except subprocess.TimeoutExpired:
        return "apt-get update timed out"
    except OSError:
        return "could not run apt-get update or record apt index refresh"
    return None


def install_requested_packages(names, stamp):
    apt = os.access("/usr/bin/apt-get", os.X_OK)
    index_checked = False
    index_error = None
    statuses = []
    for name in dict.fromkeys(names):
        version = None
        error = None
        if not apt:
            error = "this runner's OS has no apt"
        elif not PACKAGE_NAME.fullmatch(name):
            error = "invalid package name"
        else:
            try:
                version = installed_package(name)
                if version is None:
                    if not index_checked:
                        index_checked = True
                        index_error = refresh_package_index(stamp)
                    error = index_error
                    if error is None:
                        exact_name = "^" + name.replace(".", "[.]").replace("+", "[+]") + "$"
                        result = package_command([
                            "/usr/bin/apt-get", "install", "-y", "--no-install-recommends",
                            "--no-remove", "-o", "DPkg::Lock::Timeout=120", "--", exact_name,
                        ])
                        version = installed_package(name)
                        if version is None:
                            error = f"apt-get install failed (exit {result.returncode})" if result.returncode else "package was not installed"
            except subprocess.TimeoutExpired:
                error = "package command timed out"
            except OSError:
                error = "could not run package command"
        statuses.append({
            "name": name[:100], "state": "installed" if version is not None else "failed",
            "version": version, "error": error,
        })
    return statuses


def process_package_requests(requests=PACKAGE_REQUESTS, status_path=PACKAGE_STATUS, stamp=PACKAGE_INDEX_STAMP):
    def read():
        try:
            return release.read_regular(requests, 65536)
        except FileNotFoundError:
            return None

    content = read()
    while content is not None:
        names = json.loads(content)
        if not isinstance(names, list) or len(names) > 200 or not all(isinstance(name, str) for name in names):
            raise ValueError("Invalid system package request list")
        statuses = install_requested_packages(names, stamp)
        descriptor, temporary = tempfile.mkstemp(prefix=".package-status-", dir=status_path.parent)
        try:
            with os.fdopen(descriptor, "w") as stream:
                os.fchmod(stream.fileno(), 0o644)
                json.dump(statuses, stream)
            os.replace(temporary, status_path)
        finally:
            pathlib.Path(temporary).unlink(missing_ok=True)
        latest = read()
        if latest == content:
            return
        content = latest


def trusted_package_config(path=RUNNER_CONFIG):
    try:
        info = path.lstat()
        return info.st_uid == 0 and not info.st_mode & 0o022
    except FileNotFoundError:
        return False


def main():
    if sys.argv[1:] == ["package-requests"]:
        if not ISSUE_VM.exists() and trusted_package_config():
            process_package_requests()
        return
    if sys.argv[1:] == ["docker-check"]:
        print(json.dumps(docker_check()))
        return
    if sys.argv[1:] == ["agent-requests"]:
        prerequisites()
        print(json.dumps(process_agent_requests(BASE / "bin/bun")))
        return
    sys.exit("Usage: install.py agent-requests | package-requests | docker-check")

if __name__ == "__main__":
    main()
