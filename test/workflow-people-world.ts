import { eq } from "drizzle-orm";
import { FakeClock } from "../src/core";
import {
  saveWorkflowSourceSteps,
  saveWorkflowTeamSteps,
  setWorkflowTeamMachinesSteps,
  syncWorkspaceMember,
  workflowRunSteps,
  type Db,
} from "../src/db";
import {
  approved,
  asks,
  Evidence,
  many,
  Message,
  one,
  Proposal,
  Report,
  step,
  trigger,
  works,
} from "../src/plugins";
import type { Definition, Kit } from "../src/workflows/definition";
import { readDefinition } from "../src/workflows/files";
import { ownParts } from "../src/workflows/own-steps";
import { advanceSteps, beginSteps, type Run } from "../src/workflows/runner";
import { workFor } from "../src/workflows/work";
import { z } from "zod";
import { seedWork } from "./plugin-rows-fixture";

export const HOST = "tickets.example";
export const TICKET = {
  ...{ source: "Desk", title: "Checkout fails", text: "It broke at noon.", number: "41" },
  ...{ link: `https://${HOST}/41`, severity: "high" },
};
export const PLAN = {
  ...{ title: "Fix the checkout", problem: "It times out.", evidence: "A log.", scope: "" },
  ...{ accept: "It pays.", repository: "acme/app", notes: "Ada saw this before." },
};
export const FOUND = {
  text: "Two things look alike.",
  things: [
    { title: "The old checkout", work: "one", group: "acme/app" },
    { title: "Work of somebody else", work: "else" },
    { title: "A bad address", link: "https://elsewhere.example/1", count: 3 },
  ],
};
export const FLOW = `
title: Triage tickets
trigger: [{ use: test/ticket }]
repositories: [acme/app, acme/web]
steps:
  search: { use: test/search, takes: { report: trigger }, optional: true }
  plan: { use: test/plan, takes: { report: trigger, evidence: [search] } }
  ask:
    use: paws/decision
    with: { choices: { dismiss: Dismiss, later: Save for later, start: Start work } }
    takes: { show: plan, notes: [search] }
  save: { use: paws/save-work, when: ask.later, takes: { proposal: ask } }
  build: { use: paws/start-work, when: ask.start, takes: { proposal: ask } }
`;
/* Invariant: A look on a machine, a message that a person approves, and a step that changes something outside. */
export const LOOKS = `
title: Look and tell
trigger: [{ use: test/ticket }]
repositories: [acme/app]
steps:
  look: { use: test/look, takes: { report: trigger }, optional: true }
  words: { use: test/words, takes: { report: trigger, evidence: [look] } }
  ask:
    use: paws/decision
    with: { choices: { send: Send it, no: Don't } }
    takes: { show: words }
  tell: { use: test/tell, when: ask.send, takes: { message: ask } }
`;

const answer = z.strictObject({});
const nothing = () => ({ task: "", data: "" });
const never = async () => Promise.reject(new Error("The tests end each step themselves."));

export function testKit(db: Db, now: () => number, workspaceId = "w"): Kit {
  const paws = ownParts(workFor(db, workspaceId, now));
  const evidence = { report: one(Report), evidence: many(Evidence) };
  return {
    triggers: new Map([
      ["test/ticket", trigger({ title: "A ticket", gives: Report })],
      ...Object.entries(paws.triggers).map(([name, part]) => [`paws/${name}`, part] as const),
    ]),
    steps: new Map([
      ...Object.entries(paws.steps).map(([name, part]) => [`paws/${name}`, part] as const),
      [
        "test/search",
        step([], {
          ...{ title: "Look for the same", takes: { report: one(Report) }, gives: Evidence },
          run: never,
        }),
      ],
      [
        "test/plan",
        asks({
          ...{ title: "Write a plan", takes: evidence, gives: Proposal },
          ask: { answer, question: nothing, settle: () => ({ gives: PLAN }) },
        }),
      ],
      [
        "test/words",
        asks({
          ...{ title: "Write a message", takes: evidence, gives: Message },
          ask: { answer, question: nothing, settle: () => ({ gives: { title: "", text: "" } }) },
        }),
      ],
      [
        "test/look",
        works({
          ...{ title: "Look into it", takes: { report: one(Report) }, gives: Evidence },
          agent: {
            ...{ answer, question: nothing, settle: () => ({ gives: FOUND }) },
            where: (_, [first]) => ({ repository: first ?? null, minutes: 500 }),
          },
        }),
      ],
      [
        "test/tell",
        step([], {
          ...{ title: "Send the message", takes: { message: one(approved(Message)) } },
          ...{ gives: Message, outside: true, run: never },
        }),
      ],
    ]),
  };
}

export async function seedWorkflows(db: Db) {
  await seedWork(db);
  await syncWorkspaceMember(db, {
    ...{ workspaceId: "other", userId: "admin", role: "admin", active: true, teamIds: [], now: 1 },
  });
  await db.transaction(function* (q) {
    /* Why: These tests look at the runs they begin, not at those of the seeded work. */
    yield* q.exec(q.orm.delete(q.t.workflowRun));
    yield* saveWorkflowSourceSteps(q, "w", "acme/app");
    yield* saveWorkflowTeamSteps(q, "w", {
      ...{ name: "support", people: ["member"], repositories: ["acme/app", "acme/web"] },
    });
    yield* saveWorkflowTeamSteps(q, "w", { name: "ops", people: [], repositories: ["acme/app"] });
    yield* setWorkflowTeamMachinesSteps(q, {
      ...{ workspaceId: "w", name: "support", machines: "ask", by: "admin", now: 1 },
    });
  });
}

export function workflowPeopleWorld(db: Db) {
  const clock = new FakeClock(1_800_000_000_000);
  const now = () => clock.now();
  const kit = testKit(db, now);
  const context = () => ({ kit, now: now() });
  const own = {
    list: () => [{ extension: { definition: { name: "test", hosts: [HOST] } } }] as never,
  };
  const run = async (id: string) =>
    (await db.run((q) => workflowRunSteps<Definition>(q, id))) as Run;
  return {
    ...{ db, clock, kit, own, run },
    contextOf: async () => context(),
    begin(
      key: string,
      { flow = FLOW, workflow = "triage", team = "support" as string | null, gives = {} } = {},
      workspaceId = "w",
    ) {
      clock.advance(1);
      const definition = readDefinition(kit, flow, "support/triage");
      return db.transaction((q) =>
        beginSteps(
          q,
          context(),
          {
            ...{ workspaceId, team, definition, commit: "c".repeat(40) },
            workflow: `support/${workflow}`,
          },
          "test/ticket",
          { key, gives: { ...TICKET, ...gives } },
        ),
      );
    },
    /* Why: No worker runs here. The test says how each step ended, and then wakes the run as the queue does. */
    async end(
      id: string,
      name: string,
      came:
        | { gives: unknown; choice?: string }
        | { state: "failed" | "unclear" | "waiting"; reason: string },
      more: object = {},
    ) {
      const { execution } = (await run(id)).steps[name]!;
      const row =
        "gives" in came
          ? { state: "done" as const, endedAt: now(), result: { value: { ...came, ...more } } }
          : {
              ...{ state: came.state, reason: came.reason },
              endedAt: came.state === "waiting" ? null : now(),
            };
      await db.transaction((q) =>
        q.exec(q.orm.update(q.t.execution).set(row).where(eq(q.t.execution.id, execution!))),
      );
      await db.transaction((q) => advanceSteps(q, context(), id));
    },
  };
}
export type WorkflowPeopleWorld = ReturnType<typeof workflowPeopleWorld>;
