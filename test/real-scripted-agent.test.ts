import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { helloCommand, scriptedAgent } from "./real/scripted-agent";

test("the packed agent starts from its arguments alone and answers", async () => {
  const folder = mkdtempSync(join(tmpdir(), "paws-scripted-"));
  const launcher = join(folder, "scripted");
  try {
    writeFileSync(launcher, `#!/bin/sh\nexec '${process.execPath}' "$@"\n`, { mode: 0o755 });
    const child = Bun.spawnSync(["sh", "-c", helloCommand(launcher)], { cwd: folder });
    expect(JSON.parse(child.stdout.toString())).toMatchObject({
      id: 1,
      result: { protocolVersion: 1 },
    });
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test("a VM has until the end of the install to answer", async () => {
  const answers = ["missing", '{"result":{"protocolVersion":1}}'];
  const asked: string[] = [];
  const boat = {
    async run(id: string) {
      asked.push(id);
      const answer = answers.shift()!;
      if (answer === "missing") throw new Error("A command on the VM ended with 127.");
      return answer;
    },
  };
  await scriptedAgent(boat).answers("bx_one", async () => {});
  expect(asked).toEqual(["bx_one", "bx_one"]);
});
