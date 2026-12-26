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
AGENT_REQUEST_LIMIT = 65_536
AGENT_PACKAGE_RECORD = ".paws-packages.json"
AGENT_POLL_SECONDS = 5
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


def adopt_tree(path, uid, gid, mode, directory_mode=None, skip=frozenset(), shallow=frozenset()):
    """Give path's tree to uid:gid; paths in skip, and everything below them, are left alone. Paths in shallow are adopted without what is below them."""
    info = path.lstat()
    os.lchown(path, uid, gid)
    if stat.S_ISDIR(info.st_mode) and not stat.S_ISLNK(info.st_mode):
        os.chmod(path, mode)
        if path in shallow:
            return
        for child in path.iterdir():
            if child in skip:
                continue
            child_info = child.lstat()
            child_mode = stat.S_IMODE(child_info.st_mode)
            if directory_mode and stat.S_ISDIR(child_info.st_mode):
                child_mode = directory_mode(child_mode)
            adopt_tree(child, uid, gid, child_mode, directory_mode, skip, shallow)


def group_shared(mode):
    return (mode & 0o700) | (mode & 0o700) >> 3


def group_inherited(mode):
    return mode & ~stat.S_ISGID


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


def approved_docker_gid(groups):
    """The docker group's id when paws-runner may belong to it: a real group no other name or Paws group shares."""
    try:
        docker = grp.getgrnam(DOCKER_GROUP)
    except KeyError:
        return None
    if docker.gr_gid <= 0 or docker.gr_gid in groups.values():
        return None
    if any(group.gr_gid == docker.gr_gid and group.gr_name != DOCKER_GROUP for group in grp.getgrall()):
        return None
    return docker.gr_gid


def service_groups():
    groups = {}
    for name in ("paws-runner", "paws-agent", "paws-results", "paws-check-input"):
        try:
            groups[name] = grp.getgrnam(name).gr_gid
        except KeyError:
            pass
    return groups


STATE_DIRECTORIES = (
    ("/var/lib/paws-runner", "paws-runner", "paws-runner", 0o700),
    ("/var/lib/paws-agent", "paws-runner", "paws-agent", 0o2770),
    ("/var/lib/paws-agent-tasks", "paws-runner", "paws-agent", 0o2770),
    ("/var/lib/paws-runner-spool", "paws-runner", "paws-agent", 0o2750),
    ("/var/lib/paws-agent-results", "paws-runner", "paws-results", 0o2770),
)
POLKIT_RULE = pathlib.Path("/etc/polkit-1/rules.d/50-paws-runner.rules")
RUNNER_CONFIG = pathlib.Path("/etc/paws-runner/config.json")
SHARED_DIRECTORIES = {"/var/lib/paws-agent": group_shared, "/var/lib/paws-agent-tasks": group_shared, "/var/lib/paws-agent-results": group_inherited}
UNWALKED = frozenset(pathlib.Path("/var/lib/paws-agent", name) for name in ("work", ".cache"))
# Security: Only the agent account may chmod its state. Keep account metadata owned by paws-runner.
AGENT_STATE = (".bun", ".cache", ".claude", ".claude.json", ".codex", ".config", ".grok", ".local")


def state_directories():
    return [(path, pwd.getpwnam(owner).pw_uid, grp.getgrnam(group).gr_gid, mode) for path, owner, group, mode in STATE_DIRECTORIES]


def validate_state_directories(lstat=os.lstat):
    for path, uid, gid, mode in state_directories():
        info = lstat(path)
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != uid or info.st_gid != gid or info.st_mode & 0o7777 != mode:
            raise ValueError(f"Unsafe runner installation state directory: {path}")


def validate_identity_separation():
    accounts = {}
    for name in ("paws-runner", "paws-agent"):
        try:
            accounts[name] = pwd.getpwnam(name)
        except KeyError:
            pass
    groups = service_groups()
    identifiers = [account.pw_uid for account in accounts.values()]
    if any(identifier <= 0 for identifier in identifiers) or len(set(identifiers)) != len(identifiers) or any(identifier <= 0 for identifier in groups.values()) or len(set(groups.values())) != len(groups):
        raise ValueError("Runner service identities must be distinct")
    private_groups = {groups[name] for name in ("paws-runner", "paws-check-input") if name in groups}
    allowed_names = {"paws-runner": ("paws-runner", "paws-agent", "paws-results", "paws-check-input"), "paws-agent": ("paws-agent", "paws-results")}
    # Security: Remove Docker group membership only if this installer recorded adding it.
    docker = approved_docker_gid(groups)
    for name, account in accounts.items():
        membership = set(os.getgrouplist(name, account.pw_gid))
        if name != "paws-runner" and private_groups & membership:
            raise ValueError("Untrusted service identity belongs to a private runner group")
        allowed = {groups[group] for group in allowed_names[name] if group in groups}
        if name == "paws-runner" and docker is not None:
            allowed.add(docker)
        if not membership <= allowed:
            raise ValueError("Runner service identity has an unrelated supplemental group")


# Security: Keep agent Docker sockets isolated. Sharing the runner daemon would expose its identity keys and spool.
DOCKER_GROUP = "docker"
DOCKER_ACCESS_ENV = "PAWS_RUNNER_DOCKER_ACCESS"
DOCKER_RISK = "Members of the docker group control the Docker daemon, which runs as root: every agent and check this runner executes can then act as root on this host, and the runner's systemd hardening does not contain it."
DOCKER_PATH = "/usr/local/bin:/usr/bin:/usr/sbin:/bin:/sbin"
DOCKER_PREREQUISITES = (("rootlesskit", "rootlesskit"), ("newuidmap", "uidmap"), ("newgidmap", "uidmap"), ("slirp4netns", "slirp4netns"))
DOCKER_LAUNCHER = pathlib.Path("/usr/lib/paws-runner-package/dockerd-rootless.sh")
DOCKER_UNIT = pathlib.Path("/etc/systemd/system/paws-docker.service")
DOCKER_DATA = pathlib.Path("/var/lib/paws-runner-docker")
DOCKER_SUBORDINATE = {"uid": pathlib.Path("/etc/subuid"), "gid": pathlib.Path("/etc/subgid")}
DOCKER_SUBORDINATE_COUNT = 65536
AGENT_DOCKER_UNIT = pathlib.Path("/etc/systemd/user/paws-agent-docker.service")
AGENT_DOCKER_DATA = pathlib.Path("/var/lib/paws-agent-docker")
AGENT_DOCKER_TMPFILES = pathlib.Path("/etc/tmpfiles.d/paws-agent-docker.conf")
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


def docker_daemons():
    """The rootless daemon for each agentUser: the account it runs as, its unit, data and runtime directory."""
    return {
        "runner": {"account": "paws-runner", "unit": DOCKER_UNIT, "data": DOCKER_DATA, "runtime": "paws-docker", "serves": "runner work"},
        "paws-agent": {"account": "paws-agent", "unit": AGENT_DOCKER_UNIT, "data": AGENT_DOCKER_DATA, "runtime": "paws-agent-docker", "serves": "agent jobs as paws-agent", "manager": "user"},
    }


def docker_socket(daemon):
    return f"/run/{daemon['runtime']}/docker.sock"


def docker_unit_content(daemon):
    account, data, runtime = daemon["account"], daemon["data"], daemon["runtime"]
    user = daemon.get("manager") == "user"
    unit = f"ConditionUser={account}" if user else "Wants=network-online.target\nAfter=network-online.target"
    service = "" if user else f"User={account}\nGroup={account}\nRuntimeDirectory={runtime}\nRuntimeDirectoryMode=0700\nEnvironment=XDG_RUNTIME_DIR=/run/{runtime}\n"
    return f"""[Unit]
Description=Rootless Docker daemon for Paws {daemon['serves']}
{unit}

[Service]
Type=simple
{service}Environment=HOME={data}
Environment=PATH={DOCKER_PATH}
ExecStart={DOCKER_LAUNCHER} --data-root {data}/data --exec-root /run/{runtime}/exec --pidfile /run/{runtime}/docker.pid --host unix://{docker_socket(daemon)} --exec-opt native.cgroupdriver={"systemd" if user else "cgroupfs"}
Delegate=yes
KillMode=mixed
Restart=on-failure
RestartSec=5s
LimitNOFILE=infinity
LimitNPROC=infinity
TasksMax=infinity

[Install]
WantedBy={"default.target" if user else "multi-user.target"}
"""


