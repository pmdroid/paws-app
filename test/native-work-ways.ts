import { expect } from "bun:test";
import { createMcpGrantSteps, listWorkItems, workspaceSessionIds, workStartSteps } from "../src/db";
import { acceptSignal } from "../src/extensions/signals";
import { createFollowUpRoute, saveFollowUpsSteps } from "../src/follow-ups";
import { createLiveWorkWriter } from "../src/outside-requests";
import { createAppWork } from "../src/server/app-work";
import {
  createWorkSchedule,
  handleWorkRequest,
  runWorkScheduleOccurrence,
  saveWork,
  WORK_API_PATH,
  WORK_PROPOSALS_PATH,
} from "../src/work-start";
import { issueWorkspaceSession, type WorkspacePrincipal } from "../src/workspace";
import { workFor } from "../src/workflows/work";
import { actor, flowFile, REPOSITORY } from "./issue-flow-world";
import type { IssueWorld } from "./issue-flow-world";
import { seed } from "./pglite-fixtures";
import { MCP_ADDRESS } from "./signed-in-plugins";
import { pressStartFresh, setState } from "./source-fresh-start";

const ORIGIN = "https://paws.test";
export const ASKS = flowFile("ask-first").replace("with: { label: ask first }", "with: {}");
const SAYS = "The work waits for a yes in Paws before the agent starts.";
export const HOUR = 3_600_000;
export const BO = actor("bo");
export const TEXT = { title: "Sort the list", brief: "Sort it by colour.", repository: REPOSITORY };
const principal: WorkspacePrincipal = {
  ...{ ...BO, kind: "session", role: "member", authenticatedAt: 1, teamIds: [] },
};
export const SIGNAL = { start_as: "bo", start: "start", max_per_day: 2 };
export const REPORT = {
  repository: REPOSITORY,
  key: "broken",
  title: "It broke",
  text: "See the log.",
};
const PLAN = {
  ...{ title: "Sort it", problem: "It is not sorted.", evidence: "", scope: "" },
  ...{ accept: "It is sorted.", repository: REPOSITORY },
};
const DRAFT = {
  ...{ title: "Sort the rest", description: "Later.", acceptanceCriteria: [], blockedBy: [] },
};

export const sessions = (world: IssueWorld) =>
  workspaceSessionIds(world.db, "workspace", "bo", "client");

export async function send(
  world: IssueWorld,
  path: string,
  sent: object | FormData | null,
  options: Partial<Parameters<typeof handleWorkRequest>[1]> = {},
) {
  const form = sent instanceof FormData;
  const response = await handleWorkRequest(
    new Request(ORIGIN + path, {
      method: sent ? "POST" : "GET",
      ...(sent && { body: form ? sent : JSON.stringify(sent) }),
      ...(sent && !form && { headers: { "content-type": "application/json" } }),
    }),
    {
      ...{ store: world.db, principal, now: () => world.clock.now() },
      sessionIds: await sessions(world),
      ...options,
    },
  );
  const body = (await response!.json()) as Record<string, unknown>;
  return { status: response!.status, body };
}
export const startOf = async (world: IssueWorld, itemId: string) =>
  (await world.db.run((q) => workStartSteps(q, itemId)))!;
/* Why: Presses Start in the backlog. */
export const press = async (world: IssueWorld, itemId: string) => {
  const { version } = await startOf(world, itemId);
  return await send(world, WORK_PROPOSALS_PATH, { itemId, version, action: "start" });
};
export const backlog = async (world: IssueWorld) =>
  (await send(world, WORK_PROPOSALS_PATH, null)).body.proposals as {
    itemId: string;
    flow?: unknown;
  }[];
export const runsOf = async (world: IssueWorld, itemId: string) =>
  (await world.runs()).filter((run) => run.itemId === itemId);
