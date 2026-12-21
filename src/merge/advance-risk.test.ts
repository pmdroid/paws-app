import { afterEach, expect, test } from "bun:test";
import { JOB_KIND } from "../core";
import {
  createMcpGrantSteps,
  getWorkItem,
  insertMcpWorkOriginSteps,
  listJobs,
  mergeQueuePosition,
  upsertMcpClientSteps,
} from "../db";
import { createFakeMergeQueue } from "../github";
import { failingTest, mergeHarnessPg, pendingCi, type MergeHarnessPg } from "./advance-harness";
import { tempStore } from "../../test/pglite";
import { seed } from "../../test/pglite-fixtures";
import { mergeable, type MergeFacts } from "./mergeable";

let harness: MergeHarnessPg | undefined;

afterEach(async () => {
  await harness?.cleanup();
  harness = undefined;
});

const S = "a".repeat(40);

function facts(overrides: Partial<MergeFacts> = {}): MergeFacts {
  return {
    head: S,
    headMoved: false,
    accept: { head: S, policyDigest: "sha256:policy" },
    policyDigest: "sha256:policy",
    containsMain: true,
    ci: "green",
    unresolvedThreads: 0,
    protection: "satisfied",
    riskApproval: "not_required",
    ...overrides,
  };
}

test("mergeable(S) blocks a high-risk head nobody approved, after Closeout's acceptance", () => {
  expect(mergeable(facts({ riskApproval: "missing" }))).toEqual({
    ok: false,
    block: "risk_approval",
  });
  expect(mergeable(facts({ riskApproval: "approved" }))).toEqual({ ok: true });
  expect(mergeable(facts({ riskApproval: "not_required" }))).toEqual({ ok: true });
  // A head Closeout never accepted goes back through Closeout before anyone is asked.
  expect(mergeable(facts({ riskApproval: "missing", accept: null }))).toEqual({
    ok: false,
    block: "not_accepted",
  });
});

test("mergeable(S) reads CI before the risk approval", () => {
  expect(mergeable(facts({ riskApproval: "missing", ci: "failed" }))).toEqual({
    ok: false,
    block: "ci_failed",
  });
  expect(mergeable(facts({ riskApproval: "missing", ci: "pending" }))).toEqual({
    ok: false,
    block: "ci_pending",
  });
  expect(mergeable(facts({ riskApproval: "missing", ci: "green" }))).toEqual({
    ok: false,
    block: "risk_approval",
  });
  expect(mergeable(facts({ riskApproval: "missing", unresolvedThreads: 1 }))).toEqual({
    ok: false,
    block: "risk_approval",
  });
});

async function ciResumes(h: MergeHarnessPg) {
  return (await listJobs(h.db))
    .filter((job) => job.queue === JOB_KIND.resume)
    .map((job) => (job.payload as { reason: string }).reason);
}

test("a normal-tier pull request merges as it does today", async () => {
  const h = (harness = await mergeHarnessPg(await tempStore(), { settings: { order: "queue" } }));
  await h.addItem("ENG-1");
  expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
  expect(h.state.riskAsked).toEqual([]);
  expect(h.github.merged).toHaveLength(1);
});

test("a high-risk head with green CI is asked about once and leaves the merge queue", async () => {
  const h = (harness = await mergeHarnessPg(await tempStore(), { settings: { order: "queue" } }));
  const item = await h.addItem("ENG-1");
  h.state.risk = () => "missing";
  expect(await h.pass("ENG-1")).toEqual({ kind: "asked" });
  expect(h.state.riskAsked).toEqual([item.accepted]);
  expect(h.github.merged).toEqual([]);
  expect(await mergeQueuePosition(h.db, "ENG-1")).toBeNull();
  expect((await getWorkItem(h.db, "ENG-1"))?.state).toBe("merge_queue");
});

test("a high-risk head with red CI goes back to the agent before anyone is asked", async () => {
  const h = (harness = await mergeHarnessPg(await tempStore(), { settings: { order: "queue" } }));
  await h.addItem("ENG-1");
  h.state.risk = () => "missing";
  h.state.ci = failingTest;
  expect(await h.pass("ENG-1")).toEqual({ kind: "returned" });
  expect(await ciResumes(h)).toEqual(["ci"]);
  expect(h.state.riskAsked).toEqual([]);
  expect(h.github.merged).toEqual([]);
});

test("a high-risk head with pending CI waits for CI without asking", async () => {
  const h = (harness = await mergeHarnessPg(await tempStore(), { settings: { order: "queue" } }));
  await h.addItem("ENG-1");
  h.state.risk = () => "missing";
  h.state.ci = pendingCi;
  expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "ci" });
  expect(h.state.riskAsked).toEqual([]);
  expect(h.github.merged).toEqual([]);
});

test("an approved high-risk head with red CI goes back to the agent", async () => {
  const h = (harness = await mergeHarnessPg(await tempStore(), { settings: { order: "queue" } }));
  const item = await h.addItem("ENG-1");
  h.state.risk = (head) => (head === item.accepted ? "approved" : "missing");
  h.state.ci = failingTest;
  expect(await h.pass("ENG-1")).toEqual({ kind: "returned" });
  expect(await ciResumes(h)).toEqual(["ci"]);
  expect(h.state.riskAsked).toEqual([]);
  expect(h.github.merged).toEqual([]);
});

