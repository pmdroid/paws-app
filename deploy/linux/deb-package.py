import argparse
import hashlib
import importlib.util
import json
import pathlib
import shutil
import sys
import subprocess
import tempfile


ROOT = pathlib.Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("release", ROOT / "release.py")
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


def control():
    control_spec = importlib.util.spec_from_file_location("deb_control", ROOT / "deb-control.py")
    module = importlib.util.module_from_spec(control_spec)
    control_spec.loader.exec_module(module)
    return module


def stage_keyring(package):
    target = package / "usr/share/keyrings/paws-archive-keyring.gpg"
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(ROOT / "paws-archive-keyring.gpg", target)
    target.chmod(0o644)


def write(path, content, mode=0o644):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content)
    path.chmod(mode)


def preinst(root=""):
    """The package's preinst. dpkg runs it from the unpacked control files, before the payload exists on disk.

    No recorded release means nothing to compare, and python3 may not be installed yet. dpkg-reconfigure runs it
    from /var/lib/dpkg/info, which keeps no control file with a dot in its name: there the installed copy admits.
    """
    return f"""#!/bin/sh
set -eu
case "$1" in
  install|upgrade)
    if [ -e {root}/var/lib/paws-runner-install/release.json ]; then
      control="${{0%/*}}/deb-control.py"
      [ -f "$control" ] || control={root}/usr/lib/paws-runner-package/deb-control.py
      exec /usr/bin/python3 -I -B "$control" admit
    fi
    ;;
esac
"""


def postinst(root=""):
    """The package's postinst. dpkg-reconfigure runs it with `configure`, the same step as an install."""
    control = f"/usr/bin/python3 -I -B {root}/usr/lib/paws-runner-package/deb-control.py"
    return f'#!/bin/sh\nset -eu\ncase "$1" in\n  configure) exec {control} configure ;;\n  abort-upgrade|abort-remove|abort-deconfigure) exec {control} restore ;;\nesac\n'


def prerm(root=""):
    """The package's prerm. dpkg-reconfigure runs it with `upgrade`, so it refuses while agent executions are active."""
    control = f"/usr/bin/python3 -I -B {root}/usr/lib/paws-runner-package/deb-control.py"
    return f'#!/bin/sh\nset -eu\ncase "$1" in\n  upgrade) exec {control} stop --next-version "$2" ;;\n  remove|deconfigure) exec {control} stop ;;\nesac\n'


def postrm(units, root=""):
    """The package's postrm. `root` prefixes every host path, so a test can run it against a fake root."""
    paths = [*(f"{root}/etc/systemd/system/{name}" for name in units), f"{root}/etc/sysctl.d/60-paws-runner-userns.conf", f"{root}/etc/profile.d/paws-runtime.sh", f"{root}/etc/sysusers.d/paws-runner.conf", f"{root}/etc/tmpfiles.d/paws-runner.conf", f"{root}/etc/polkit-1/rules.d/50-paws-runner.rules"]
    return f"""#!/bin/sh
set -eu
case "$1" in
  failed-upgrade)
    if [ -f {root}/usr/lib/paws-runner-package/deb-control.py ]; then
      /usr/bin/python3 -I -B {root}/usr/lib/paws-runner-package/deb-control.py restore
    fi
    ;;
  remove|purge)
    if command -v systemctl >/dev/null 2>&1; then
      systemctl disable --now -- paws-runner-agents.path || true
      systemctl disable --now -- paws-runner-packages.path || true
      systemctl disable -- paws-runner.service paws-runner-broker.socket paws-runner-broker.service || true
      for unit in paws-docker.service paws-agent-docker.service; do
        if [ -e {root}/etc/systemd/system/$unit ]; then
          systemctl disable --now -- "$unit" || true
        fi
      done
      if [ -e {root}/etc/systemd/user/paws-agent-docker.service ]; then
        systemctl --user --machine=paws-agent@ stop -- paws-agent-docker.service || true
        systemctl --global disable -- paws-agent-docker.service || true
      fi
      for account in paws-agent paws-runner; do
        if [ -e {root}/var/lib/systemd/linger/$account ]; then
          loginctl disable-linger "$account" || true
        fi
      done
    fi
    rm -rf -- {root}/opt/paws-runner
    rm -f -- {" ".join(paths)} {root}/var/lib/paws-runner-install/debian-services.json
    rm -f -- {root}/etc/systemd/system/paws-docker.service {root}/etc/systemd/system/paws-agent-docker.service {root}/etc/systemd/user/paws-agent-docker.service {root}/etc/tmpfiles.d/paws-agent-docker.conf {root}/etc/systemd/system/user@.service.d/delegate.conf
    if command -v systemctl >/dev/null 2>&1; then
      systemctl daemon-reload || true
    fi
    ;;
esac
if [ "$1" = purge ]; then
  rm -f -- {root}/etc/paws-runner/config.json
  rm -rf -- {root}/var/lib/paws-runner-docker {root}/var/lib/paws-agent-docker
{control().apt_source_purge(root, "/usr/lib/paws/paws")}  for file in {root}/etc/subuid {root}/etc/subgid; do
    if [ -f "$file" ] && grep -Eq '^paws-(runner|agent):' "$file"; then
      sed -i -E '/^paws-(runner|agent):/d' "$file"
    fi
  done
fi
"""


