import { afterEach, describe, expect, test } from "bun:test";
import { JOB_KIND } from "../src/core";
import {
  getWorkItem,
  itemIdsWithKeySteps,
  JobLoop,
  listWorkItems,
  type WorkItemRecord,
} from "../src/db";
import { acceptSignal } from "../src/extensions/signals";
import { saveFollowUpsSteps } from "../src/follow-ups";
import { createFakeIssueProvider, fakeIssueProviderDefinition } from "../src/plugins";
import { lostIssueAnswer, workIssueJobHandler, type NewIssuePlaces } from "../src/tracker-issues";
import {
  createWorkSchedule,
  reviseWork,
  runWorkScheduleOccurrence,
  startWork,
  WORK_PROPOSALS_PATH,
} from "../src/work-start";
import { flowFile, issueWorld, type Files } from "./issue-flow-world";
import {
  ASKS,
  backlog,
  BO,
  HOUR,
  newest,
  press,
  REPORT,
  runsOf,
  savedWork,
  send,
  sessions,
  SIGNAL,
  startOf,
  WAYS,
} from "./native-work-ways";
import { seed } from "./pglite-fixtures";
import { pressStartFresh, setState } from "./source-fresh-start";
import { wireSources } from "./wire-sources";

const MINUTE = HOUR / 60;
/* Why: The backlog gets the work back, and shows the wait beside it. */
const FIRST = /Paws creates the tracker issue first\.|"newIssue":\{"state":"creating"/;
type Place = Awaited<ReturnType<NewIssuePlaces["find"]>>;

const ends: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const end of ends.splice(0)) await end();
});

/* Invariant: A tracker is connected, and new issues have a place in it. */
async function tracked(files: Files | null = null, connections = 1) {
  const tracker = { connected: true };
  const world = await issueWorld(files, {
    connections,
    // oxlint-disable-next-line require-yield
    *newIssues() {
      return tracker.connected;
    },
  });
  const now = () => world.clock.now();
  const provider = createFakeIssueProvider({ instance: "fake", now });
  provider.users.set("bo", { id: "bo", name: "Bo", email: "bo@example.test" });
  const wired = await wireSources(world.db, {
    issueProviders: [{ instance: "fake", definition: fakeIssueProviderDefinition, provider }],
    now,
  });
  ends.push(
    () => wired.intake.stop(),
    () => world.end(),
  );
  const at = {
    kind: "place",
    ...{ source: "fake", label: "Fake", instance: "fake", provider },
    place: { id: "place-1", name: "Place 1" },
  } as const;
  const place: { found: Place | (() => Place) } = { found: at };
  /* Why: An admin takes the connection out of Paws. */
  let gone = false;
  const reads = {
    provider: (instance: string) => (gone ? undefined : wired.intake.provider(instance)),
    read: async (issue: Parameters<typeof wired.intake.newIssue>[0]) =>
      gone ? { kind: "not_connected" as const } : wired.intake.newIssue(issue),
    now,
  };
  /* Why: Each one is another Paws process. */
  const plane = (name: string) => {
    const loop = new JobLoop(world.db, world.clock, { workerId: name });
    const find = async () => (typeof place.found === "function" ? place.found() : place.found);
    loop.register(
      JOB_KIND.workIssue,
      workIssueJobHandler({
        ...{ ...reads, store: world.db, places: { find }, wait: async () => {} },
        workUrl: (itemId) => `https://paws.test/issues/${itemId}`,
      }),
    );
    return {
      async settle() {
        while (await loop.tick());
      },
    };
  };
  const main = plane("one");
  const settle = () => main.settle();
  return {
    ...{ at, main, place, plane, provider, settle, tracker, world },
    lost: lostIssueAnswer({
      ...{ ...reads, store: world.db },
      places: {
        find: async () => (typeof place.found === "function" ? place.found() : place.found),
      },
    }),
    wait: async (ms: number) => {
      world.clock.advance(ms);
      await settle();
    },
    item: async (itemId: string) => (await getWorkItem(world.db, itemId))!,
    /* Invariant: What the backlog says while the work waits. */
    line: async (itemId: string) => {
      const list = (await backlog(world)) as unknown as {
        itemId: string;
        newIssue?: { state: string; line: string };
      }[];
      return list.find((work) => work.itemId === itemId)?.newIssue;
    },
    /* Why: A person assigns the issue to Paws in the tracker, and the tracker says so. */
    async assign(externalId: string) {
      const event = provider.record({ externalId, event: "start_requested", actorId: "bo" });
      const { request } = provider.deliver([event]);
      expect((await wired.intake.handleWebhook("fake", request)).status).toBe(200);
      await wired.intake.drain();
    },
    cut: (off: boolean) => void (gone = off),
    drain: () => wired.intake.drain(),
    intakeWebhook: (request: Request) => wired.intake.handleWebhook("fake", request),
  };
}
type Tracked = Awaited<ReturnType<typeof tracked>>;