# Why: Written from the host paths, before a test can point the paths elsewhere.
DOCKER_UNIT_CONTENTS = {name: docker_unit_content(daemon) for name, daemon in docker_daemons().items()}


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


def docker_report(status, message, changed=False, daemon=None, reachable=None):
    report = {"status": status, "changed": changed, "message": message}
    if daemon is not None:
        report["agentJobs"] = {"user": daemon["account"], "daemon": daemon["unit"].name, "socket": docker_socket(daemon), "reachable": reachable}
    return report


def run_tool(arguments, timeout=60):
    """Run a host tool as root; return None, or what it printed when it failed."""
    result = subprocess.run(arguments, env=release.COMMAND_ENV, stdin=subprocess.DEVNULL, capture_output=True, timeout=timeout)
    if result.returncode != 0:
        return " ".join(result.stderr.decode(errors="replace").split())[:300] or f"{pathlib.Path(arguments[0]).name} exited {result.returncode}"
    return None


def docker_probe(account, socket, tries=30):
    """What an account sees at a rootless socket, waiting up to `tries` seconds for the daemon."""
    outcome = "daemon-unavailable"
    for _ in range(tries):
        try:
            result = subprocess.run(["/usr/sbin/runuser", "--user", account, "--", "/usr/bin/env", "-i", "PATH=" + DOCKER_PATH, "LANG=C.UTF-8", "/usr/bin/python3", "-I", "-B", "-c", DOCKER_PROBE, socket], env=release.COMMAND_ENV, stdin=subprocess.DEVNULL, capture_output=True, timeout=30)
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


def user_systemctl(daemon, *arguments):
    return [SYSTEMCTL, "--user", f"--machine={daemon['account']}@", *arguments]


def remove_rootless_docker(*names):
    daemons = [docker_daemons()[name] for name in names or docker_daemons()]
    present = [unit for unit in (daemon["unit"] for daemon in daemons if daemon.get("manager") != "user") if unit.exists() or unit.is_symlink()]
    for unit in present:
        run_tool([SYSTEMCTL, "disable", "--now", "--", unit.name])
        unit.unlink()
    if present:
        release.command([SYSTEMCTL, "daemon-reload"])
    users = [daemon for daemon in daemons if daemon.get("manager") == "user" and (daemon["unit"].exists() or daemon["unit"].is_symlink())]
    for daemon in users:
        run_tool(user_systemctl(daemon, "stop", "--", daemon["unit"].name))
        run_tool([SYSTEMCTL, "--global", "disable", "--", daemon["unit"].name])
        daemon["unit"].unlink()
        AGENT_DOCKER_TMPFILES.unlink(missing_ok=True)
    return bool(present or users)


def start_user_docker(daemon, owner, content):
    """Run a daemon as a user unit: the delegate drop-in, its socket directory, linger, then the unit. Returns (files changed, failure)."""
    name, account = daemon["unit"].name, daemon["account"]
    delegate = write_if_changed(USER_DELEGATE, USER_DELEGATE_CONTENT)
    directory = write_if_changed(AGENT_DOCKER_TMPFILES, f"d /run/{daemon['runtime']} 0700 {account} {account} -\n")
    unit = write_if_changed(daemon["unit"], content)
    if delegate:
        release.command([SYSTEMCTL, "daemon-reload"])
    steps = [
        ([TMPFILES, "--create", str(AGENT_DOCKER_TMPFILES)], 60),
        ([LOGINCTL, "enable-linger", account], 60),
        ([SYSTEMCTL, "restart" if delegate else "start", "--", f"user@{owner.pw_uid}.service"], 120),
        (user_systemctl(daemon, "start", "--", "dbus.socket"), 60),
        ([SYSTEMCTL, "--global", "enable", "--", name], 60),
        *([(user_systemctl(daemon, "daemon-reload"), 60)] if unit else []),
        (user_systemctl(daemon, "restart" if unit or delegate else "start", "--", name), 120),
    ]
    for arguments, timeout in steps:
        failure = run_tool(arguments, timeout=timeout)
        if failure is not None:
            return delegate or directory or unit, failure
    return delegate or directory or unit, None


def rootless_docker(choice, agent_user=None):
    """Set up, keep or remove the rootless Docker daemon for agent jobs.

    `grant` sets up the daemon of the account agents run as (agentUser, read from the host config
    when not given) when Docker Engine and its rootless tools are installed, and removes the other
    account's; `deny`, or a host without Docker Engine, removes both. Without a choice an existing
    setup is kept and refreshed. Runs as root after the service identities exist. It never installs a package.
    """
    # Why: An unreadable config is the runner's to report; agents then run as the default, paws-agent.
    served, unserved = ("runner", "paws-agent") if (agent_user or configured_agent_user(RUNNER_CONFIG)) == "runner" else ("paws-agent", "runner")
    daemon, other = docker_daemons()[served], docker_daemons()[unserved]["unit"]
    account, unit, socket = daemon["account"], daemon["unit"], docker_socket(daemon)
    logs = f"journalctl _SYSTEMD_USER_UNIT={unit.name}" if daemon.get("manager") == "user" else f"journalctl -u {unit.name}"
    try:
        owner = pwd.getpwnam(account)
    except KeyError:
        return docker_report("missing-account", f"The {account} service account does not exist; install the runner package first.")
    configured = unit.exists() or other.exists()
    if shutil.which("dockerd", path=DOCKER_PATH) is None:
        removed = remove_rootless_docker()
        return docker_report("absent", "Docker Engine is not installed" + ("; removed the rootless Docker daemon for agent jobs." if removed else "; nothing changed."), removed)
    if choice == "deny" or choice is None and not configured:
        removed = remove_rootless_docker()
        intro = "Docker access was declined" if choice == "deny" else "Agent jobs cannot use Docker"
        done = "removed the rootless Docker daemon for agent jobs; its images and data stay" if removed else "nothing changed"
        return docker_report("declined" if choice == "deny" else "opt-in-required", f"{intro}; {done}. To give agent jobs a rootless Docker daemon of their own: sudo {DOCKER_ACCESS_ENV}=grant dpkg-reconfigure paws-runner", removed)
    missing = sorted({package for command, package in DOCKER_PREREQUISITES if shutil.which(command, path=DOCKER_PATH) is None} | ({"dbus-user-session"} if daemon.get("manager") == "user" and not DOCKER_USER_BUS.exists() else set()))
    if missing:
        return docker_report("missing-prerequisites", f"Rootless Docker for agent jobs needs {', '.join(missing)}; nothing changed. Install them (sudo apt-get install {' '.join(missing)}), then reconfigure the runner.")
    try:
        launcher = release.read_regular(DOCKER_LAUNCHER, 1_048_576)
    except FileNotFoundError:
        launcher = None
    if launcher is None or hashlib.sha256(launcher).hexdigest() != release.DOCKERD_ROOTLESS_SHA256:
        return docker_report("missing-launcher", f"{DOCKER_LAUNCHER} is missing or not the launcher this package ships; nothing changed. Reinstall the paws-runner package.")
    # Why: Agents that now run as another account never keep the earlier account's daemon.
    changed = remove_rootless_docker(unserved)
    changed = bool(add_subordinate_ids(account)) or changed
    changed = docker_data_directory(owner, daemon["data"]) or changed
    if daemon.get("manager") == "user":
        files, failure = start_user_docker(daemon, owner, DOCKER_UNIT_CONTENTS[served])
    elif files := write_if_changed(unit, DOCKER_UNIT_CONTENTS[served]):
        release.command([SYSTEMCTL, "daemon-reload"])
        failure = run_tool([SYSTEMCTL, "enable", "--", unit.name]) or run_tool([SYSTEMCTL, "restart", "--", unit.name], timeout=120)
    else:
        failure = run_tool([SYSTEMCTL, "enable", "--now", "--", unit.name], timeout=120)
    changed = changed or files
    if failure is not None:
        return docker_report("start-failed", f"Could not start {unit.name}: {failure}. Check {logs}; agent jobs cannot use Docker until it runs.", changed, daemon, False)
    probe = docker_probe(account, socket)
    # Why: The other account must not reach it: paws-runner never drives paws-agent's containers, nor the reverse.
    stranger = docker_daemons()[unserved]["account"]
    if probe in ("ready", "no-cgroups") and docker_probe(stranger, socket, tries=1) != "permission-denied":
        return docker_report("not-isolated", f"{stranger} can open {socket}, which only {account} may. Check the mode of /run/{daemon['runtime']} and {logs} before relying on the agentUser isolation.", changed, daemon, True)
    if probe == "ready":
        return docker_report("granted" if changed else "ready", ("Set up" if changed else "Kept") + f" a rootless Docker daemon for agent jobs ({unit.name}, running as {account} at {socket}); new agent jobs get DOCKER_HOST for it.", changed, daemon, True)
    if probe == "no-cgroups":
        return docker_report("no-cgroups", no_cgroups_message(daemon), changed, daemon, True)
    if probe == "daemon-unavailable":
        return docker_report("daemon-unavailable", f"{unit.name} is enabled, but the daemon at {socket} did not answer. Check {logs}; agent jobs cannot use Docker until it does.", changed, daemon, False)
    return docker_report(probe, f"{unit.name} is enabled, but {account} could not use the daemon at {socket} ({probe}). Check {logs}.", changed, daemon, False)


