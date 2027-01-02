import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createMcpGrantSteps, mcpStartRequestSteps, workspaceSessionIds } from "../src/db";
import { createLiveStatusProvider, parseIssueDetailResponse } from "../src/dashboard";
import { render } from "../src/dashboard/src/client/render";
import {
  createLiveWorkWriter,
  decideMcpStart,
  type RuntimeReadScope,
} from "../src/outside-requests";
import { handleWorkRequest, saveWork, WORK_PROPOSALS_PATH } from "../src/work-start";
import type { WorkspacePrincipal } from "../src/workspace";
import { openedView } from "../src/dashboard/test/fixtures";
import { actor, flowFile, issue, issueWorld, labelled, REPOSITORY } from "./issue-flow-world";
import type { IssueWorld } from "./issue-flow-world";
import { seed } from "./pglite-fixtures";
import { MCP_ADDRESS } from "./signed-in-plugins";
import { pressStartFresh, setState } from "./source-fresh-start";

const ORIGIN = "https://paws.test";
const ASKED = labelled("A-1", "ask first");
const WAITS = "This work waits for its flow.";
let world: IssueWorld;
beforeEach(async () => {
  world = await issueWorld({
    "default.yaml": flowFile("default"),
    "ask-first.yaml": flowFile("ask-first"),
  });
});
afterEach(() => world.end());

const principal = (userId: string): WorkspacePrincipal => ({
  ...{ kind: "session", workspaceId: "workspace", userId, role: "member" },
  ...{ authenticatedAt: 1, teamIds: [] },
});
const sessions = (userId: string) => workspaceSessionIds(world.db, "workspace", userId, "client");

/* Why: An issue of a tracker that somebody saved in the backlog. Nobody started it yet. */
async function saved(needsApproval = false) {
  const { issue: source } = issue("A-1");
  const result = await saveWork(world.db, {
    ...{ actor: actor("bo"), title: "Sort A-1", brief: "Sort it by colour.", source },
    ...{ repository: REPOSITORY, idempotencyKey: "saved", needsApproval, now: world.clock.now() },
    sourceInstance: "fake",
    sourceScope: {
      ...{ teamName: null, projectName: null, labels: ["ask first"], leadUserId: null },
    } as never,
  });
  if (!result.ok) throw new Error(result.refusal.message);
  return result;
}

describe("the dashboard", () => {
  const proposals = async (body?: object) => {
    const response = await handleWorkRequest(
      new Request(`${ORIGIN}${WORK_PROPOSALS_PATH}`, {
        method: body ? "POST" : "GET",
        ...(body
          ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
          : {}),
      }),
      {
        store: world.db,
        principal: principal("bo"),
        sessionIds: await sessions("bo"),
        now: () => world.clock.now(),
      },
    );
    return { status: response!.status, body: (await response!.json()) as Record<string, unknown> };
  };

  test("Start on a saved issue says that it waits, and a second Start is refused", async () => {
    const { item, start } = await saved();
    expect((await proposals()).body.proposals).toEqual([
      expect.not.objectContaining({ flow: expect.anything() }),
    ]);
    const begin = { itemId: item.id, version: start.version, action: "start" };
    const run = async () => (await world.runOf("A-1")).id;
    const first = await proposals(begin);
    const flow = {
      ...{ run: await run(), title: "Ask before the agent starts", file: "ask-first.yaml" },
      ...{ why: "label", waits: [] },
    };
    expect(first).toMatchObject({ status: 200, body: { itemId: item.id, flow } });
    expect(await proposals(begin)).toEqual({ status: 409, body: { error: WAITS } });
    await world.settle();
    /* Security: The steps are only on the page of the run, which checks who reads it. */
    expect((await proposals()).body.proposals).toMatchObject([{ itemId: item.id, flow }]);
    await world.decide("A-1", "go");
    expect((await proposals()).body.proposals).toEqual([]);
  });

  const page = async () => {
    const { id, key } = await world.itemOf("A-1");
    const provider = createLiveStatusProvider(world.db, {
      ...{ env: {}, now: () => new Date(world.clock.now()), sessionIds: await sessions("bo") },
      ...{ viewer: actor("bo"), runSights: world.sights },
    });
    const parsed = parseIssueDetailResponse(JSON.parse(JSON.stringify(await provider.issue(key))));
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.response.issue?.workItemId).toBe(id);
    // Why: A link with the work's id leads to the same page.
    expect((await provider.issue(id))?.issue).toEqual((await provider.issue(key))!.issue);
    return {
      flow: parsed.response.issue?.flow,
      html: render({
        ...{ route: { view: "issues", id: key }, phase: "ready", issue: parsed.response },
        ...{ error: null, engineUrl: null, closeout: openedView() },
      }).content,
    };
  };

  test("the page of an issue names its flow, why it took it and what it waits for", async () => {
    await world.hand("A-1", ASKED);
    await world.settle();
    const run = (await world.runOf("A-1")).id;
    const flow = {
      ...{ run, title: "Ask before the agent starts", file: "ask-first.yaml", why: "label" },
    };
    const before = await page();
    expect(before.flow).toEqual({ ...flow, waits: [{ step: "go", reason: null }] } as never);
    expect(before.html).toContain(
      `Flow: <a href="/workflows/runs/${run}">Ask before the agent starts</a> (ask-first.yaml, chosen by a label).</p>`,
    );
    await world.decide("A-1", "go");
    const after = await page();
    expect(after.flow).toEqual({ ...flow, waits: null } as never);
  });

  test("an issue without a file shows the flow that is part of Paws", async () => {
    await world.write({});
    await world.hand("A-1");
    expect((await page()).flow).toMatchObject({
      title: "Normal issue",
      file: null,
      why: "shipped",
    });
  });
});