test("with the GitHub merge queue, a high-risk head is asked about before it is queued", async () => {
  const queue = createFakeMergeQueue();
  const h = (harness = await mergeHarnessPg(await tempStore(), {
    settings: { order: "queue" },
    queue,
  }));
  const item = await h.addItem("ENG-1");
  h.state.risk = () => "missing";
  h.state.ci = pendingCi;
  expect(await h.pass("ENG-1")).toEqual({ kind: "asked" });
  expect(h.state.riskAsked).toEqual([item.accepted]);
  expect(queue.enqueued).toEqual([]);
});

test("an approved high-risk head joins the queue and merges", async () => {
  const h = (harness = await mergeHarnessPg(await tempStore(), { settings: { order: "queue" } }));
  const item = await h.addItem("ENG-1");
  h.state.risk = (head) => (head === item.accepted ? "approved" : "missing");
  expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
  expect(h.state.riskAsked).toEqual([]);
  expect(h.github.merged).toHaveLength(1);
});

test("under ci, a head the lane rebased onto main keeps the approval of the head it came from", async () => {
  const h = (harness = await mergeHarnessPg(await tempStore(), { settings: { mainMoved: "ci" } }));
  const item = await h.addItem("ENG-1");
  // Approved for the accepted head only; the lane's rebase makes a new head.
  h.state.risk = (head) => (head === item.accepted ? "approved" : "missing");
  await h.moveMain("side.txt", "side\n");
  expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "ci" });
  const head = await h.remoteHead("ENG-1");
  expect(head).not.toBe(item.accepted);
  expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
  expect(h.state.riskAsked).toEqual([]);
  expect(h.github.merged.map((merge) => merge.expectedHeadSha)).toEqual([head]);
});

test("under ci, a high-risk head nobody approved is rebased and asked about once CI is green", async () => {
  const h = (harness = await mergeHarnessPg(await tempStore(), { settings: { mainMoved: "ci" } }));
  const item = await h.addItem("ENG-1");
  h.state.risk = () => "missing";
  await h.moveMain("side.txt", "side\n");
  expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "ci" });
  expect(h.state.riskAsked).toEqual([]);
  expect(await h.remoteHead("ENG-1")).not.toBe(item.accepted);
  expect(await h.pass("ENG-1")).toEqual({ kind: "asked" });
  expect(h.state.riskAsked).toEqual([item.accepted]);
  expect(h.github.merged).toEqual([]);
});

/** ENG-1 came in through an external agent's MCP connection. */
async function addedThroughMcp(h: MergeHarnessPg) {
  await seed(
    h.db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "ws-mcp", linearOrganizationId: "org-mcp", name: "Acme", createdAt: 1 }),
    (q) =>
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id: "user-agent", linearUserId: "agent", name: "Al", email: "al@example.test" }),
  );
  await h.db.run(function* (q) {
    yield* upsertMcpClientSteps(q, {
      workspaceId: "ws-mcp",
      clientId: "https://agent.example/metadata.json",
      kind: "cimd",
      name: "Example agent",
      redirectUris: ["https://agent.example/callback"],
      createdAt: 0,
      metadataFetchedAt: 0,
    });
    yield* createMcpGrantSteps(q, {
      id: "G1",
      workspaceId: "ws-mcp",
      userId: "user-agent",
      clientId: "https://agent.example/metadata.json",
      label: "Connection",
      scopes: ["paws:work:write"],
      repositories: null,
      expiresAt: Number.MAX_SAFE_INTEGER,
      now: 0,
    });
    yield* insertMcpWorkOriginSteps(q, {
      itemId: "ENG-1",
      workspaceId: "ws-mcp",
      grantId: "G1",
      requestDigest: "digest",
      createdAt: 0,
    });
  });
}

test("under ci, MCP-added work rebased onto main waits for a person to approve the new head", async () => {
  const h = (harness = await mergeHarnessPg(await tempStore(), { settings: { mainMoved: "ci" } }));
  const item = await h.addItem("ENG-1");
  await addedThroughMcp(h);
  // A person approved the accepted head S only.
  const approved = new Set([item.accepted]);
  h.state.risk = (head) => (approved.has(head) ? "approved" : "missing");
  await h.moveMain("side.txt", "side\n");
  expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "ci" });
  const rebased = await h.remoteHead("ENG-1");
  expect(rebased).not.toBe(item.accepted);
  // No squash at S': the approval of S does not carry, and the ask names S'.
  expect(await h.pass("ENG-1")).toEqual({ kind: "asked" });
  expect(h.state.riskAsked).toEqual([rebased]);
  expect(h.github.merged).toEqual([]);
  // Once a person approves S', it merges at S'.
  approved.add(rebased);
  expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
  expect(h.github.merged.map((merge) => merge.expectedHeadSha)).toEqual([rebased]);
});

test("under ci, work without an MCP origin still carries the approval to the rebased head", async () => {
  const h = (harness = await mergeHarnessPg(await tempStore(), { settings: { mainMoved: "ci" } }));
  const item = await h.addItem("ENG-1");
  h.state.risk = (head) => (head === item.accepted ? "approved" : "missing");
  await h.moveMain("side.txt", "side\n");
  expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "ci" });
  const rebased = await h.remoteHead("ENG-1");
  expect(rebased).not.toBe(item.accepted);
  expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
  expect(h.state.riskAsked).toEqual([]);
  expect(h.github.merged.map((merge) => merge.expectedHeadSha)).toEqual([rebased]);
});
