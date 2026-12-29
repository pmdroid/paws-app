import hashlib
import importlib.util
import json
import os
import pathlib
import pwd
import tempfile


ROOT = pathlib.Path("/proof")
spec = importlib.util.spec_from_file_location("source", ROOT / "source.py")
source = importlib.util.module_from_spec(spec)
spec.loader.exec_module(source)
run = source.run


def main():
    if os.getuid() != 0 or pathlib.Path("/opt/paws-runner").exists():
        raise RuntimeError("Use a fresh disposable root namespace")
    source.provision_tools()
    observations = []
    with tempfile.TemporaryDirectory(prefix="paws-deb-proof-") as temporary:
        root = pathlib.Path(temporary)
        first = source.build(root, "0.1.1")
        original = json.loads((ROOT / "package/manifest.json").read_text())
        architecture = {"linux-x64": "amd64", "linux-arm64": "arm64"}[original["platform"]]
        assert run(["/usr/bin/dpkg-deb", "--field", str(first), "Architecture"]).strip() == architecture
        depends = run(["/usr/bin/dpkg-deb", "--field", str(first), "Depends"])
        assert "nodejs" not in depends and "git" in depends and "systemd" in depends
        with first.open("rb") as completed:
            digest = hashlib.file_digest(completed, "sha256").hexdigest()
        assert first.with_suffix(".deb.sha256").read_text() == f"{digest}  {first.name}\n"
        contents = run(["/usr/bin/dpkg-deb", "--contents", str(first)])
        assert "./opt/paws-runner/VERSION" in contents and "./usr/lib/systemd/system/paws-runner.service" in contents and "artifact.tar" not in contents
        observations.append({"name": "the package carries the runner's files, its units in /usr/lib and no second archive", "passed": True})
        marker = pathlib.Path("/etc/paws-runner/vm-host")
        marker.parent.mkdir(parents=True, exist_ok=True)
        marker.touch()
        source.install(first)
        source.assert_installed("0.1.1", "vm-host")
        runner = pwd.getpwnam("paws-runner")
        markers = []
        for directory in ("/var/lib/paws-runner", "/var/lib/paws-agent"):
            path = pathlib.Path(directory) / "preserved-proof"
            path.write_text("preserved local identity state")
            path.chmod(0o600)
            os.chown(path, runner.pw_uid, runner.pw_gid)
            markers.append(path)
        config = pathlib.Path("/etc/paws-runner/config.json")
        config.write_text("{}")
        config.chmod(0o640)
        os.chown(config, 0, runner.pw_gid)
        source.systemctl_calls()
        observations.append({"name": "a fresh install on a VM host", "passed": True})
        source.install(first)
        source.assert_installed("0.1.1", "vm-host")
        assert source.systemctl_calls()[-1] == ["try-restart", "--", "paws-runner.service"]
        observations.append({"name": "a reinstall of the same release puts the same files in place and restarts a running runner", "passed": True})
        second = source.build(root, "0.1.2")
        source.install(second)
        source.assert_installed("0.1.2", "vm-host")
        calls = source.systemctl_calls()
        assert calls[-1] == ["try-restart", "--", "paws-runner.service"], calls
        assert not any(call[0] in ("stop", "disable") for call in calls), calls
        assert all(path.read_text() == "preserved local identity state" for path in markers)
        assert json.loads(config.read_text()) == {}
        assert (config.stat().st_uid, config.stat().st_gid, config.stat().st_mode & 0o7777) == (0, runner.pw_gid, 0o640)
        observations.append({"name": "an upgrade between two releases on a VM host replaces the files, keeps configuration and state, and restarts the runner", "passed": True})
        run(["/usr/bin/dpkg", "--remove", "paws-runner"])
        calls = source.systemctl_calls()
        assert ["disable", "--now", "--", "paws-runner.service", "paws-runner-agents.path", "paws-runner-packages.path"] in calls, calls
        assert not pathlib.Path("/opt/paws-runner").exists()
        assert not pathlib.Path("/usr/lib/systemd/system/paws-runner.service").exists()
        assert all(path.exists() for path in markers) and config.exists()
        observations.append({"name": "removal stops the runner, removes its files and keeps local state and configuration", "passed": True})
        source.install(second)
        source.assert_installed("0.1.2", "vm-host")
        run(["/usr/bin/dpkg", "--purge", "paws-runner"])
        assert not config.exists() and not pathlib.Path("/var/lib/paws-runner-install").exists() and all(path.exists() for path in markers)
        observations.append({"name": "reinstall after removal succeeds and purge removes configuration without deleting agent state", "passed": True})
        tampered = root / "tampered.tar"
        tampered.write_bytes((ROOT / "package/artifact.tar").read_bytes() + b"tampered")
        manifest = root / "manifest-0.1.2.json"
        run(["/usr/bin/python3", "-I", "-B", str(ROOT / "deb-package.py"), "--manifest", str(manifest), "--artifact", str(tampered), "--output", str(root / "invalid")], False)
        assert not list((root / "invalid").glob("*.deb"))
        observations.append({"name": "an archive that differs from its manifest produces no package", "passed": True})
    print(json.dumps({"observations": observations, "systemctlLifecycle": "recording fixture", "packageManager": "real dpkg with dependency resolution bypassed in disposable namespace", "architecture": architecture}))


if __name__ == "__main__":
    main()
