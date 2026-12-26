"""Install the scripted ACP fixture with the same installer used by the release tests."""
import hashlib
import json
import os
from pathlib import Path
import runpy
import sys

root, script, bun = sys.argv[1:]
os.environ["PAWS_TEST_BUN"] = bun
sys.argv[1] = str(Path(__file__).resolve().parents[2] / "deploy/linux/release.py")
case = runpy.run_path(str(Path(__file__).with_name("linux-release-test.py")))["AgentInstallation"]
case.setUpClass()
try:
    case.root = Path(root)
    fixture = case()
    fixture.setUp()
    fixture.work = case.root
    fixture.base = case.root / "opt"
    (fixture.base / "bin").mkdir(parents=True)
    (fixture.base / "bin/bun").symlink_to(bun)
    source = f'#!/usr/bin/env node\nprocess.argv[1]={json.dumps(script)}; await import(process.argv[1]);'
    fixture.publish_plugin("1.0.0", {"dist/acp.js": (source.encode(), 0o644)})
    request = {**fixture.plugin_request("plugin-turn"), "agent": "sample-agent"}
    program = dict(request["program"], args=[str(case.root / "trace.json"), str(case.root / "script.json")],
                   limitPhrases=["monthly allowance gone"], restoresSessions=False)
    target = dict(request, program=program)
    digest = hashlib.sha256(json.dumps(target, separators=(",", ":")).encode()).hexdigest()
    fixture.process([dict(request, id=digest)])
    print(json.dumps(request))
finally:
    case.tearDownClass()