def no_cgroups_message(daemon):
    return f"{daemon['unit'].name} answers at {docker_socket(daemon)}, but its CgroupDriver is none: containers get no memory, CPU or pids limits and kind cannot start. Rootless Docker gets cgroups only from {daemon['account']}'s systemd user manager (linger, dbus-user-session, the systemd cgroup driver, and user@.service delegating cpu cpuset io memory pids); reconfigure the runner with sudo {DOCKER_ACCESS_ENV}=grant dpkg-reconfigure paws-runner."


def docker_check():
    """`install.py docker-check`: whether the account agents run as reaches its daemon now, and whether that daemon has cgroups. It changes nothing."""
    daemon = docker_daemons()["runner" if configured_agent_user(RUNNER_CONFIG) == "runner" else "paws-agent"]
    probe = docker_probe(daemon["account"], docker_socket(daemon), tries=1)
    if probe == "no-cgroups":
        return docker_report(probe, no_cgroups_message(daemon), daemon=daemon, reachable=True)
    if probe == "ready":
        return docker_report(probe, f"{daemon['account']} reaches {daemon['unit'].name} at {docker_socket(daemon)}, and its containers get cgroups.", daemon=daemon, reachable=True)
    return docker_report(probe, f"{daemon['account']} could not use the daemon at {docker_socket(daemon)} ({probe}).", daemon=daemon, reachable=False)


def agent_linger(agent_user=None):
    served, unserved = ("paws-runner", "paws-agent") if (agent_user or configured_agent_user(RUNNER_CONFIG)) == "runner" else ("paws-agent", "paws-runner")
    try:
        pwd.getpwnam(served)
    except KeyError:
        return docker_report("missing-account", f"The {served} service account does not exist; install the runner package first.")
    changed = False
    if (LINGER / unserved).exists():
        failure = run_tool([LOGINCTL, "disable-linger", unserved])
        if failure is not None:
            return docker_report("disable-failed", f"Could not turn off linger for {unserved}: {failure}. Turn it off with loginctl disable-linger {unserved}.")
        changed = True
    if not (LINGER / served).exists():
        failure = run_tool([LOGINCTL, "enable-linger", served], timeout=120)
        if failure is not None:
            return docker_report("enable-failed", f"Could not turn on linger for {served}: {failure}. Sandboxed helper turns cannot start until {served} has a systemd user manager: run loginctl enable-linger {served}.", changed)
        changed = True
    return docker_report("enabled", ("Turned on" if changed else "Kept") + f" linger for {served}, so its systemd user manager runs and sandboxed helper turns can start.", changed)


def configure_agent_linger():
    try:
        report = agent_linger()
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        report = docker_report("check-failed", f"Could not set up linger for the agent account: {' '.join(str(error).split())[:300]}. Sandboxed helper turns may not start; reconfigure the runner to try again.")
    print("Agent user manager: " + report["message"], file=sys.stderr)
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
    validate_identity_separation()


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
    return release.command(["/usr/bin/systemctl", "list-units", "--all", "--state=active,activating,deactivating", "--no-legend", "--no-pager", "--plain", "paws-agent@*.service", "paws-agent-sweep@*.service", "paws-check@*.service", "paws-check-witness@*.service"]).strip()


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
            sleep(AGENT_POLL_SECONDS)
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


def default_agent_user(path=RUNNER_CONFIG):
    """Add `"agentUser": "paws-agent"` to the host config when it names no agent user; an explicit value stays.

    A host without a config yet gets none here: the enrollment command writes it after the package,
    and the runner reads a missing key as "paws-agent". Returns whether the file changed.
    """
    try:
        info = os.lstat(path)
        config = json.loads(release.read_regular(path, 65536))
    except (OSError, ValueError):
        # Why: Missing, or unreadable: the runner reports a bad config itself, and the install leaves it.
        return False
    if not isinstance(config, dict) or "agentUser" in config:
        return False
    write_atomic(path, (json.dumps({**config, "agentUser": "paws-agent"}) + "\n").encode(), stat.S_IMODE(info.st_mode), (info.st_uid, info.st_gid))
    return True


def configured_agent_user(path=RUNNER_CONFIG):
    """The user agents run as: the host config's agentUser, "paws-agent" when it names none, None when it is unreadable."""
    try:
        config = json.loads(release.read_regular(path, 65536))
    except FileNotFoundError:
        return "paws-agent"
    except (OSError, ValueError):
        return None
    return config.get("agentUser", "paws-agent") if isinstance(config, dict) else None


def agent_state_to_hand_over(home, config=RUNNER_CONFIG):
    """Each agent's state in the agent home and its account homes when agents run as paws-agent, else none. Links are not followed."""
    if configured_agent_user(config) != "paws-agent":
        return frozenset()
    homes = [home]
    accounts = home / ".paws-accounts"
    with contextlib.suppress(FileNotFoundError):
        if stat.S_ISDIR(accounts.lstat().st_mode):
            homes += [child for child in sorted(accounts.iterdir()) if stat.S_ISDIR(child.lstat().st_mode)]
    return frozenset(base / name for base in homes for name in AGENT_STATE)


def hand_over_agent_state(paths, uid, gid, lstat=os.lstat, lchown=os.lchown):
    """Give each path's tree to uid:gid. Modes stay as they are, and links are changed, never followed.

    Returns how many entries changed owner, so a second run returns 0.
    """
    changed = 0
    pending = sorted(paths)
    while pending:
        path = pending.pop()
        try:
            info = lstat(path)
        except FileNotFoundError:
            continue
        if (info.st_uid, info.st_gid) != (uid, gid):
            lchown(path, uid, gid)
            changed += 1
        if stat.S_ISDIR(info.st_mode):
            pending += [path / name for name in sorted(os.listdir(path))]
    return changed