export const savedWork = async (
  world: IssueWorld,
  idempotencyKey: string,
  needsApproval = true,
) => {
  const saved = await saveWork(world.db, {
    ...{ ...TEXT, actor: BO, idempotencyKey, needsApproval, now: world.clock.now() },
  });
  if (!saved.ok) throw new Error(saved.refusal.message);
  return saved.item.id;
};
const finishedWork = async (world: IssueWorld) => {
  const itemId = await savedWork(world, "finished", false);
  await setState(world.db, itemId, "completed");
  await seed(world.db, (q) =>
    q.orm.update(q.t.workStart).set({ startedAt: 1, startedBy: "bo", sessionId: "first" } as never),
  );
  return itemId;
};
export const newest = async (world: IssueWorld) =>
  (await listWorkItems(world.db)).filter(({ state }) => state !== "completed").at(-1)!.id;

/* Why: Some ways in tell the real time. */
const nowFor = (world: IssueWorld) => world.clock.advance(Date.now() - world.clock.now() + 1_000);

type Way = {
  come(world: IssueWorld): Promise<unknown>;
  /* Invariant: How a person starts it once more. Without it, Start in the backlog does. */
  again?(world: IssueWorld): Promise<unknown>;
  /* Invariant: What the way in answers when the work waits, when its agent starts, and when its flow is refused. */
  waits: unknown;
  starts: unknown;
  refused: unknown;
};
const UNREAD =
  "Paws could not read the workflows of acme/mono yet. Start the work again in a few minutes.";
const UNSAVED = { status: 409, body: { error: UNREAD } };
const SAVED = { status: 409, body: { error: UNREAD, saved: expect.stringMatching(/^PAWS-/) } };
const MCP_SCOPE = {
  ...{ ...BO, grantId: "grant", clientId: "client", repositories: [REPOSITORY], sessions: null },
  ...{ write: true, startRepositories: [REPOSITORY] },
};

const writerOf = (world: IssueWorld) =>
  createLiveWorkWriter({
    ...{ store: world.db, origin: () => ORIGIN, now: () => world.clock.now() },
    readRepository: async () => true,
  });
const startThroughMcp = (world: IssueWorld) =>
  writerOf(world).startWork(MCP_SCOPE, { id: "PAWS-1", idempotencyKey: "start-the-work" });

