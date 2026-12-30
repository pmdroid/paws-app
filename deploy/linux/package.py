import argparse
import hashlib
import importlib.util
import io
import json
import os
import pathlib
import re
import stat
import subprocess
import tarfile
import tempfile


spec = importlib.util.spec_from_file_location("paws_release", pathlib.Path(__file__).with_name("release.py"))
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)
SAFE_NAME = re.compile(r"[A-Za-z0-9@._+-]+")
CONTROL_PLANE_ONLY = frozenset({"src/dashboard", "src/db/drizzle-pg"})
# Why: `check_imports` fails the build when the runner needs a plugin or an npm package that is missing here.
RUNNER_PLUGINS = ("claude", "codex", "opencode", "rulecheck", "tailscale", "language-javascript", "language-python", "language-go", "language-rust", "language-ruby")
RUNNER_DEPENDENCIES = (
    "@agentclientprotocol/sdk",
    "@electric-sql/pglite",
    "ajv",
    "drizzle-orm",
    "fast-xml-parser",
    "playwright-core",
    "smol-toml",
    "yaml",
    "zod",
)


def read_package_file(path, limit):
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
            raise ValueError("Invalid package source file")
        with os.fdopen(descriptor, "rb", closefd=False) as stream:
            content = stream.read(limit + 1)
        if len(content) > limit:
            raise ValueError("Package source file exceeds size limit")
        return content
    finally:
        os.close(descriptor)


def add_content(archive, name, content, executable=False):
    member = tarfile.TarInfo(name)
    member.mode = 0o755 if executable else 0o644
    member.size = len(content)
    release.validate_member(member)
    archive.addfile(member, io.BytesIO(content))


def development_only(manifest):
    try:
        root = json.loads(manifest)
    except ValueError as error:
        raise ValueError("Invalid package manifest") from error
    if not isinstance(root, dict):
        raise ValueError("Invalid package manifest")
    names = [set(root.get(field) or {}) for field in ("dependencies", "optionalDependencies", "devDependencies")]
    return frozenset(names[2] - names[0] - names[1])


package_names = release.package_names


def package_root(parts):
    if not parts:
        return False
    if len(parts) >= 2 and parts[-2].startswith("@"):
        return len(parts) == 2 or parts[-3] == "node_modules"
    return not parts[-1].startswith("@") and (len(parts) == 1 or parts[-2] == "node_modules")


def runtime_dependencies(content):
    try:
        manifest = json.loads(content)
    except ValueError:
        return set()
    if not isinstance(manifest, dict):
        return set()
    return {name for field in ("dependencies", "optionalDependencies") if isinstance(manifest.get(field), dict) for name in manifest[field]}


def runner_packages(manifest, modules):
    """Top-level packages the runner loads: its own dependencies and everything they depend on."""
    unknown = set(RUNNER_DEPENDENCIES) - runtime_dependencies(manifest)
    if unknown:
        raise ValueError("The runner needs a package that package.json doesn't list: " + ", ".join(sorted(unknown)))
    pending = list(RUNNER_DEPENDENCIES)
    seen = set()
    while pending:
        name = pending.pop()
        if name in seen:
            continue
        seen.add(name)
        folder = modules / name
        if folder.is_symlink() or not folder.is_dir():
            continue
        for current, directories, files in os.walk(folder, followlinks=False):
            directories[:] = [entry for entry in directories if not entry.startswith(".")]
            parts = pathlib.Path(current).relative_to(modules).parts
            if "package.json" in files and package_root(parts):
                pending.extend(runtime_dependencies(read_package_file(pathlib.Path(current) / "package.json", 16_777_216)) - seen)
    return frozenset(seen)


def left_out(parts, development, runner=None):
    names = package_names(parts)
    return bool(names) and (names[0] in development or runner is not None and names[0] not in runner or any(name.endswith("-musl") for name in names))


def install_production(bun, source, workspace):
    for name in ("package.json", "bun.lock"):
        (workspace / name).write_bytes(read_package_file(source / name, 16_777_216))
    home = workspace / "home"
    home.mkdir()
    completed = subprocess.run(
        [str(bun), "install", "--frozen-lockfile", "--production"],
        cwd=workspace,
        env={**release.COMMAND_ENV, "HOME": str(home)},
        stdin=subprocess.DEVNULL,
        capture_output=True,
        timeout=900,
    )
    if completed.returncode != 0:
        detail = " ".join(completed.stderr.decode(errors="replace").splitlines()[-8:])[:800]
        raise ValueError(f"Production dependency install failed: {detail}")
    return workspace / "node_modules"


