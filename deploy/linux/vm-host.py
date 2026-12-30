import argparse
import hashlib
import importlib.util
import json
import os
import pathlib
import pwd
import re
import shutil
import stat
import subprocess
import sys
import urllib.request


ROOT = pathlib.Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("installer", ROOT / "install.py")
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)
release = installer.release
# Why: vm.sh reads the hypervisor and firmware here (its `lib`). It is not in /opt/paws-runner, which dpkg owns.
HOST_FILES = pathlib.Path("/var/lib/paws-issue-vm/host")
BASE_RECORD = HOST_FILES / "base.json"
BASE_DISKS = pathlib.Path("/var/lib/paws-issue-vm")
VM_STATE = pathlib.Path("/var/lib/paws-issue-vm-state")
# Why: The runner daemon makes a qcow2 overlay per issue VM here (src/runner-daemon/issue-vm-disks.ts), and its unit may write only here.
DISKS = pathlib.Path("/var/lib/paws-issue-vm-disks")
QCOW2_MAGIC = b"QFI\xfb"
KVM = pathlib.Path("/dev/kvm")
LINGER = installer.LINGER / installer.RUNNER
TOOLS = {"mkfs.vfat": "dosfstools", "mcopy": "mtools", "qemu-img": "qemu-utils"}
TOOL_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
DOWNLOAD_LIMIT = 268_435_456
BASE_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*\.raw")
IMAGE_NAME = re.compile(r"paws-issue-vm-[0-9]+-runner-([0-9]+\.[0-9]+\.[0-9]+)-(?:amd64|arm64)\.raw")
NETWORK = "Next, set up the host network for the issue VMs: see \"Network for microVMs\" in https://github.com/pmdroid/paws-app/blob/main/deploy/issue-vm/README.md"


def deploy():
    return installer.BASE / "deploy/issue-vm"


def architecture():
    arch = {"x64": "amd64", "arm64": "arm64"}.get(release.ARCHITECTURE[0])
    if arch is None:
        raise ValueError("A VM host must be amd64 or arm64")
    return arch


def read_image_env(path):
    """KEY=VALUE lines of image.env, the pins that base-disk.sh sources."""
    pins = {}
    for line in release.read_regular(path, 65536).decode().splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        key, separator, value = line.partition("=")
        if not separator or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key):
            raise ValueError(f"{path} has a line that is not KEY=VALUE")
        pins[key] = value[1:-1] if len(value) >= 2 and value[0] == value[-1] == '"' else value
    return pins


def hypervisor_pins(pins, arch):
    """{file in HOST_FILES: (download URL, sha256, mode)}, as base-disk.sh fetches them."""
    asset = {"amd64": "cloud-hypervisor-static", "arm64": "cloud-hypervisor-static-aarch64"}[arch]
    return {
        "cloud-hypervisor": (f"https://github.com/cloud-hypervisor/cloud-hypervisor/releases/download/{pins['CLOUD_HYPERVISOR_VERSION']}/{asset}", pins[f"CLOUD_HYPERVISOR_SHA256_{arch}"], 0o755),
        "firmware.fd": (f"https://github.com/cloud-hypervisor/edk2/releases/download/{pins['CLOUDHV_FIRMWARE_RELEASE']}/{pins[f'CLOUDHV_FIRMWARE_{arch}']}", pins[f"CLOUDHV_FIRMWARE_SHA256_{arch}"], 0o644),
    }


def sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as stream:
        while chunk := stream.read(1_048_576):
            digest.update(chunk)
    return digest.hexdigest()


def current(path, expected):
    try:
        return sha256(path) == expected
    except FileNotFoundError:
        return False


def obtain(url, opener, files):
    """The file at url, or the file of the same name in PAWS_IMAGE_FILES where GitHub is out of reach."""
    if files:
        return release.read_regular(pathlib.Path(files) / url.rpartition("/")[2], DOWNLOAD_LIMIT)
    with opener(url, timeout=300) as response:
        content = response.read(DOWNLOAD_LIMIT + 1)
    if len(content) > DOWNLOAD_LIMIT:
        raise ValueError(f"{url} exceeds the size limit")
    return content


def fetch_hypervisor(opener=urllib.request.urlopen, files=None):
    """Put the Cloud Hypervisor binary and firmware that image.env pins in HOST_FILES, unless they are there already."""
    files = os.environ.get("PAWS_IMAGE_FILES") if files is None else files
    pins = read_image_env(deploy() / "image.env")
    result = {}
    for name, (url, expected, mode) in hypervisor_pins(pins, architecture()).items():
        target = HOST_FILES / name
        if current(target, expected):
            result[name] = "kept"
            continue
        content = obtain(url, opener, files)
        # Security: Every issue VM runs this binary with access to KVM, so only the pinned bytes go in.
        if hashlib.sha256(content).hexdigest() != expected:
            raise ValueError(f"Checksum mismatch for {url}")
        installer.write_atomic(target, content, mode)
        result[name] = "installed"
    result["version"] = pins["CLOUD_HYPERVISOR_VERSION"]
    return result


