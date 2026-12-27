import { chooseAgent } from "./choose-fixture-agent";
import { eq } from "drizzle-orm";
import { afterEach, expect, spyOn, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { JOB_KIND } from "../src/core";
import { createAgentAccount, getWorkItem, setJournalSink, type JobLoop } from "../src/db";
import { startPaws } from "../src/index";
import * as loop from "../src/loop";
import { migratedHome, withHomeStore } from "./helpers";
import { localEnv, openLocalPaws } from "./local-paws";
import { installPackagedPlugin } from "./packaged-plugin";
import { seed, seedCredential } from "./pglite-fixtures";
import { ownAgents } from "./plugin-sources";
import { waitFor } from "./wait-for";

const ANSWER = "Use Postgres.";
const previous = process.env.PAWS_CLAUDE_ACP;
const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  if (previous === undefined) delete process.env.PAWS_CLAUDE_ACP;
  else process.env.PAWS_CLAUDE_ACP = previous;
});

/* Why: Work normally runs on a paired machine. Here the agent is a script on this one, so the test needs neither. */
function runAgentsHere(home: string, answer: string) {
  const script = join(home, "script.json");
  const update = {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: answer },
  };
  writeFileSync(script, JSON.stringify({ steps: [{ type: "update", update }] }));
  process.env.PAWS_CLAUDE_ACP = [
    process.execPath,
    new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname,
    join(home, "result.json"),
    script,
  ].join(" ");
  const attach = loop.attachOrchestrator;
  const started: JobLoop[] = [];
  const attached = spyOn(loop, "attachOrchestrator").mockImplementation((options) => {
    started.push(options.jobs);
    return attach({ ...options, remoteExecution: undefined });
  });
  closers.push(() => attached.mockRestore());
  return () => started[0]!.tick();
}

test("without a code host Paws starts, answers a question and says what is missing", async () => {
  const home = await migratedHome();
  closers.push(() => rmSync(home, { recursive: true, force: true }));
  await withHomeStore(home, (db) => installPackagedPlugin(db, "github-issues"));
  const lines: string[] = [];
  closers.push(setJournalSink((line) => lines.push(line)));
  const tick = runAgentsHere(home, ANSWER);
  const paws = await startPaws(localEnv(home), { codeHosts: [], ownAgents: ownAgents() });
  closers.push(() => paws.stop());
  const { origin, request, session } = await openLocalPaws(paws.server);
  expect((await fetch(`${origin}/health`)).status).toBe(200);

  const { checks } = (await (await request("/api/settings/doctor")).json()) as {
    checks: { name: string; ok: boolean; detail: string; note?: boolean }[];
  };
  expect(checks.filter(({ name }) => name.startsWith("github"))).toEqual([
    {
      name: "github",
      ok: true,
      detail:
        "this Paws has no GitHub plugin (@pmdroid/paws-plugin-github), so it can't deliver code to GitHub",
      note: true,
    },
  ]);
  expect(checks.filter(({ ok }) => !ok)).toMatchObject([
    {
      name: "Plugin @pmdroid/paws-plugin-github-issues",
      detail: expect.stringContaining("GitHub Issues needs GitHub."),
    },
  ]);

  await chooseAgent(paws.store, session.workspaceId, session.userId);
  const account = await createAgentAccount(paws.store, {
    workspaceId: session.workspaceId,
    ownerUserId: session.userId,
    agent: "claude",
    label: "Claude",
    now: 1,
  });
  await seedCredential(paws.store, account.id, "claude");
  const asked = await request("/api/work", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      clientToken: "question-1",
      title: "Which database should a small shop use?",
      brief: "Compare two options.",
      acceptanceCriteria: "",
      repository: null,
      mode: "answer",
    }),
  });
  expect(asked.status).toBe(201);
  const { itemId } = (await asked.json()) as { itemId: string };
  // Why: The scheduler looks twice a minute. Its next look is made due, so the test doesn't wait for it.
  await seed(paws.store, (q) =>
    q.orm.update(q.t.job).set({ runAt: 0 }).where(eq(q.t.job.queue, JOB_KIND.schedulerTick)),
  );
  await waitFor(
    async () => {
      await tick();
      return (await getWorkItem(paws.store, itemId))?.state === "completed";
    },
    { timeoutMs: 40_000 },
  );
  expect(lines.join("\n")).not.toContain("operation=code-host");
}, 60_000);