def verified_launcher():
    return release.verify_dockerd_rootless(release.read_regular(ROOT / "dockerd-rootless.sh", 1_048_576))


def stage_runner(package, artifact, manifest_path, manifest, fingerprint, launcher):
    payload = package / "usr/lib/paws-runner-package"
    payload.mkdir(parents=True)
    for source, name in ((artifact, "artifact.tar"), (manifest_path, "manifest.json"), *((ROOT / name, name) for name in ("install.py", "release.py", "deb-control.py"))):
        shutil.copyfile(source, payload / name)
        (payload / name).chmod(0o644)
    (payload / "dockerd-rootless.sh").write_bytes(launcher)
    (payload / "dockerd-rootless.sh").chmod(0o755)
    admission = json.dumps({"version": manifest["version"], "artifactSha256": manifest["artifactSha256"], "releaseKeyFingerprint": fingerprint})
    write(payload / "admission.json", admission)
    return payload


def build(arguments):
    launcher = verified_launcher()
    output = pathlib.Path(arguments.output).resolve()
    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="paws-deb-") as temporary:
        root = pathlib.Path(temporary)
        manifest, artifact, fingerprint = release.verify_release(arguments, root)
        architecture = {"linux-x64": "amd64", "linux-arm64": "arm64"}[manifest["platform"]]
        package = root / "package"
        payload = stage_runner(package, artifact, root / "manifest.json", manifest, fingerprint, launcher)
        stage_keyring(package)
        admission = (payload / "admission.json").read_text()
        size = sum(path.stat().st_size for path in payload.iterdir())
        write(package / "DEBIAN/control", f"Package: paws-runner\nVersion: {manifest['version']}\nArchitecture: {architecture}\nMaintainer: pmdroid <pmdroid@users.noreply.github.com>\nSection: devel\nPriority: optional\nDepends: git, openssl (>= 3), python3, util-linux, coreutils (>= 8.28), systemd, bubblewrap, tar\nRecommends: prometheus-node-exporter\nInstalled-Size: {(size + 1023) // 1024}\nHomepage: https://github.com/pmdroid/paws-app\nDescription: Paws remote Linux runner\n Runs paired coding agents and isolated verification for Paws.\n")
        # Why: dpkg keeps no control file with a dot in its name once the package is unpacked: these exist for preinst only.
        for name in ("install.py", "release.py", "deb-control.py"):
            write(package / "DEBIAN" / name, (ROOT / name).read_text())
        write(package / "DEBIAN/admission.json", admission)
        write(package / "DEBIAN/preinst", preinst(), 0o755)
        write(package / "DEBIAN/postinst", postinst(), 0o755)
        write(package / "DEBIAN/prerm", prerm(), 0o755)
        units = sorted(name for name in release.ASSETS if name.endswith((".service", ".socket", ".path")))
        write(package / "DEBIAN/postrm", postrm(units), 0o755)
        for directory in [package, *[path for path in package.rglob("*") if path.is_dir()]]:
            directory.chmod(0o755)
        destination = output / f"paws-runner_{manifest['version']}_{architecture}.deb"
        subprocess.run(["dpkg-deb", "--root-owner-group", "--threads-max=2", "-Zgzip", "-z6", "--build", str(package), str(destination)], check=True)
        with destination.open("rb") as completed:
            digest = hashlib.file_digest(completed, "sha256").hexdigest()
        write(destination.with_suffix(".deb.sha256"), f"{digest}  {destination.name}\n")
        return destination