def switch_release(unpacked, destination, pointers, offline=False):
    """With the runner stopped: put the units, accounts and runtime pointers in place, then point `current` at destination."""
    root_directory(BASE / "bin")
    for name, target in pointers.items():
        pointer = BASE / "bin" / name
        if not pointer.is_symlink():
            pointer.symlink_to(target)
            sync_directory(pointer.parent)
    assets = unpacked / "deploy/linux"
    deployed_assets = destination / "deploy/linux"
    root_directory(deployed_assets)
    for name in sorted(release.ASSETS):
        target = asset_target(name)
        if target is not None:
            write_atomic(target, (assets / name).read_bytes(), 0o644)
    release.command(["/usr/bin/systemd-sysusers", "/etc/sysusers.d/paws-runner.conf"])
    release.command(["/usr/bin/systemd-tmpfiles", "--create", "/etc/tmpfiles.d/paws-runner.conf"])
    root_directory(pathlib.Path("/etc/paws-runner"))
    default_agent_user()
    # Why: With agents as paws-agent their state is handed to paws-agent below; adopting it would take it back.
    agent_state = agent_state_to_hand_over(pathlib.Path("/var/lib/paws-agent"))
    for path, uid, gid, mode in state_directories():
        if path in SHARED_DIRECTORIES:
            adopt_tree(pathlib.Path(path), uid, gid, mode, SHARED_DIRECTORIES[path], agent_state, UNWALKED)
    shutil.rmtree("/var/lib/paws-runner-members", ignore_errors=True)
    validate_identity_separation()
    runner = pwd.getpwnam("paws-runner")
    agent = pwd.getpwnam("paws-agent")
    runner_group = grp.getgrnam("paws-runner")
    agent_group = grp.getgrnam("paws-agent")
    results_group = grp.getgrnam("paws-results")
    if runner.pw_uid <= 0 or agent.pw_uid <= 0 or runner.pw_uid == agent.pw_uid or runner.pw_gid != runner_group.gr_gid or agent.pw_gid != agent_group.gr_gid or runner.pw_gid == agent.pw_gid or runner.pw_shell != "/usr/sbin/nologin" or agent.pw_shell != "/usr/sbin/nologin" or runner.pw_dir != "/var/lib/paws-runner" or agent.pw_dir != "/var/lib/paws-agent" or "paws-agent" in runner_group.gr_mem:
        raise ValueError("Unsafe runner service identities")
    validate_state_directories()
    if "paws-runner" not in agent_group.gr_mem or not {"paws-runner", "paws-agent"} <= set(results_group.gr_mem):
        raise ValueError("Unsafe runner service identities")
    hand_over_agent_state(agent_state, agent.pw_uid, agent.pw_gid)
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
    retired = ("paws-runner-broker.socket", "paws-runner-broker.service", "paws-check@.service", "paws-check-witness@.service")
    present = [name for name in retired if pathlib.Path("/etc/systemd/system", name).exists()]
    if present:
        if "paws-runner-broker.socket" in present:
            release.command(["/usr/bin/systemctl", "disable", "--now", "--", "paws-runner-broker.socket"])
        stop = [name for name in present if "@" not in name and name != "paws-runner-broker.socket"]
        if stop:
            release.command(["/usr/bin/systemctl", "stop", "--", *stop])
        for name in present:
            pathlib.Path("/etc/systemd/system", name).unlink()
        release.command(["/usr/bin/systemctl", "daemon-reload"])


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


def process_tmp_references(root, proc):
    held = set()
    for process in proc.iterdir():
        if not process.name.isdecimal():
            continue
        links = [process / "cwd"]
        with contextlib.suppress(FileNotFoundError, ProcessLookupError):
            links.extend((process / "fd").iterdir())
        for link in links:
            try:
                target = os.readlink(link)
            except (FileNotFoundError, ProcessLookupError):
                continue
            for path in {target, target.removesuffix(" (deleted)")}:
                parts = pathlib.Path(path).parts
                depth = len(root.parts)
                if parts[:depth] == root.parts and len(parts) > depth:
                    held.add(parts[depth])
    return held


def directory_mount(fd):
    with open(f"/proc/self/fdinfo/{fd}") as info:
        for line in info:
            if line.startswith("mnt_id:"):
                return line.split()[1]
    raise OSError("Could not identify temporary directory mount")


def remove_agent_tmp(parent, name, info, device, mount, uid, totals):
    if info.st_dev != device or info.st_uid != uid:
        raise OSError("Temporary entry has a different device or owner")
    if stat.S_ISDIR(info.st_mode):
        fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
        try:
            opened = os.fstat(fd)
            if (not os.path.samestat(info, opened) or info.st_ctime_ns != opened.st_ctime_ns
                    or directory_mount(fd) != mount):
                raise OSError("Temporary directory changed or is a mount point")
            for child in os.listdir(fd):
                child_info = os.stat(child, dir_fd=fd, follow_symlinks=False)
                remove_agent_tmp(fd, child, child_info, device, mount, uid, totals)
            if not os.path.samestat(info, os.stat(name, dir_fd=parent, follow_symlinks=False)):
                raise OSError("Temporary directory changed during cleanup")
            os.rmdir(name, dir_fd=parent)
        finally:
            os.close(fd)
    else:
        current = os.stat(name, dir_fd=parent, follow_symlinks=False)
        if not os.path.samestat(info, current) or current.st_ctime_ns != info.st_ctime_ns:
            raise OSError("Temporary entry changed during cleanup")
        os.unlink(name, dir_fd=parent)
        totals["bytes"] += info.st_size


def cleanup_agent_tmp(roots=(pathlib.Path("/tmp"), pathlib.Path("/var/tmp")),
                      owner=pwd.getpwnam, proc=pathlib.Path("/proc")):
    totals = {"event": "agent_tmp_cleanup", "removed": 0, "skipped": 0, "bytes": 0}
    cutoff = time.time() - 6 * 3600
    try:
        uid = owner("paws-agent").pw_uid
    except KeyError:
        uid = None
    for root in roots:
        if uid is None:
            break
        try:
            parent = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        except OSError:
            continue
        try:
            names = os.listdir(parent)
            try:
                held = process_tmp_references(root, proc)
                device, mount = os.fstat(parent).st_dev, directory_mount(parent)
            except OSError:
                totals["skipped"] += len(names)
                continue
            for name in names:
                try:
                    info = os.stat(name, dir_fd=parent, follow_symlinks=False)
                    if info.st_uid == uid and info.st_mtime <= cutoff and name not in held:
                        remove_agent_tmp(parent, name, info, device, mount, uid, totals)
                        totals["removed"] += 1
                        continue
                except (OSError, RecursionError):
                    pass
                totals["skipped"] += 1
        finally:
            os.close(parent)
    print(json.dumps(totals), file=sys.stderr)


def install(manifest, artifact, fingerprint, reinstall=False, prepare=lambda: None, journal=None, defer=None, offline=False):
    """Put the release in place beside the running one and run `prepare`, then stop the runner and switch `current`.

    Anything that fails before the stop leaves the runner running on the release it had. Returns what
    was installed and what `prepare` returned; the caller starts the runner again.
    """
    journal = journal or Journal()
    prerequisites()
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
            journal.start("agents")
            prepared = prepare()
            journal.end("agents")
            if defer is not None and active_executions():
                return defer(), prepared
            if not offline:
                cleanup_agent_tmp()
            journal.start("stop-to-start")
            try:
                if not offline:
                    stop_for_install()
                write_atomic(STATE / "release.json", json.dumps({**accepted, "status": "pending"}).encode(), 0o600)
                switch_release(unpacked, destination, pointers, offline=offline)
                write_atomic(STATE / "release.json", json.dumps({**accepted, "status": "installed"}).encode(), 0o600)
            except BaseException:
                if not offline:
                    restart_runner()
                raise
        login_prefix = "/usr/sbin/runuser --user paws-runner -- /usr/bin/env -i --chdir=/var/lib/paws-agent HOME=/var/lib/paws-agent PATH=/opt/paws-runner/bin:/usr/bin:/bin LANG=C "
        login_commands = {"claude": login_prefix + "/opt/paws-runner/bin/claude auth login", "codex": login_prefix + "/opt/paws-runner/bin/codex login --device-auth"}
        return {"installed": True, "version": manifest["version"], "releaseKeyFingerprint": fingerprint, "providerLoginCommands": login_commands}, prepared
    finally:
        os.close(lock)


class AgentInstallError(ValueError):
    def __init__(self, agent, version, detail):
        super().__init__(f"Coding agent {agent} {version} was not installed: {detail}")
        self.agent = agent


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


def agent_folder(base, agent, plugin=False):
    """Where an agent's versions live. A plugin agent's are apart, so removing a plugin never touches a built-in."""
    return base / ("agents" if agent in release.AGENT_PACKAGES and not plugin else "plugin-agents") / agent


PROGRAM_LINK = ".paws-program"
NODE_SHEBANG = re.compile(rb"#!(?:/usr/bin/env node|/usr/(?:local/)?bin/node)[ \t]*\r?\Z")


START_RECORD = ".paws-start.json"


def program_target(program):
    return f"node_modules/{program['package']}/{program['command']}"


