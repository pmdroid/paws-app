import { afterEach, expect, spyOn, test } from "bun:test";
import {
  claimOutboxHeads,
  endExtensionEventsSteps,
  extensionFailureSteps,
  listOutbox,
  OutboxDispatcher,
  pluginPackagesSteps,
  setWorkspacePluginSwitchSteps,
  type Db,
} from "../src/db";
import { createExtensions, type OwnEvent } from "../src/extensions";
import { setJournalSink } from "../src/journal";
import { createPluginPackages, shownPlugins } from "../src/plugin-packages";
import { systemClock } from "../src/core";
import type { CodeHost, HostCheck, Paws } from "../src/plugins";
import { admin, extensionSite, repositoryFile } from "./extension-site";
import { pluginPage } from "./plugin-page";
import { savePluginValues, workspaceSettings } from "./plugin-values";
import { waitFor } from "./wait-for";

const MINUTE = 60_000;
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function setup(stop?: AbortSignal) {
  const site = await extensionSite(cleanups, stop);
  const { db, extensions } = site;
  let at = Date.now();
  const dispatcher = new OutboxDispatcher(db, { now: () => at, mono: () => at });
  dispatcher.setTargetHandler("extension", extensions.deliverEvent);
  const deliver = async (after = 0) => {
    at += after;
    await dispatcher.tick();
    await dispatcher.idle();
  };
  const rows = async () => (await listOutbox(db)).filter(({ target }) => target === "extension");
  return { ...site, deliver, rows };
}

const review: OwnEvent<"review.completed"> = {
  ...{ name: "review.completed", id: "e1", at: 5 },
  data: {
    ...{ itemId: "one", repository: "acme/app", head: "a".repeat(40) },
    findings: [
      {
        ...{ key: "k", review: "api", severity: "P2", location: "a.ts:2" },
        ...{ explanation: "Private words", reason: "pre-existing" },
      },
    ],
  },
};
async function send(
  { db, extensions }: { db: Db; extensions: ReturnType<typeof createExtensions> },
  plugins: string[] | undefined,
  event = review,
) {
  const { saveSteps } = await extensions.reviewed("w", repositoryFile(plugins), event);
  await db.transaction(saveSteps);
}
const failureOf = (db: Db, name: string) =>
  db.run((q) => extensionFailureSteps(q, { workspaceId: "w", package: `@acme/${name}` }));
const never = async () => expect.unreachable();

test("only the extensions that the repository chose get an event, once each and together with the change", async () => {
  const site = await setup();
  const { db, extensions, install, deliver, rows } = site;
  const got: string[] = [];
  const listen = (name: string) => ({
    on: {
      "review.completed": async (_paws: unknown, _event: unknown, { id, at, attempt }: Meta) =>
        void got.push(`${name} ${id} ${at} ${attempt}`),
    },
  });
  type Meta = { id: string; at: number; attempt: number };
  await install("first", listen("first"));
  await install("second", listen("second"));
  await install("other", listen("other"));
  const byDefault = await install("usual", {
    ...listen("usual"),
    settings: workspaceSettings({ default_for_repositories: { type: "boolean" } }),
  });
  await savePluginValues(db, byDefault, "w", { default_for_repositories: true });
  expect(await extensions.wantsReviews("w")).toBe(true);

  const { saveSteps } = await extensions.reviewed("w", repositoryFile(["first"]), review);
  const broken = db.transaction(function* (q) {
    yield* saveSteps(q);
    throw new Error("The change was not saved");
  });
  await expect(broken).rejects.toThrow("not saved");
  expect(await rows()).toEqual([]);

  for (const nobody of [
    repositoryFile([]),
    { vm: { packages: [] }, plugins: ["first"] },
    { ...repositoryFile(["first"]), error: "unreadable" },
  ])
    await db.transaction((await extensions.reviewed("w", nobody, review)).saveSteps);
  expect(await rows()).toEqual([]);

  await send(site, ["first", "second"]);
  await send(site, ["first", "second"]);
  await deliver();
  expect(got.sort()).toEqual(["first e1 5 1", "second e1 5 1"]);
  await send(site, undefined, { ...review, id: "e2" });
  await deliver();
  expect(got.at(-1)).toBe("usual e2 5 1");
  expect(got).toHaveLength(3);
  expect((await rows()).map(({ status }) => status)).toEqual(["sent", "sent", "sent"]);
});

