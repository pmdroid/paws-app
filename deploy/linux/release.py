import argparse
import hashlib
import io
import json
import os
import pathlib
import platform
import re
import stat
import subprocess
import tarfile
import tempfile
import urllib.request


BUN_VERSION = "1.4.4"
MISE_VERSION = "2026.11.10"
MISE_SHA256 = {
    "linux-x64": "b603a4f48563fc379a794d9ea2cf9f709ed276c9141068604cb0c59fa3e674a9",
    "linux-arm64": "86ef275d541c5243cd20b1c0fcd16810e5f3601113d8db09278d0608617a3833",
}
MISE_LIMIT = 268_435_456
GH_VERSION = "2.103.3"
GH_PLATFORM = {"linux-x64": "linux_amd64", "linux-arm64": "linux_arm64"}
# Security: Check gh against the upstream release checksums before changing the pin.
GH_SHA256 = {
    "linux_amd64": "4c806978ffce1cec70853302a56d70ac6da4f19bae7adca4e1a8ab00633dd91d",
    "linux_arm64": "ee32df2323c8847f5fac6cb6b4b69ca75828e9329a8f22f677021f7b3306ce63",
}
GH_LIMIT = 134_217_728
GH_BINARY_LIMIT = 268_435_456
RULECHECK_VERSION = "0.4.0"
RULECHECK_TARGET = {"linux-x64": "x86_64-unknown-linux-gnu", "linux-arm64": "aarch64-unknown-linux-gnu"}
RULECHECK_SHA256 = {
    "x86_64-unknown-linux-gnu": "b8ff685cbd5137d26a34844a3b38243c448fac41c6cbbb5c39bd745961490712",
    "aarch64-unknown-linux-gnu": "ec9c903ca044c962b6779340cf66a1573cc81b6e87d134795466a51bb9c24f73",
}
RULECHECK_LIMIT = 67_108_864
RULECHECK_BINARIES = ("rulecheck", "rulecheck-evaluator")
# Security: Verify the vendored Moby v29.1.3 script against Git blob a5d13d02e3686c07e4dff208d44dacaf45d35c7d.
DOCKERD_ROOTLESS_SHA256 = "8eb00d61b5e78ffc0dcd628f056389b5859cc61d6fe3ce17b4a3a4b08143c8a5"
ARCHITECTURE = {"x86_64": ("x64", "x86_64"), "aarch64": ("arm64", "aarch64")}.get(platform.machine(), ("unsupported", "unsupported"))
INTEGRITY = re.compile(r"sha512-[A-Za-z0-9+/]{86}==\Z")
PACKAGE_PATH = re.compile(r"(?:@[A-Za-z0-9][A-Za-z0-9._-]*/)?[A-Za-z0-9][A-Za-z0-9._-]*(?:/(?:@[A-Za-z0-9][A-Za-z0-9._-]*/)?[A-Za-z0-9][A-Za-z0-9._-]*)*\Z")
# Security: An agent's program is a file inside its own package: no shell line, no "..", no absolute path.
PLUGIN_AGENT_LIMIT = 8
PLUGIN_AGENT = re.compile(r"[a-z][a-z0-9-]{0,63}\Z")
PROGRAM_PATH = re.compile(r"[A-Za-z0-9_][A-Za-z0-9._-]*(?:/[A-Za-z0-9_][A-Za-z0-9._-]*)*\Z")
EXACT_VERSION = re.compile(r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?\Z")
SEMVER = re.compile(r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\Z")
ASSETS = {
    "paws-agent@.service",
    "paws-runner.service",
    "paws-runner-agents.path",
    "paws-runner-agents.service",
    "paws-runner-packages.path",
    "paws-runner-packages.service",
    "paws-runner.sysusers",
    "paws-runner.tmpfiles",
    "paws-runner.polkit",
    "paws-issue-vm-network@.service",
    "paws-issue-vm-network.service",
    "issue-vm-network.py",
}
# Why: What a VM host needs to run issue VMs and build their base disk, without a paws-app checkout.
VM_HOST_ASSETS = {
    "vm.sh",
    "disk.sh",
    "paws-issue-vm@.service",
    "paws-issue-vm-sleep-check@.service",
    "paws-issue-vm-pool.service",
    "paws-issue-vm-disk@.service",
    "paws-issue-vm.polkit",
    "paws-issue-vm-disk.polkit",
    "paws-issue-vm.sysusers",
    "base-disk.sh",
    "provision.sh",
    "seal.sh",
    "image.env",
}
VM_HOST = "vm-host"
ISSUE_VM = "issue-vm"
ROLES = (VM_HOST, ISSUE_VM)
# Security: The package places these for one role only. A VM host runs no agents, so it gets no rule that lets paws-runner start one; an issue VM runs agents as paws-runner, so it gets no rule that lets paws-runner start or delete VMs and no VM account. Units ship to every machine and refuse to start on the wrong role. An asset left out goes to every role.
ASSET_ROLES = {
    "paws-runner.polkit": {ISSUE_VM},
    "paws-issue-vm.polkit": {VM_HOST},
    "paws-issue-vm-disk.polkit": {VM_HOST},
    "paws-issue-vm.sysusers": {VM_HOST},
}
REQUIRED = {
    "bin/bun",
    "bin/mise",
    "bin/paws-runner",
    "agent-bin/gh",
    "bin/rulecheck",
    "bin/rulecheck-evaluator",
    "app/package.json",
    "app/bun.lock",
    "app/src/runner-cli/main.ts",
    "app/src/acp/ask-team-mcp.ts",
    "app/src/process/process-anchor.ts",
}
DEPLOY_FILES = {f"deploy/linux/{name}" for name in ASSETS} | {f"deploy/issue-vm/{name}" for name in VM_HOST_ASSETS}
REQUIRED |= DEPLOY_FILES
BINARIES = ("bin/bun", "bin/mise", "bin/paws-runner", "agent-bin/gh", "bin/rulecheck", "bin/rulecheck-evaluator")
# Why: Bun would otherwise read .env and bunfig.toml (which can preload code) from the working directory.
RUNNER_LAUNCHER = b"#!/bin/sh\nexec /opt/paws-runner/bin/bun --no-env-file --config=/dev/null /opt/paws-runner/src/runner-cli/main.ts \"$@\"\n"
COMMAND_ENV = {"PATH": "/usr/bin:/bin", "HOME": "/nonexistent", "LANG": "C"}


def command(arguments):
    result = subprocess.run(arguments, env=COMMAND_ENV, stdin=subprocess.DEVNULL, capture_output=True, check=False, timeout=60)
    if result.returncode != 0:
        raise ValueError(f"Required command failed: {arguments[0]}")
    return result.stdout


def role_assets(role):
    """The assets a machine of `role` uses; the package carries them all."""
    if role not in ROLES:
        raise ValueError("Unknown runner role")
    return {name for name in ASSETS | VM_HOST_ASSETS if role in ASSET_ROLES.get(name, ROLES)}


def asset_path(name):
    """Where an asset is in the runner archive and under /opt/paws-runner."""
    if name in ASSETS:
        return f"deploy/linux/{name}"
    if name in VM_HOST_ASSETS:
        return f"deploy/issue-vm/{name}"
    raise ValueError("Unknown runner asset")


def mise_url(platform_name):
    if platform_name not in MISE_SHA256:
        raise ValueError("Unsupported mise platform")
    return f"https://github.com/jdx/mise/releases/download/v{MISE_VERSION}/mise-v{MISE_VERSION}-{platform_name}"


def verify_mise(content, platform_name):
    if platform_name not in MISE_SHA256:
        raise ValueError("Unsupported mise platform")
    if hashlib.sha256(content).hexdigest() != MISE_SHA256[platform_name]:
        raise ValueError(f"mise {MISE_VERSION} {platform_name} checksum mismatch")
    return content


def verify_dockerd_rootless(content):
    if hashlib.sha256(content).hexdigest() != DOCKERD_ROOTLESS_SHA256:
        raise ValueError("dockerd-rootless.sh checksum mismatch")
    return content


def download_mise(platform_name, opener=urllib.request.urlopen):
    with opener(mise_url(platform_name), timeout=300) as response:
        content = response.read(MISE_LIMIT + 1)
    if len(content) > MISE_LIMIT:
        raise ValueError("mise download exceeds size limit")
    return verify_mise(content, platform_name)


def gh_platform(platform_name):
    if platform_name not in GH_PLATFORM:
        raise ValueError("Unsupported gh platform")
    return GH_PLATFORM[platform_name]


def gh_url(platform_name):
    name = gh_platform(platform_name)
    return f"https://github.com/cli/cli/releases/download/v{GH_VERSION}/gh_{GH_VERSION}_{name}.tar.gz"


def verify_gh(content, platform_name):
    """Check the gh release tarball against its pinned sha256."""
    name = gh_platform(platform_name)
    if hashlib.sha256(content).hexdigest() != GH_SHA256[name]:
        raise ValueError(f"gh {GH_VERSION} {name} checksum mismatch")
    return content


def extract_gh(content, platform_name):
    """bin/gh from a verified gh release tarball; nothing else in it ships."""
    name = f"gh_{GH_VERSION}_{gh_platform(platform_name)}/bin/gh"
    with tarfile.open(fileobj=io.BytesIO(content), mode="r:gz") as archive:
        try:
            member = archive.getmember(name)
        except KeyError as error:
            raise ValueError("gh release tarball has no bin/gh") from error
        if not member.isreg() or member.size > GH_BINARY_LIMIT:
            raise ValueError("gh release tarball has no regular bin/gh")
        return archive.extractfile(member).read()


def download_gh(platform_name, opener=urllib.request.urlopen):
    """Download the pinned gh release tarball, verify it, and return its bin/gh."""
    with opener(gh_url(platform_name), timeout=300) as response:
        content = response.read(GH_LIMIT + 1)
    if len(content) > GH_LIMIT:
        raise ValueError("gh download exceeds size limit")
    return extract_gh(verify_gh(content, platform_name), platform_name)


def rulecheck_target(platform_name):
    if platform_name not in RULECHECK_TARGET:
        raise ValueError("Unsupported Rulecheck platform")
    return RULECHECK_TARGET[platform_name]


def rulecheck_url(platform_name):
    target = rulecheck_target(platform_name)
    return f"https://github.com/pmdroid/rulecheck/releases/download/rust-v{RULECHECK_VERSION}/rulecheck-{RULECHECK_VERSION}-{target}.tar.gz"


def verify_rulecheck(content, platform_name):
    target = rulecheck_target(platform_name)
    if hashlib.sha256(content).hexdigest() != RULECHECK_SHA256[target]:
        raise ValueError(f"Rulecheck {RULECHECK_VERSION} {target} checksum mismatch")
    return content


def extract_rulecheck(content, platform_name):
    folder = f"rulecheck-{RULECHECK_VERSION}-{rulecheck_target(platform_name)}/bin"
    binaries = {}
    with tarfile.open(fileobj=io.BytesIO(content), mode="r:gz") as archive:
        for name in RULECHECK_BINARIES:
            try:
                member = archive.getmember(f"{folder}/{name}")
            except KeyError as error:
                raise ValueError(f"Rulecheck archive has no bin/{name}") from error
            if not member.isreg() or member.size > RULECHECK_LIMIT:
                raise ValueError(f"Rulecheck archive has no regular bin/{name}")
            binaries[name] = archive.extractfile(member).read()
    return binaries


def download_rulecheck(platform_name, opener=urllib.request.urlopen):
    with opener(rulecheck_url(platform_name), timeout=300) as response:
        content = response.read(RULECHECK_LIMIT + 1)
    if len(content) > RULECHECK_LIMIT:
        raise ValueError("Rulecheck download exceeds size limit")
    return extract_rulecheck(verify_rulecheck(content, platform_name), platform_name)


def check_rulecheck_pin(mise_toml):
    pinned = re.search(r'^"github:pmdroid/rulecheck"\s*=\s*"rust-v([0-9.]+)"', mise_toml, re.MULTILINE)
    if pinned is None or pinned.group(1) != RULECHECK_VERSION:
        found = pinned.group(1) if pinned else None
        raise ValueError(f"deploy/linux/release.py bundles Rulecheck {RULECHECK_VERSION} but mise.toml pins {found}")


def read_regular(path, limit):
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > limit:
            raise ValueError("Invalid release input file")
        with os.fdopen(descriptor, "rb", closefd=False) as stream:
            content = stream.read(limit + 1)
        if len(content) > limit:
            raise ValueError("Release input exceeds size limit")
        return content
    finally:
        os.close(descriptor)


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Duplicate manifest field")
        result[key] = value
    return result


def parse_manifest(content):
    manifest = json.loads(content, object_pairs_hook=unique_object)
    if not isinstance(manifest, dict) or set(manifest) != {"format", "version", "platform", "bunVersion", "artifactSha256"}:
        raise ValueError("Invalid release manifest fields")
    if type(manifest["format"]) is not int or manifest["format"] != 1 or manifest["bunVersion"] != BUN_VERSION:
        raise ValueError("Unsupported release format or Bun version")
    if not isinstance(manifest["version"], str) or len(manifest["version"]) > 32 or not SEMVER.fullmatch(manifest["version"]):
        raise ValueError("Invalid release version")
    if manifest["platform"] not in ("linux-x64", "linux-arm64") or not isinstance(manifest["artifactSha256"], str) or not re.fullmatch(r"[0-9a-f]{64}", manifest["artifactSha256"]):
        raise ValueError("Invalid release platform or artifact digest")
    return manifest


def check_platform(manifest):
    actual = {"x86_64": "linux-x64", "aarch64": "linux-arm64"}.get(platform.machine())
    if platform.system() != "Linux" or actual != manifest["platform"]:
        raise ValueError("Release does not match this Linux host")


def validate_member(member):
    name = member.name
    parts = name.split("/")
    if member.type not in (tarfile.REGTYPE, tarfile.AREGTYPE) or member.size < 0 or member.mode not in (0o644, 0o755) or any(part in ("", ".", "..") or not re.fullmatch(r"[A-Za-z0-9@._+-]+", part) for part in parts):
        raise ValueError("Unsafe release archive member")
    allowed = name in BINARIES or name in ("app/package.json", "app/bun.lock") or len(parts) > 2 and parts[:2] in (["app", "src"], ["app", "node_modules"]) or len(parts) > 4 and parts[:2] == ["app", "packages"] and parts[3] == "src" or name in DEPLOY_FILES
    if not allowed:
        raise ValueError("Unexpected release archive member")
    if any(part.startswith(".") and part != ".bin" for part in parts):
        raise ValueError("Hidden release archive member")


def inspect_archive(path):
    seen = {}
    total = 0
    with open(path, "rb") as archive:
        size = os.fstat(archive.fileno()).st_size
        while True:
            header = archive.read(512)
            if len(header) != 512:
                raise ValueError("Truncated release archive")
            if header == bytes(512):
                remaining = size - archive.tell()
                if not 512 <= remaining <= 10240 or any(archive.read(remaining)):
                    raise ValueError("Unexpected release archive trailer")
                break
            if header[257:265] != b"ustar\x0000":
                raise ValueError("Unsupported release archive format")
            try:
                member = tarfile.TarInfo.frombuf(header, "utf-8", "strict")
            except tarfile.HeaderError as error:
                raise ValueError("Invalid release archive header") from error
            validate_member(member)
            if member.name in seen:
                raise ValueError("Duplicate release archive member")
            member.offset_data = archive.tell()
            seen[member.name] = member
            total += member.size
            if len(seen) > 100000 or total > 2_147_483_648 or member.size > 536_870_912:
                raise ValueError("Release archive exceeds size limits")
            following = archive.tell() + (member.size + 511) // 512 * 512
            if following > size:
                raise ValueError("Truncated release archive payload")
            archive.seek(following)
    if not REQUIRED <= seen.keys():
        raise ValueError("Release archive is missing required runtime files")
    if seen["bin/mise"].mode != 0o755:
        raise ValueError("Bundled mise must be executable")
    if seen["agent-bin/gh"].mode != 0o755:
        raise ValueError("Bundled gh must be executable")
    if seen["bin/paws-runner"].mode != 0o755:
        raise ValueError("Bundled runner launcher must be executable")
    return seen


def package_names(parts):
    """Package names along a node_modules path: a/node_modules/@b/c/x.js -> [a, @b/c]."""
    names = []
    index = 0
    while index < len(parts):
        if index == 0 or parts[index - 1] == "node_modules":
            if parts[index].startswith("@"):
                if index + 1 == len(parts):
                    break
                names.append(parts[index] + "/" + parts[index + 1])
                index += 1
            elif parts[index] not in ("node_modules", ".bin"):
                names.append(parts[index])
        index += 1
    return names


def strip_trailing_commas(text):
    """bun.lock is JSON with trailing commas. Drop each comma that closes an object or array."""
    output = []
    in_string = False
    escaped = False
    index = 0
    while index < len(text):
        character = text[index]
        if in_string:
            if escaped:
                escaped = False
            elif character == "\\":
                escaped = True
            elif character == '"':
                in_string = False
        elif character == '"':
            in_string = True
        elif character == ",":
            following = index + 1
            while following < len(text) and text[following] in " \t\r\n":
                following += 1
            if following < len(text) and text[following] in "}]":
                index += 1
                continue
        output.append(character)
        index += 1
    return "".join(output)


def parse_lockfile(text):
    lockfile = json.loads(strip_trailing_commas(text), object_pairs_hook=unique_object)
    if not isinstance(lockfile, dict) or not isinstance(lockfile.get("packages"), dict) or not isinstance(lockfile.get("workspaces"), dict):
        raise ValueError("Invalid bun.lock")
    return lockfile


def locked_packages(lockfile):
    """{node_modules path: (name, version)} of a parsed bun.lock."""
    packages = {}
    for path, locked in lockfile["packages"].items():
        # Security: bun checks only what the lockfile pins, so an entry without a sha512 or from a URL is refused.
        if not PACKAGE_PATH.fullmatch(path) or not isinstance(locked, list) or len(locked) != 4 or not all(isinstance(locked[index], str) for index in (0, 1, 3)) or locked[1] != "" or not INTEGRITY.fullmatch(locked[3]):
            raise ValueError(f"The lockfile does not pin {path} to an npm package with a sha512")
        name, _, version = locked[0].rpartition("@")
        if not PACKAGE_PATH.fullmatch(name) or not EXACT_VERSION.fullmatch(version):
            raise ValueError(f"The lockfile has no exact npm version for {path}")
        packages[path] = (name, version)
    return packages


def agent_programs(target):
    """{"program": (package, command), "review": …} of an agent on this machine's platform."""
    programs = {}
    for role in ("program", "review"):
        if role in target:
            package, command = (value[f"linux-{ARCHITECTURE[0]}"] if isinstance(value, dict) else value for value in (target[role]["package"], target[role]["command"]))
            if not PACKAGE_PATH.fullmatch(package) or not PROGRAM_PATH.fullmatch(command):
                raise ValueError(f"Invalid {role} of agent {target['agent']}")
            programs[role] = (package, command)
    return programs


def parse_agent_list(content):
    """The agents of the list Paws made for this VM: {"format": 1, "agents": [{id, agent, version, program, review?, lockfile}]}."""
    document = json.loads(content, object_pairs_hook=unique_object)
    if not isinstance(document, dict) or set(document) != {"format", "agents"} or document["format"] != 1 or not isinstance(document["agents"], list) or len(document["agents"]) > PLUGIN_AGENT_LIMIT:
        raise ValueError("Invalid list of agents")
    seen = set()
    for target in document["agents"]:
        if not isinstance(target, dict) or set(target) - {"review"} != {"id", "agent", "version", "program", "lockfile"} or not PLUGIN_AGENT.fullmatch(target["agent"]) or target["agent"] in seen:
            raise ValueError("Invalid agent on the list")
        seen.add(target["agent"])
        agent_programs(target)
    return document["agents"]


def agent_launcher(program, script, base):
    """Runs an installed agent's program: a node script with the runner's Bun, anything else itself. Both paths come from checked names, so they cannot close the quotes."""
    interpreter = f"'{base}/bin/bun' --no-env-file " if script else ""
    return f"#!/bin/sh\nexec {interpreter}'{program}' \"$@\"\n".encode()


def snapshot_artifact(source, destination):
    descriptor = os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    digest = hashlib.sha256()
    total = 0
    try:
        if not stat.S_ISREG(os.fstat(descriptor).st_mode):
            raise ValueError("Invalid release artifact")
        with os.fdopen(descriptor, "rb", closefd=False) as incoming, open(destination, "xb") as outgoing:
            os.chmod(destination, 0o600)
            while True:
                chunk = incoming.read(1_048_576)
                if not chunk:
                    break
                total += len(chunk)
                if total > 2_147_483_648:
                    raise ValueError("Release artifact exceeds size limit")
                digest.update(chunk)
                outgoing.write(chunk)
            outgoing.flush()
            os.fsync(outgoing.fileno())
    finally:
        os.close(descriptor)
    return digest.hexdigest()


def verify_release(arguments, staging):
    manifest_bytes = read_regular(arguments.manifest, 65_536)
    (staging / "manifest.json").write_bytes(manifest_bytes)
    manifest = parse_manifest(manifest_bytes)
    check_platform(manifest)
    artifact = staging / "artifact.tar"
    if snapshot_artifact(arguments.artifact, artifact) != manifest["artifactSha256"]:
        raise ValueError("Release artifact digest mismatch")
    inspect_archive(artifact)
    return manifest, artifact, "apt"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("operation", choices=("verify",))
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--signature")
    parser.add_argument("--artifact", required=True)
    parser.add_argument("--release-key")
    arguments = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="paws-release-") as directory:
        manifest, _, fingerprint = verify_release(arguments, pathlib.Path(directory))
        print(json.dumps({"verified": True, "version": manifest["version"], "platform": manifest["platform"], "releaseKeyFingerprint": fingerprint}))


if __name__ == "__main__":
    main()