def check_program(agent, version, root, program):
    """The plugin's command is a regular file inside its own package: a node script or an ELF executable, never a shell script."""
    package = root / "node_modules" / program["package"]
    try:
        path = (package / program["command"]).resolve(strict=True)
        inside = not package.is_symlink() and path.is_relative_to(package.resolve(strict=True)) and path.is_file()
    except OSError:
        inside = False
    if not inside:
        raise AgentInstallError(agent, version, f"{program['command']} is not a file inside {program['package']}")
    first = release.read_regular(path, 536_870_912).split(b"\n", 1)[0]
    # Security: Without a shebang only an ELF binary may run; /bin/sh would interpret any other text after exec fails.
    if not (NODE_SHEBANG.fullmatch(first) or first.startswith(b"\x7fELF") and path.stat().st_mode & 0o111):
        raise AgentInstallError(agent, version, f"{program['command']} is neither a node script nor an executable")
    link = root / PROGRAM_LINK
    if (link.is_symlink() or link.exists()) and (not link.is_symlink() or os.readlink(link) != program_target(program)):
        raise AgentInstallError(agent, version, f"this version is installed with another program than {program['command']}; send a new version")


def start_checksums(root, review):
    """The sha256 of each file a launcher starts, so a version folder that changed after its install is noticed."""
    sums = {}
    for role, link in (("adapter", PROGRAM_LINK), ("review", ".paws-review"))[:2 if review else 1]:
        path = (root / link).resolve(strict=True)
        if not path.is_relative_to(root.resolve(strict=True)):
            raise ValueError("A start file is outside its version folder")
        digest = hashlib.sha256()
        with open(path, "rb") as source:
            script = source.read(2) == b"#!"
            source.seek(0)
            while chunk := source.read(1_048_576):
                digest.update(chunk)
        if not script and not path.stat().st_mode & 0o111:
            raise ValueError("A start file is not executable")
        sums[role] = digest.hexdigest()
    return sums


def recorded_start(root, review):
    """The start files' checksums from the install, or None when a file is missing or differs."""
    try:
        recorded = json.loads(release.read_regular(root / START_RECORD, 4096))
        return recorded if recorded == start_checksums(root, review) else None
    except (OSError, ValueError):
        return None


def program_in_place(base, request, state):
    """Whether everything a finished plugin install put on disk is still there and unchanged."""
    agent = request["agent"]
    folder = agent_folder(base, agent, True)
    revision = request.get("implementation", request)["version"]
    review = "review" in (state.get("start") or {})
    launchers = [base / "plugin-bin" / agent, *([base / "plugin-review-bin" / agent] if review else [])]
    start = recorded_start(folder / revision, review)
    return start is not None and start == state.get("start") and current_agent_version(folder) == revision and all(os.access(path, os.X_OK) for path in launchers)


def check_agent_tree(agent, entry, root, plugin=False):
    """The staged install holds exactly the pinned packages, nothing links out, and every launcher target is the expected kind."""
    pinned = {item["path"]: item for item in entry["packages"]}
    modules = root / "node_modules"
    for current, directories, files in os.walk(root, followlinks=False):
        current = pathlib.Path(current)
        for name in [*directories, *files]:
            path = current / name
            if path.is_symlink():
                target = (path.parent / os.readlink(path)).resolve(strict=False)
                if not target.is_relative_to(root.resolve()):
                    raise AgentInstallError(agent, entry["version"], f"{path.relative_to(root)} links outside the agent folder")
            elif not (path.is_dir() or path.is_file()):
                raise AgentInstallError(agent, entry["version"], f"{path.relative_to(root)} is not a regular file")
        if current.is_relative_to(modules) and current != modules and package_root(current.relative_to(modules).parts):
            key = installed_package_path(current.relative_to(modules).as_posix())
            item = pinned.get(key)
            try:
                version = json.loads(release.read_regular(current / "package.json", 16_777_216)).get("version")
            except (OSError, ValueError, AttributeError):
                version = None
            if item is None or version != item["version"]:
                raise AgentInstallError(agent, entry["version"], f"{key} is not a pinned package")
    if plugin:
        return
    for name, (owner, target, script) in release.PROVIDER_EXECUTABLES.items():
        if owner != agent:
            continue
        path = root / target
        if path.is_symlink() or not path.is_file():
            raise AgentInstallError(agent, entry["version"], f"{target} is missing")
        first = release.read_regular(path, 536_870_912).split(b"\n", 1)[0]
        node = first.startswith(b"#!") and b"node" in first
        if node != script or not script and not path.stat().st_mode & 0o111:
            raise AgentInstallError(agent, entry["version"], f"{target} is not the expected {'node script' if script else 'executable'}")
    for target in release.AGENT_NATIVE.get(agent, ()):
        path = root / target
        if path.is_symlink() or not path.is_file() or not path.stat().st_mode & 0o111:
            raise AgentInstallError(agent, entry["version"], f"{target} is missing or not executable")


def trim_agent_tree(agent, root):
    """Remove what no runner session uses: Codex's voice host and the musl builds a glibc host never loads."""
    for target in release.AGENT_DROPPED.get(agent, ()):
        shutil.rmtree(root / target, ignore_errors=True)
    if agent not in release.AGENT_PACKAGES:
        return
    modules = root / "node_modules"
    for current, directories, _ in os.walk(modules, followlinks=False):
        for name in list(directories):
            path = pathlib.Path(current) / name
            # Why: Only whole packages: Codex keeps its own native build under vendor/<triple>-linux-musl.
            if name.endswith("-musl") and not path.is_symlink() and package_root(path.relative_to(modules).parts):
                shutil.rmtree(pathlib.Path(current) / name)
                directories.remove(name)
    for link in (modules / ".bin").glob("*") if (modules / ".bin").is_dir() else ():
        if link.is_symlink() and not link.exists():
            link.unlink()


def normalize_modes(root):
    for current, directories, files in os.walk(root, followlinks=False):
        os.chmod(current, 0o755)
        for name in files:
            path = pathlib.Path(current) / name
            if not path.is_symlink():
                os.chmod(path, 0o755 if path.stat().st_mode & 0o111 else 0o644)
    for current, _, _ in os.walk(root, topdown=False, followlinks=False):
        sync_directory(current)


def install_agent_version(agent, entry, bun, base=BASE, registry=DEFAULT_REGISTRY, program=None, roles=None, folder=None):
    """Install one agent version into base/agents/<agent>/<version>. An installed version is never changed."""
    version = entry["version"]
    folder = folder or agent_folder(base, agent, program is not None)
    root_directory(folder)
    destination = folder / (roles["adapter"]["implementation"]["version"] if roles else version)
    if destination.is_symlink() or destination.exists() and not destination.is_dir():
        raise AgentInstallError(agent, version, "the version folder is not a directory")
    if destination.is_dir():
        return destination
    # Why: Callers hold the agent lock, so a staging folder left here is from an install that was killed.
    for stale in [*folder.glob(".install-*"), *folder.glob(".home-*")]:
        if stale.is_dir() and not stale.is_symlink():
            shutil.rmtree(stale)
    staging = pathlib.Path(tempfile.mkdtemp(prefix=f".install-{version}-", dir=folder))
    home = pathlib.Path(tempfile.mkdtemp(prefix=".home-", dir=folder))
    try:
        (staging / "package.json").write_text(json.dumps(release.agent_package_json(agent, version, entry["package"])))
        (staging / "bun.lock").write_text(json.dumps(entry["lockfile"], indent=2) + "\n")
        completed = subprocess.run(
            [str(bun), "install", "--frozen-lockfile", "--ignore-scripts", "--production", "--linker=hoisted", "--backend=copyfile", "--no-progress"],
            cwd=staging,
            env={**release.COMMAND_ENV, "HOME": str(home), "BUN_INSTALL_CACHE_DIR": str(home / "cache"), "BUN_CONFIG_REGISTRY": registry},
            stdin=subprocess.DEVNULL,
            capture_output=True,
            timeout=1800,
        )
        if completed.returncode != 0:
            detail = " ".join(completed.stderr.decode(errors="replace").splitlines()[-6:])[:600] or f"bun install exited {completed.returncode}"
            raise AgentInstallError(agent, version, detail)
        check_agent_tree(agent, entry, staging, program is not None)
        if program is not None:
            check_program(agent, version, staging, program)
            # Invariant: Each version names its own program, so the launcher never pairs a new command with an old folder.
            os.symlink(program_target(program), staging / PROGRAM_LINK)
        (staging / AGENT_PACKAGE_RECORD).write_text(json.dumps(entry["packages"], sort_keys=True))
        if roles:
            install_review(roles, staging, bun, base, registry)
        if program is not None:
            (staging / START_RECORD).write_text(json.dumps(start_checksums(staging, bool(roles and "review" in roles)), sort_keys=True))
        if program is None or roles:
            trim_agent_tree(agent, staging)
        normalize_modes(staging)
        os.rename(staging, destination)
        sync_directory(folder)
        return destination
    except subprocess.TimeoutExpired as error:
        raise AgentInstallError(agent, version, "bun install timed out") from error
    finally:
        shutil.rmtree(staging, ignore_errors=True)
        shutil.rmtree(home, ignore_errors=True)


