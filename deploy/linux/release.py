import argparse
import datetime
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
import urllib.parse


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
AGENT_PACKAGES = {
    "claude": "@agentclientprotocol/claude-agent-acp",
    "codex": "@agentclientprotocol/codex-acp",
    "opencode": "@opencode/cli",
}
AGENT_ONLY = frozenset({*AGENT_PACKAGES.values(), "@anthropic-ai/claude-agent-sdk", "@openai/codex"})
CODEX_VENDOR = f"node_modules/@openai/codex-linux-{ARCHITECTURE[0]}/vendor/{ARCHITECTURE[1]}-unknown-linux-musl"
PROVIDER_EXECUTABLES = {
    "claude-agent-acp": ("claude", "node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js", True),
    "claude": ("claude", f"node_modules/@anthropic-ai/claude-agent-sdk-linux-{ARCHITECTURE[0]}/claude", False),
    "codex-acp": ("codex", "node_modules/@agentclientprotocol/codex-acp/dist/index.js", True),
    "codex": ("codex", "node_modules/@openai/codex/bin/codex.js", True),
    "opencode": ("opencode", f"node_modules/@opencode/cli-linux-{ARCHITECTURE[0]}{'-baseline' if ARCHITECTURE[0] == 'x64' else ''}/bin/opencode", False),
}
AGENT_NATIVE_PACKAGE = {
    "claude": "@anthropic-ai/claude-agent-sdk",
    "codex": "@openai/codex",
    "opencode": "@opencode/cli",
}
AGENT_NATIVE = {
    "claude": (f"node_modules/@anthropic-ai/claude-agent-sdk-linux-{ARCHITECTURE[0]}/claude",),
    "codex": (CODEX_VENDOR + "/bin/codex",),
    "opencode": (),
}
# Why: Codex checks for codex-code-mode-host at startup even when voice mode is disabled.
AGENT_DROPPED = {
    "claude": (),
    "codex": (CODEX_VENDOR + "/codex-resources/voice",),
    "opencode": (),
}
AGENT_MANIFEST_LIMIT = 8_388_608
INTEGRITY = re.compile(r"sha512-[A-Za-z0-9+/]{86}==\Z")
PACKAGE_PATH = re.compile(r"(?:@[A-Za-z0-9][A-Za-z0-9._-]*/)?[A-Za-z0-9][A-Za-z0-9._-]*(?:/(?:@[A-Za-z0-9][A-Za-z0-9._-]*/)?[A-Za-z0-9][A-Za-z0-9._-]*)*\Z")
# Security: A plugin agent's program is a file inside its own package: no shell line, no "..", no absolute path.
PLUGIN_AGENT = re.compile(r"[a-z][a-z0-9-]{0,63}\Z")
PROGRAM_PATH = re.compile(r"[A-Za-z0-9_][A-Za-z0-9._-]*(?:/[A-Za-z0-9_][A-Za-z0-9._-]*)*\Z")
EXACT_VERSION = re.compile(r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?\Z")
SEMVER = re.compile(r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\Z")
ASSETS = {
    "agents.json",
    "paws-agent@.service",
    "paws-agent-sweep@.service",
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
REQUIRED = {
    "bin/bun",
    "bin/mise",
    "bin/paws-runner",
    "agent-bin/gh",
    "bin/rulecheck",
    "bin/rulecheck-evaluator",
    "app/package.json",
    "app/bun.lock",
    "app/src/index.ts",
    "app/src/runner-cli/main.ts",
    "app/src/acp/ask-team-mcp.ts",
    "app/src/process/process-anchor.ts",
} | {f"deploy/linux/{name}" for name in ASSETS}
BINARIES = ("bin/bun", "bin/mise", "bin/paws-runner", "agent-bin/gh", "bin/rulecheck", "bin/rulecheck-evaluator")
# Why: Bun would otherwise read .env and bunfig.toml (which can preload code) from the working directory.
RUNNER_LAUNCHER = b"#!/bin/sh\nexec /opt/paws-runner/bin/bun --no-env-file --config=/dev/null /opt/paws-runner/current/src/runner-cli/main.ts \"$@\"\n"
COMMAND_ENV = {"PATH": "/usr/bin:/bin", "HOME": "/nonexistent", "LANG": "C"}


def command(arguments):
    result = subprocess.run(arguments, env=COMMAND_ENV, stdin=subprocess.DEVNULL, capture_output=True, check=False, timeout=60)
    if result.returncode != 0:
        raise ValueError(f"Required command failed: {arguments[0]}")
    return result.stdout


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
    allowed = name in BINARIES or name in ("app/package.json", "app/bun.lock") or len(parts) > 2 and parts[:2] in (["app", "src"], ["app", "node_modules"]) or len(parts) > 4 and parts[:2] == ["app", "packages"] and parts[3] == "src" or len(parts) == 3 and parts[:2] == ["deploy", "linux"] and parts[2] in ASSETS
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
    shipped = {package_names(name.removeprefix("app/node_modules/").split("/"))[0] for name in seen if name.startswith("app/node_modules/") and not name.startswith("app/node_modules/.bin/")}
    if any(name in AGENT_ONLY or name.startswith(tuple(package + "-" for package in AGENT_ONLY)) for name in shipped) or any(name.startswith("app/node_modules/.bin/") and name.rsplit("/", 1)[1] in PROVIDER_EXECUTABLES for name in seen):
        raise ValueError("Coding agents are installed from agents.json, not shipped in the release")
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


def agent_package_json(agent, version, package=None):
    return {"name": f"paws-agent-{agent}", "private": True, "dependencies": {package or AGENT_PACKAGES[agent]: version}}


def check_agent_entry(agent, entry, package=None):
    """Check one agents.json entry: every package its lockfile can install is listed with its exact version and sha512."""
    if not isinstance(entry, dict) or set(entry) != {"package", "version", "packages", "lockfile"}:
        raise ValueError(f"Invalid agent manifest entry for {agent}")
    if entry["package"] != (package or AGENT_PACKAGES[agent]) or not isinstance(entry["version"], str) or len(entry["version"]) > 64 or not EXACT_VERSION.fullmatch(entry["version"]):
        raise ValueError(f"Invalid agent package or version for {agent}")
    lockfile = entry["lockfile"]
    if not isinstance(lockfile, dict) or set(lockfile) - {"lockfileVersion", "configVersion", "workspaces", "packages"} or not isinstance(lockfile.get("packages"), dict):
        raise ValueError(f"Invalid lockfile for {agent}")
    expected = agent_package_json(agent, entry["version"], entry["package"])
    if lockfile.get("workspaces") != {"": {"name": expected["name"], "dependencies": expected["dependencies"]}}:
        raise ValueError(f"The {agent} lockfile does not pin {entry['package']}@{entry['version']}")
    listed = entry["packages"]
    if not isinstance(listed, list) or not listed:
        raise ValueError(f"Invalid package list for {agent}")
    packages = {}
    for item in listed:
        if not isinstance(item, dict) or set(item) != {"path", "name", "version", "integrity"} or not all(isinstance(item[key], str) for key in item):
            raise ValueError(f"Invalid package entry for {agent}")
        if not PACKAGE_PATH.fullmatch(item["path"]) or not PACKAGE_PATH.fullmatch(item["name"]) or not EXACT_VERSION.fullmatch(item["version"]) or not INTEGRITY.fullmatch(item["integrity"]) or item["path"] in packages:
            raise ValueError(f"Invalid package entry for {agent}: {item.get('path')}")
        packages[item["path"]] = item
    if set(packages) != set(lockfile["packages"]):
        raise ValueError(f"The {agent} lockfile and package list differ")
    for path, locked in lockfile["packages"].items():
        item = packages[path]
        if not isinstance(locked, list) or len(locked) != 4 or locked[0] != f"{item['name']}@{item['version']}" or locked[1] != "" or not isinstance(locked[2], dict) or locked[3] != item["integrity"]:
            raise ValueError(f"The {agent} lockfile entry {path} does not match its pinned version and integrity")
    if packages.get(entry["package"], {}).get("version") != entry["version"]:
        raise ValueError(f"The {agent} lockfile does not install {entry['package']}@{entry['version']}")
    return entry


def parse_agent_manifest(content):
    """Check agents.json: every package the lockfile can install is listed with its exact version and sha512."""
    manifest = json.loads(content, object_pairs_hook=unique_object)
    if not isinstance(manifest, dict) or set(manifest) != {"format", "agents"} or manifest["format"] != 1 or type(manifest["format"]) is not int:
        raise ValueError("Invalid agent manifest")
    agents = manifest["agents"]
    if not isinstance(agents, dict) or set(agents) != set(AGENT_PACKAGES):
        raise ValueError("The agent manifest must list exactly the claude, codex and opencode agents")
    for agent, entry in agents.items():
        check_agent_entry(agent, entry)
    return manifest


def npm_package(package):
    with urllib.request.urlopen(
        "https://registry.npmjs.org/" + urllib.parse.quote(package, safe=""), timeout=15
    ) as response:
        return json.load(response)


def published_at(metadata, version):
    timestamp = metadata["time"].get(version)
    return datetime.datetime.fromisoformat(timestamp.replace("Z", "+00:00")) if timestamp else None


def newest_stable_version(metadata, cutoff):
    eligible = []
    for version, entry in metadata["versions"].items():
        if not SEMVER.fullmatch(version) or entry.get("deprecated") or not entry.get("dist", {}).get("integrity"):
            continue
        published = published_at(metadata, version)
        if published is not None and published <= cutoff:
            eligible.append(version)
    return max(eligible, key=version_parts, default=None)


def version_parts(version):
    return tuple(map(int, version.split("-")[0].split(".")))


def stale_agent_pin(pin, latest, metadata):
    pinned_at = published_at(metadata, pin)
    latest_at = published_at(metadata, latest)
    return pinned_at is not None and latest_at is not None and latest_at - pinned_at > datetime.timedelta(days=14)


def agent_entry(bun, agent, version, workspace, seed=None, registry=None, pins=None, program_package=None):
    """Resolve one agent version's lockfile into an agents.json entry.

    `seed` is a bun.lock whose resolutions are kept; `registry` replaces npm (tests, or the registry
    the runner installs from). `pins` maps package names to the exact versions the resolution must
    take, such as the native build version the Paws catalog checked inside an adapter's range. They
    resolve as overrides, which are then left out of the lockfile: the resolved versions stay pinned
    in it, and the installed package.json still names only the agent. No install script runs and
    nothing is installed: only the lockfile is written.
    """
    package = agent_package_json(agent, version, program_package)
    (workspace / "package.json").write_text(json.dumps({**package, **({"overrides": dict(pins)} if pins else {})}))
    if seed is not None:
        (workspace / "bun.lock").write_bytes(seed)
    home = workspace / "home"
    home.mkdir()
    completed = subprocess.run(
        [str(bun), "install", "--lockfile-only", "--ignore-scripts"],
        cwd=workspace,
        env={**COMMAND_ENV, "HOME": str(home), "BUN_INSTALL_CACHE_DIR": str(home / "cache"), **({"BUN_CONFIG_REGISTRY": registry} if registry else {})},
        stdin=subprocess.DEVNULL,
        capture_output=True,
        timeout=600,
    )
    if completed.returncode != 0:
        raise ValueError(f"Could not resolve the {agent} lockfile: {completed.stderr.decode(errors='replace')[-800:]}")
    lockfile = parse_lockfile((workspace / "bun.lock").read_text())
    lockfile["workspaces"] = {"": {"name": package["name"], "dependencies": package["dependencies"]}}
    lockfile.pop("trustedDependencies", None)
    lockfile.pop("overrides", None)
    packages = []
    for path, locked in sorted(lockfile["packages"].items()):
        if not isinstance(locked, list) or len(locked) != 4 or not isinstance(locked[0], str) or not isinstance(locked[3], str):
            raise ValueError(f"Invalid lockfile package for {agent}")
        # Why: The installer always names the registry itself; a lockfile entry never points at a tarball URL.
        if registry and isinstance(locked, list) and len(locked) > 1 and isinstance(locked[1], str) and locked[1].startswith(registry):
            locked[1] = ""
        name, _, exact = locked[0].rpartition("@")
        packages.append({"path": path, "name": name, "version": exact, "integrity": locked[3]})
    return {"package": program_package or AGENT_PACKAGES[agent], "version": version, "packages": packages, "lockfile": lockfile}


AGENT_REQUEST_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}\Z")


def plugin_package(agent, pin):
    if agent not in AGENT_PACKAGES:
        return pin is None and agent != "grok"
    return (isinstance(pin, dict) and set(pin) == {"kind", "package", "version", "sha256"}
            and pin["kind"] == "package" and pin["package"] == f"@pmdroid/paws-plugin-{agent}"
            and isinstance(pin["version"], str) and len(pin["version"]) <= 64 and EXACT_VERSION.fullmatch(pin["version"])
            and isinstance(pin["sha256"], str) and re.fullmatch("[0-9a-f]{64}", pin["sha256"]))


def check_programs(request):
    agent, program = request["agent"], request["program"]
    if not PLUGIN_AGENT.fullmatch(agent) or not plugin_package(agent, request.get("implementation")) or request["nativeVersion"] is not None:
        raise ValueError("Invalid plugin agent request")
    if agent not in AGENT_PACKAGES and ("review" in request or "implementation" in request):
        raise ValueError("Multiple programs require an approved agent package")
    check_program_path(program, agent in AGENT_PACKAGES)
    if "review" in request:
        review = request["review"]
        if not isinstance(review, dict) or not review or not set(review) <= {"linux-x64", "linux-arm64"}:
            raise ValueError("Invalid review platforms")
        for item in review.values():
            if not isinstance(item, dict) or set(item) != {"version", "integrity", "packages", "program"}:
                raise ValueError("Invalid review program")
            check_program_path(item["program"], False)


def check_program_path(program, allow_platforms):
    if not isinstance(program, dict) or set(program) != {"package", "command"}:
        raise ValueError("Invalid plugin agent program")
    platforms = {"linux-x64", "linux-arm64"}
    names = program["package"]
    if isinstance(names, dict) and (not allow_platforms or set(names) != platforms):
        raise ValueError("Missing adapter platform")
    for name in names.values() if isinstance(names, dict) else [names]:
        if not isinstance(name, str) or not PACKAGE_PATH.fullmatch(name) or name.count("/") > (1 if name.startswith("@") else 0):
            raise ValueError("Invalid plugin agent package")
    files = program["command"]
    if isinstance(files, dict) and (not allow_platforms or set(files) != platforms):
        raise ValueError("Missing adapter platform")
    for command in files.values() if isinstance(files, dict) else [files]:
        if not isinstance(command, str) or len(command) > 256 or not PROGRAM_PATH.fullmatch(command):
            raise ValueError("Invalid plugin agent program")


def parse_agent_requests(content):
    """The agent versions Paws sent the runner: {"format": 1, "requests": [{id, agent, version, integrity, nativeVersion, packages}]}.

    `integrity` is the npm sha512 of the agent package from the Paws catalog. `packages` lists the native
    build package and the platform packages it pins, each with the sha512 the catalog checked; it is
    never empty. At most one request per agent.

    A plugin agent's request also carries `program`: {package, command}, the npm package Paws checked and
    the file inside it that speaks ACP. An approved package may name both per platform, and may also pin
    a review tool per platform. Its `packages` are the agent, its native build and their platform packages.
    """
    document = json.loads(content, object_pairs_hook=unique_object)
    if not isinstance(document, dict) or set(document) != {"format", "requests"} or document["format"] != 1 or type(document["format"]) is not int or not isinstance(document["requests"], list):
        raise ValueError("Invalid agent request file")
    seen = set()
    pins = []
    for request in document["requests"]:
        plugin = isinstance(request, dict) and "program" in request
        required = {"id", "agent", "version", "integrity", "nativeVersion", "packages"}
        if plugin:
            required.add("program")
            required.update({"review", "implementation"} & request.keys())
        if not isinstance(request, dict) or set(request) != required or not isinstance(request["agent"], str):
            raise ValueError("Invalid agent request")
        if not isinstance(request["id"], str) or not AGENT_REQUEST_ID.fullmatch(request["id"]) or request["agent"] in seen:
            raise ValueError("Invalid agent request")
        if plugin:
            check_programs(request)
        elif request["agent"] not in AGENT_PACKAGES:
            raise ValueError("Invalid agent request")
        seen.add(request["agent"])
        pins.append(request)
        pins.extend({**item, "nativeVersion": None} for item in request.get("review", {}).values())
    for request in pins:
        for key in ("version", "nativeVersion"):
            value = request[key]
            if (value is not None or key == "version") and (not isinstance(value, str) or len(value) > 64 or not EXACT_VERSION.fullmatch(value)):
                raise ValueError(f"Invalid agent request {key}")
        if not isinstance(request["integrity"], str) or not INTEGRITY.fullmatch(request["integrity"]):
            raise ValueError("Invalid agent request integrity")
        packages = request["packages"]
        if not isinstance(packages, list) or not packages or len(packages) > 64:
            raise ValueError("Invalid agent request packages")
        for item in packages:
            if not isinstance(item, dict) or set(item) != {"name", "version", "integrity"} or not all(isinstance(item[key], str) for key in item):
                raise ValueError("Invalid agent request package")
            if not PACKAGE_PATH.fullmatch(item["name"]) or item["name"].count("/") > (1 if item["name"].startswith("@") else 0) or len(item["version"]) > 64 or not EXACT_VERSION.fullmatch(item["version"]) or not INTEGRITY.fullmatch(item["integrity"]):
                raise ValueError("Invalid agent request package")
    return document["requests"]


def agent_launcher(name, base="/opt/paws-runner"):
    """Launcher that runs an agent from its current version folder and holds that folder for the session.

    The shared flock on the version folder is inherited by the agent and everything it starts, so the
    installer can tell whether a session still uses a version before it moves `current`.
    """
    agent, target, script = PROVIDER_EXECUTABLES[name]
    folder = f"{base}/agents/{agent}"
    interpreter = f"{base}/bin/bun --no-env-file " if script else ""
    return (
        "#!/bin/sh\n"
        "set -eu\n"
        f"version=$(/usr/bin/readlink -e -- '{folder}/current') || {{ echo 'Coding agent {agent} is not installed. Reinstall paws-runner.' >&2; exit 127; }}\n"
        'exec 9<"$version"\n'
        "/usr/bin/flock --shared 9\n"
        f'exec {interpreter}"$version/{target}" "$@"\n'
    ).encode()


def plugin_launcher(agent, base="/opt/paws-runner", role="adapter"):
    """Launcher for a plugin agent's program, holding its version folder for the session like agent_launcher.

    The program is the version folder's own .paws-program link, so a pending switch never mixes versions.
    The agent name passed PLUGIN_AGENT, so it cannot close the quotes.
    """
    folder = f"{base}/plugin-agents/{agent}"
    link = {"adapter": ".paws-program", "review": ".paws-review"}[role]
    return (
        "#!/bin/sh\n"
        "set -eu\n"
        f"version=$(/usr/bin/readlink -e -- '{folder}/current') || {{ echo 'Plugin agent {agent} is not installed.' >&2; exit 127; }}\n"
        'exec 9<"$version"\n'
        "/usr/bin/flock --shared 9\n"
        f'program="$version/{link}"\n'
        f'if [ "$(/usr/bin/head -c 2 -- "$program")" = "#!" ]; then exec {base}/bin/bun --no-env-file "$program" "$@"; fi\n'
        'exec "$program" "$@"\n'
    ).encode()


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
