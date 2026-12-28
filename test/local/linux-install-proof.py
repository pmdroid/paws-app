import grp
import importlib.util
import json
import os
import pathlib
import pwd
import subprocess
import tempfile


ROOT = pathlib.Path("/proof")
spec = importlib.util.spec_from_file_location("paws_install", ROOT / "install.py")
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)
installer.release.COMMAND_ENV = {**installer.release.COMMAND_ENV, "PATH": "/usr/sbin:/usr/bin:/sbin:/bin"}


def run(arguments, success=True, env=None):
    result = subprocess.run(arguments, env={**installer.release.COMMAND_ENV, **(env or {})}, stdin=subprocess.DEVNULL, capture_output=True, timeout=600)
    if (result.returncode == 0) != success:
        raise RuntimeError(result.stderr.decode())
    return result.stdout.decode()


def docker_group_members():
    return [name for name in grp.getgrnam("docker").gr_mem]


def add_docker_group():
    """A docker group with paws-runner in it, as the host owner could leave it."""
    if not pathlib.Path("/usr/sbin/usermod").is_file() or not pathlib.Path("/usr/bin/gpasswd").is_file():
        raise RuntimeError("The proof image needs usermod and gpasswd")
    groups = pathlib.Path("/etc/group")
    original = groups.read_text()
    gid = max(group.gr_gid for group in grp.getgrall()) + 1
    groups.write_text(original + f"docker:x:{gid}:\n")
    run(["/usr/sbin/usermod", "--append", "--groups", "docker", "paws-runner"])
    return original


def provision_tools():
    """The host's systemd-sysusers and systemd-tmpfiles, and a systemctl that records each call in /proof/systemctl-commands.jsonl."""
    loaders = list((ROOT / "host-runtime").glob("ld-linux-*.so.*"))
    if len(loaders) != 1:
        raise RuntimeError("Expected one native Linux dynamic loader")
    loader = loaders[0]
    for name in ("systemd-sysusers", "systemd-tmpfiles"):
        path = pathlib.Path("/usr/bin") / name
        path.write_text(f"#!/bin/sh\nexec {loader} --library-path {ROOT}/host-runtime {ROOT}/host-runtime/{name} \"$@\"\n")
        path.chmod(0o755)
    path = pathlib.Path("/usr/bin/systemctl")
    path.write_text("#!/bin/sh\nexec /usr/bin/python3 /proof/systemctl-fixture.py \"$@\"\n")
    path.chmod(0o755)
    (ROOT / "systemctl-fixture.py").write_text('''import json,sys
args=sys.argv[1:]
with open("/proof/systemctl-commands.jsonl","a") as log: log.write(json.dumps(args)+"\\n")
''')


