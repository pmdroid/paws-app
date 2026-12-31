import { z } from "zod";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { removeWorkflowTeamSteps, saveWorkflowTeamSteps, visibleWorkSteps } from "../src/db";
import { createPeople } from "../src/workflows/people";
import type { WorkflowPress, WorkflowRunPage } from "../src/dashboard";
import { describePglite, seed } from "./pglite-fixtures";
import {
  FOUND,
  HOST,
  LOOKS,
  PLAN,
  seedWorkflows,
  TICKET,
  workflowPeopleWorld,
} from "./workflow-people-world";

type Do = WorkflowPress extends infer P ? (P extends unknown ? Omit<P, "seen"> : never) : never;
const KEYS = ["item:one", "item:two"];

describePglite((open) => {
  async function setup() {
    const { db, close } = await open();
    await seedWorkflows(db);
    const world = workflowPeopleWorld(db);
    const people = createPeople({ store: db, own: world.own, contextOf: world.contextOf });
    const viewer = (userId: string, workspaceId = "w", keys: readonly string[] = KEYS) => ({
      ...{ workspaceId, userId, keys },
    });
    const page = async (id: string, userId = "member") =>
      (await people.read(viewer(userId), id)) as WorkflowRunPage;
    const press = async (id: string, what: Do, userId = "member", seen?: number) =>
      people.press(viewer(userId), id, {
        ...what,
        seen: seen ?? (await world.run(id)).revision,
      } as WorkflowPress);
    /* Invariant: The search and the plan are done, so the person is asked. */
    const asked = async (key = "41") => {
      const id = await world.begin(key);
      await world.end(id, "search", { gives: FOUND });
      await world.end(id, "plan", { gives: PLAN });
      return id;
    };
    return { ...world, close, people, viewer, page, press, asked };
  }
  const setups: { close(): Promise<void> }[] = [];
  const world = async () => {
    const at = await setup();
    setups.push(at);
    return at;
  };
  const withWorld = (
    name: string,
    body: (at: Awaited<ReturnType<typeof setup>>) => Promise<void>,
  ) =>
    test(name, async () => {
      const at = await world();
      try {
        await body(at);
      } finally {
        await at.close();
      }
    });

  describe("who sees a run", () => {
    withWorld("the team's people and admins, in this workspace only", async (at) => {
      const mine = await at.begin("1");
      const theirs = await at.begin("2", { team: "ops", workflow: "ops" });
      const nobodys = await at.begin("3", { team: null, workflow: "alone" });
      const elsewhere = await at.begin("4", { team: null }, "other");
      const ids = async (userId: string, workspaceId = "w") =>
        (await at.people.list(at.viewer(userId, workspaceId), {})).runs.map(({ id }) => id);
      expect(await ids("member")).toEqual([mine]);
      expect(await ids("admin")).toEqual([nobodys, theirs, mine]);
      expect(await ids("admin", "other")).toEqual([elsewhere]);
      expect(await ids("member", "other")).toEqual([]);
      for (const id of [theirs, nobodys, elsewhere]) {
        expect(await at.people.read(at.viewer("member"), id)).toBeNull();
        expect(await at.press(id, { do: "stop" })).toBeNull();
        expect((await at.run(id)).closed).toBeNull();
      }
      expect(await at.people.read(at.viewer("admin"), elsewhere)).toBeNull();
      expect(await at.people.read(at.viewer("admin"), "nothing")).toBeNull();
    });

    withWorld("the run of an issue without a team, for whoever sees that issue", async (at) => {
      const ofItem = async (key: string, itemId: string) => {
        const id = await at.begin(key, { team: null, workflow: "default" });
        await seed(at.db, (q) =>
          q.orm.update(q.t.workflowRun).set({ itemId }).where(eq(q.t.workflowRun.id, id)),
        );
        await at.end(id, "search", { gives: FOUND });
        await at.end(id, "plan", { gives: PLAN });
        return id;
      };
      /* Why: The only issue here that this person can't see in Linear. */
      await seed(at.db, (q) =>
        q.orm
          .update(q.t.workItem)
          .set({
            ...{ issueProvider: "linear", issueExternalId: "private", issueKey: "PRI-1" },
            issueUrl: "https://linear.app/acme/issue/PRI-1",
          })
          .where(eq(q.t.workItem.id, "two")),
      );
      const shown = await ofItem("1", "one");
      const hidden = await ofItem("2", "two");
      const ids = async (userId: string) =>
        (await at.people.list(at.viewer(userId), {})).runs.map(({ id }) => id);
      expect(await ids("admin")).toEqual([hidden, shown]);
      expect(await ids("member")).toEqual([shown]);
      expect(await at.people.waiting(at.viewer("admin"))).toBe(2);
      expect(await at.people.waiting(at.viewer("member"))).toBe(1);
      expect(await at.page(shown)).toMatchObject({ id: shown });
      expect(await at.people.read(at.viewer("member"), hidden)).toBeNull();
      expect(await at.press(hidden, { do: "stop" })).toBeNull();
    });

    withWorld(
      "somebody who left the team, the workspace or work itself sees and presses nothing",
      async (at) => {
        const id = await at.asked();
        const alone = { name: "support", people: [], repositories: ["acme/app", "acme/web"] };
        const seen = (await at.run(id)).revision;
        await at.db.transaction((q) => saveWorkflowTeamSteps(q, "w", alone));
        expect(await at.people.read(at.viewer("member"), id)).toBeNull();
        expect(
          await at.press(id, { do: "press", step: "ask", choice: "start" }, "member", seen),
        ).toBeNull();
        await at.db.transaction((q) =>
          saveWorkflowTeamSteps(q, "w", { ...alone, people: ["member"] }),
        );
        expect(await at.page(id)).toMatchObject({ blocked: null, waitsForMe: true });
        const change = (set: object) =>
          seed(at.db, (q) =>
            q.orm
              .update(q.t.workspaceMember)
              .set(set)
              .where(eq(q.t.workspaceMember.userId, "member")),
          );
        await change({ role: "observer" });
        expect(await at.page(id)).toMatchObject({
          ...{ waitsForMe: false, blocked: "Only admins and members can add or start work." },
        });
        expect(await at.people.waiting(at.viewer("member"))).toBe(0);
        expect(await at.press(id, { do: "stop" })).toEqual({
          ...{ kind: "refused", reason: "Only admins and members can add or start work." },
        });
        await change({ role: "member", active: 0 });
        expect(await at.people.read(at.viewer("member"), id)).toBeNull();
        expect(await at.press(id, { do: "stop" })).toBeNull();
      },
    );

    withWorld(
      "a team that is gone leaves the run to admins, who hear why nothing goes on",
      async (at) => {
        const id = await at.asked();
        await at.db.transaction((q) => removeWorkflowTeamSteps(q, "w", "support", 2));
        expect(await at.people.read(at.viewer("member"), id)).toBeNull();
        const { blocked } = await at.page(id, "admin");
        expect(blocked).toBe("Paws has no team support any more. An admin can add it.");
        expect(await at.press(id, { do: "stop" }, "admin")).toEqual({
          ...{ kind: "refused", reason: blocked! },
        });
      },
    );
  });

  describe("the list", () => {
    withWorld("shows what waits first, counts it, and filters", async (at) => {
      const waits = await at.asked("1");
      const failed = await at.begin("2");
      await at.end(failed, "search", { gives: FOUND });
      await at.end(failed, "plan", { state: "failed", reason: "The background helper is off." });
      const optional = await at.begin("3");
      await at.end(optional, "search", { state: "failed", reason: "It broke." });
      const other = await at.begin("4", { workflow: "other", gives: { title: "Another" } });
      const list = async (asked = {}) => (await at.people.list(at.viewer("member"), asked)).runs;
      expect((await list()).map(({ id, state, waitsForMe }) => [id, state, waitsForMe])).toEqual([
        [failed, "stuck", true],
        [waits, "waiting", true],
        [other, "running", false],
        [optional, "running", false],
      ]);
      expect(await at.people.waiting(at.viewer("member"))).toBe(2);
      expect((await list({ state: "stuck" })).map(({ id }) => id)).toEqual([failed]);
      expect(await list({ workflow: "support/other" })).toMatchObject([
        { title: "Another", workflowTitle: "Triage tickets", team: "support" },
      ]);
      expect(await list({ team: "ops" })).toEqual([]);
      await at.press(failed, { do: "stop" });
      expect((await list({ state: "stopped" })).map(({ id }) => id)).toEqual([failed]);
      expect(await at.people.waiting(at.viewer("member"))).toBe(1);
    });

    withWorld("gives 50 at a time, and each run once", async (at) => {
      const waiting = await at.asked("first");
      for (let index = 0; index < 101; index += 1) await at.begin(`k${index}`);
      const seen: string[] = [];
      let next: string | null = null;
      const sizes: number[] = [];
      do {
        const [flag, id] = (next ?? "").split(".");
        const after = id ? { after: { id, waits: flag === "1" } } : {};
        const got = await at.people.list(at.viewer("member"), after);
        sizes.push(got.runs.length);
        seen.push(...got.runs.map((run) => run.id));
        next = got.next;
      } while (next);
      expect(sizes).toEqual([50, 50, 2]);
      expect(new Set(seen).size).toBe(102);
      expect(seen[0]).toBe(waiting);
    });
  });

  describe("the page", () => {
    withWorld(
      "shows the steps in their order, the text to decide on and its buttons",
      async (at) => {
        const id = await at.asked();
        const page = await at.page(id);
        expect(page).toMatchObject({
          ...{ title: TICKET.title, state: "waiting", open: true, blocked: null, work: null },
          file: { path: ".paws/workflows/support/triage.yaml", link: null },
          trigger: {
            title: "A ticket",
            shown: { title: TICKET.title, link: `https://${HOST}/41` },
          },
        });
        expect(page.trigger.shown.parts.map(({ label, text }) => [label, text])).toEqual([
          ["Came from", "Desk"],
          ["Text", "It broke at noon."],
          ["Number", "41"],
          ["Severity", "high"],
        ]);
        expect(page.steps.map(({ name, state }) => [name, state])).toEqual([
          ...[
            ["search", "done"],
            ["plan", "done"],
            ["ask", "asking"],
          ],
          ...[
            ["save", "open"],
            ["build", "open"],
          ],
        ]);
        const [ask] = page.asks;
        expect(ask!.buttons).toEqual([
          { choice: "start", label: "Start work" },
          { choice: "later", label: "Save for later" },
          { choice: "dismiss", label: "Dismiss" },
        ]);
        expect(ask!.form!.fields.map(({ name, kind }) => [name, kind])).toEqual([
          ...[
            ["title", "text"],
            ["problem", "text"],
            ["evidence", "text"],
            ["scope", "text"],
          ],
          ...[
            ["accept", "text"],
            ["repository", "repository"],
          ],
        ]);
        expect(ask!.form!.fields.at(-1)!.schema.oneOf).toEqual([
          { const: "acme/app", title: "acme/app" },
          { const: "acme/web", title: "acme/web" },
        ]);
        expect(ask!.form!.value).toMatchObject({ title: PLAN.title, repository: "acme/app" });
        expect(ask!.show.parts).toEqual([{ label: "Notes for you", text: PLAN.notes, at: null }]);
      },
    );

    withWorld("shows no work and no address that this person may not open", async (at) => {
      const id = await at.asked();
      const known = await at.db.run((q) => visibleWorkSteps(q, ["one"], KEYS));
      const [note] = (await at.page(id)).asks[0]!.notes;
      expect(note).toMatchObject({
        hidden: 1,
        things: [
          { id: "0.0", title: "The old checkout", work: known.get("one"), group: "acme/app" },
          { id: "0.2", title: "A bad address", work: null, link: null, count: 3 },
        ],
      });
      expect(JSON.stringify(note)).not.toContain("somebody else");
      const [blind] = (await at.people.read(at.viewer("member", "w", []), id))!.asks[0]!.notes;
      expect(blind).toMatchObject({ hidden: 2, things: [{ id: "0.2" }] });
    });

    withWorld("names the newer run of the same ticket", async (at) => {
      const old = await at.begin("41");
      const newer = await at.begin("41", { gives: { text: "It is worse." } });
      expect(await at.page(old)).toMatchObject({
        ...{ state: "replaced", open: false, replacedBy: newer, waitsForMe: false },
      });
      expect(await at.press(old, { do: "stop" })).toEqual({
        ...{ kind: "refused", reason: "This run is closed." },
      });
    });
  });

  describe("a press", () => {
    withWorld("saves the person's text and gives it to the next step", async (at) => {
      const id = await at.asked();
      const value = { title: "Fix it well", repository: "acme/web", notes: "Slipped in", extra: 1 };
      const did = await at.press(id, {
        ...{ do: "press", step: "ask", choice: "start", value, belongsTo: "0.0" },
      });
      expect(did).toMatchObject({ kind: "saved", page: { state: "running" } });
      const { gives } = (await at.run(id)).steps.ask!;
      expect(gives).toMatchObject({
        ...{ by: "member", belongsTo: FOUND.things[0] },
        value: { ...PLAN, title: "Fix it well", repository: "acme/web" },
      });
      const page = await at.page(id);
      expect(page.steps.find(({ name }) => name === "ask")).toMatchObject({
        ...{ choice: "Start work", by: "Mia", result: { title: "Fix it well" } },
      });
      await at.end(id, "build", { gives: { work: "two" } });
      expect((await at.page(id)).steps.at(-1)!.result!.things).toMatchObject([
        { work: { title: expect.any(String) } },
      ]);
    });

    withWorld("on an old page changes nothing and shows the newer one", async (at) => {
      const id = await at.asked();
      const seen = (await at.run(id)).revision;
      const start = { do: "press", step: "ask", choice: "start" } as const;
      const dismiss = { do: "press", step: "ask", choice: "dismiss" } as const;
      const both = await Promise.all([
        at.press(id, start, "member", seen),
        at.press(id, dismiss, "admin", seen),
      ]);
      expect(both.map((one) => one!.kind).toSorted()).toEqual(["changed", "saved"]);
      const changed = both.find((one) => one!.kind === "changed") as { page: WorkflowRunPage };
      expect(changed.page.revision).toBeGreaterThan(seen);
      expect(changed.page.asks).toEqual([]);
    });

    withWorld("refuses what the workflow or the form doesn't allow", async (at) => {
      const id = await at.asked();
      const base = { do: "press", step: "ask", choice: "start" } as const;
      const refused = async (what: Do) => {
        const did = await at.press(id, what);
        return did?.kind === "refused" ? did.reason : did?.kind;
      };
      expect(await refused({ ...base, value: { repository: "acme/secret" } })).toBe(
        "This workflow may not use this repository.",
      );
      expect(await refused({ ...base, value: { accept: "" } })).toBe('"accept" is still empty.');
      expect(await refused({ ...base, belongsTo: "0.1" })).toBe(
        "What you chose isn't in the notes any more.",
      );
      expect(await refused({ ...base, choice: "merge" })).toBe(
        "This choice isn't in the workflow.",
      );
      expect(await refused({ ...base, step: "nothing" })).toBe("This step isn't in the workflow.");
      expect(await refused({ do: "retry", step: "plan" })).toBe("This step didn't fail.");
      expect(await refused({ do: "write", step: "plan", value: {} })).toBe(
        "This text can't be written by hand now.",
      );
      expect((await at.run(id)).steps.ask!.state).toBe("asking");
    });

    withWorld("asks the helper again with a hint", async (at) => {
      const id = await at.asked();
      expect((await at.page(id)).asks[0]!.mayAskAgain).toBe(true);
      const did = await at.press(id, { do: "again", step: "ask", hint: " Smaller. " });
      expect(did).toMatchObject({ kind: "saved", page: { state: "running", asks: [] } });
      expect((await at.page(id)).steps[1]).toMatchObject({
        state: "running",
        hint: "Smaller.",
        tries: 2,
      });
    });

    withWorld("a person writes the plan when the helper can't", async (at) => {
      const id = await at.begin("1");
      await at.end(id, "search", { gives: FOUND });
      await at.end(id, "plan", { state: "waiting", reason: "The helper is at its limit." });
      const plan = (await at.page(id)).steps[1]!;
      expect(plan).toMatchObject({ state: "running", reason: "The helper is at its limit." });
      expect(plan.write!.fields.map(({ name }) => name)).toEqual([
        ...["title", "problem", "evidence", "scope", "accept", "repository", "missing", "notes"],
      ]);
      const value = { ...PLAN, title: "By hand", missing: "" };
      expect(await at.press(id, { do: "write", step: "plan", value })).toMatchObject({
        ...{
          kind: "saved",
          page: { state: "waiting", asks: [{ form: { value: { title: "By hand" } } }] },
        },
      });
      expect((await at.page(id)).steps[1]).toMatchObject({ state: "done", by: "Mia" });
    });

    withWorld(
      "starts the machine, shows what it ran, and says how an unclear step ended",
      async (at) => {
        const id = await at.begin("1", { flow: LOOKS });
        const page = await at.page(id);
        expect(page).toMatchObject({
          ...{ state: "waiting", waitsForMe: true, asks: [] },
          machines: [{ step: "look", title: "Look into it", repository: "acme/app", minutes: 60 }],
        });
        expect(await at.press(id, { do: "machine", step: "look", go: true })).toMatchObject({
          ...{ kind: "saved", page: { state: "running", machines: [] } },
        });
        const looked = { answer: {}, commands: ["bun test"], commit: "abc" };
        await at.end(id, "look", { gives: null }, looked);
        expect((await at.page(id)).steps[0]).toMatchObject({
          ...{ state: "done", by: "Mia", looked: { commands: ["bun test"], commit: "abc" } },
        });
        await at.end(id, "words", { gives: { title: "Hello", text: "We fix it." } });
        await at.press(id, { do: "press", step: "ask", choice: "send" });
        await at.end(id, "tell", { state: "unclear", reason: "No answer came." });
        const stuck = await at.page(id);
        expect(stuck).toMatchObject({ state: "stuck", waitsForMe: true });
        expect(stuck.steps.at(-1)).toMatchObject({
          ...{ state: "unclear", mayRetry: true, reason: "No answer came." },
          worked: { fields: [{ name: "title" }, { name: "text" }] },
        });
        const value = { title: "Hello", text: "Sent by hand." };
        expect(await at.press(id, { do: "it-worked", step: "tell", value })).toMatchObject({
          ...{ kind: "saved", page: { state: "done", open: false } },
        });
      },
    );

    withWorld(
      "shows the run after an update that changes what the step's file may say",
      async (at) => {
        const id = await at.begin("1", { flow: LOOKS });
        const look = at.kit.steps.get("test/look")!;
        const settings = z.strictObject({ depth: z.number() });
        (at.kit.steps as Map<string, unknown>).set("test/look", { ...look, settings });
        const page = await at.page(id);
        expect(page).toMatchObject({ machines: [{ step: "look", repository: null, minutes: 60 }] });
        expect(await at.press(id, { do: "machine", step: "look", go: false })).toMatchObject({
          kind: "saved",
        });
      },
    );

    withWorld("goes on without the machine", async (at) => {
      const id = await at.begin("1", { flow: LOOKS });
      await at.press(id, { do: "machine", step: "look", go: false });
      expect((await at.page(id)).steps[0]).toMatchObject({
        ...{ state: "skipped", by: "Mia", reason: "A person went on without it." },
      });
    });
  });
});
