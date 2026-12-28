import argparse
import hashlib
import importlib.util
import json
import os
import pathlib
import re
import shutil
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
POOL = pathlib.Path("/var/lib/paws-runner/issue-vms/pool.img")
POOL_UNIT = "paws-issue-vm-pool.service"
KVM = pathlib.Path("/dev/kvm")
LINGER = installer.LINGER / installer.RUNNER
TOOLS = {"mkfs.vfat": "dosfstools", "mcopy": "mtools", "qemu-img": "qemu-utils"}
TOOL_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
DOWNLOAD_LIMIT = 268_435_456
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


def base_disk(image, build, disk_gb):
    """Make the pool with the base disk in it, once. A host that has a pool keeps it."""
    if POOL.exists():
        return {"status": "kept", **read_base_record()}
    if disk_gb is None or (image is None) == (not build):
        raise ValueError("Give --disk-gb and either --image or --build: this host has no disk pool yet")
    if build:
        run([deploy() / "base-disk.sh", "build", "--out", BASE_DISKS])
        image = built_image(read_image_env(deploy() / "image.env"), architecture())
    image = pathlib.Path(image)
    if not image.is_file():
        raise ValueError(f"No base disk at {image}")
    run([deploy() / "disk.sh", "init", str(disk_gb), image])
    match = IMAGE_NAME.fullmatch(image.name)
    record = {"image": image.name, "runner": match.group(1) if match else None}
    installer.write_atomic(BASE_RECORD, json.dumps(record).encode(), 0o644)
    return {"status": "created", **record}


def read_base_record():
    try:
        return json.loads(release.read_regular(BASE_RECORD, 4096))
    except FileNotFoundError:
        return {"image": None, "runner": None}


def systemctl(*arguments):
    installer.release.command(["/usr/bin/systemctl", *arguments])


def leave_issue_vm_setup():
    """Turn off what package configuration set up while this machine had no marker and so counted as an issue VM."""
    systemctl("disable", "--now", "--", "paws-runner-agents.path", "paws-runner-packages.path")
    if LINGER.exists():
        release.command([installer.LOGINCTL, "disable-linger", installer.RUNNER])
        return {"linger": "disabled"}
    return {}


def init(image=None, build=False, disk_gb=None, opener=urllib.request.urlopen):
    if installer.ISSUE_VM.exists():
        raise ValueError(f"{installer.ISSUE_VM} exists: this machine is an issue VM and can't be a VM host")
    check_host()
    report = {"role": release.VM_HOST}
    installer.place_role_files(release.VM_HOST)
    installer.root_directory(VM_STATE, 0o711)
    report["hypervisor"] = fetch_hypervisor(opener)
    report["baseDisk"] = base_disk(image, build, disk_gb)
    systemctl("enable", "--", POOL_UNIT)
    report.update(leave_issue_vm_setup())
    new = not installer.VM_HOST.exists()
    installer.write_atomic(installer.VM_HOST, b"", 0o644)
    systemctl("daemon-reload")
    systemctl("start", "--", POOL_UNIT)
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


def unit_state(verb, unit):
    result = subprocess.run(["/usr/bin/systemctl", verb, "--", unit], env=release.COMMAND_ENV, stdin=subprocess.DEVNULL, capture_output=True, timeout=60)
    return result.stdout.decode().strip() or "unknown"


def status():
    pins = read_image_env(deploy() / "image.env")
    files = hypervisor_pins(pins, architecture())
    return {
        "vmHost": installer.VM_HOST.exists(),
        "kvm": KVM.is_char_device(),
        "missingTools": missing_tools(),
        "hypervisor": {"version": pins["CLOUD_HYPERVISOR_VERSION"], **{name: current(HOST_FILES / name, expected) for name, (_, expected, _) in files.items()}},
        "pool": {"exists": POOL.exists(), "enabled": unit_state("is-enabled", POOL_UNIT), "active": unit_state("is-active", POOL_UNIT)},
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
    setup.add_argument("--disk-gb", type=int, help="Size of the disk pool for issue VMs, in GB")
    commands.add_parser("update", help="Put the pinned hypervisor and firmware in place")
    commands.add_parser("status", help="Show what this VM host has")
    arguments = parser.parse_args()
    if os.getuid() != 0:
        sys.exit("vm-host must run as root")
    if getattr(arguments, "disk_gb", None) is not None and arguments.disk_gb < 1:
        sys.exit("--disk-gb must be a whole number of GB")
    try:
        if arguments.command == "init":
            print(json.dumps(init(arguments.image, arguments.build, arguments.disk_gb)))
        elif arguments.command == "update":
            print(json.dumps(update()))
        else:
            print(json.dumps(status()))
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        sys.exit(f"vm-host {arguments.command} failed: {' '.join(str(error).split())[:300]}")


if __name__ == "__main__":
    main()