def systemctl_calls():
    path = ROOT / "systemctl-commands.jsonl"
    calls = [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []
    path.write_text("")
    return calls


def build(root, version):
    """A paws-runner package of the proof's runner archive, as release `version`."""
    manifest = root / f"manifest-{version}.json"
    manifest.write_text(json.dumps({**json.loads((ROOT / "package/manifest.json").read_text()), "version": version}))
    output = root / version
    run(["/usr/bin/python3", "-I", "-B", str(ROOT / "deb-package.py"), "--manifest", str(manifest), "--artifact", str(ROOT / "package/artifact.tar"), "--output", str(output)])
    return next(output.glob("*.deb"))


def install(package, success=True, env=None):
    return run(["/usr/bin/dpkg", "--force-depends", "--install", str(package)], success, env)


def assert_installed(version, role):
    base = pathlib.Path("/opt/paws-runner")
    if (base / "VERSION").read_text() != version + "\n":
        raise RuntimeError("The package did not record its release in /opt/paws-runner/VERSION")
    if (base / "current").exists() or (base / "releases").exists():
        raise RuntimeError("The package staged a release instead of installing its files")
    runner = base / "bin/paws-runner"
    if runner.is_symlink() or runner.read_bytes() != installer.release.RUNNER_LAUNCHER or not os.access(runner, os.X_OK):
        raise RuntimeError("Runner launcher is not installed")
    if run([str(base / "bin/bun"), "--version"]).strip() != installer.release.BUN_VERSION:
        raise RuntimeError("Pinned installed runtime failed")
    launched = subprocess.run([str(runner), "runner", "unknown"], env=installer.release.COMMAND_ENV, stdin=subprocess.DEVNULL, capture_output=True, timeout=60)
    if launched.returncode != 1 or launched.stderr.decode().strip() != "Runner command failed. Check the service identity, configuration and enrollment.":
        raise RuntimeError("Runner launcher did not start the runner: " + launched.stderr.decode()[-400:])
    for name in installer.release.ASSETS | installer.release.VM_HOST_ASSETS:
        if name.endswith((".service", ".path")):
            unit = pathlib.Path("/usr/lib/systemd/system") / name
            if unit.stat().st_uid != 0 or unit.stat().st_mode & 0o7777 != 0o644:
                raise RuntimeError(f"{unit} is missing or has unsafe ownership or mode")
            if (pathlib.Path("/etc/systemd/system") / name).exists():
                raise RuntimeError(f"The package put {name} in /etc")
    if "ExecStart=/opt/paws-runner/bin/paws-runner runner daemon --config /etc/paws-runner/config.json\n" not in pathlib.Path("/usr/lib/systemd/system/paws-runner.service").read_text():
        raise RuntimeError("The runner unit does not start the installed runner")
    rule = pathlib.Path("/etc/polkit-1/rules.d/50-paws-runner.rules")
    if rule.exists() != (role == "issue-vm"):
        raise RuntimeError(f"The agent polkit rule is wrong for a {role}")
    for name in ("paws-issue-vm.polkit", "paws-issue-vm-disk.polkit", "paws-issue-vm.sysusers"):
        if installer.ROLE_FILES[name].exists() != (role == "vm-host"):
            raise RuntimeError(f"{installer.ROLE_FILES[name]} is wrong for a {role}")
    if not os.access(base / "deploy/issue-vm/vm.sh", os.X_OK):
        raise RuntimeError("The package did not put vm.sh in place")
    account = pwd.getpwnam("paws-runner")
    if account.pw_uid == 0 or "paws-agent" in [entry.pw_name for entry in pwd.getpwall()]:
        raise RuntimeError("The host needs one service account")
    installer.validate_state_directories(account)


def main():
    if os.getuid() != 0 or pathlib.Path("/opt/paws-runner").exists():
        raise RuntimeError("Use a fresh disposable root namespace")
    provision_tools()
    os.umask(0o077)
    observations = []
    with tempfile.TemporaryDirectory(prefix="paws-install-proof-") as temporary:
        package = build(pathlib.Path(temporary), "0.1.1")
        for role in ("issue-vm", "vm-host"):
            marker = pathlib.Path("/etc/paws-runner") / role
            marker.parent.mkdir(parents=True, exist_ok=True)
            marker.touch()
            configured = json.loads(install(package, env={"PAWS_RUNNER_DOCKER_ACCESS": "deny"}).strip().splitlines()[-1])
            if (configured["role"], configured["version"]) != (role, "0.1.1"):
                raise RuntimeError(f"configure reported {configured}")
            assert_installed("0.1.1", role)
            calls = systemctl_calls()
            if calls[-1] != ["try-restart", "--", "paws-runner.service"] or any(call[0] in ("start", "stop", "restart") for call in calls):
                raise RuntimeError(f"configure started or stopped units: {calls}")
            enabled = {call[-1] for call in calls if call[:2] == ["enable", "--now"]}
            if enabled != ({"paws-runner-packages.path", "paws-runner-agents.path"} if role == "issue-vm" else set()):
                raise RuntimeError(f"A {role} enabled {sorted(enabled)}")
            def runner_identity():
                account = pwd.getpwnam("paws-runner")
                os.setgroups(os.getgrouplist(account.pw_name, account.pw_gid))
                os.setgid(account.pw_gid)
                os.setuid(account.pw_uid)
            readable = subprocess.run(["/usr/bin/python3", "-I", "-c", "from pathlib import Path;assert Path('/opt/paws-runner/src/runner-cli/main.ts').read_bytes();assert Path('/opt/paws-runner/VERSION').read_bytes()"], preexec_fn=runner_identity, capture_output=True, check=False)
            if readable.returncode != 0:
                raise RuntimeError("The service account cannot read the installed runner under a private installer umask")
            observations.append({"name": f"a fresh install on a {role} puts the runner, its units and its role's files in place", "passed": True})
            run(["/usr/bin/dpkg", "--purge", "paws-runner"])
            marker.unlink()
            systemctl_calls()
    print(json.dumps({"observations": observations, "systemctlBackend": "recording fixture", "packageManager": "real dpkg with dependency resolution bypassed in disposable namespace"}))


if __name__ == "__main__":
    main()
