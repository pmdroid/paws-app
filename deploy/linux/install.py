import argparse
import contextlib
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
# Why: Resolve gh through current so it switches with the release.
AGENT_BIN_POINTER = "current/agent-bin"
DEFAULT_REGISTRY = "https://registry.npmjs.org/"
AGENT_REQUESTS = pathlib.Path("/var/lib/paws-runner/agent-requests.json")
AGENT_STATUS = pathlib.Path("/var/lib/paws-runner-agents/status.json")
AGENT_LIST_LIMIT = 1_048_576
AGENTS_SHA256 = pathlib.Path("/etc/paws-runner/agents.sha256")
CONFIGURE_POLL_SECONDS = 5
CONFIGURE_OPERATION_ENV = "PAWS_RUNNER_CONFIGURE_OPERATION"
CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"


def sync_directory(path):
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def sync_filesystem(path):
    """syncfs(2) on the filesystem holding path: one flush for a whole extracted release."""
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        if ctypes.CDLL(None, use_errno=True).syncfs(descriptor) != 0:
            error = ctypes.get_errno()
            raise OSError(error, os.strerror(error), str(path))
    finally:
        os.close(descriptor)


class Journal:
    """One stderr line per upgrade phase with its duration, so the runner's downtime shows in the install log."""

    def __init__(self, clock=time.monotonic):
        self.clock = clock
        self.started = {}

    def start(self, phase):
        self.started[phase] = self.clock()

    def end(self, phase):
        seconds = self.clock() - self.started.pop(phase)
        print(json.dumps({"event": "runner_upgrade_phase", "phase": phase, "seconds": round(seconds, 3)}), file=sys.stderr)

    @contextlib.contextmanager
    def phase(self, name):
        self.start(name)
        yield
        self.end(name)


def take_over_tree(path, owners, uid, gid):
    """Give what `owners` hold in path's tree to uid:gid alone. Returns (entries changed, entries left as they are).

    A folder changes after what is in it, so a run that was cut short starts again.
    """
    counts = {"changed": 0, "left": 0}

    # Security: Agents wrote these trees. Every step uses an open folder and follows no link, so root changes nothing outside them.
    def visit(name, parent, device):
        try:
            descriptor = os.open(name, os.O_PATH | os.O_NOFOLLOW, dir_fd=parent)
        except OSError:
            counts["left"] += 1
            return
        try:
            info = os.fstat(descriptor)
            # Why: An overlay file system gives files another device number than their folder, so only folders tell where a mount begins.
            mounted = stat.S_ISDIR(info.st_mode) and info.st_dev != (device or info.st_dev)
            if info.st_uid not in owners or mounted:
                counts["left"] += 1
                return
            entry = f"/proc/self/fd/{descriptor}"
            if stat.S_ISDIR(info.st_mode):
                folder = os.open(entry, os.O_RDONLY | os.O_DIRECTORY)
                try:
                    for child in os.listdir(folder):
                        visit(child, folder, info.st_dev)
                finally:
                    os.close(folder)
            mode = stat.S_IMODE(info.st_mode) & 0o700 | (0o700 if stat.S_ISDIR(info.st_mode) else 0)
            if stat.S_ISLNK(info.st_mode):
                if (info.st_uid, info.st_gid) == (uid, gid):
                    return
                os.chown(name, uid, gid, dir_fd=parent, follow_symlinks=False)
            elif (info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)) != (uid, gid, mode):
                os.chown(entry, uid, gid)
                os.chmod(entry, mode)
            else:
                return
            counts["changed"] += 1
        except (OSError, RecursionError):
            counts["left"] += 1
        finally:
            os.close(descriptor)

    visit(path, None, None)
    return counts["changed"], counts["left"]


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
# Why: Hosts that ran agents as a second account keep it, but nothing runs as it any more.
FORMER_AGENT = "paws-agent"
STATE_DIRECTORIES = ("/var/lib/paws-runner", "/var/lib/paws-agent", "/var/lib/paws-runner-spool", "/var/lib/paws-agent-results")
ACCOUNT_HOMES = pathlib.Path("/var/lib/paws-agent/.paws-accounts")
POLKIT_RULE = pathlib.Path("/etc/polkit-1/rules.d/50-paws-runner.rules")
RUNNER_CONFIG = pathlib.Path("/etc/paws-runner/config.json")
RUNNER_SETTINGS = ("controlPlaneUrl", "allowedRepositories", "serverCa", "concurrency", "conversationConcurrency")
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