export const WAYS: Record<string, Way> = {
  "New work": {
    come: (world) => send(world, WORK_API_PATH, { ...TEXT, clientToken: "one" }),
    waits: { status: 200, body: { created: false, waits: { message: SAYS } } },
    starts: { status: 201, body: { created: true, admission: "queued" } },
    refused: SAVED,
  },
  "New work with files": {
    async come(world) {
      const form = new FormData();
      form.set("work", JSON.stringify({ ...TEXT, clientToken: "two" }));
      return await send(world, WORK_API_PATH, form);
    },
    waits: { status: 200, body: { created: false, waits: { message: SAYS } } },
    starts: { status: 201, body: { created: true } },
    refused: SAVED,
  },
  "Start in the backlog": {
    come: async (world) => press(world, await savedWork(world, "proposal:three")),
    waits: { status: 200, body: { flow: { title: "Ask before the agent starts", waits: [] } } },
    starts: { status: 201 },
    refused: UNSAVED,
  },
  "a schedule": {
    async come(world) {
      const itemId = await savedWork(world, "proposal:four");
      const made = await createWorkSchedule(world.db, {
        ...{ actor: BO, itemId, version: 0, frequency: "daily", localTime: "09:30" },
        ...{ timeZone: "UTC", sessionIds: await sessions(world), now: world.clock.now() },
      });
      if (!made.ok) throw new Error(made.refusal.message);
      const at = made.schedule.nextOccurrence!;
      await runWorkScheduleOccurrence(world.db, { scheduleId: made.schedule.id, now: at });
      const occurrence = await newest(world);
      expect(await runsOf(world, occurrence)).toEqual([]);
      return await press(world, occurrence);
    },
    waits: { status: 200, body: { flow: { title: "Ask before the agent starts", waits: [] } } },
    starts: { status: 201 },
    refused: UNSAVED,
  },
  "a signal": {
    come: (world) =>
      acceptSignal(world.db, "workspace", "sentry", SIGNAL, REPORT, world.clock.now()),
    waits: "proposed",
    starts: "started",
    refused: "proposed",
  },
  MCP: {
    async come(world) {
      await seed(world.db, (q) =>
        q.orm.insert(q.t.mcpClient).values({
          ...{ workspaceId: "workspace", clientId: "client", kind: "registered", name: "Probe" },
          ...{ redirectUris: ["http://127.0.0.1/callback"], createdAt: 1 },
        }),
      );
      await world.db.transaction((q) =>
        createMcpGrantSteps(q, {
          ...{ ...BO, address: MCP_ADDRESS, id: "grant", clientId: "client", label: "Probe" },
          ...{ repositories: null, now: 1, expiresAt: world.clock.now() * 2 },
          scopes: ["paws:runtime:read", "paws:work:write"],
        }),
      );
      const added = { ...TEXT, idempotencyKey: "add-the-work" };
      expect(await writerOf(world).addWork(MCP_SCOPE, added)).toMatchObject({ created: true });
      return await startThroughMcp(world);
    },
    again: (world) => startThroughMcp(world),
    waits: { status: "requested", message: SAYS, state: "proposed" },
    starts: { status: "queued", state: "queued" },
    refused: { status: "refused", message: UNREAD, state: "proposed" },
  },
  "an app": {
    async come(world) {
      nowFor(world);
      const app = createAppWork({
        ...{ store: world.db, origin: ORIGIN, label: "App", workspaceId: "workspace" },
      });
      const { brief: description, ...text } = TEXT;
      const response = await app.start(
        { ...BO } as never,
        { ...text, description, requestId: "5".repeat(64) },
        // oxlint-disable-next-line require-yield
        function* () {
          return true;
        },
      );
      return { status: response.status, body: await response.json() };
    },
    waits: { status: 200, body: { status: "not_started", waits: { message: SAYS } } },
    starts: { status: 200, body: { status: "queued" } },
    refused: UNSAVED,
  },
  "a follow-up": {
    async come(world) {
      const origin = await finishedWork(world);
      const saved = await world.db.transaction((q) =>
        saveFollowUpsSteps(q, {
          ...{ originItemId: origin, kind: "left_for_later", key: "later", drafts: [DRAFT] },
          now: world.clock.now(),
        }),
      );
      if (!saved.ok) throw new Error(saved.refusal.message);
      const itemId = saved.items[0]!.id;
      const { session } = await issueWorkspaceSession(world.db, { ...BO, now: 1 });
      const response = await createFollowUpRoute({ db: world.db, now: () => world.clock.now() })(
        new Request(`${ORIGIN}/api/follow-ups/start`, {
          method: "POST",
          headers: { origin: ORIGIN, "x-paws-csrf": session.csrfToken },
          body: JSON.stringify({ itemId, version: 0 }),
        }),
        { principal: BO, session, origin: ORIGIN, sessionIds: await sessions(world) } as never,
      );
      return { status: response!.status, body: await response!.json() };
    },
    waits: { status: 200, body: { started: false, state: "proposed", waits: SAYS } },
    starts: { status: 200, body: { started: true, state: "queued" } },
    refused: { status: 409, body: { error: UNREAD, reason: "flow" } },
  },
  "Start fresh": {
    async come(world) {
      nowFor(world);
      const itemId = await finishedWork(world);
      return await pressStartFresh(world.db, { ...principal } as never, undefined, {
        ...{ itemId, requestId: "again" },
      });
    },
    waits: { status: 200, error: null, waits: SAYS },
    starts: { status: 200, error: null },
    refused: { status: 409, error: `PAWS-2 is saved but did not start. ${UNREAD}` },
  },
  "paws/start-work": {
    come: (world) =>
      workFor(world.db, "workspace", () => world.clock.now()).start("bo", "desk:one", PLAN),
    waits: { waits: { run: expect.any(String) } },
    starts: expect.not.objectContaining({ waits: expect.anything() }),
    refused: { refused: UNREAD },
  },
};
