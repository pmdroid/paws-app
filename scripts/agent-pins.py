"""Keeps the lockfiles of the coding agents our plugins install, packages/plugin-<agent>/src/agent.lock.

    python3 -I -B scripts/agent-pins.py refresh --output changes.md
    python3 -I -B scripts/agent-pins.py check --base HEAD^1
"""

import argparse
import datetime
import importlib.util
import json
import os
import pathlib
import re
import subprocess
import tempfile
import urllib.parse
import urllib.request


HERE = pathlib.Path(__file__).resolve().parent
SOURCE = HERE.parent
spec = importlib.util.spec_from_file_location("paws_release", SOURCE / "deploy/linux/release.py")
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)
# Why: The pull request names the version of the agent itself, which an adapter only depends on.
NATIVE = {"claude": "@anthropic-ai/claude-agent-sdk-linux-x64", "codex": "@openai/codex", "opencode": "@opencode/cli-linux-x64-baseline"}
LOCKFILE_LIMIT = 65_536


def npm_package(package):
    with urllib.request.urlopen("https://registry.npmjs.org/" + urllib.parse.quote(package, safe=""), timeout=15) as response:
        return json.load(response)


def version_parts(version):
    return tuple(map(int, version.split("-")[0].split(".")))


def eligible_versions(metadata, cutoff):
    """The stable versions npm published before the cutoff."""
    published = {version: datetime.datetime.fromisoformat(at.replace("Z", "+00:00")) for version, at in metadata["time"].items() if version in metadata["versions"]}
    return {version for version, at in published.items() if release.SEMVER.fullmatch(version) and at <= cutoff and not metadata["versions"][version].get("deprecated")}


def wanted_packages(lockfile):
    """The packages an agent's lockfile was made for, with their exact versions."""
    root = lockfile["workspaces"][""]
    return {**root.get("dependencies", {}), **root.get("optionalDependencies", {})}


class TooYoung(ValueError):
    pass


def resolve(bun, text, version, minimum_age):
    """The lockfile with `version` of its agent. Every other package that still fits keeps its version and sha512, and a new one is older than `minimum_age` seconds."""
    root = release.parse_lockfile(text)["workspaces"][""]
    package = {**root, **{field: {name: version for name in root[field]} for field in ("dependencies", "optionalDependencies") if field in root}}
    with tempfile.TemporaryDirectory(prefix="paws-agent-lock-") as temporary:
        folder, home = pathlib.Path(temporary, "agent"), pathlib.Path(temporary, "home")
        folder.mkdir()
        home.mkdir()
        (folder / "package.json").write_text(json.dumps(package))
        (folder / "bun.lock").write_text(text)
        completed = subprocess.run(
            [bun, "install", "--lockfile-only", "--ignore-scripts", f"--minimum-release-age={minimum_age}"],
            cwd=folder, env={**os.environ, "HOME": str(home), "BUN_INSTALL_CACHE_DIR": str(home / "cache")}, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=600,
        )
        if completed.returncode != 0:
            raise (TooYoung if "minimum-release-age" in completed.stderr else ValueError)(completed.stderr.strip()[-800:])
        resolved = (folder / "bun.lock").read_text()
    release.locked_packages(release.parse_lockfile(resolved))
    if len(resolved.encode()) > LOCKFILE_LIMIT:
        raise ValueError("The lockfile is larger than 64 KB")
    return resolved


def update(bun, text, minimum_age, cutoff, fetch):
    """The lockfile of the newest version whose packages are all old enough, and why a newer one was left out."""
    wanted = wanted_packages(release.parse_lockfile(text))
    pinned = next(iter(wanted.values()))
    found = set.intersection(*(eligible_versions(fetch(name), cutoff) for name in wanted))
    note = "Current"
    for version in sorted((version for version in found if version_parts(version) > version_parts(pinned)), key=version_parts, reverse=True):
        try:
            resolved = resolve(bun, text, version, minimum_age)
        except TooYoung:
            if note == "Current":
                note = f"{version} needs a package younger than {minimum_age // 3600} hours, so an older version stays"
            continue
        return resolved, "Updated" if note == "Current" else note
    return text, note