def check_imports(artifact):
    """Load what the packaged runner starts, with its own Bun and packages, so a file left out by mistake fails the build."""
    with tempfile.TemporaryDirectory(prefix="paws-runner-imports-") as workspace:
        root = pathlib.Path(workspace).resolve()
        with tarfile.open(artifact, "r:") as archive:
            archive.extractall(root, filter="data")
        completed = subprocess.run(
            [str(root / "bin/bun"), "--no-env-file", "--config=/dev/null", str(pathlib.Path(__file__).with_name("runner-imports.ts").resolve()), str(root / "app")],
            cwd=root,
            env={**release.COMMAND_ENV, "HOME": str(root)},
            stdin=subprocess.DEVNULL,
            capture_output=True,
            timeout=300,
        )
    if completed.returncode != 0:
        raise ValueError("The packaged runner can't load what it needs: " + completed.stderr.decode(errors="replace")[:4000])


def pack(arguments):
    source = pathlib.Path(arguments.source).resolve(strict=True)
    bun = pathlib.Path(arguments.bun).resolve(strict=True)
    if not release.SEMVER.fullmatch(arguments.version) or len(arguments.version) > 32:
        raise ValueError("Invalid release version")
    if arguments.platform not in ("linux-x64", "linux-arm64"):
        raise ValueError("Invalid release platform")
    release.check_platform({"platform": arguments.platform})
    manifest = read_package_file(source / "package.json", 16_777_216)
    development = development_only(manifest)
    runtime = read_package_file(bun, 536_870_912)
    actual_version = subprocess.run([str(bun), "--version"], env=release.COMMAND_ENV, stdin=subprocess.DEVNULL, capture_output=True, check=True, timeout=10).stdout.decode().strip()
    if actual_version != release.BUN_VERSION:
        raise ValueError("Pinned Bun runtime is required")
    with tempfile.TemporaryDirectory(prefix="paws-runner-dependencies-") as workspace:
        modules = pathlib.Path(install_production(bun, source, pathlib.Path(workspace))).resolve(strict=True)
        return pack_with(arguments, source, bun, runtime, manifest, development, modules)