const made = (item: WorkItemRecord, key = "FAKE-NEW-1") =>
  expect(item).toMatchObject({ key, state: "queued", issue: { provider: "fake", key } });
const work = async ({ world }: Tracked) =>
  (await listWorkItems(world.db)).filter(({ state }) => state !== "completed");
/* Why: Each tracker has its own rules for where a name begins and where code ends, so no name stays whole. */
const QUIET = [
  ["Ask @ada, not `@ada/widgets`.", "Ask @\u2060ada, not `@\u2060ada/widgets`."],
  ["_@ada_ and \\`@ada\\`", "_@\u2060ada_ and \\`@\u2060ada\\`"],
  ["ada@acme.test", "ada@acme.test"],
  ["https://linear.app/acme/profiles/ada", "`https://linear.app/acme/profiles/ada`"],
  ["```\n@ada", "```\n@\u2060ada"],
] as const;
/* Why: The sentence that the answer to a start shows. */
const pressed = async (on: Tracked, key = "proposal:one") => {
  const itemId = await savedWork(on.world, key);
  const answer = await press(on.world, itemId);
  expect(answer.status).toBe(200);
  return itemId;
};

describe("work that begins in Paws gets a tracker issue", () => {
  const WITHOUT = new Set(["a follow-up"]);
  for (const [name, way] of Object.entries(WAYS).filter(([key]) => !WITHOUT.has(key))) {
    test(`from ${name}, and starts once with it`, async () => {
      const on = await tracked();
      const { provider, world } = on;
      const answer = await way.come(world);
      const itemId = await newest(world);
      if (name !== "a signal" && name !== "paws/start-work")
        expect(JSON.stringify(answer)).toMatch(FIRST);
      expect(provider.createRequests).toEqual([]);
      const { key: first, state } = await on.item(itemId);
      expect([first, state]).toEqual([expect.stringMatching(/^PAWS-/), "proposed"]);
      expect(await runsOf(world, itemId)).toEqual([]);

      await press(world, itemId);
      await on.settle();
      made(await on.item(itemId));
      expect(provider.createRequests).toHaveLength(1);
      expect(provider.createRequests[0]).toMatchObject({
        place: "place-1",
        workUrl: `https://paws.test/issues/${itemId}`,
      });
      expect(await runsOf(world, itemId)).toMatchObject([{ why: "shipped", endedAt: null }]);

      // Invariant: The tracker tells of the new issue, and a person assigns it. Both start nothing.
      const before = (await work(on)).length;
      await on.assign(`new-${provider.createRequests[0]!.id}`);
      await on.settle();
      expect(await work(on)).toHaveLength(before);
      expect(provider.createdIssues.size).toBe(1);
      expect(await runsOf(world, itemId)).toHaveLength(1);
    });
  }

  test("without one when no tracker takes issues", async () => {
    const on = await tracked();
    on.tracker.connected = false;
    const itemId = await savedWork(on.world, "proposal:one");
    expect((await press(on.world, itemId)).status).toBe(201);
    expect(await on.item(itemId)).toMatchObject({ state: "queued", issue: null });
    expect(on.provider.createRequests).toEqual([]);
  });

  test("without one when the tracker has no place for it", async () => {
    const on = await tracked();
    on.place.found = { kind: "none" };
    const itemId = await pressed(on);
    await on.settle();
    expect(await on.item(itemId)).toMatchObject({ state: "queued", issue: null });
    expect(await on.line(itemId)).toBeUndefined();
    expect(on.provider.createRequests).toEqual([]);
  });

  test("and the label of the issue picks its workflow", async () => {
    const on = await tracked({
      "default.yaml": flowFile("default"),
      "ask.yaml": flowFile("ask-first"),
    });
    on.provider.afterCreate = () => {
      const [id, issue] = [...on.provider.issues].at(-1)!;
      on.provider.issues.set(id, { ...issue, labels: ["ask first"] });
    };
    const itemId = await pressed(on);
    await on.settle();
    expect(await on.item(itemId)).toMatchObject({ state: "proposed", key: "FAKE-NEW-1" });
    expect(await runsOf(on.world, itemId)).toMatchObject([{ workflow: "ask", why: "label" }]);
    await on.world.settle();
    await on.world.decide("FAKE-NEW-1", "go");
    made(await on.item(itemId));
    expect(await runsOf(on.world, itemId)).toHaveLength(1);
  });

  test("and default.yaml takes it when no label fits", async () => {
    const on = await tracked({ "default.yaml": ASKS });
    const itemId = await pressed(on);
    await on.settle();
    expect(await runsOf(on.world, itemId)).toMatchObject([{ workflow: "default", why: "default" }]);
    expect((await on.item(itemId)).state).toBe("proposed");
  });

  test("that carries the words of a person whole, and calls nobody for the words of a plugin", async () => {
    const on = await tracked();
    const { provider, world } = on;
    await WAYS["New work"]!.come(world);
    await acceptSignal(
      ...([world.db, "workspace", "sentry", SIGNAL] as const),
      { ...REPORT, title: "Ask @ada", text: QUIET.map(([said]) => said).join("\n\n") },
      world.clock.now(),
    );
    await on.settle();
    const from = provider.createRequests.map(({ body }) => body.split("\n\n").at(-1));
    expect(from).toEqual([
      "This work began in Paws.",
      "A report of the plugin sentry in Paws asked for this work.",
    ]);
    expect(provider.createRequests).toMatchObject([
      { title: "Sort the list", body: expect.stringContaining("Sort it by colour.") },
      {
        title: "Ask @\u2060ada",
        body: expect.stringContaining(QUIET.map(([, sent]) => sent).join("\n\n")),
      },
    ]);
  });
});