def install_agents(manifest, bun, base=BASE, registry=DEFAULT_REGISTRY):
    """Install every pinned agent version beside the ones already there. Nothing switches until all succeed."""
    for agent in sorted(manifest["agents"]):
        install_agent_version(agent, manifest["agents"][agent], bun, base, registry)
    return manifest


def held(path):
    """True while a launcher's shared lock on the version folder is open."""
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except FileNotFoundError:
        return False
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return False
    except BlockingIOError:
        return True
    finally:
        os.close(descriptor)


def switch_current(folder, version):
    """Point folder/current at version once no session holds the version it points at now."""
    current = folder / "current"
    if current.exists() and not current.is_symlink():
        raise ValueError(f"Unsafe agent pointer: {current}")
    if current.is_symlink():
        previous = os.readlink(current)
        if previous == version:
            return "installed"
        if "/" in previous or previous in ("", ".", ".."):
            raise ValueError(f"Unsafe agent pointer: {current}")
        old = folder / previous
        try:
            descriptor = os.open(old, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        except FileNotFoundError:
            descriptor = None
        try:
            if descriptor is not None:
                try:
                    fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    return "waiting"
            replace_link(current, version)
        finally:
            if descriptor is not None:
                os.close(descriptor)
    else:
        replace_link(current, version)
    return "installed"


def replace_link(path, target):
    pending = path.with_name(".current-pending")
    pending.unlink(missing_ok=True)
    pending.symlink_to(target)
    os.replace(pending, path)
    sync_directory(path.parent)


def activate_agents(manifest, base=BASE):
    """Write the provider launchers and move each agent's current pointer to its pinned version, unless it already points at a newer one."""
    statuses = {}
    for name in sorted(release.PROVIDER_EXECUTABLES):
        write_atomic(base / "bin" / name, release.agent_launcher(name, str(base)), 0o755)
    for agent, entry in sorted(manifest["agents"].items()):
        folder = base / "agents" / agent
        if not (folder / entry["version"]).is_dir():
            raise AgentInstallError(agent, entry["version"], "the version folder is missing")
        active = current_agent_version(folder)
        if active is not None and (folder / active).is_dir() and newer(active, entry["version"]):
            statuses[agent] = {"version": active, "status": "kept"}
            continue
        statuses[agent] = {"version": entry["version"], "status": switch_current(folder, entry["version"])}
    return statuses


def version_key(value):
    match = release.EXACT_VERSION.fullmatch(value)
    core = tuple(int(part) for part in match.groups())
    return core + ((0,) if "-" in value else (1,))


def newer(version, than):
    """Whether one exact version sorts after another; a pre-release sorts before its release."""
    return version_key(version) > version_key(than)


def real_directory(path):
    try:
        return stat.S_ISDIR(path.lstat().st_mode)
    except FileNotFoundError:
        return False


def prune_versions(folder, current):
    """Remove the version folders older than the newest one before `current`, skipping any a launcher holds."""
    if not real_directory(folder) or not real_directory(folder / current):
        return []
    older = sorted((path.name for path in folder.iterdir() if release.EXACT_VERSION.fullmatch(path.name) and real_directory(path) and newer(current, path.name)), key=version_key)
    removed = []
    for name in older[:-1]:
        if held(folder / name):
            continue
        # Why: rmtree removes links, never what they point at.
        shutil.rmtree(folder / name)
        removed.append(str(folder / name))
    if removed:
        sync_directory(folder)
    return removed


def prune(base=None):
    """Keep the current and previous release and agent version; remove older ones.

    Nothing is removed while an agent or check execution runs, or when systemctl cannot say whether one does.
    """
    base = BASE if base is None else base
    try:
        if active_executions():
            return {"skipped": "an execution is running"}
    except (OSError, ValueError, subprocess.SubprocessError):
        return {"skipped": "the execution state is unreadable"}
    removed = []
    releases = base / "releases"
    try:
        target = pathlib.Path(os.readlink(base / "current"))
    except OSError:
        target = None
    if target is not None and target.parent == releases and release.SEMVER.fullmatch(target.name):
        removed += prune_versions(releases, target.name)
    lock = lock_agents()
    try:
        for agents in (base / "agents", base / "plugin-agents"):
            for folder in sorted(agents.iterdir()) if real_directory(agents) else ():
                active = current_agent_version(folder) if real_directory(folder) else None
                if active is not None:
                    removed += prune_versions(folder, active)
    finally:
        os.close(lock)
    return {"removed": removed}


def prepare_agents(artifact, base=BASE, registry=DEFAULT_REGISTRY):
    """Install the release's pinned agents with the release's own Bun, before the release is put in place."""
    members = release.inspect_archive(artifact)
    manifest = release.parse_agent_manifest(read_member(artifact, members, "deploy/linux/agents.json", release.AGENT_MANIFEST_LIMIT))
    lock = lock_agents()
    try:
        with tempfile.TemporaryDirectory(prefix="agents-bun-", dir=STATE) as temporary:
            bun = pathlib.Path(temporary) / "bun"
            with bun.open("xb") as stream:
                stream.write(read_member(artifact, members, "bin/bun", 536_870_912))
            bun.chmod(0o700)
            if release.command([str(bun), "--version"]).decode().strip() != release.BUN_VERSION:
                raise ValueError("Packaged Bun does not match the pinned runtime")
            return install_agents(manifest, bun, base, registry)
    finally:
        os.close(lock)


def finish_agents(manifest, base=BASE):
    lock = lock_agents()
    try:
        return activate_agents(manifest, base)
    finally:
        os.close(lock)


def agents_from_current(base=BASE):
    """Install and activate the agents pinned by the installed release, for example after a waiting switch."""
    prerequisites()
    manifest = release.parse_agent_manifest(release.read_regular(base / "current/deploy/linux/agents.json", release.AGENT_MANIFEST_LIMIT))
    lock = lock_agents()
    try:
        install_agents(manifest, base / "bin/bun", base)
        return activate_agents(manifest, base)
    finally:
        os.close(lock)


def current_agent_version(folder):
    """The version folder/current points at, or None."""
    current = folder / "current"
    if not current.is_symlink():
        return None
    target = os.readlink(current)
    return target if release.EXACT_VERSION.fullmatch(target) else None


def holders(path, locks=pathlib.Path("/proc/locks")):
    """How many sessions hold a shared flock on the version folder: one per launcher, inherited by what it starts."""
    try:
        info = os.stat(path)
        lines = locks.read_text().splitlines()
    except OSError:
        return 0
    wanted = (os.major(info.st_dev), os.minor(info.st_dev), info.st_ino)
    count = 0
    for line in lines:
        # Why: "1: FLOCK  ADVISORY  READ  1234 fd:01:5678 0 EOF"; a blocked request reads "1: -> FLOCK ...".
        fields = line.split()
        if len(fields) < 6 or fields[1] != "FLOCK" or fields[3] != "READ":
            continue
        try:
            major, minor, inode = fields[5].split(":")
            key = (int(major, 16), int(minor, 16), int(inode))
        except ValueError:
            continue
        if key == wanted:
            count += 1
    return count


def read_agent_requests(path=AGENT_REQUESTS):
    """The requests the runner forwarded from Paws, or [] when there are none."""
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return []
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode) or info.st_size > AGENT_REQUEST_LIMIT:
            raise ValueError("Invalid agent request file")
        content = os.read(descriptor, AGENT_REQUEST_LIMIT + 1)
    finally:
        os.close(descriptor)
    return release.parse_agent_requests(content)


def read_agent_status(path=AGENT_STATUS):
    try:
        status = json.loads(release.read_regular(path, AGENT_REQUEST_LIMIT))
    except (FileNotFoundError, ValueError):
        return {"format": 1, "agents": {}}
    if not isinstance(status, dict) or status.get("format") != 1 or not isinstance(status.get("agents"), dict):
        return {"format": 1, "agents": {}}
    return status