test("Start fresh gives new work that waits, and doesn't say that it started", async () => {
  await world.hand("A-1", ASKED);
  await world.settle();
  await world.decide("A-1", "go");
  const first = await world.itemOf("A-1");
  await setState(world.db, first.id, "completed");
  await world.settle();
  const fresh = { itemId: first.id, requestId: "again" };
  const { eventKey: _event, owner: _owner, ...content } = issue("A-1", ASKED);
  const again = () =>
    pressStartFresh(
      world.db,
      { ...principal("bo") } as never,
      async () => ({ kind: "ready", content }) as never,
      fresh,
    );
  const waits = "The work waits for a yes in Paws before the agent starts.";
  expect(await again()).toEqual({ status: 200, error: null, waits });
  const works = await world.items();
  expect(works.find(({ id }) => id !== first.id)?.state).toBe("proposed");
  const filed = await world.db.run((q) =>
    q.all(q.orm.select({ started: q.t.itemFiledIssue.started }).from(q.t.itemFiledIssue)),
  );
  expect(filed.map(({ started }) => Boolean(started))).toEqual([false]);
  expect(await again()).toEqual({ status: 200, error: null });
  expect(await world.items()).toHaveLength(2);
});

describe("an outside request", () => {
  const scope = (extra: Partial<RuntimeReadScope> = {}): RuntimeReadScope => ({
    ...{ workspaceId: "workspace", userId: "bo", grantId: "grant", clientId: "client" },
    ...{ repositories: [REPOSITORY], sessions: null, write: true, startRepositories: [] },
    ...extra,
  });
  const readRepository = async () => true;
  beforeEach(async () => {
    await seed(world.db, (q) =>
      q.orm.insert(q.t.mcpClient).values({
        ...{ workspaceId: "workspace", clientId: "client", kind: "registered", name: "Probe" },
        ...{ redirectUris: ["http://127.0.0.1/callback"], createdAt: 1 },
      }),
    );
    await world.db.transaction((q) =>
      createMcpGrantSteps(q, {
        ...{ address: MCP_ADDRESS, id: "grant", workspaceId: "workspace", userId: "bo" },
        ...{ clientId: "client", label: "Probe", repositories: null, now: 1 },
        scopes: ["paws:runtime:read", "paws:work:write"],
        expiresAt: world.clock.now() * 2,
      }),
    );
  });
  const ask = async (key: string, extra: Partial<RuntimeReadScope> = {}) => {
    const { key: id } = await world.itemOf("A-1");
    const now = () => world.clock.now();
    const writer = createLiveWorkWriter({
      ...{ store: world.db, origin: () => ORIGIN, now, readRepository },
    });
    return writer.startWork(scope({ sessions: await sessions("bo"), ...extra }), {
      ...{ id, idempotencyKey: key },
    });
  };

  test("that may start by itself says that the issue waits, with the page to answer on", async () => {
    const { item } = await saved(true);
    const answer = await ask("one", { startRepositories: [REPOSITORY] });
    expect(answer).toMatchObject({
      status: "requested",
      state: "proposed",
      message: "The work waits for a yes in Paws before the agent starts.",
    });
    expect(answer.approvalUrl).toStartWith(`${ORIGIN}/dashboard/issues/A-1`);
    expect(await ask("two", { startRepositories: [REPOSITORY] })).toMatchObject({
      ...{ status: "refused", message: WAITS, state: "proposed" },
    });
    expect((await world.itemOf("A-1")).id).toBe(item.id);
    expect(await world.runs()).toHaveLength(1);
  });

  test("that a person approves starts the flow and not the agent", async () => {
    const { item } = await saved(true);
    expect(await ask("one")).toMatchObject({ status: "requested" });
    const request = (await world.db.run((q) => mcpStartRequestSteps(q, item.id)))!;
    const decided = await decideMcpStart(world.db, {
      ...{ workspaceId: "workspace", deciderId: "ada", itemId: item.id, decision: "approve" },
      ...{ readRepository, now: world.clock.now() },
    });
    expect(request.resolution).toBeNull();
    expect(decided).toMatchObject({
      ok: true,
      item: { state: "proposed" },
      start: { startedAt: null },
      request: { resolution: "approved" },
    });
    await world.settle();
    expect(await world.runOf("A-1")).toMatchObject({ state: "waiting" });
    await world.decide("A-1", "go");
    expect((await world.itemOf("A-1")).state).toBe("queued");
  });
});
