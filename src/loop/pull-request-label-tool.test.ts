import { afterAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import type { RunAgentOptions } from "../acp";
import { writeExperimentalSettings } from "../config";
import { FakeClock } from "../core";
import {
  JobLoop,
  OutboxDispatcher,
  bindWorkItemRepository,
  getWorkItem,
  recordItemPullRequest,
  type Db,
  type WorkItemRecord,
} from "../db";
import type { GitHubBinding, GitHubClient } from "../github";
import { createFakeTracker } from "../linear";
import { validHostToolDefinitions } from "../../test/host-tool-definitions";
import { insertWorkItemSteps, withoutForeignKeys } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";
import { Orchestrator } from "./orchestrator";
import { NO_PULL_REQUEST_YET, pullRequestLabelTools } from "./pull-request-label-tool";

const stores: { close(): Promise<void> }[] = [];
afterAll(() => Promise.all(stores.map((store) => store.close())));

const repository = { owner: "acme", repo: "widgets", remoteUrl: "https://example.com/acme.git" };

function labelRepository(names: string[], onPull: string[]) {
  const ids = new Map(names.map((name, index) => [name, `LA_${index}`]));
  const queries: string[] = [];
  const client: GitHubClient = {
    async request(input) {
      const body = input.body as { query: string; variables: Record<string, unknown> };
      queries.push(body.query.split("(")[0]!);
      if (body.query.startsWith("query PullRequestLabels")) {
        const found: Record<string, unknown> = { pullRequest: { id: "PR_1" } };
        for (let index = 0; index < 10; index += 1) {
          if (body.variables[`i${index}`] !== true) continue;
          const id = ids.get(String(body.variables[`l${index}`]));
          found[`l${index}`] = id ? { id } : null;
        }
        return { status: 200, body: { data: { repository: found } } };
      }
      const chosen = body.variables.labels as string[];
      for (const [name, id] of ids) {
        if (!chosen.includes(id)) continue;
        if (body.query.startsWith("mutation Remove")) onPull.splice(onPull.indexOf(name), 1);
        else if (!onPull.includes(name)) onPull.push(name);
      }
      return { status: 200, body: { data: {} } };
    },
  };
  return { client, queries };
}

async function setup(options: { switchOn: boolean; pull: boolean; mode?: string }) {
  const handle = await tempStore();
  stores.push(handle);
  const db: Db = handle.db;
  await withoutForeignKeys(db);
  await db.run(function* (q) {
    yield* insertWorkItemSteps(q, "item");
    yield* q.exec(
      q.orm.update(q.t.workItem).set({ sessionKey: "session" }).where(eq(q.t.workItem.id, "item")),
    );
    yield* q.exec(
      q.orm.insert(q.t.workItemTask).values({ itemId: "item", mode: options.mode ?? "code" }),
    );
  });
  await bindWorkItemRepository(db, "item", repository);
  if (options.pull)
    await recordItemPullRequest(db, { itemId: "item", pullNumber: 7, pullUrl: null, openedAt: 1 });
  const pawsRoot = mkdtempSync(join(tmpdir(), "paws-label-tool-"));
  if (options.switchOn) await writeExperimentalSettings(pawsRoot, { prLabelTool: true });
  const onPull = ["b", "wip"];
  const github = labelRepository(["a", "b"], onPull);
  const binding: GitHubBinding = {
    appId: "1",
    installationId: "2",
    privateKeyPem: "unused",
    tokenProvider: { mode: "token", tokenFor: async () => "fake-token" },
    client: github.client,
  };
  const clock = new FakeClock(1_000);
  const orchestrator = new Orchestrator({
    store: db,
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    clock,
    pawsRoot,
    tracker: createFakeTracker(),
    repositories: [repository],
    githubForRepository: () => binding,
  }) as unknown as {
    shutdown(): Promise<void>;
    trustedRunInputs(
      item: WorkItemRecord,
      input: Pick<RunAgentOptions, "role" | "runId" | "worktreePath" | "readOnly">,
    ): Promise<{ hostTools?: RunAgentOptions["hostTools"] }>;
  };
  const item = (await getWorkItem(db, "item"))!;
  const inputs = await orchestrator.trustedRunInputs(item, {
    role: "implementer",
    runId: "run-1",
    worktreePath: tmpdir(),
    readOnly: false,
  });
  await orchestrator.shutdown();
  const names = (inputs.hostTools?.definitions ?? []).map((tool) => tool.name);
  const call = (args: Record<string, unknown>) =>
    inputs.hostTools!.call("label_pull_request", args);
  return { names, call, onPull, queries: github.queries, tools: inputs.hostTools };
}

test("with the switch on, the tool adds and removes labels on the item's own pull request", async () => {
  const { names, call, onPull, queries, tools } = await setup({ switchOn: true, pull: true });
  expect(names).toContain("label_pull_request");
  expect(validHostToolDefinitions(tools!.definitions)).toBe(true);
  const result = await call({ add: ["a"], remove: ["b"] });
  expect(result.isError).toBeUndefined();
  expect(JSON.parse(result.text)).toEqual({
    pullRequest: 7,
    added: ["a"],
    removed: ["b"],
    missing: [],
  });
  expect(onPull).toEqual(["wip", "a"]);
  expect(queries).toEqual([
    "query PullRequestLabels",
    "mutation AddPullRequestLabels",
    "query PullRequestLabels",
    "mutation RemovePullRequestLabels",
  ]);
});

test("a label missing from the repository is reported and not created", async () => {
  const { call, onPull, queries } = await setup({ switchOn: true, pull: true });
  const result = await call({ add: ["nope"], remove: ["gone"] });
  expect(JSON.parse(result.text)).toEqual({
    pullRequest: 7,
    added: [],
    removed: [],
    missing: ["nope", "gone"],
  });
  expect(onPull).toEqual(["b", "wip"]);
  expect(queries).toEqual(["query PullRequestLabels", "query PullRequestLabels"]);
});

test("without a pull request the tool says so and calls GitHub not at all", async () => {
  const { call, queries } = await setup({ switchOn: true, pull: false });
  expect((await call({ add: ["a"] })).text).toBe(NO_PULL_REQUEST_YET);
  expect(queries).toEqual([]);
});

test("the tool is not offered with the switch off or for an answer task", async () => {
  expect((await setup({ switchOn: false, pull: true })).names).not.toContain("label_pull_request");
  expect((await setup({ switchOn: true, pull: true, mode: "answer" })).names).not.toContain(
    "label_pull_request",
  );
});

test("arguments need one label in total and at most 10 per list, and each change posts one thought", async () => {
  const thoughts: string[] = [];
  const changes: unknown[] = [];
  const tools = pullRequestLabelTools({
    pullNumber: async () => 12,
    change: async (_, labels) => {
      changes.push(labels);
      return { added: labels.add, removed: labels.remove, missing: [] };
    },
    thought: async (_, line) => {
      thoughts.push(line);
    },
  });
  expect((await tools.call("label_pull_request", {})).isError).toBe(true);
  expect((await tools.call("label_pull_request", { add: [], remove: [] })).isError).toBe(true);
  const eleven = Array.from({ length: 11 }, (_, index) => `l${index}`);
  expect((await tools.call("label_pull_request", { add: eleven })).isError).toBe(true);
  expect(changes).toEqual([]);
  await tools.call("label_pull_request", { add: ["a", "c"], remove: ["b"] });
  expect(thoughts).toEqual(["Labels on #12: +a, +c, -b"]);
});