def stage_control_plane(binary, package):
    """Lay out the control-plane payload under `package`. The RPM build in rpm-package.py ships the same files."""
    target = package / "usr/lib/paws/paws"
    target.parent.mkdir(parents=True)
    shutil.copyfile(binary, target)
    target.chmod(0o755)
    link = package / "usr/bin/paws"
    link.parent.mkdir(parents=True)
    link.symlink_to("../lib/paws/paws")
    unit = (ROOT / "paws.service").read_text()
    unit = unit.replace("/opt/paws/bin/bun --no-env-file /opt/paws/current/src/index.ts", "/usr/lib/paws/paws")
    write(package / "usr/lib/systemd/system/paws.service", unit)
    write(package / "usr/lib/sysusers.d/paws.conf", (ROOT / "paws.sysusers").read_text())
    write(package / "usr/lib/tmpfiles.d/paws.conf", "d /var/lib/paws 0700 paws paws -\n")
    write(package / "etc/paws/control-plane.env", (ROOT / "control-plane.env.example").read_text(), 0o600)


def build_control_plane(arguments):
    if not release.SEMVER.fullmatch(arguments.version):
        raise ValueError("Invalid release version")
    if arguments.architecture not in ("amd64", "arm64"):
        raise ValueError("Invalid Debian architecture")
    output = pathlib.Path(arguments.output).resolve()
    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="paws-control-plane-") as temporary:
        package = pathlib.Path(temporary)
        stage_control_plane(arguments.binary, package)
        stage_keyring(package)
        write(package / "DEBIAN/conffiles", "/etc/paws/control-plane.env\n")
        size = sum(path.stat().st_size for path in package.rglob("*") if path.is_file())
        write(package / "DEBIAN/control", f"Package: paws-control-plane\nVersion: {arguments.version}\nArchitecture: {arguments.architecture}\nMaintainer: pmdroid <pmdroid@users.noreply.github.com>\nSection: devel\nPriority: optional\nDepends: systemd, coreutils, findutils, libc6, libstdc++6, libgcc-s1\nInstalled-Size: {(size + 1023) // 1024}\nDescription: Paws control plane\n Delegates Linear issues to paired Linux runners.\n")
        for name, script in control().control_plane_scripts().items():
            write(package / "DEBIAN" / name, script, 0o755)
        for directory in [package, *[path for path in package.rglob("*") if path.is_dir()]]:
            directory.chmod(0o755)
        destination = output / f"paws-control-plane_{arguments.version}_{arguments.architecture}.deb"
        subprocess.run(["dpkg-deb", "--root-owner-group", "--threads-max=2", "-Zgzip", "-z6", "--build", str(package), str(destination)], check=True)
        with destination.open("rb") as completed:
            digest = hashlib.file_digest(completed, "sha256").hexdigest()
        write(destination.with_suffix(".deb.sha256"), f"{digest}  {destination.name}\n")
        return destination


def main():
    parser = argparse.ArgumentParser()
    if "--control-plane" in sys.argv:
        parser.add_argument("--control-plane", action="store_true")
        for name in ("binary", "version", "architecture", "output"):
            parser.add_argument("--" + name, required=True)
        print(build_control_plane(parser.parse_args()))
        return
    for name in ("manifest", "artifact", "output"):
        parser.add_argument("--" + name, required=True)
    print(build(parser.parse_args()))


if __name__ == "__main__":
    main()