test("a crash before or after the plugin's work brings the same event again", async () => {
  const site = await setup();
  const { db, extensions, install, deliver, rows } = site;
  const got: string[] = [];
  await install("notes", {
    on: { "review.completed": async (_paws, _event, { id }) => void got.push(id) },
  });
  await send(site, ["notes"]);
  await claimOutboxHeads(db, { workerId: "stopped", now: Date.now() });
  await deliver();
  expect(got).toEqual([]);
  const [row] = await rows();
  await extensions.deliverEvent(row!, {
    signal: new AbortController().signal,
    isCurrent: async () => true,
  });
  expect(got).toEqual(["e1"]);
  await deliver(3 * MINUTE);
  expect(got).toEqual(["e1", "e1"]);
  expect((await rows())[0]).toMatchObject({ status: "sent", attempts: 2 });
});

test("an event waits for an update or for settings, and that costs no try", async () => {
  const site = await setup();
  const { db, running, build, install, deliver, rows } = site;
  const tries: string[] = [];
  const listen = (name: string) => ({
    on: {
      "review.completed": async (_paws: unknown, _event: unknown, meta: { attempt: number }) =>
        void tries.push(`${name} ${meta.attempt}`),
    },
  });
  await install("notes", listen("old"));
  const strict = { ...workspaceSettings({ team: { type: "string" } }) };
  const unset = await install("strict", {
    ...listen("strict"),
    settings: { ...strict, schema: { ...strict.schema, required: ["team"] } } as never,
  });
  await send(site, ["notes", "strict"]);
  const next = build("notes", listen("new"), "1.1.0");
  await next.store(1);
  await deliver();
  await deliver(2 * MINUTE);
  await deliver(2 * MINUTE);
  expect(tries).toEqual([]);
  expect((await rows()).map(({ status }) => status)).toEqual(["pending", "pending"]);
  running[0] = next.made;
  await savePluginValues(db, unset, "w", { team: "a" });
  await deliver(2 * MINUTE);
  expect(tries.sort()).toEqual(["new 1", "strict 1"]);
  expect(await failureOf(db, "notes")).toBeNull();
});

test("an event that waited long is tried less often", async () => {
  const site = await setup();
  const { running, install, deliver, rows } = site;
  const got: string[] = [];
  await install("notes", {
    on: { "review.completed": async (_paws, _event, { id }) => void got.push(id) },
  });
  await send(site, ["notes"]);
  const [ready] = running.splice(0);
  await deliver();
  await site.db.run((q) =>
    q.exec(q.orm.update(q.t.outbox).set({ createdAt: Date.now() - 100 * MINUTE })),
  );
  await deliver(2 * MINUTE);
  running.push(ready!);
  await deliver(8 * MINUTE);
  expect(got).toEqual([]);
  await deliver(3 * MINUTE);
  expect(got).toEqual(["e1"]);
  expect((await rows())[0]!.status).toBe("sent");
});

test("a reason that Postgres can't store is still kept", async () => {
  const site = await setup();
  await site.install("bad", {
    on: {
      "review.completed": async () => {
        throw new Error(`${"x".repeat(499)}\u{1f600}`);
      },
    },
  });
  await site.install("null", {
    on: {
      "review.completed": async () => {
        throw new Error("Broken\0 answer");
      },
    },
  });
  await send(site, ["bad", "null"]);
  await site.deliver();
  expect(await failureOf(site.db, "bad")).toMatchObject({ reason: `${"x".repeat(499)}\ufffd` });
  expect(await failureOf(site.db, "null")).toMatchObject({ reason: "Broken answer" });
});

test("a result counts only for the build and the settings that it was made with", async () => {
  const site = await setup();
  const { db, install, deliver, rows } = site;
  const seen: unknown[] = [];
  const settings = workspaceSettings({ team: { type: "string" } });
  const definition = await install("notes", {
    settings,
    on: {
      "review.completed": async (paws, _event, { attempt }) => {
        const { team } = await paws.settings();
        seen.push([team, attempt]);
        if (seen.length === 1) await savePluginValues(db, definition, "w", { team: "new" });
      },
    },
  });
  await savePluginValues(db, definition, "w", { team: "old" });
  await send(site, ["notes"]);
  await deliver();
  expect((await rows())[0]!.status).toBe("pending");
  await deliver(1);
  expect(seen).toEqual([
    ["old", 1],
    ["new", 1],
  ]);
  expect((await rows())[0]!.status).toBe("sent");
});