def missing_tools():
    return [f"{tool} ({package})" for tool, package in TOOLS.items() if shutil.which(tool, path=TOOL_PATH) is None]


def check_host():
    if not KVM.is_char_device():
        raise ValueError(f"{KVM} is missing: a VM host needs KVM")
    missing = missing_tools()
    if missing:
        raise ValueError("A VM host needs " + ", ".join(missing) + ": install them, then run vm-host init again")


def run(arguments):
    """A long step whose output goes to stderr, so stdout keeps the one JSON line."""
    env = {**release.COMMAND_ENV, "PATH": TOOL_PATH, **{key: value for key, value in os.environ.items() if key.startswith("PAWS_IMAGE_")}}
    subprocess.run([str(argument) for argument in arguments], env=env, stdin=subprocess.DEVNULL, stdout=2, check=True)


def built_image(pins, arch):
    return BASE_DISKS / f"paws-issue-vm-{pins['UBUNTU_SERIAL']}-runner-{pins['PAWS_RUNNER_VERSION']}-{arch}.raw"


def base_disk(image, build):
    """Set the base disk that new overlays start from. A base disk keeps its name and path for as long as it is there."""
    record = read_base_record()
    if image is None and not build:
        if record["image"] is None or not (BASE_DISKS / record["image"]).is_file():
            raise ValueError("Give --image or --build: this host has no base disk yet")
        return {"status": "kept", **record}
    if build:
        image = built_image(read_image_env(deploy() / "image.env"), architecture())
        if not image.is_file():
            run([deploy() / "base-disk.sh", "build", "--out", BASE_DISKS])
    image = pathlib.Path(image)
    if not image.is_file():
        raise ValueError(f"No base disk at {image}")
    if not BASE_NAME.fullmatch(image.name):
        raise ValueError(f"A base disk's name is letters, digits, dots, dashes and underscores, ending in .raw: {image.name}")
    target = BASE_DISKS / image.name
    if not target.exists():
        partial = BASE_DISKS / f".{image.name}.part"
        try:
            run(["cp", "--sparse=always", image, partial])
            partial.rename(target)
        finally:
            partial.unlink(missing_ok=True)
    elif not os.path.samefile(image, target):
        # Invariant: Each overlay names its base disk by path, so a file there is never replaced.
        raise ValueError(f"{target} exists and is another file: give the new base disk another name")
    target.chmod(0o444)
    match = IMAGE_NAME.fullmatch(image.name)
    chosen = {"image": image.name, "runner": match.group(1) if match else None}
    if chosen == record:
        return {"status": "kept", **record}
    write_base_record(chosen, (set(read_retired()) | {record["image"]}) - {None, chosen["image"]})
    return {"status": "created" if record["image"] is None else "replaced", **chosen}


def runner_ids():
    runner = pwd.getpwnam(installer.RUNNER)
    return runner.pw_uid, runner.pw_gid


def disk_folder():
    """The runner daemon's folder of overlays. Each VM's account only passes through it to the one file vm.sh gives it."""
    installer.root_directory(DISKS.parent)
    try:
        DISKS.mkdir(mode=0o711)
    except FileExistsError:
        pass
    if not stat.S_ISDIR(DISKS.lstat().st_mode):
        raise ValueError(f"{DISKS} is not a folder")
    os.chown(DISKS, *runner_ids())
    DISKS.chmod(0o711)


def backing_file(path):
    """The backing file that a qcow2 overlay names, from its header, or None."""
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(descriptor, "rb") as stream:
        header = stream.read(20)
        if len(header) < 20 or header[:4] != QCOW2_MAGIC:
            raise ValueError(f"{path} is not a qcow2 file")
        offset, size = int.from_bytes(header[8:16], "big"), int.from_bytes(header[16:20], "big")
        if offset == 0:
            return None
        if size > 1023:
            raise ValueError(f"{path} names a backing file that is too long")
        stream.seek(offset)
        return pathlib.Path(os.fsdecode(stream.read(size)))


def overlays():
    return [path for path in DISKS.iterdir() if stat.S_ISREG(path.lstat().st_mode)] if DISKS.is_dir() else []


def prune_base_disks():
    """Delete the base disks that VMs no longer start from once no overlay names them."""
    retired = read_retired()
    if not retired:
        return []
    try:
        used = {backing_file(path) for path in overlays()}
    # Why: A file that can't be read, such as one qemu-img is still writing, may name any base disk.
    except (OSError, ValueError):
        return []
    removed = [name for name in retired if BASE_DISKS / name not in used]
    for name in removed:
        (BASE_DISKS / name).unlink(missing_ok=True)
    if removed:
        write_base_record(read_base_record(), set(retired) - set(removed))
    return removed