test("the first key still opens the work after it got the key of its issue", async () => {
  const on = await tracked();
  const itemId = await pressed(on);
  const { key: first } = await on.item(itemId);
  await on.settle();
  made(await on.item(itemId));
  for (const key of [first, "FAKE-NEW-1"])
    expect(await on.world.db.run((q) => itemIdsWithKeySteps(q, key))).toEqual([itemId]);
});

describe("work that waits for its flow after it got its issue", () => {
  async function waiting() {
    const on = await tracked({ "default.yaml": ASKS });
    const itemId = await pressed(on);
    await on.settle();
    const { issue } = await on.item(itemId);
    const { externalId } = issue as { externalId: string };
    await on.world.settle();
    return {
      ...{ ...on, itemId },
      text: async () => (await on.item(itemId)).brief?.issue,
      /* Why: Somebody changes the issue in the tracker, and the tracker says so. */
      async change(fields: object) {
        on.provider.issues.set(externalId, { ...on.provider.issues.get(externalId)!, ...fields });
        const event = on.provider.record({ externalId, event: "issue_changed", actorId: "ada" });
        const { request } = on.provider.deliver([event]);
        expect((await on.intakeWebhook(request)).status).toBe(200);
        await on.drain();
        await on.world.settle();
      },
    };
  }

  test("starts again after its text was changed in Paws", async () => {
    const on = await waiting();
    const { itemId, world } = on;
    const title = "Sort the long list";
    const did = await reviseWork(world.db, { actor: BO, itemId, title, now: world.clock.now() });
    expect(did.ok).toBe(true);
    const again = await press(world, itemId);
    expect([200, 201]).toContain(again.status);
    await world.settle();
    await world.decide("FAKE-NEW-1", "go");
    expect(await on.item(itemId)).toMatchObject({ state: "queued", title });
    expect(on.provider.createdIssues.size).toBe(1);
  });

  test("keeps its text and its question when only a label of the issue changes", async () => {
    const on = await waiting();
    const before = await on.text();
    await on.change({ labels: ["other"] });
    expect(await on.text()).toEqual(before!);
    expect(await runsOf(on.world, on.itemId)).toMatchObject([{ endedAt: null }]);
  });

  test("takes a text that somebody changed in the tracker", async () => {
    const on = await waiting();
    await on.change({ description: "Sort it by weight." });
    expect(await on.text()).toMatchObject({ description: "Sort it by weight." });
  });
});