def take_over_agent_state(directories=STATE_DIRECTORIES[1:], homes=ACCOUNT_HOMES):
    """Give the folders agents worked in to paws-runner, on a host where a second account shared them."""
    runner = pwd.getpwnam(RUNNER)
    owners = {runner.pw_uid}
    with contextlib.suppress(KeyError):
        owners.add(pwd.getpwnam(FORMER_AGENT).pw_uid)
    changed = left = 0
    for path in map(pathlib.Path, directories):
        try:
            info = path.lstat()
        except FileNotFoundError:
            continue
        if (info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)) == (runner.pw_uid, runner.pw_gid, 0o700):
            continue
        for tree in [homes, path] if homes.is_mount() and homes.parent == path else [path]:
            counts = take_over_tree(tree, owners, runner.pw_uid, runner.pw_gid)
            changed, left = changed + counts[0], left + counts[1]
    if changed or left:
        print(json.dumps({"event": "agent_state_taken_over", "changed": changed, "left": left}), file=sys.stderr)


def stop_former_agent():
    """Stop what still runs as the second account: its user manager with its Docker daemon, and its cleanups."""
    try:
        account = pwd.getpwnam(FORMER_AGENT)
    except KeyError:
        return
    if (LINGER / FORMER_AGENT).exists():
        release.command([LOGINCTL, "disable-linger", FORMER_AGENT])
    failure = run_tool([SYSTEMCTL, "stop", "--", f"user@{account.pw_uid}.service", "paws-agent-sweep@*.service"], timeout=180)
    if failure is not None:
        raise ValueError(f"Could not stop what runs as {FORMER_AGENT}: {failure}")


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


def admitted_release(manifest, fingerprint, reinstall=False):
    record = STATE / "release.json"
    accepted = {"version": manifest["version"], "artifactSha256": manifest["artifactSha256"], "releaseKeyFingerprint": fingerprint}
    try:
        previous = json.loads(release.read_regular(record, 65536))
    except FileNotFoundError:
        return accepted
    if not isinstance(previous, dict) or set(previous) != set(accepted) | {"status"} or previous["status"] not in ("pending", "installed") or not release.SEMVER.fullmatch(previous["version"]):
        raise ValueError("Invalid installed release state")
    info = record.lstat()
    if info.st_uid != 0 or info.st_mode & 0o7777 != 0o600:
        raise ValueError("Unsafe installed release state")
    if fingerprint != "apt" and previous["releaseKeyFingerprint"] != fingerprint:
        raise ValueError("Release trust key does not match installed trust")
    incoming = tuple(map(int, manifest["version"].split(".")))
    installed = tuple(map(int, previous["version"].split(".")))
    recovering = (previous["status"] == "pending" or reinstall) and all(previous[key] == value for key, value in accepted.items())
    if previous["status"] == "pending" and not recovering:
        raise ValueError("Pending release must recover its exact artifact")
    if incoming <= installed and not recovering:
        raise ValueError("Release version must advance the installed version")
    return accepted


def active_executions():
    """The agent and check units still running, as systemctl lists them; raises when systemctl cannot say."""
    return release.command(["/usr/bin/systemctl", "list-units", "--all", "--state=active,activating,deactivating", "--no-legend", "--no-pager", "--plain", "paws-agent@*.service"]).strip()


def refuse_active_executions():
    if active_executions():
        raise ValueError("Active agent executions must stop before installation")


def pending_configure():
    return STATE / "configure-pending.json"


def operation_id():
    value = time.time_ns() // 1_000_000 << 80 | int.from_bytes(os.urandom(10), "big")
    return "".join(CROCKFORD[value >> shift & 31] for shift in range(125, -1, -5))