def stored_base_record():
    try:
        return json.loads(release.read_regular(BASE_RECORD, 65536))
    except FileNotFoundError:
        return {}


def read_base_record():
    """The base disk that new overlays start from, and its runner release."""
    record = stored_base_record()
    return {"image": record.get("image"), "runner": record.get("runner")}


def read_retired():
    """Base disks that VMs no longer start from, kept while an overlay may name them."""
    return sorted(name for name in stored_base_record().get("retired", []) if isinstance(name, str) and BASE_NAME.fullmatch(name))


def write_base_record(record, retired):
    installer.write_atomic(BASE_RECORD, json.dumps({**record, "retired": sorted(retired)}).encode(), 0o644)


def systemctl(*arguments):
    installer.release.command(["/usr/bin/systemctl", *arguments])


def leave_issue_vm_setup():
    """Turn off what package configuration set up while this machine had no marker and so counted as an issue VM."""
    systemctl("disable", "--now", "--", "paws-runner-agents.path", "paws-runner-packages.path")
    if LINGER.exists():
        release.command([installer.LOGINCTL, "disable-linger", installer.RUNNER])
        return {"linger": "disabled"}
    return {}


def init(image=None, build=False, opener=urllib.request.urlopen):
    if installer.ISSUE_VM.exists():
        raise ValueError(f"{installer.ISSUE_VM} exists: this machine is an issue VM and can't be a VM host")
    check_host()
    report = {"role": release.VM_HOST}
    installer.place_role_files(release.VM_HOST)
    installer.root_directory(VM_STATE, 0o711)
    installer.root_directory(BASE_DISKS)
    report["hypervisor"] = fetch_hypervisor(opener)
    report["baseDisk"] = base_disk(image, build)
    disk_folder()
    report["removedBaseDisks"] = prune_base_disks()
    report.update(leave_issue_vm_setup())
    new = not installer.VM_HOST.exists()
    installer.write_atomic(installer.VM_HOST, b"", 0o644)
    systemctl("daemon-reload")
    # Invariant: The daemon reads the marker when it starts, so it manages VMs only after this restart.
    if new:
        systemctl("try-restart", "--", "paws-runner.service")
    report["restarted"] = new
    print(NETWORK, file=sys.stderr)
    return report


def update(opener=urllib.request.urlopen):
    """What package configuration runs on a VM host: the hypervisor and firmware that this package's image.env pins."""
    report = {"hypervisor": fetch_hypervisor(opener)}
    base = read_base_record()
    package = installer.installed_version()
    report["baseDisk"] = {**base, "package": package}
    report["removedBaseDisks"] = prune_base_disks()
    if base["runner"] != package:
        print(f"Warning: The base disk {base['image']} has runner {base['runner']}, and this host runs {package}. New issue VMs start from that base disk.", file=sys.stderr)
    return report


def update_reported(opener=urllib.request.urlopen):
    """`update` for package configuration: a failed step is reported, not raised, so the runner still restarts."""
    try:
        return update(opener)
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        message = " ".join(str(error).split())[:300]
        print(f"Warning: Could not update the VM host: {message}. Run sudo /opt/paws-runner/bin/paws-runner runner vm-host update to try again.", file=sys.stderr)
        return {"status": "failed", "message": message}


def status():
    pins = read_image_env(deploy() / "image.env")
    files = hypervisor_pins(pins, architecture())
    return {
        "vmHost": installer.VM_HOST.exists(),
        "kvm": KVM.is_char_device(),
        "missingTools": missing_tools(),
        "hypervisor": {"version": pins["CLOUD_HYPERVISOR_VERSION"], **{name: current(HOST_FILES / name, expected) for name, (_, expected, _) in files.items()}},
        "disks": {"exists": DISKS.is_dir(), "overlays": len(overlays())},
        "baseDisk": read_base_record(),
        "runner": installer.installed_version(),
    }


def main():
    parser = argparse.ArgumentParser(prog="paws-runner runner vm-host")
    commands = parser.add_subparsers(dest="command", required=True)
    setup = commands.add_parser("init", help="Set this machine up as a VM host")
    source = setup.add_mutually_exclusive_group()
    source.add_argument("--image", help="A built base disk (.raw)")
    source.add_argument("--build", action="store_true", help="Build the base disk first")
    commands.add_parser("update", help="Put the pinned hypervisor and firmware in place")
    commands.add_parser("status", help="Show what this VM host has")
    arguments = parser.parse_args()
    if os.getuid() != 0:
        sys.exit("vm-host must run as root")
    try:
        if arguments.command == "init":
            print(json.dumps(init(arguments.image, arguments.build)))
        elif arguments.command == "update":
            print(json.dumps(update()))
        else:
            print(json.dumps(status()))
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        sys.exit(f"vm-host {arguments.command} failed: {' '.join(str(error).split())[:300]}")


if __name__ == "__main__":
    main()