test("a failing plugin gets five tries with growing pauses and holds nobody up", async () => {
  const site = await setup();
  const { db, dir, install, deliver, rows } = site;
  const good: string[] = [];
  const tries: number[] = [];
  await install("bad", {
    on: {
      "review.completed": async (_paws, event, { attempt }) => {
        tries.push(attempt);
        throw new Error(`Bearer abc123 can't read: ${event.findings[0]!.explanation}`);
      },
    },
  });
  await install("good", {
    on: { "review.completed": async (_paws, _event, { id }) => void good.push(id) },
  });
  await install("done", {
    on: { "review.completed": async () => ({ again: false as const, reason: "Nobody reads it" }) },
  });
  const logged: string[] = [];
  cleanups.push(setJournalSink((line) => logged.push(line)));
  await send(site, ["bad", "good", "done"]);
  await deliver();
  expect(good).toEqual(["e1"]);
  expect(await failureOf(db, "done")).toMatchObject({ reason: "Nobody reads it", again: false });
  expect(await failureOf(db, "bad")).toEqual({
    ...{ event: "review.completed", at: expect.any(Number), attempt: 1, again: true },
    reason: "Bearer [redacted] can't read: Private words",
  });
  for (const [pause, tried] of [
    [MINUTE / 2, 2],
    [2 * MINUTE, 3],
    [10 * MINUTE, 4],
    [60 * MINUTE, 5],
  ] as const) {
    await deliver(pause - 1000);
    expect(tries).toHaveLength(tried - 1);
    await deliver(1001);
    expect(tries.at(-1)).toBe(tried);
  }
  await deliver(24 * 60 * MINUTE);
  expect(tries).toEqual([1, 2, 3, 4, 5]);
  expect(await failureOf(db, "bad")).toMatchObject({ attempt: 5, again: false });
  const stored = (await db.run(pluginPackagesSteps)) as unknown as Parameters<
    typeof shownPlugins
  >[1];
  const page = await pluginPage(db, dir, "w", () => ({
    packages: async () => shownPlugins({ starts: new Map(), off: false } as never, stored),
  }));
  expect(await page.entry("extension:bad")).toMatchObject({
    lastFailure: { event: "review.completed", attempt: 5, again: false },
  });
  expect(await page.entry("extension:good")).not.toHaveProperty("lastFailure");
  const status = Object.fromEntries((await rows()).map((row) => [row.id, [row.status, row.error]]));
  expect(Object.values(status)).toEqual([
    ["dropped", "The plugin gave up on this event."],
    ["dropped", "The plugin gave up on this event."],
    ["sent", null],
  ]);
  const lines = logged.join("\n");
  expect(lines).toContain("extension_event plugin=bad event=review.completed id=e1 attempt=5");
  expect(lines).not.toContain("Private words");
  expect(JSON.stringify(status)).not.toContain("Private words");
});

test("a try ends after 60 seconds", async () => {
  const site = await setup();
  const { db, install, deliver, rows } = site;
  const clock = new AbortController();
  const limit = spyOn(AbortSignal, "timeout").mockReturnValue(clock.signal);
  cleanups.push(() => limit.mockRestore());
  await install("slow", {
    on: {
      "review.completed": () => {
        clock.abort();
        return new Promise(() => undefined);
      },
    },
  });
  await send(site, ["slow"]);
  await deliver();
  expect(limit).toHaveBeenCalledWith(MINUTE);
  expect(await failureOf(db, "slow")).toMatchObject({ reason: "It took longer than 60 seconds." });
  expect((await rows())[0]!.status).toBe("pending");
});