describe("no tracker issue is made", () => {
  test("for a proposal and a schedule run that nobody starts", async () => {
    const on = await tracked();
    const { world } = on;
    const itemId = await savedWork(world, "proposal:one");
    const schedule = await createWorkSchedule(world.db, {
      ...{ actor: BO, itemId, version: 0, frequency: "daily", localTime: "09:30" },
      ...{ timeZone: "UTC", sessionIds: await sessions(world), now: world.clock.now() },
    });
    if (!schedule.ok) throw new Error(schedule.refusal.message);
    await runWorkScheduleOccurrence(world.db, {
      ...{ scheduleId: schedule.schedule.id, now: schedule.schedule.nextOccurrence! },
    });
    const wait = { ...SIGNAL, start: "ask" } as never;
    await acceptSignal(world.db, "workspace", "sentry", wait, REPORT, world.clock.now());
    await on.wait(HOUR);
    expect((await work(on)).map(({ state }) => state)).toEqual([
      "proposed",
      "proposed",
      "proposed",
    ]);
    expect(on.provider.createRequests).toEqual([]);
  });

  test.each(["finding", "left_for_later"] as const)(
    "for a follow-up of the kind %s",
    async (kind) => {
      const on = await tracked();
      const { world } = on;
      const originItemId = await savedWork(world, "origin", false);
      const draft = {
        ...{ title: "Later", description: "Later.", acceptanceCriteria: [], blockedBy: [] },
      };
      const saved = await world.db.transaction((q) =>
        saveFollowUpsSteps(q, {
          ...{ originItemId, kind, key: "later", drafts: [draft], now: world.clock.now() },
        }),
      );
      if (!saved.ok) throw new Error(saved.refusal.message);
      const itemId = saved.items[0]!.id;
      expect((await press(world, itemId)).status).toBe(201);
      await on.settle();
      expect(await on.item(itemId)).toMatchObject({ state: "queued", issue: null });
      expect(on.provider.createRequests).toEqual([]);

      await setState(world.db, itemId, "completed");
      const fresh = { itemId, requestId: "again" };
      const member = { ...BO, role: "member" } as never;
      const none = async () => ({ kind: "not_connected" }) as never;
      const answer = await pressStartFresh(world.db, member, none, fresh);
      expect(answer).toMatchObject({ status: 200, error: null });
      await on.settle();
      expect(await on.item(await newest(world))).toMatchObject({ state: "queued", issue: null });
      expect(on.provider.createRequests).toEqual([]);
    },
  );
});