def verify_requested_packages(request, packages):
    """Refuse unless `packages` (path, name, version, integrity) holds exactly what Paws sent.

    The agent package must carry the integrity Paws sent. The native build package and each platform
    package Paws listed must carry the sha512 the catalog checked: any package of one of those names
    with another version or other bytes is refused.
    """
    agent, version = request["agent"], request["version"]
    package = request["program"]["package"] if "program" in request else release.AGENT_PACKAGES[agent]
    top = [item for item in packages if item["name"] == package and item["version"] == version]
    if not top or any(item["integrity"] != request["integrity"] for item in top):
        raise AgentInstallError(agent, version, f"npm's integrity for {package}@{version} is not the one Paws sent")
    native = release.AGENT_NATIVE_PACKAGE.get(agent, package)
    if request["nativeVersion"] is not None and native != package:
        platform_build = request["nativeVersion"] + "-"
        found = sorted({item["version"] for item in packages if item["name"] == native and not item["version"].startswith(platform_build)})
        if found != [request["nativeVersion"]]:
            raise AgentInstallError(agent, version, f"it resolves {native}@{', '.join(found) or 'nothing'}, not {request['nativeVersion']} as Paws checked")
        if not any(pin["name"] == native and pin["version"] == request["nativeVersion"] for pin in request["packages"]):
            raise AgentInstallError(agent, version, f"Paws sent no integrity for {native}@{request['nativeVersion']}")
    checked = {}
    for pin in request["packages"]:
        checked.setdefault(pin["name"], {})[pin["version"]] = pin["integrity"]
    for item in packages:
        expected = checked.get(item["name"])
        # Security: A plugin's pins are its whole install; a dependency Paws did not pin is refused.
        # Why: An approved package replaces an agent of ours, so it follows the rule for that agent above.
        if expected is None and "program" in request and "implementation" not in request:
            raise AgentInstallError(agent, version, f"{item['name']}@{item['version']} is not in the package list Paws sent")
        if expected is not None and expected.get(item["version"]) != item["integrity"]:
            raise AgentInstallError(agent, version, f"{item['name']}@{item['version']} does not carry the integrity Paws checked")


def native_pins(packages, package):
    """One version per pinned name. A platform build published as another version of its carrier follows the carrier."""
    versions = {}
    for pin in packages:
        if pin["name"] != package:
            versions.setdefault(pin["name"], set()).add(pin["version"])
    pins = {name: {version for version in found if not any(version.startswith(other + "-") for other in found)} for name, found in versions.items()}
    if any(len(found) != 1 for found in pins.values()):
        raise ValueError("An agent package needs one version per pinned name")
    return {name: found.pop() for name, found in pins.items()}


def resolve_requested_agent(request, bun, registry):
    """Resolve the requested version's lockfile and check it installs exactly what Paws sent."""
    agent, version = request["agent"], request["version"]
    package = request["program"]["package"] if "program" in request else release.AGENT_PACKAGES[agent]
    with tempfile.TemporaryDirectory(prefix="agent-resolve-", dir=STATE) as workspace:
        try:
            # Security: A newer version in range may still be inside the 48-hour waiting period.
            native = release.AGENT_NATIVE_PACKAGE.get(agent, package)
            pins = {native: request["nativeVersion"]} if request["nativeVersion"] is not None and native != package else None
            if "program" in request:
                pins = {pin["name"]: pin["version"] for pin in request["packages"] if pin["name"] != package}
                if "implementation" in request:
                    pins = native_pins(request["packages"], package)
                elif len(pins) != len(request["packages"]) - 1:
                    raise ValueError("A plugin needs one exact pin per package")
            entry = release.agent_entry(bun, agent, version, pathlib.Path(workspace), registry=registry, pins=pins, program_package=package)
        except subprocess.TimeoutExpired as error:
            raise AgentInstallError(agent, version, "resolving its lockfile timed out") from error
        except ValueError as error:
            raise AgentInstallError(agent, version, str(error)) from error
    try:
        release.check_agent_entry(agent, entry, package)
    except ValueError as error:
        raise AgentInstallError(agent, version, str(error)) from error
    verify_requested_packages(request, entry["packages"])
    return entry


def installed_agent_packages(base, agent, version, root=None):
    """What an installed version folder holds, with sha512s: its own record, or the installed release's agents.json."""
    folder = root or agent_folder(base, agent) / version
    try:
        packages = json.loads(release.read_regular(folder / AGENT_PACKAGE_RECORD, AGENT_REQUEST_LIMIT * 16))
    except FileNotFoundError:
        packages = None
    except (OSError, ValueError) as error:
        raise AgentInstallError(agent, version, "its installed package record is unreadable") from error
    if packages is None and root is None:
        try:
            manifest = release.parse_agent_manifest(release.read_regular(base / "current/deploy/linux/agents.json", release.AGENT_MANIFEST_LIMIT))
        except (OSError, ValueError):
            manifest = None
        entry = manifest["agents"].get(agent) if manifest else None
        packages = entry["packages"] if entry and entry["version"] == version else None
    if packages is None:
        raise AgentInstallError(agent, version, "it is installed on this runner without a record of its integrity, so Paws cannot confirm it is the version it sent")
    if not isinstance(packages, list) or not all(isinstance(item, dict) and {"name", "version", "integrity"} <= set(item) for item in packages):
        raise AgentInstallError(agent, version, "its installed package record is unreadable")
    return packages


def selected_program(request, platform):
    chosen = {}
    for key, value in request["program"].items():
        if isinstance(value, dict) and platform not in value:
            raise ValueError(f"No adapter for {platform}")
        chosen[key] = value[platform] if isinstance(value, dict) else value
    return chosen


def selected_roles(request):
    platform = "linux-" + release.ARCHITECTURE[0]
    adapter = selected_program(request, platform)
    integrity = next((pin["integrity"] for pin in request["packages"] if pin["name"] == adapter["package"] and pin["version"] == request["version"]), None)
    if integrity is None:
        raise ValueError(f"Paws sent no integrity for {adapter['package']}@{request['version']}")
    if isinstance(request["program"]["package"], str) and integrity != request["integrity"]:
        raise ValueError(f"The integrity of {adapter['package']} is not the one Paws sent")
    selected = {"adapter": {**request, "integrity": integrity, "program": adapter}}
    if native := request.get("review", {}).get(platform):
        selected["review"] = {**native, "agent": request["agent"], "nativeVersion": None}
    return selected


def install_review(roles, staging, bun, base, registry):
    review = roles.get("review")
    if review:
        entry = resolve_requested_agent(review, bun, registry)
        child = install_agent_version(review["agent"], entry, bun, base, registry, review["program"], folder=staging / "review")
        (staging / ".paws-review").symlink_to(child.relative_to(staging) / PROGRAM_LINK)
    (staging / ".paws-programs.json").write_text(json.dumps(program_record(roles), sort_keys=True))


def program_record(roles):
    adapter = roles["adapter"]
    record = {role: {key: item[key] for key in ("version", "integrity", "program", "packages")} for role, item in roles.items()}
    record["implementation"] = adapter["implementation"]
    return record


def check_roles(roles, root):
    adapter, review = roles["adapter"], roles.get("review")
    record = json.loads(release.read_regular(root / ".paws-programs.json", AGENT_REQUEST_LIMIT * 2))
    if record != program_record(roles):
        raise ValueError("The installed version has different program pins")
    if review:
        agent, version = adapter["agent"], review["version"]
        child = root / "review" / version
        verify_requested_packages(review, installed_agent_packages(None, agent, version, child))
        check_program(agent, version, child, review["program"])
        if not (child / PROGRAM_LINK).is_symlink() or os.readlink(root / ".paws-review") != f"review/{version}/{PROGRAM_LINK}":
            raise ValueError("The review program is missing")