def refresh(source, bun, held, minimum_age, now, fetch=npm_package):
    """Update the lockfiles in the checkout and raise each changed plugin's version. Returns the pull request's text, or "" without a change."""
    lockfiles = {agent: source / f"packages/plugin-{agent}/src/agent.lock" for agent in NATIVE}
    if not isinstance(held, dict) or held.keys() - lockfiles.keys() or any(not isinstance(reason, str) or not reason.strip() for reason in held.values()):
        raise ValueError("Held agents must map agent names to reasons")
    rows = []
    changed = False
    for agent, path in lockfiles.items():
        before = after = path.read_text()
        if agent in held:
            note = "Held: " + " ".join(held[agent].split()).replace("|", "&#124;")
        else:
            after, note = update(bun, before, minimum_age, now - datetime.timedelta(seconds=minimum_age), fetch)
        old, new = (release.locked_packages(release.parse_lockfile(text)) for text in (before, after))
        for name in dict.fromkeys((next(iter(wanted_packages(release.parse_lockfile(before)))), NATIVE[agent])):
            rows.append(f"| {agent} | `{name}` | {old[name][1]} | {new[name][1]} | {note} |")
        if after != before:
            changed = True
            path.write_text(after)
            manifest = path.parents[1] / "package.json"
            manifest.write_text(re.sub(r'("version": "\d+\.\d+\.)(\d+)"', lambda match: f'{match[1]}{int(match[2]) + 1}"', manifest.read_text(), count=1))
    if not changed:
        return ""
    return "\n".join(["| Agent | Package | Old | New | Status |", "| --- | --- | --- | --- | --- |", *rows, ""])


def at_base(source, base, path):
    shown = subprocess.run(["git", "show", f"{base}:{path.relative_to(source).as_posix()}"], cwd=source, capture_output=True, text=True)
    return shown.stdout if shown.returncode == 0 else None


def check(source, bun, base):
    """Refuse a lockfile that doesn't install on both architectures, and one that changed without a higher plugin version."""
    subprocess.run(["git", "rev-parse", "--quiet", "--verify", base + "^{commit}"], cwd=source, stdout=subprocess.DEVNULL, check=True)
    for path in sorted(source.glob("packages/plugin-*/src/agent.lock")):
        text = path.read_text()
        manifest = path.parents[1] / "package.json"
        before = at_base(source, base, path)
        if before is not None and before != text and version_parts(json.loads(manifest.read_text())["version"]) <= version_parts(json.loads(at_base(source, base, manifest))["version"]):
            raise ValueError(f"{path.relative_to(source)} changed, so raise the version in {manifest.relative_to(source)}")
        lockfile = release.parse_lockfile(text)
        release.locked_packages(lockfile)
        for cpu in ("x64", "arm64"):
            with tempfile.TemporaryDirectory(prefix="paws-agent-lock-") as temporary:
                (pathlib.Path(temporary) / "package.json").write_text(json.dumps(lockfile["workspaces"][""]))
                (pathlib.Path(temporary) / "bun.lock").write_text(text)
                subprocess.run([bun, "install", "--frozen-lockfile", "--ignore-scripts", "--production", "--linker=hoisted", "--no-progress", "--os=linux", f"--cpu={cpu}"], cwd=temporary, stdin=subprocess.DEVNULL, check=True, timeout=600)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=("refresh", "check"))
    parser.add_argument("--bun", default="bun")
    parser.add_argument("--hold", default="{}", help="JSON object mapping agent names to hold reasons")
    parser.add_argument("--output", type=pathlib.Path, help="refresh: where the pull request's text goes")
    parser.add_argument("--base", default="HEAD^1", help="check: the commit to compare with")
    args = parser.parse_args()
    if args.mode == "check":
        return check(SOURCE, args.bun, args.base)
    minimum_age = json.loads((HERE / "agent-version-policy.json").read_text())["minimumAgeMs"] // 1000
    body = refresh(SOURCE, args.bun, json.loads(args.hold), minimum_age, datetime.datetime.now(datetime.timezone.utc))
    if body:
        args.output.write_text(body)


if __name__ == "__main__":
    main()