test("a stop of Paws ends a listener at once, and the event comes again without losing a try", async () => {
  const stop = new AbortController();
  const site = await setup(stop.signal);
  const { db, dir, running, install, rows } = site;
  const got: string[] = [];
  let hangs = true;
  const listen = (name: string) => ({
    on: {
      "review.completed": (paws: Paws, _event: unknown, { attempt }: { attempt: number }) => {
        got.push(`${name} ${attempt}`);
        if (!hangs) return Promise.resolve();
        return new Promise<void>((_, reject) => {
          if (name === "listens")
            paws.signal.addEventListener("abort", () => reject(new Error("Stopped early.")));
        });
      },
    },
  });
  await install("hangs", listen("hangs"));
  await install("listens", listen("listens"));
  await install("quick", { on: { "review.completed": async () => void got.push("quick") } });
  await send(site, ["hangs", "listens", "quick"]);
  const delivered = site.deliver();
  await waitFor(() => got.length === 3);
  expect(got.sort()).toEqual(["hangs 1", "listens 1", "quick"]);
  stop.abort();
  await delivered;
  for (const name of ["hangs", "listens"]) expect(await failureOf(db, name)).toBeNull();
  expect((await rows()).map(({ status, lockedBy }) => [status, lockedBy])).toEqual([
    ["pending", null],
    ["pending", null],
    ["sent", null],
  ]);
  hangs = false;
  got.splice(0);
  const next = createExtensions(db, dir, [], () => running);
  const dispatcher = new OutboxDispatcher(db, systemClock);
  dispatcher.setTargetHandler("extension", next.deliverEvent);
  await dispatcher.tick();
  await dispatcher.idle();
  expect(got.sort()).toEqual(["hangs 1", "listens 1"]);
  expect((await rows()).map(({ status }) => status)).toEqual(["sent", "sent", "sent"]);
});

test("turning a plugin off or removing it ends its waiting events, and the others keep theirs", async () => {
  const site = await setup();
  const { db, running, install, rows, deliver, extensions } = site;
  for (const name of ["off", "removed", "stays"])
    await install(name, { on: { "review.completed": never } });
  running.splice(0);
  await send(site, ["off", "removed", "stays"]);
  const toggle = { id: "extension:off", enabled: false, expectedRevision: 0 };
  await db.transaction((q) => setWorkspacePluginSwitchSteps(q, admin, toggle, 1));
  await createPluginPackages({ store: db, registry: {} as never }).remove(admin, "@acme/removed");
  const byName = async () =>
    Object.fromEntries(
      (await rows()).map(({ payload, status, error }) => [
        (payload as { plugin: string }).plugin,
        [status, error],
      ]),
    );
  expect(await byName()).toEqual({
    off: ["dropped", "The plugin was turned off."],
    removed: ["dropped", "The plugin was removed."],
    stays: ["pending", null],
  });
  await send(site, ["off", "removed", "stays"], { ...review, id: "later" });
  expect(await rows()).toHaveLength(4);
  await deliver();
  expect((await byName()).stays).toEqual(["pending", "The plugin isn't ready yet."]);
  await db.transaction((q) => endExtensionEventsSteps(q, { plugin: "stays" }, "Gone"));
  expect((await rows()).every(({ status }) => status === "dropped")).toBe(true);
  expect(await extensions.wantsReviews("other")).toBe(true);
});

const check = (name: string, change: Partial<HostCheck> = {}): HostCheck => ({
  ...{ name, state: "failed", url: null, app: null, thirdParty: false, run: null },
  ...{ startedAt: null, completedAt: null },
  ...change,
});
test("the branch's checks arrive on each update, and a cancelled check says so", async () => {
  const { extensions, install, deliver, rows } = await setup();
  const failed: string[][] = [];
  await install("guard", {
    on: {
      "branch.checked": async (_paws, { repository, branch, head, checks }) => {
        expect([repository, branch, head]).toEqual(["acme/app", "main", "abcd"]);
        failed.push(
          checks.flatMap(({ name, state, cancelled }) =>
            state === "failed" && !cancelled ? [name] : [],
          ),
        );
      },
    },
  });
  await install("unchosen", { on: { "branch.checked": never } });
  let checks = [
    check("lint", { cancelled: true }),
    check("test"),
    check("build", { state: "running" }),
  ];
  let head = "abcd";
  const host = {
    files: { resolve: async () => ({ state: "ready", value: { commit: head } }) },
    checks: async () => ({ known: true, value: checks }),
    repositories: async () => ({
      state: "ready",
      value: [{ id: "acme/app", defaultBranch: "main" }],
    }),
  } as unknown as CodeHost;
  const event = { kind: "checks", repository: "acme/app", commit: "abcd" } as never;
  const update = async () => {
    await extensions.codeHostEvent("w", event, host, async () => repositoryFile(["guard"]));
    await deliver();
  };
  await update();
  await update();
  expect(failed).toEqual([["test"]]);
  checks = [...checks.slice(0, 2), check("build", { completedAt: 7 })];
  await update();
  expect(failed.at(-1)).toEqual(["test", "build"]);
  head = "newer";
  checks = [];
  await update();
  expect(await rows()).toHaveLength(2);
});