@contextlib.contextmanager
def lock_pending_configure():
    root_directory(STATE, 0o700)
    descriptor = os.open(STATE / "configure-pending.lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX)
        yield
    finally:
        os.close(descriptor)


def read_pending_configure():
    try:
        record = json.loads(release.read_regular(pending_configure(), 65536))
    except FileNotFoundError:
        return None
    if not isinstance(record, dict) or record.get("docker") not in (None, "grant", "deny") or not isinstance(record.get("id", ""), str):
        raise ValueError(f"Invalid pending runner configuration in {pending_configure()}")
    return {"id": record.get("id"), "docker": record.get("docker") or ""}


def applying_configure(environ=os.environ):
    if CONFIGURE_OPERATION_ENV in environ:
        return environ[CONFIGURE_OPERATION_ENV] or None
    record = read_pending_configure()
    if record is None or "DPKG_MAINTSCRIPT_NAME" not in environ and record["docker"] != environ.get(DOCKER_ACCESS_ENV, ""):
        return ""
    return record["id"]


def clear_pending_configure(operation):
    if not pending_configure().exists():
        return
    with lock_pending_configure():
        record = read_pending_configure()
        if record is not None and record["id"] == operation:
            pending_configure().unlink()
            sync_directory(STATE)


def run_package_configure(env):
    subprocess.run(["/usr/bin/python3", "-I", "-B", str(pathlib.Path(__file__).with_name("deb-control.py")), "configure"], env=env, stdin=subprocess.DEVNULL, check=True)


def apply_pending_configure(run=run_package_configure, sleep=time.sleep):
    while (pending := read_pending_configure()) is not None:
        if active_executions():
            sleep(CONFIGURE_POLL_SECONDS)
            continue
        run({**release.COMMAND_ENV, DOCKER_ACCESS_ENV: pending["docker"], CONFIGURE_OPERATION_ENV: pending["id"] or ""})
        clear_pending_configure(pending["id"])


def agents_path_unit(artifact):
    return read_member(artifact, release.inspect_archive(artifact), "deploy/linux/paws-runner-agents.path", 65536)


def defer_configure(docker, version, unit):
    write_atomic(asset_target("paws-runner-agents.path"), unit, 0o644)
    release.command(["/usr/bin/systemctl", "daemon-reload"])
    release.command(["/usr/bin/systemctl", "enable", "--", "paws-runner-agents.path"])
    release.command(["/usr/bin/systemctl", "restart", "--", "paws-runner-agents.path"])
    with lock_pending_configure():
        write_atomic(pending_configure(), json.dumps({"id": operation_id(), "version": version, "docker": docker}).encode(), 0o600)
    release.command(["/usr/bin/systemctl", "start", "--no-block", "--", "paws-runner-agents.service"])
    return {"installed": False, "pending": True}


def installed_units(units):
    existing = release.command(["/usr/bin/systemctl", "list-unit-files", "--no-legend", "--no-pager"]).decode()
    return [unit for unit in units if any(line.split()[0] == unit for line in existing.splitlines() if line.split())]


def restart_runner():
    if installed_units(["paws-runner.service"]):
        release.command(["/usr/bin/systemctl", "start", "--", "paws-runner.service"])


def stop_for_install():
    refuse_active_executions()
    present = installed_units(["paws-runner.service", "paws-runner-broker.socket", "paws-runner-broker.service"])
    if present:
        release.command(["/usr/bin/systemctl", "stop", "--", *present])
    refuse_active_executions()

def extract_verified(artifact, destination):
    members = release.inspect_archive(artifact)
    with artifact.open("rb") as incoming:
        for name, member in members.items():
            target = destination / name
            target.parent.mkdir(parents=True, exist_ok=True, mode=0o755)
            with target.open("xb") as outgoing:
                incoming.seek(member.offset_data)
                remaining = member.size
                while remaining:
                    chunk = incoming.read(min(1_048_576, remaining))
                    if not chunk:
                        raise ValueError("Truncated verified artifact")
                    outgoing.write(chunk)
                    remaining -= len(chunk)
                outgoing.flush()
                mode = member.mode
                if member.name in release.BINARIES:
                    mode = 0o755
                elif member.name.startswith("deploy/linux/"):
                    mode = 0o644
                os.fchmod(outgoing.fileno(), mode)
    # Why: No per-file fsync: install() calls sync_filesystem once after the release is extracted and checked.
    for current, _, _ in os.walk(destination, topdown=False):
        os.chmod(current, 0o755)


def verify_selected_release(destination, unpacked):
    expected = {path.relative_to(unpacked / "app"): path for path in (unpacked / "app").rglob("*") if path.is_file()}
    expected.update({pathlib.Path("deploy/linux") / name: unpacked / "deploy/linux" / name for name in release.ASSETS})
    for name in release.BINARIES:
        expected[pathlib.Path(name)] = unpacked / name
    seen = set()
    directories = {pathlib.Path(".")}
    for path in expected:
        directories.update(path.parents)
    for current, children, files in os.walk(destination, followlinks=False):
        parent = pathlib.Path(current)
        info = parent.lstat()
        if parent.relative_to(destination) not in directories or not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or stat.S_IMODE(info.st_mode) != 0o755:
            raise ValueError("Selected pending release directory differs from its artifact")
        for name in children:
            if (parent / name).is_symlink():
                raise ValueError("Selected pending release contains a directory link")
        for name in files:
            path = parent / name
            relative = path.relative_to(destination)
            source = expected.get(relative)
            info = path.lstat()
            if source is None or info.st_uid != 0 or stat.S_IMODE(info.st_mode) != stat.S_IMODE(source.stat().st_mode) or release.read_regular(path, 536_870_912) != release.read_regular(source, 536_870_912):
                raise ValueError("Selected pending release differs from its artifact")
            seen.add(relative)
    if seen != expected.keys():
        raise ValueError("Selected pending release is incomplete")


def write_staged(root, name, content, mode):
    """Write one file into the unpacked release. Its sync is the single sync_filesystem after extraction."""
    path = root / name
    for parent in reversed(pathlib.Path(name).parents[:-1]):
        (root / parent).mkdir(mode=0o755, exist_ok=True)
        (root / parent).chmod(0o755)
    path.unlink(missing_ok=True)
    with path.open("xb") as stream:
        stream.write(content)
        os.fchmod(stream.fileno(), mode)


def agent_bin_pointer():
    """Check BASE/agent-bin names the current release's agent-bin, and put it in place when it is missing."""
    pointer = BASE / "agent-bin"
    if pointer.is_symlink():
        if pointer.lstat().st_uid != 0 or os.readlink(pointer) != AGENT_BIN_POINTER:
            raise ValueError("Unsafe agent tools pointer")
    elif pointer.exists():
        raise ValueError("Unsafe agent tools pointer")
    else:
        pointer.symlink_to(AGENT_BIN_POINTER)
        sync_directory(BASE)


def asset_target(name):
    if name.endswith((".service", ".socket", ".path")):
        return pathlib.Path("/etc/systemd/system") / name
    if name.endswith(".sysusers"):
        return pathlib.Path("/etc/sysusers.d/paws-runner.conf")
    if name.endswith(".tmpfiles"):
        return pathlib.Path("/etc/tmpfiles.d/paws-runner.conf")
    if name.endswith(".polkit"):
        return POLKIT_RULE
    return None


def drop_unread_settings(path=RUNNER_CONFIG):
    """Take settings this release does not read out of the host config, because the runner refuses to start with one."""
    try:
        info = os.lstat(path)
        config = json.loads(release.read_regular(path, 65536))
    except (OSError, ValueError):
        # Why: Missing, or unreadable: the runner reports a bad config itself, and the install leaves it.
        return []
    if not isinstance(config, dict):
        return []
    dropped = sorted(config.keys() - set(RUNNER_SETTINGS))
    if dropped:
        write_atomic(path, (json.dumps({key: value for key, value in config.items() if key not in dropped}) + "\n").encode(), stat.S_IMODE(info.st_mode), (info.st_uid, info.st_gid))
        print(f"Removed settings this release does not use from {path}: {', '.join(dropped)}", file=sys.stderr)
    return dropped


RETIRED_UNITS = ("paws-docker.service", "paws-agent-sweep@.service")


def remove_installed(paths):
    """Disable and delete files a release or role put in place that this machine must not have."""
    present = [path for path in paths if path.exists() or path.is_symlink()]
    if not present:
        return
    running = [path.name for path in present if path.suffix in (".service", ".socket", ".path") and "@" not in path.name]
    if running:
        release.command(["/usr/bin/systemctl", "disable", "--now", "--", *running])
    for path in present:
        path.unlink()
    release.command(["/usr/bin/systemctl", "daemon-reload"])


def switch_release(unpacked, destination, pointers, role, offline=False):
    """With the runner stopped: put the role's units, the accounts and runtime pointers in place, then point `current` at destination."""
    root_directory(BASE / "bin")
    for name, target in pointers.items():
        pointer = BASE / "bin" / name
        if not pointer.is_symlink():
            pointer.symlink_to(target)
            sync_directory(pointer.parent)
    assets = unpacked / "deploy/linux"
    deployed_assets = destination / "deploy/linux"
    root_directory(deployed_assets)
    kept = release.role_assets(role)
    print(json.dumps({"event": "runner_role", "role": role, "assets": sorted(kept)}), file=sys.stderr)
    for name in sorted(kept):
        target = asset_target(name)
        if target is not None:
            write_atomic(target, (assets / name).read_bytes(), 0o644)
    release.command(["/usr/bin/systemd-sysusers", "/etc/sysusers.d/paws-runner.conf"])
    if not offline:
        stop_former_agent()
    take_over_agent_state()
    release.command(["/usr/bin/systemd-tmpfiles", "--create", "/etc/tmpfiles.d/paws-runner.conf"])
    root_directory(pathlib.Path("/etc/paws-runner"))
    drop_unread_settings()
    validate_state_directories(runner_account())
    current = BASE / "current"
    if current.exists() and not current.is_symlink():
        raise ValueError("Unsafe current release pointer")
    temporary_pointer = BASE / ".current-pending"
    temporary_pointer.unlink(missing_ok=True)
    temporary_pointer.symlink_to(destination)
    os.replace(temporary_pointer, current)
    sync_directory(BASE)
    if offline:
        return
    release.command(["/usr/bin/systemctl", "daemon-reload"])
    other = [asset_target(name) for name in [*RETIRED_UNITS, *sorted(release.ASSETS - kept)]]
    remove_installed([path for path in other if path is not None])


def lock_install():
    root_directory(STATE, 0o700)
    lock = os.open(STATE / "install.lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    info = os.fstat(lock)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1 or info.st_mode & 0o7777 != 0o600:
        os.close(lock)
        raise ValueError("Unsafe installation lock")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        os.close(lock)
        raise
    return lock


def install(manifest, artifact, fingerprint, reinstall=False, journal=None, defer=None, offline=False):
    """Put the release in place beside the running one, then stop the runner and switch `current`.

    Anything that fails before the stop leaves the runner running on the release it had. The caller
    starts the runner again.
    """
    journal = journal or Journal()
    prerequisites()
    role = machine_role()
    lock = lock_install()
    try:
        accepted = admitted_release(manifest, fingerprint, reinstall)
        pointers = {"bun": "../current/bin/bun", "mise": "../current/bin/mise", "paws-runner": "../current/bin/paws-runner", "rulecheck": "../current/bin/rulecheck"}
        for name, target in pointers.items():
            pointer = BASE / "bin" / name
            if pointer.is_symlink():
                if pointer.lstat().st_uid != 0 or os.readlink(pointer) != target:
                    raise ValueError("Unsafe runtime release pointer")
            elif pointer.exists():
                raise ValueError("Unsafe runtime release pointer")
        root_directory(BASE)
        # Why: Before the runner stops: until `current` switches, it names the running release's folder.
        agent_bin_pointer()
        root_directory(BASE / "releases")
        with tempfile.TemporaryDirectory(prefix=".install-", dir=BASE / "releases") as temporary:
            # Why: The running runner executes from BASE/current, so the new release goes in place beside it.
            journal.start("extract")
            unpacked = pathlib.Path(temporary)
            extract_verified(artifact, unpacked)
            bun = unpacked / "bin/bun"
            if release.read_regular(unpacked / "bin/paws-runner", 4096) != release.RUNNER_LAUNCHER:
                raise ValueError("Packaged runner is not the runner launcher")
            if release.command([str(bun), "--version"]).decode().strip() != release.BUN_VERSION:
                raise ValueError("Packaged Bun does not match the pinned runtime")
            release.verify_mise(release.read_regular(unpacked / "bin/mise", release.MISE_LIMIT), manifest["platform"])
            destination = BASE / "releases" / manifest["version"]
            current = BASE / "current"
            if current.exists() and not current.is_symlink():
                raise ValueError("Unsafe current release pointer")
            selected = destination.exists() and current.is_symlink() and current.resolve(strict=False) == destination
            if destination.exists() or destination.is_symlink():
                if destination.is_symlink() or not destination.is_dir() or destination.stat().st_uid != 0:
                    raise ValueError("Unsafe existing release directory")
                if selected:
                    verify_selected_release(destination, unpacked)
                else:
                    shutil.rmtree(destination)
            if not selected:
                staged = unpacked / "app"
                for name in release.BINARIES:
                    write_staged(staged, name, (unpacked / name).read_bytes(), 0o755)
                for name in sorted(release.ASSETS):
                    write_staged(staged, "deploy/linux/" + name, (unpacked / "deploy/linux" / name).read_bytes(), 0o644)
                os.rename(staged, destination)
            # Why: One flush for the whole release, before `current` can name it.
            sync_filesystem(destination)
            journal.end("extract")
            if defer is not None and active_executions():
                return defer()
            journal.start("stop-to-start")
            try:
                if not offline:
                    stop_for_install()
                write_atomic(STATE / "release.json", json.dumps({**accepted, "status": "pending"}).encode(), 0o600)
                switch_release(unpacked, destination, pointers, role, offline=offline)
                remove_bundled_agents()
                write_atomic(STATE / "release.json", json.dumps({**accepted, "status": "installed"}).encode(), 0o600)
            except BaseException:
                if not offline:
                    restart_runner()
                raise
        return {"installed": True, "version": manifest["version"], "releaseKeyFingerprint": fingerprint, "role": role}
    finally:
        os.close(lock)


def remove_bundled_agents(base=None):
    """Runner packages once came with their own agents, about 2 GB."""
    base = BASE if base is None else base
    if real_directory(base / "agents"):
        shutil.rmtree(base / "agents")
    for name in ("claude-agent-acp", "claude", "codex-acp", "codex", "opencode"):
        (base / "bin" / name).unlink(missing_ok=True)


class AgentInstallError(ValueError):
    """`final` when the same list would fail the same way again."""

    def __init__(self, detail, final=True):
        super().__init__(detail)
        self.final = final


def read_member(artifact, members, name, limit):
    member = members[name]
    if member.size > limit:
        raise ValueError("Release member exceeds size limit")
    with artifact.open("rb") as incoming:
        incoming.seek(member.offset_data)
        content = incoming.read(member.size)
    if len(content) != member.size:
        raise ValueError("Truncated verified artifact")
    return content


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


def version_key(value):
    match = release.SEMVER.fullmatch(value)
    return tuple(int(part) for part in match.groups())


def real_directory(path):
    try:
        return stat.S_ISDIR(path.lstat().st_mode)
    except FileNotFoundError:
        return False


def prune(base=None):
    """Keep the current and previous release; remove older ones.

    Nothing is removed while an agent or check execution runs, or when systemctl cannot say whether one does.
    """
    base = BASE if base is None else base
    try:
        if active_executions():
            return {"skipped": "an execution is running"}
    except (OSError, ValueError, subprocess.SubprocessError):
        return {"skipped": "the execution state is unreadable"}
    releases = base / "releases"
    try:
        current = pathlib.Path(os.readlink(base / "current"))
    except OSError:
        return {"removed": []}
    if current.parent != releases or not release.SEMVER.fullmatch(current.name) or not real_directory(current):
        return {"removed": []}
    older = sorted((path for path in releases.iterdir() if release.SEMVER.fullmatch(path.name) and real_directory(path) and version_key(path.name) < version_key(current.name)), key=lambda path: version_key(path.name))
    for path in older[:-1]:
        # Why: rmtree removes links, never what they point at.
        shutil.rmtree(path)
    if older[:-1]:
        sync_directory(releases)
    return {"removed": [str(path) for path in older[:-1]]}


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
        apply_pending_configure()
        return
    parser = argparse.ArgumentParser()
    for name in ("manifest", "signature", "artifact", "release-key"):
        parser.add_argument("--" + name, required=name not in ("signature", "release-key"))
    arguments = parser.parse_args()
    docker = docker_access_choice()
    with tempfile.TemporaryDirectory(prefix="paws-release-") as temporary:
        manifest, artifact, fingerprint = release.verify_release(arguments, pathlib.Path(temporary))
        prerequisites()
        installed = install(manifest, artifact, fingerprint)
        if installed["role"] == release.ISSUE_VM:
            # Why: The installer leaves the runner service stopped, so it starts without a removed docker group.
            installed["docker"] = configure_docker_access(docker)
            installed["linger"] = configure_runner_linger()
        print(json.dumps(installed))


if __name__ == "__main__":
    main()
