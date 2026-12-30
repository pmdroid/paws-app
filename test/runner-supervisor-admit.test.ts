import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkerSupervisor } from "../src/runner-execution";
import { agentSystemctl } from "./agent-systemctl";

test("an environment file that cannot be opened leaves no receipt and no open descriptor", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-supervisor-admit-"));
  const workers = join(root, "workers");
  const children: ReturnType<typeof spawn>[] = [];
  const id = "01J00000000000000000000002";
  try {
    const supervisor = createWorkerSupervisor({
      stateRoot: workers,
      agentEnvRoot: root,
      systemctl: agentSystemctl(root, () => {
        const child = spawn("sleep", ["30"], { stdio: "ignore" });
        children.push(child);
        return child;
      }),
    });
    const blocked = join(root, `${id}.env`);
    symlinkSync(join(root, "elsewhere"), blocked);
    const descriptors = readdirSync("/proc/self/fd").length;
    await expect(supervisor.start(id)).rejects.toThrow();
    expect(readdirSync("/proc/self/fd").length).toBe(descriptors);
    expect(existsSync(join(root, "elsewhere"))).toBe(false);
    expect(existsSync(join(workers, `${id}.pid`))).toBe(false);
    expect(children).toHaveLength(0);
    unlinkSync(blocked);
    expect(await supervisor.start(id)).toEqual({ alreadyAdmitted: false });
    expect(supervisor.alive!(id)).toBe(true);
    await supervisor.stop(id);
  } finally {
    for (const child of children) child.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
});