def apply_agent_request(request, state, bun, base, registry, save):
    """Install the requested version beside the others, then point current at it once no session holds the old one."""
    agent, version = request["agent"], request["version"]
    plugin = "program" in request
    folder = agent_folder(base, agent, plugin)
    earlier = state.get("request") or {}
    outcome = {"id": request["id"], "version": version, "status": "waiting" if earlier.get("id") == request["id"] and earlier.get("status") == "waiting" else "installing"}
    if earlier.get("sessions") is not None and outcome["status"] == "waiting":
        outcome["sessions"] = earlier["sessions"]
    if "implementation" in request:
        outcome["implementation"] = request["implementation"]
    state["request"] = outcome
    if outcome["status"] == "installing":
        save()
    try:
        roles = selected_roles(request) if "implementation" in request else None
        wanted = roles["adapter"] if roles else request
        program = roles["adapter"]["program"] if roles else request.get("program")
        revision = request.get("implementation", request)["version"]
        root = folder / revision
        review = bool(roles and "review" in roles)
        if program is not None and root.is_dir() and not root.is_symlink() and recorded_start(root, review) is None:
            if held(root):
                outcome.update(status="waiting", sessions=max(1, holders(root)))
                save()
                return "waiting"
            # Why: An installed folder is never changed, so a damaged one is moved aside and installed again. The install removes it.
            os.rename(root, tempfile.mkdtemp(prefix=".install-broken-", dir=folder))
        if root.is_dir() and not root.is_symlink():
            # Why: An installed folder is never changed, so it must already hold the bytes Paws sent.
            verify_requested_packages(wanted, installed_agent_packages(base, agent, version, root if plugin else None))
            if roles:
                check_roles(roles, root)
            if program is not None:
                check_program(agent, version, root, program)
                if not (root / PROGRAM_LINK).is_symlink():
                    raise AgentInstallError(agent, version, "the installed version names no program")
        else:
            install_agent_version(agent, resolve_requested_agent(wanted, bun, registry), bun, base, registry, program, roles)
        if program is not None:
            root_directory(base / "plugin-bin")
            write_atomic(base / "plugin-bin" / agent, release.plugin_launcher(agent, str(base)), 0o755)
            outcome["start"] = recorded_start(root, review)
            if roles:
                outcome["programs"] = {key: {"status": "installed", "version": item["version"], "integrity": item["integrity"]} for key, item in roles.items()}
                if "review" in roles:
                    write_atomic(base / "plugin-review-bin" / agent, release.plugin_launcher(agent, str(base), "review"), 0o755)
                elif "review" in request:
                    outcome["programs"]["review"] = {"status": "unavailable", "reason": f"No review tool for linux-{release.ARCHITECTURE[0]}"}
        before = current_agent_version(folder)
        if switch_current(folder, revision) == "waiting":
            # Why: A conflicting lock proves at least one holder even if a PID namespace hides it from /proc/locks.
            outcome.update(status="waiting", sessions=max(1, holders(folder / before)))
        else:
            outcome.pop("sessions", None)
            outcome["status"] = "installed"
            if plugin and not (roles and "review" in roles):
                (base / "plugin-review-bin" / agent).unlink(missing_ok=True)
    except (ValueError, OSError) as error:
        outcome.pop("programs", None)
        outcome.pop("start", None)
        outcome.update(id=request["id"], version=version, status="failed", error=" ".join(str(error).split())[:500] or "The install failed.")
    save()
    return outcome["status"]


def request_digest(request):
    return hashlib.sha256(json.dumps(request, sort_keys=True).encode()).hexdigest()


def process_agent_requests(bun, base=BASE, registry=DEFAULT_REGISTRY, requests=AGENT_REQUESTS, status_path=AGENT_STATUS, sleep=time.sleep):
    """Apply what the runner forwarded from Paws. While a session holds an old version, check again every few seconds.

    A request is applied once: a finished or failed request id is not retried until Paws sends a new one,
    except that a plugin program whose files are gone or changed since is installed again.
    Requests the runner withdraws stop waiting; the version folder they installed stays. A plugin agent
    the runner no longer names loses its launcher at once and its folder once no session holds a version.
    """
    status = read_agent_status(status_path)
    for agent in release.AGENT_PACKAGES:
        current = current_agent_version(base / "agents" / agent)
        entry = status["agents"].setdefault(agent, {"request": None})
        entry.pop("previous", None)
        entry["current"] = current
    save = lambda: write_atomic(status_path, json.dumps(status, sort_keys=True).encode(), 0o644)
    while True:
        try:
            pending = read_agent_requests(requests)
        except (OSError, ValueError) as error:
            print(json.dumps({"event": "agent_requests_invalid", "message": str(error)[:200]}), file=sys.stderr)
            pending = None
        waiting = False
        lock = lock_agents()
        try:
            plugins = set()
            digests = status.setdefault("digests", {})
            for request in pending or ():
                agent = request["agent"]
                state = status["agents"].setdefault(agent, {"request": None})
                done = state.get("request")
                digest = request_digest(request)
                if done and done.get("id") == request["id"]:
                    if digests.get(agent, digest) != digest or ("implementation" in done) != ("implementation" in request):
                        done.update(status="failed", error="The agent request changed identity")
                    if done["status"] == "failed" or done["status"] == "installed" and ("program" not in request or program_in_place(base, request, done)):
                        if "implementation" in done or agent not in release.AGENT_PACKAGES or (done["status"] == "failed" and real_directory(agent_folder(base, agent, True))):
                            plugins.add(agent)
                        continue
                digests[agent] = digest
                if "program" in request:
                    plugins.add(agent)
                result = apply_agent_request(request, state, bun, base, registry, save)
                if result != "installed" and real_directory(agent_folder(base, agent, True)):
                    plugins.add(agent)
                if result == "waiting":
                    waiting = True
            # Invariant: An unreadable request file names nothing, so it must not remove any plugin.
            if pending is not None and remove_withdrawn_plugins(base, plugins, status, save):
                waiting = True
            for agent in [*release.AGENT_PACKAGES, *(request["agent"] for request in pending or ())]:
                status["agents"][agent]["current"] = current_agent_version(agent_folder(base, agent, agent in plugins))
            save()
        finally:
            os.close(lock)
        if not waiting:
            return status
        sleep(AGENT_POLL_SECONDS)


def remove_withdrawn_plugins(base, wanted, status, save):
    """Delete each plugin agent Paws no longer sends; True while a session still holds one of its versions."""
    plugins = base / "plugin-agents"
    holding = False
    # Why: A receipt outlives withdrawal otherwise, and the same target sent again would be skipped without its launcher.
    for name in release.AGENT_PACKAGES.keys() - wanted:
        entry = status["agents"][name]
        if (entry.get("request") or {}).get("implementation"):
            entry["request"] = None
    for name in [name for name in status["agents"] if name not in release.AGENT_PACKAGES and name not in wanted]:
        status["digests"].pop(name, None)
        if real_directory(plugins / name):
            status["agents"][name]["request"] = None
        else:
            status["agents"].pop(name)
    save()
    for folder in sorted(plugins.iterdir()) if real_directory(plugins) else ():
        if folder.name in wanted or not real_directory(folder):
            continue
        (base / "plugin-bin" / folder.name).unlink(missing_ok=True)
        (base / "plugin-review-bin" / folder.name).unlink(missing_ok=True)
        if any(held(version) for version in folder.iterdir() if real_directory(version)):
            holding = True
            continue
        shutil.rmtree(folder)
        if folder.name not in release.AGENT_PACKAGES:
            status["agents"].pop(folder.name, None)
    if not holding and real_directory(plugins):
        sync_directory(plugins)
    return holding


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
        return info.st_uid == 0 and not info.st_mode & 0o022 and configured_agent_user(path) == "paws-agent"
    except FileNotFoundError:
        return False


def main():
    if sys.argv[1:] == ["package-requests"]:
        if not pathlib.Path("/etc/paws-runner/issue-vm").exists() and trusted_package_config():
            process_package_requests()
        return
    if sys.argv[1:] == ["docker-check"]:
        print(json.dumps(docker_check()))
        return
    if sys.argv[1:] == ["agents"]:
        print(json.dumps({"agents": agents_from_current()}))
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
        installed, agents = install(manifest, artifact, fingerprint, prepare=lambda: prepare_agents(artifact))
        installed["agents"] = finish_agents(agents)
        # Why: The installer leaves the runner service stopped, so it starts without a removed docker group.
        installed["docker"] = configure_docker_access(docker)
        installed["linger"] = configure_agent_linger()
        print(json.dumps(installed))


if __name__ == "__main__":
    main()