def pack_with(arguments, source, bun, runtime, manifest, development, modules):
    runner = runner_packages(manifest, modules)
    output = pathlib.Path(arguments.output)
    output.mkdir(mode=0o700)
    mise = release.verify_mise(read_package_file(arguments.mise, release.MISE_LIMIT), arguments.platform) if arguments.mise else release.download_mise(arguments.platform)
    gh = release.extract_gh(release.verify_gh(read_package_file(arguments.gh, release.GH_LIMIT), arguments.platform), arguments.platform) if arguments.gh else release.download_gh(arguments.platform)
    release.check_rulecheck_pin(read_package_file(source / "mise.toml", 1_048_576).decode())
    local_rulecheck = getattr(arguments, "rulecheck", None)
    rulecheck = release.extract_rulecheck(release.verify_rulecheck(read_package_file(local_rulecheck, release.RULECHECK_LIMIT), arguments.platform), arguments.platform) if local_rulecheck else release.download_rulecheck(arguments.platform)
    artifact = output / "artifact.tar"
    launcher_targets = set()
    with tarfile.open(artifact, "w", format=tarfile.USTAR_FORMAT) as archive:
        add_content(archive, "bin/bun", runtime, True)
        add_content(archive, "bin/mise", mise, True)
        add_content(archive, "bin/paws-runner", release.RUNNER_LAUNCHER, True)
        add_content(archive, "agent-bin/gh", gh, True)
        for name in release.RULECHECK_BINARIES:
            add_content(archive, f"bin/{name}", rulecheck[name], True)
        add_content(archive, "app/package.json", manifest)
        add_content(archive, "app/bun.lock", read_package_file(source / "bun.lock", 16_777_216))
        required_by_packed = set()
        plugins = [f"packages/plugin-{name}/src" for name in RUNNER_PLUGINS]
        for directory, base in (("src", source / "src"), *((name, source / name) for name in plugins), ("node_modules", modules)):
            if base.is_symlink() or not base.is_dir():
                raise ValueError("Runtime source and dependencies must be directories")
            bin_directory = base / ".bin"
            for current, directories, files in os.walk(base, followlinks=False):
                current = pathlib.Path(current)
                directories[:] = sorted(
                    name
                    for name in directories
                    if (not name.startswith(".") or name == ".bin")
                    and (directory != "node_modules" and f"{directory}/{(current / name).relative_to(base).as_posix()}" not in CONTROL_PLANE_ONLY or directory == "node_modules" and SAFE_NAME.fullmatch(name) and not left_out((current / name).relative_to(base).parts, development, runner))
                )
                for name in directories:
                    if (current / name).is_symlink():
                        raise ValueError("Linked package directories are unsupported")
                for name in sorted(files):
                    if name.startswith(".") or directory == "node_modules" and not SAFE_NAME.fullmatch(name) and not (current / name).is_symlink():
                        continue
                    path = current / name
                    relative = directory + "/" + path.relative_to(base).as_posix()
                    if path.is_symlink():
                        if path.parent != bin_directory or not re.fullmatch(r"[A-Za-z0-9._+-]+", name):
                            raise ValueError("Only fixed adapter launcher links can be packaged")
                        target = path.resolve(strict=True)
                        if not target.is_relative_to(modules):
                            raise ValueError("Adapter launcher escapes dependencies")
                        if left_out(target.relative_to(modules).parts, development, runner):
                            continue
                        target_relative = "node_modules/" + target.relative_to(modules).as_posix()
                        target_member = tarfile.TarInfo("app/" + target_relative)
                        target_member.mode = 0o644
                        release.validate_member(target_member)
                        launcher_targets.add(target_member.name)
                        content = read_package_file(target, 536_870_912)
                        installed = "/opt/paws-runner/" + target_relative
                        interpreter = "/opt/paws-runner/bin/bun --no-env-file " if content.startswith(b"#!") and b"node" in content.split(b"\n", 1)[0] else ""
                        content = ("#!/bin/sh\nexec " + interpreter + "'" + installed + "' \"$@\"\n").encode()
                        add_content(archive, "app/" + relative, content, True)
                    else:
                        content = read_package_file(path, 536_870_912)
                        if directory == "node_modules" and name == "package.json" and package_root(path.parent.relative_to(base).parts):
                            required_by_packed |= runtime_dependencies(content)
                        add_content(archive, "app/" + relative, content, bool(path.stat().st_mode & 0o111))
        if required_by_packed & development:
            raise ValueError("A packaged dependency needs a development dependency: " + ", ".join(sorted(required_by_packed & development)))
        for name in sorted(release.DEPLOY_FILES):
            # Why: The VM units run vm.sh themselves, and a VM host runs base-disk.sh from the package.
            add_content(archive, name, read_package_file(source / name, 1_048_576), name.startswith("deploy/issue-vm/") and name.endswith(".sh"))
    members = release.inspect_archive(artifact)
    if not launcher_targets <= members.keys():
        raise ValueError("Adapter launcher target is missing from the release")
    check_imports(artifact)
    with artifact.open("rb") as completed:
        digest_state = hashlib.sha256()
        while chunk := completed.read(1_048_576):
            digest_state.update(chunk)
        digest = digest_state.hexdigest()
    manifest = {"format": 1, "version": arguments.version, "platform": arguments.platform, "bunVersion": release.BUN_VERSION, "artifactSha256": digest}
    (output / "manifest.json").write_text(json.dumps(manifest, separators=(",", ":")) + "\n")
    return manifest


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", required=True)
    parser.add_argument("--bun", required=True)
    parser.add_argument("--mise", help="Local copy of the pinned mise binary; downloaded and checked when omitted")
    parser.add_argument("--gh", help="Local copy of the pinned gh release tarball; downloaded and checked when omitted")
    parser.add_argument("--rulecheck", help="Local copy of the pinned Rulecheck release archive; downloaded and checked when omitted")
    parser.add_argument("--version", required=True)
    parser.add_argument("--platform", required=True)
    parser.add_argument("--output", required=True)
    print(json.dumps(pack(parser.parse_args())))


if __name__ == "__main__":
    main()
