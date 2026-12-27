import { attachTestWork, TEST_STARTER, testIssue } from "./start-work";
import { execFile } from "node:child_process";
import { writeFixturePolicy } from "./helpers";
import { writeFileSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, test } from "bun:test";
import { JOB_KIND, systemClock } from "../src/core";
import { JobLoop, OutboxDispatcher, getRun, listJobs, listWorkItems } from "../src/db";
import { type AgentLaunch } from "../src/loop";
import { workspaceAdmission } from "./fake-workspace";
import { tempStore } from "./pglite";
import { forGitHub } from "./github-repository";

const exec = promisify(execFile);
const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;

for (const delivered of [true, false])
  test(`a message sent during a run ${delivered ? "reaches the running agent" : "is refused when the runner does not take it"}`, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paws-remote-follow-up-"));
    const bare = path.join(root, "origin.git");
    const seed = path.join(root, "seed");
    const pawsRoot = path.join(root, "paws");
    const home = path.join(root, "home");
    await mkdir(home, { recursive: true });
    await mkdir(pawsRoot, { recursive: true });
    await exec("git", ["init", "--bare", "-b", "main", bare]);
    await exec("git", ["clone", bare, seed]);
    await exec("git", ["-C", seed, "config", "user.email", "paws-test@example.com"]);
    await exec("git", ["-C", seed, "config", "user.name", "Paws Test"]);
    await writeFile(path.join(seed, "README.md"), "demo\n");
    writeFixturePolicy(seed);
    await exec("git", ["-C", seed, "add", "."]);
    await exec("git", ["-C", seed, "commit", "-m", "init"]);
    await exec("git", ["-C", seed, "push", "origin", "HEAD:main"]);
    const { db, close } = await tempStore();
    const jobs = new JobLoop(db, systemClock);
    const outbox = new OutboxDispatcher(db, systemClock);
    let scripts = 0;
    const launch: AgentLaunch = () => {
      const script = path.join(root, `script-${++scripts}.json`);
      writeFileSync(
        script,
        JSON.stringify({ model: "test-claude-model", steps: [{ type: "hang" }] }),
      );
      return {
        command: process.execPath,
        args: [fakeAgent, path.join(root, `result-${scripts}.json`), script],
        env: process.env,
      };
    };
    const forwarded: { itemId: string; body: string }[] = [];
    const orchestrator = attachTestWork({
      store: db,
      issues: [testIssue("ENG-7", { title: "Build the gallery" })],
      admission: workspaceAdmission(db),
      jobs,
      outbox,
      pawsRoot,
      home,
      repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: bare }],
      githubForRepository: forGitHub(() => ({
        appId: "1",
        installationId: "2",
        privateKeyPem: "unused",
        client: {
          async request() {
            return { status: 404, body: {} };
          },
        },
      })),
      launch,
      remoteFollowUp(itemId, body) {
        forwarded.push({ itemId, body });
        return delivered;
      },
    });
    let running: Promise<unknown> = Promise.resolve();
    try {
      const item = await orchestrator.startIssue();
      running = jobs.tick();
      for (let attempt = 0; attempt < 500; attempt++) {
        const current = (await listWorkItems(db))[0]!;
        if (
          scripts > 0 &&
          current.currentRunId &&
          (await getRun(db, current.currentRunId))?.status === "active"
        )
          break;
        await Bun.sleep(10);
      }
      const runId = (await listWorkItems(db))[0]!.currentRunId!;
      const send = (body: string, key: string) =>
        orchestrator.sendFromPaws({ itemId: item.id, body, key, actorId: TEST_STARTER });
      expect(await send("   ", "blank")).toBe("rejected");
      expect(forwarded).toEqual([]);
      expect(await send("Also cover the empty state", "message")).toBe(
        delivered ? "sent" : "not_running",
      );
      expect(forwarded).toEqual([{ itemId: item.id, body: "Also cover the empty state" }]);
      expect((await getRun(db, runId))?.status).toBe("active");
      expect((await listWorkItems(db))[0]!.currentRunId).toBe(runId);
      expect((await listJobs(db)).filter((job) => job.queue === JOB_KIND.resume)).toEqual([]);
      expect(await orchestrator.pauseItem(item.id)).toBe(true);
      await running;
    } finally {
      await orchestrator.shutdown().catch(() => undefined);
      await running.catch(() => undefined);
      await close();
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);
