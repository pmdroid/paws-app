"""Install the scripted ACP fixture with the same installer used by the release tests, and print the agent's declaration."""
import hashlib
import json
import os
from pathlib import Path
import runpy
import sys

root, script, bun = sys.argv[1:]
os.environ["PAWS_TEST_BUN"] = bun
sys.argv[1] = str(Path(__file__).resolve().parents[2] / "deploy/linux/release.py")
fixture = runpy.run_path(str(Path(__file__).with_name("linux-release-test.py")))["AgentInstallation"]()
fixture.setUp()
try:
    fixture.work = Path(root)
    fixture.base = fixture.work / "opt"
    (fixture.base / "bin").mkdir(parents=True)
    (fixture.base / "bin/bun").symlink_to(bun)
    source = f"#!/usr/bin/env node\nprocess.argv[1]={json.dumps(script)}; await import(process.argv[1]);"
    target = fixture.target("sample-agent", files={"dist/acp.js": (source.encode(), 0o644)})
    del target["id"]
    target["program"].update(args=[f"{root}/trace.json", f"{root}/script.json"], limitPhrases=["monthly allowance gone"])
    identity = hashlib.sha256(json.dumps(target, separators=(",", ":")).encode()).hexdigest()
    fixture.process([{"id": identity, **target}])
    print(json.dumps(target))
finally:
    fixture.doCleanups()
