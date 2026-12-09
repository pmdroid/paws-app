import argparse
import datetime
import importlib.util
import json
import pathlib
import subprocess
import sys


HERE = pathlib.Path(__file__).resolve().parent
SOURCE = HERE.parent.parent
spec = importlib.util.spec_from_file_location("paws_release", HERE / "release.py")
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


def refresh(source, bun, held, cutoff, fetch=release.npm_package):
    if not isinstance(held, dict) or held.keys() - release.AGENT_PACKAGES.keys() or any(
        not isinstance(reason, str) or not reason.strip() for reason in held.values()
    ):
        raise ValueError("Held agents must map agent names to reasons")
    package_path = source / "package.json"
    document = json.loads(package_path.read_text())
    pins = document["dependencies"]
    rows = []
    changed = False
    for agent, package in release.AGENT_PACKAGES.items():
        pin = pins[package]
        latest = release.newest_stable_version(fetch(package), cutoff)
        if latest is None:
            raise ValueError(f"No eligible version for {package}")
        status = "Current"
        if release.version_parts(latest) > release.version_parts(pin):
            if agent in held:
                reason = " ".join(held[agent].split()).replace("|", "&#124;")
                status = f"Held at {pin}: {reason}"
            else:
                pins[package] = latest
                changed = True
                status = "Bump"
        rows.append(f"| `{package}` | {pin} | {latest} | {status} |")
    if not changed:
        return ""
    package_path.write_text(json.dumps(document, indent=2, ensure_ascii=False) + "\n")
    subprocess.run([bun, "install"], cwd=source, check=True)
    subprocess.run([sys.executable, "-I", "-B", str(HERE / "agent-manifest.py"), "--bun", bun], cwd=source, check=True)
    subprocess.run([bun, "x", "--no-install", "oxfmt", "deploy/linux/agents.json"], cwd=source, check=True)
    return "\n".join(["| Package | Pinned | Eligible | Status |", "| --- | --- | --- | --- |", *rows, ""])


def release_notes(source, cutoff, fetch=release.npm_package):
    manifest = release.parse_agent_manifest((source / "deploy/linux/agents.json").read_bytes())["agents"]
    upgrades = []
    for agent, package in release.AGENT_PACKAGES.items():
        pin = manifest[agent]["version"]
        try:
            metadata = fetch(package)
            latest = release.newest_stable_version(metadata, cutoff)
            if latest is None:
                raise ValueError("no eligible version")
            if release.version_parts(latest) <= release.version_parts(pin):
                continue
            if release.stale_agent_pin(pin, latest, metadata):
                print(f"::warning::{package} is pinned to {pin}. npm published {latest} more than 14 days later.")
            upgrades.append(f"- {agent}: `{pin}` → `{latest}`")
        except (OSError, ValueError, KeyError) as error:
            print(f"::warning::Could not check the {package} pin ({type(error).__name__}).")
    if not upgrades:
        return ""
    return "\n".join([
        "### Coding agent upgrades", "",
        "Fresh runners will upgrade these agents after connecting to Paws.", "", *upgrades, "",
    ])


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=("refresh", "release-notes"))
    parser.add_argument("--bun", default="bun")
    parser.add_argument("--hold", default="{}", help="JSON object mapping agent names to hold reasons")
    parser.add_argument("--output", type=pathlib.Path, required=True)
    args = parser.parse_args()
    policy = json.loads((SOURCE / "src/agent-catalog/version-policy.json").read_text())
    cutoff = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(milliseconds=policy["minimumAgeMs"])
    if args.mode == "refresh":
        body = refresh(SOURCE, args.bun, json.loads(args.hold), cutoff)
    else:
        body = release_notes(SOURCE, cutoff)
    if body:
        args.output.write_text(body)


if __name__ == "__main__":
    main()
