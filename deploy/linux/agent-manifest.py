"""Change coding agent versions in deploy/linux/agents.json, the pins the runner installer installs from npm.

An agent's new lockfile is resolved from its current one, so every package that still fits keeps the
version and sha512 integrity already reviewed there. Agents that aren't named stay as they are:

    python3 -I -B deploy/linux/agent-manifest.py --bun "$(command -v bun)" --set codex=1.2.3
"""

import argparse
import importlib.util
import json
import pathlib
import tempfile


ROOT = pathlib.Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("paws_release", ROOT / "release.py")
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


def agent_entry(bun, agent, version, workspace, seed=None, registry=None):
    """Resolve one agent's lockfile. `seed` is a bun.lock whose resolutions are kept; `registry` replaces npm (tests)."""
    return release.agent_entry(bun, agent, version, workspace, seed, registry)


def build(arguments):
    path = pathlib.Path(arguments.manifest)
    agents = release.parse_agent_manifest(path.read_bytes())["agents"]
    for change in arguments.set:
        agent, _, version = change.partition("=")
        if agent not in agents or not release.EXACT_VERSION.fullmatch(version):
            raise ValueError(f"Name an agent and an exact version, such as codex=1.2.3, not {change}")
        seed = json.dumps(agents[agent]["lockfile"]).encode()
        with tempfile.TemporaryDirectory(prefix=f"paws-agent-{agent}-") as workspace:
            agents[agent] = agent_entry(pathlib.Path(arguments.bun), agent, version, pathlib.Path(workspace), seed, arguments.registry)
    content = json.dumps({"format": 1, "agents": agents}, indent=2, sort_keys=True) + "\n"
    release.parse_agent_manifest(content)
    path.write_text(content)
    return {agent: entry["version"] for agent, entry in agents.items()}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--bun", required=True)
    parser.add_argument("--set", action="append", required=True, metavar="AGENT=VERSION")
    parser.add_argument("--manifest", default=str(ROOT / "agents.json"))
    parser.add_argument("--registry", help="replaces npm (tests)")
    print(json.dumps(build(parser.parse_args())))


if __name__ == "__main__":
    main()