describe("one piece of work makes one issue at most", () => {
  test("when two people start it at once and two processes try", async () => {
    const on = await tracked(null, 4);
    const { world } = on;
    const itemId = await savedWork(world, "proposal:one");
    const starts = [BO, { ...BO, userId: "ada" }].map((actor) =>
      startWork(world.db, { actor, itemId, now: world.clock.now(), fromDashboardProposals: true }),
    );
    for (const answer of await Promise.all(starts))
      expect(answer).toMatchObject({ ok: true, started: false, waits: { issue: true } });
    await Promise.all([on.settle(), on.plane("two").settle()]);
    await on.settle();
    made(await on.item(itemId));
    expect(on.provider.createRequests).toHaveLength(1);
    expect(await runsOf(world, itemId)).toHaveLength(1);
  });

  test("when a workflow asks for the same work again", async () => {
    const on = await tracked();
    const way = WAYS["paws/start-work"]!;
    await way.come(on.world);
    expect(await way.come(on.world)).toMatchObject({ waits: { issue: true } });
    await on.settle();
    made(await on.item(await newest(on.world)));
    expect(on.provider.createRequests).toHaveLength(1);
  });

  test("when the answer of the tracker gets lost", async () => {
    const on = await tracked();
    let answers = 0;
    on.provider.afterCreate = () => {
      if (++answers === 1) throw new Error("The connection was cut.");
    };
    const itemId = await pressed(on);
    await on.settle();
    made(await on.item(itemId));
    expect(on.provider.createdIssues.size).toBe(1);
  });

  test("when Paws stops after the tracker made it and before Paws saved it", async () => {
    const on = await tracked();
    const two = on.plane("two");
    on.provider.afterCreate = async () => {
      on.provider.afterCreate = null;
      // Why: The first process hangs here until another one has taken the work over.
      on.world.clock.advance(6 * MINUTE);
      await two.settle();
    };
    const itemId = await pressed(on);
    await on.settle();
    made(await on.item(itemId));
    expect(on.provider.createdIssues.size).toBe(1);
    expect(await runsOf(on.world, itemId)).toHaveLength(1);
  });

  test("when it is assigned to Paws while Paws still saves it", async () => {
    const on = await tracked();
    on.provider.afterCreate = async () => {
      const [id] = [...on.provider.issues.keys()].slice(-1);
      await on.assign(id!);
    };
    const itemId = await pressed(on);
    await on.settle();
    made(await on.item(itemId));
    on.world.clock.advance(HOUR);
    await on.drain();
    expect(await work(on)).toHaveLength(1);
  });
});

describe("work never starts without its issue", () => {
  test("while the tracker is down, and starts by itself once it is back", async () => {
    const on = await tracked();
    on.place.found = () => {
      throw new Error("The tracker is down.");
    };
    const itemId = await pressed(on);
    for (const minutes of [0, 1, 5, 15, 60, 60]) {
      await on.wait(minutes * MINUTE);
      expect((await on.item(itemId)).state).toBe("proposed");
      const line = (await on.line(itemId))!;
      expect(line).toMatchObject({ state: "creating" });
      expect(line.line).toContain("The tracker doesn't answer right now.");
    }
    on.place.found = on.at;
    await on.wait(59 * MINUTE);
    expect((await on.item(itemId)).state).toBe("proposed");
    await on.wait(MINUTE);
    made(await on.item(itemId));
  });

  test("and a person can have Paws try at once", async () => {
    const on = await tracked();
    on.provider.failures.set("create", []);
    on.place.found = () => {
      throw new Error("The tracker is down.");
    };
    const itemId = await pressed(on);
    await on.settle();
    on.place.found = on.at;
    await press(on.world, itemId);
    await on.settle();
    made(await on.item(itemId));
  });

  test("while nobody chose the place, and says where to choose it", async () => {
    const on = await tracked();
    const reason = "New issues can go to several places. An admin has to choose one in Fake.";
    on.place.found = { kind: "choose", reason };
    const itemId = await pressed(on);
    await on.wait(HOUR);
    expect(await on.item(itemId)).toMatchObject({ state: "proposed", issue: null });
    expect(await on.line(itemId)).toEqual({
      state: "stopped",
      line: expect.stringContaining(reason),
    });
    on.place.found = on.at;
    await press(on.world, itemId);
    await on.settle();
    made(await on.item(itemId));
  });

  test("when the person who started it may not start work any more", async () => {
    const on = await tracked();
    const itemId = await pressed(on);
    await seed(on.world.db, (q) => q.orm.update(q.t.workspaceMember).set({ active: 0 }));
    await on.settle();
    expect((await on.item(itemId)).state).toBe("proposed");
    expect(on.provider.createRequests).toEqual([]);
  });
});

describe("an issue that Paws lost", () => {
  /* Invariant: The tracker may have made the issue, and it finds none for the request. */
  async function lostOne() {
    const on = await tracked();
    on.provider.failures.set("create", [new Error("cut"), new Error("cut"), new Error("cut")]);
    const itemId = await pressed(on);
    await on.settle();
    expect(await on.line(itemId)).toMatchObject({ state: "lost" });
    await on.wait(HOUR);
    expect((await on.item(itemId)).state).toBe("proposed");
    const { version } = await startOf(on.world, itemId);
    const start = startWork(on.world.db, { actor: BO, itemId, now: on.world.clock.now() });
    expect(await start).toMatchObject({ ok: false, refusal: { reason: "issue" } });
    return { ...on, itemId, version };
  }

  test("is the one that a person names", async () => {
    const on = await lostOne();
    on.provider.addIssue({ externalId: "found", key: "FAKE-7", title: "Sort the list" });
    expect(await on.lost({ itemId: on.itemId, issue: "nothing" })).toContain(
      "no open issue nothing",
    );
    expect(await on.lost({ itemId: on.itemId, issue: " found " })).toBeNull();
    await press(on.world, on.itemId);
    await on.settle();
    made(await on.item(on.itemId), "FAKE-7");
    expect(on.provider.createdIssues.size).toBe(0);
    expect(await on.lost({ itemId: on.itemId, issue: null })).toContain("Reload the page");
  });

  test("is named with Start in the backlog", async () => {
    const on = await lostOne();
    on.provider.addIssue({ externalId: "found", key: "FAKE-7", title: "Sort the list" });
    const answer = (lostIssue: string) =>
      send(
        on.world,
        WORK_PROPOSALS_PATH,
        { itemId: on.itemId, version: on.version, action: "start", lostIssue },
        { lostIssue: on.lost },
      );
    expect(await answer("nothing")).toMatchObject({
      status: 409,
      body: { error: expect.stringContaining("no open issue nothing") },
    });
    expect(await answer("found")).toMatchObject({
      status: 200,
      body: { newIssue: { state: "creating" } },
    });
    await on.settle();
    made(await on.item(on.itemId), "FAKE-7");
  });

  test("is not one from a place where Paws makes no issues", async () => {
    const on = await lostOne();
    const team = { id: "place-2", name: "Place 2" };
    on.provider.addIssue({ externalId: "far", key: "FAR-7", title: "Sort the list", team });
    expect(await on.lost({ itemId: on.itemId, issue: "far" })).toBe(
      "FAR-7 is not in the place where Paws makes new issues.",
    );
  });

  test.each(["was closed before Paws read it", "has no connection any more"])(
    "%s, and a person has a new one made",
    async (how) => {
      const on = await tracked();
      on.provider.afterCreate = () => {
        on.provider.afterCreate = null;
        if (how.startsWith("was")) on.provider.issues.clear();
        else on.cut(true);
      };
      const itemId = await pressed(on);
      await on.settle();
      if (!how.startsWith("was")) {
        expect(await on.line(itemId)).toMatchObject({ state: "creating" });
        for (const _ of [1, 2, 3]) await on.wait(HOUR);
      }
      expect(await on.line(itemId)).toMatchObject({ state: "lost" });
      on.cut(false);
      expect(await on.lost({ itemId, issue: null })).toBeNull();
      await press(on.world, itemId);
      await on.settle();
      made(await on.item(itemId), "FAKE-NEW-2");
    },
  );

  test("is made anew on a person's word", async () => {
    const on = await lostOne();
    const before = on.provider.createRequests.at(-1)!.id;
    expect(await on.lost({ itemId: on.itemId, issue: null })).toBeNull();
    await press(on.world, on.itemId);
    await on.settle();
    made(await on.item(on.itemId));
    expect(on.provider.createRequests.at(-1)!.id).not.toBe(before);
  });

  test("can't be one that other work has", async () => {
    const on = await lostOne();
    on.provider.addIssue({ externalId: "other", key: "FAKE-8", title: "Other" });
    await on.assign("other");
    expect(await work(on)).toHaveLength(2);
    expect(await on.lost({ itemId: on.itemId, issue: "other" })).toBe(
      "Other work in Paws already has the issue FAKE-8.",
    );
  });
});
