import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { z } from "zod";
import {
  cancelExecutionSteps,
  putWorkspaceUser,
  removeWorkflowTeamSteps,
  saveWorkflowTeamSteps,
  setWorkflowTeamMachinesSteps,
  workflowRunSteps,
  workflowTeamsSteps,
  type Execution,
} from "../src/db";
import { Refused, type ExecutionKinds } from "../src/executions";
import { lookOnIssueVmSteps } from "../src/issue-vm";
import { setJournalSink } from "../src/journal";
import { asks, contract, one, trigger, works, type Step } from "../src/plugins";
import { workspaceId } from "../src/workspace";
import { Definition } from "../src/workflows/definition";
import { lookStepKind } from "../src/workflows/look-step";
import {
  advanceSteps,
  beginSteps,
  close,
  machine,
  personSteps,
  retry,
  type Run,
  type StepInput,
} from "../src/workflows/runner";
import { COMMIT, lookWorld, PROVIDER } from "./execution-look-world";
import { seed } from "./pglite-fixtures";
import { NOW, REPOSITORY } from "./runner-slot-fixture";
import type { WorkflowMachines } from "../src/core";

const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const shut of closers.splice(0).reverse()) await shut();
});

const Said = contract("said@1", z.strictObject({ text: z.string() }));
const Why = z.strictObject({ why: z.string() });
const where = (settings: object, [first]: readonly string[]) => ({
  repository: (settings as { in?: string }).in ?? first ?? null,
  minutes: 500,
});
const STEPS: [string, Step][] = [
  [
    "test/triage",
    asks({
      title: "Triage",
      takes: { report: one(Said) },
      gives: Said,
      choices: () => ["sure", "unsure"],
      ask: {
        answer: Why,
        question: () => ({ task: "Do you know why?", data: "" }),
        settle: ({ why }) => ({ gives: { text: why }, choice: why ? "sure" : "unsure" }),
      },
    }),
  ],
  [
    "test/look",
    works({
      title: "Look",
      takes: { report: one(Said) },
      gives: Said,
      settings: z.strictObject({ in: z.string().optional() }),
      agent: {
        where,
        answer: Why,
        question: ({ takes }) => ({ task: "Find out why.", data: takes.report.text.slice(0, 100) }),
        settle: ({ why }) => ({ gives: { text: why } }),
      },
    }),
  ],
];
const kit = {
  triggers: new Map([["test/came", trigger({ title: "Came", gives: Said })]]),
  steps: new Map(STEPS),
  owners: new Map(),
};
const flow = (look: object = { when: "triage.unsure" }) =>
  Definition.parse({
    title: "Reports",
    trigger: [{ use: "test/came" }],
    repositories: [REPOSITORY],
    steps: {
      triage: { use: "test/triage", takes: { report: "trigger" }, optional: true },
      look: { use: "test/look", takes: { report: "trigger" }, ...look },
    },
  });

const REPORT = "It is slow. Mail me: ada@example.com";
type Helper = "sure" | "unsure" | "broken";
async function world(
  machines: WorkflowMachines | "no team",
  { helper = "unsure" as Helper, definition = flow(), report = REPORT } = {},
) {
  const at = await lookWorld();
  closers.push(
    at.close,
    setJournalSink(() => undefined),
  );
  const { db, now, workspaceId: of, userId: admin } = at;
  const mia = await putWorkspaceUser(db, {
    ...{ id: workspaceId(), linearUserId: "mia", name: "Mia", email: "mia@example.invalid" },
  });
  await seed(db, (q) =>
    q.orm.insert(q.t.workspaceMember).values({
      ...{ workspaceId: of, userId: mia, role: "member", source: "linear" },
      ...{ active: 1, checkedAt: NOW },
    }),
  );
  const team = machines === "no team" ? null : "support";
  const allow = (to: WorkflowMachines, by = admin) =>
    db.transaction((q) =>
      setWorkflowTeamMachinesSteps(q, {
        ...{ workspaceId: of, name: "support", machines: to, by, now: now() },
      }),
    );
  if (team)
    await db.transaction((q) =>
      saveWorkflowTeamSteps(q, of, { name: team, people: [mia], repositories: [REPOSITORY] }),
    );
  if (machines === "ask" || machines === "automatic") await allow(machines);

  const context = () => ({ kit, now: now() });
  const ended = async ({ input }: Execution) => {
    await db.transaction((q) => advanceSteps(q, context(), (input as StepInput).run));
  };
  const look = lookStepKind({
    ...{ store: db, kitOf: () => Promise.resolve(kit), ended, now },
    machines: {
      repository: () =>
        Promise.resolve({ profile: { agent: "claude", model: "opus" }, commit: COMMIT }),
      stepSteps: (q, job) =>
        lookOnIssueVmSteps(
          q,
          { ...job, providers: [PROVIDER], repository: at.wanted.repository, now: now() },
          at.helpers,
        ),
    },
  });
  const kinds: ExecutionKinds = {
    look,
    ask: {
      run() {
        if (helper === "broken") throw new Refused("The helper is off.");
        const text = helper === "sure" ? "It is a leak." : "";
        return Promise.resolve({ result: { gives: { text }, choice: helper } });
      },
    },
  };
  const id = await db.transaction((q) =>
    beginSteps(
      q,
      context(),
      { workspaceId: of, workflow: "reports", team, definition, commit: COMMIT },
      "test/came",
      { key: "one", gives: { text: report } },
    ),
  );
  const run = async () => (await db.run((q) => workflowRunSteps<Definition>(q, id))) as Run;
  const stepOf = async (name = "look") => (await run()).steps[name]!;
  /* Why: The queue wakes the run after an execution ends. Here the test does that. */
  const wake = () => db.transaction((q) => advanceSteps(q, context(), id));
  const work = async () => {
    await at.pass(undefined, undefined, kinds);
    await wake();
  };
  const press = async (
    how: Parameters<typeof personSteps>[3],
    by: string = mia,
  ): Promise<string> => {
    const { revision: seen } = await run();
    const who = { workspaceId: of, runId: id, by, seen };
    const came = await db.transaction((q) => personSteps(q, context(), who, how));
    return came.kind === "saved" ? "saved" : came.reason;
  };
  const executions = () =>
    db.run((q) => q.all(q.orm.select().from(q.t.execution).where(eq(q.t.execution.kind, "look"))));
  return {
    ...{ ...at, admin, mia, allow, kinds, id, run, stepOf, wake, work, press, executions },
    async sentLook() {
      return at.sent((await stepOf()).execution!, kinds);
    },
  };
}

test("a step looks into something on its own machine, and the run goes on with the answer", async () => {
  const at = await world("automatic");
  await at.work();
  expect(await at.stepOf("triage")).toMatchObject({ state: "done", choice: "unsure" });
  expect((await at.stepOf()).state).toBe("running");
  const dispatchId = await at.sentLook();
  const { command } = await at.commandOf(dispatchId);
  expect(command).toMatchObject({
    purpose: "look",
    profile: { agent: "claude", model: "opus" },
    look: { repository: REPOSITORY, commit: COMMIT, minutes: 60 },
  });
  const prompt = command.prompt as string;
  expect(prompt).toContain("Find out why.");
  expect(prompt).toContain("It is slow.");
  expect(prompt).not.toContain("ada@example.com");
  await at.answer(dispatchId);
  await at.wake();
  expect(await at.stepOf()).toMatchObject({ state: "done", gives: { text: "A leak." } });
  expect((await at.run()).state).toBe("done");
  const [execution] = await at.executions();
  expect(execution!.result).toMatchObject({ value: { commands: ["bun test"], commit: COMMIT } });
});

test("a plugin's question that is cut inside an emoji still reaches the machine", async () => {
  const report = `${"a".repeat(99)}\u{1F408} and more`;
  const at = await world("automatic", { report });
  await at.work();
  const { command } = await at.commandOf(await at.sentLook());
  expect(command.prompt).toContain(`${"a".repeat(99)}\uFFFD\n`);
});

describe("the team's setting", () => {
  test("off, or no team: the step fails with the reason and nobody can press", async () => {
    for (const machines of ["off", "no team"] as const) {
      const at = await world(machines);
      await at.work();
      expect(await at.stepOf()).toMatchObject({
        state: "failed",
        reason: "This team may not use virtual machines for workflows.",
      });
      expect(await at.press(machine("look", at.admin, true), at.admin)).toBe(
        "There is no virtual machine to start here.",
      );
      await at.press(retry({ kit, now: at.now() }, "look", at.admin), at.admin);
      expect((await at.stepOf()).state).toBe("failed");
      expect(await at.executions()).toEqual([]);
      expect(await at.vms()).toEqual([]);
    }
  });

  test("ask: a person of the team starts it, and the machine is theirs", async () => {
    const at = await world("ask");
    await at.work();
    expect((await at.stepOf()).state).toBe("asking");
    expect(await at.executions()).toEqual([]);
    expect(await at.press(machine("look", at.mia, true))).toBe("saved");
    await at.sentLook();
    expect(await at.vms()).toMatchObject([{ memberUserId: at.mia }]);
    expect((await at.executions())[0]!.allowedBy).toBe(at.mia);
  });

  test("ask: a person goes on without it", async () => {
    const at = await world("ask");
    await at.work();
    expect(await at.press(machine("look", at.mia, false))).toBe("saved");
    expect(await at.stepOf()).toMatchObject({
      state: "skipped",
      reason: "A person went on without it.",
    });
    expect(await at.executions()).toEqual([]);
  });

  test("automatic: it starts by itself, and the machine is the admin's who allowed it", async () => {
    const at = await world("automatic");
    await at.work();
    await at.sentLook();
    expect(await at.vms()).toMatchObject([{ memberUserId: at.admin }]);
  });

  test("automatic: a step that every run reaches still asks a person", async () => {
    const at = await world("automatic", { definition: flow({}) });
    expect((await at.stepOf()).state).toBe("asking");
    expect(await at.executions()).toEqual([]);
  });

  test("switched off after the yes and before it starts: no machine is made", async () => {
    const at = await world("ask");
    await at.work();
    expect(await at.press(machine("look", at.mia, true))).toBe("saved");
    await at.allow("off");
    await at.pass(undefined, undefined, at.kinds);
    expect(await at.executions()).toMatchObject([
      { state: "cancelled", reason: "An admin switched virtual machines off for this team." },
    ]);
    expect(await at.vms()).toEqual([]);
  });

  test("switched off while it waits or works: the look stops and its machine goes", async () => {
    for (const how of ["off", "removed"] as const) {
      const at = await world("automatic");
      await at.work();
      const dispatchId = await at.sentLook();
      if (how === "off") expect(await at.allow("off")).toBe(true);
      else
        await at.db.transaction((q) =>
          removeWorkflowTeamSteps(q, at.workspaceId, "support", at.now()),
        );
      await at.wake();
      expect(await at.stepOf()).toMatchObject({
        state: "failed",
        reason: "An admin switched virtual machines off for this team.",
      });
      await expect(at.answer(dispatchId)).rejects.toThrow();
      await at.sweep();
      expect(at.provider.vms.size).toBe(0);
    }
  });

  test("from automatic to ask before it was sent: no machine without a person", async () => {
    const at = await world("automatic");
    await at.work();
    await at.allow("ask");
    await at.work();
    expect(await at.stepOf()).toMatchObject({
      state: "failed",
      reason: "A person has to start virtual machines for this team now.",
    });
    expect(await at.vms()).toEqual([]);
    expect(await at.press(retry({ kit, now: at.now() }, "look", at.mia))).toBe("saved");
    await at.sentLook();
    expect(await at.vms()).toMatchObject([{ memberUserId: at.mia }]);
  });

  test("whoever pressed and lost the access since gets no machine", async () => {
    const at = await world("ask");
    await at.work();
    await at.press(machine("look", at.mia, true));
    await at.db.transaction((q) =>
      saveWorkflowTeamSteps(q, at.workspaceId, {
        ...{ name: "support", people: [], repositories: [REPOSITORY] },
      }),
    );
    await at.work();
    expect(await at.stepOf()).toMatchObject({
      state: "failed",
      reason: "Only the people of this team and admins can do this.",
    });
    expect(await at.vms()).toEqual([]);
  });

  test.each([
    [
      "left",
      { revokedAt: 1 },
      "The admin who allowed virtual machines has no access any more. Another admin can allow them.",
    ],
    [
      "is only a member now",
      { role: "member" },
      "Whoever allowed virtual machines is no admin any more. An admin can allow them again.",
    ],
  ])(
    "automatic: the admin who allowed it %s, so nothing starts before another one does",
    async (_, now, reason) => {
      const at = await world("automatic");
      await at.work();
      await seed(at.db, (q) =>
        q.orm.update(q.t.workspaceMember).set(now).where(eq(q.t.workspaceMember.userId, at.admin)),
      );
      await at.work();
      expect(await at.stepOf()).toMatchObject({ state: "failed", reason });
      expect(await at.vms()).toEqual([]);
      expect(await at.press(retry({ kit, now: at.now() }, "look", at.mia))).toBe("saved");
      await at.sentLook();
      expect(await at.vms()).toMatchObject([{ memberUserId: at.mia }]);
    },
  );

  test("a change of the people or repositories keeps the setting", async () => {
    const at = await world("automatic");
    await at.db.transaction((q) =>
      saveWorkflowTeamSteps(q, at.workspaceId, {
        ...{ name: "support", people: [], repositories: [] },
      }),
    );
    expect(await at.db.run((q) => workflowTeamsSteps(q, at.workspaceId))).toMatchObject([
      { name: "support", machines: "automatic", machinesBy: at.admin },
    ]);
  });
});

describe("an error of the helper", () => {
  test("starts no machine", async () => {
    const at = await world("automatic", { helper: "broken" });
    await at.work();
    expect((await at.stepOf("triage")).state).toBe("failed");
    expect((await at.stepOf()).state).toBe("skipped");
    expect(await at.executions()).toEqual([]);
  });

  test("asks a person when the file leads there after a failure", async () => {
    const definition = flow({ when: ["triage.unsure", "triage.failed"] });
    const at = await world("automatic", { helper: "broken", definition });
    await at.work();
    expect((await at.stepOf()).state).toBe("asking");
    expect(await at.executions()).toEqual([]);
    expect(await at.vms()).toEqual([]);
  });

  test("a sure helper needs no machine", async () => {
    const at = await world("automatic", { helper: "sure" });
    await at.work();
    expect((await at.stepOf()).state).toBe("skipped");
    expect(await at.executions()).toEqual([]);
  });
});

describe("a run that ends before the answer", () => {
  test("Stop: the look is cancelled, a late answer changes nothing, and the machine goes", async () => {
    const at = await world("automatic");
    await at.work();
    const dispatchId = await at.sentLook();
    expect(await at.press(close)).toBe("saved");
    expect((await at.executions())[0]!.state).toBe("cancelled");
    await expect(at.answer(dispatchId)).rejects.toThrow();
    await at.wake();
    expect((await at.run()).state).toBe("stopped");
    expect((await at.stepOf()).gives).toBeUndefined();
    await at.sweep();
    expect(at.provider.vms.size).toBe(0);
  });

  test("a newer version: the old look stops, and the new run gets a machine of its own", async () => {
    const at = await world("automatic");
    await at.work();
    await at.sentLook();
    const { workspaceId: of, definition } = await at.run();
    const next = await at.db.transaction((q) =>
      beginSteps(
        q,
        { kit, now: at.now() },
        { workspaceId: of, workflow: "reports", team: "support", definition, commit: COMMIT },
        "test/came",
        { key: "one", gives: { text: "It is slow again." } },
      ),
    );
    expect(next).not.toBe(at.id);
    expect((await at.run()).state).toBe("replaced");
    expect((await at.executions())[0]!.state).toBe("cancelled");
    await at.sweep();
    expect(at.provider.vms.size).toBe(0);
  });

  test("the same event with its fields in another order starts nothing, and another value does", async () => {
    const at = await world("automatic");
    const { workspaceId: of, definition } = await at.run();
    const place = {
      workspaceId: of,
      workflow: "reports",
      team: "support",
      definition,
      commit: COMMIT,
    };
    const begin = (gives: object) =>
      at.db.transaction((q) =>
        beginSteps(q, { kit, now: at.now() }, place, "test/came", { key: "week", gives }),
      );
    const first = await begin({ text: "A week.", period: { from: 1, to: 7 }, list: [1, 2] });
    expect(await begin({ list: [1, 2], period: { to: 7, from: 1 }, text: "A week." })).toBe(first);
    const second = await begin({ text: "A week.", period: { from: 1, to: 8 }, list: [1, 2] });
    expect(second).not.toBe(first);
    expect(await begin({ text: "A week.", period: { from: 1, to: 8 }, list: [2, 1] })).not.toBe(
      second,
    );
  });

  test("a look that a cancel ended, and Retry: a new execution with a new machine, and only its answer counts", async () => {
    const at = await world("automatic");
    await at.work();
    const older = await at.sentLook();
    const first = (await at.stepOf()).execution!;
    await at.db.transaction((q) => cancelExecutionSteps(q, first, "Stopped.", at.now()));
    await at.wake();
    await at.sweep();
    expect(await at.press(retry({ kit, now: at.now() }, "look", at.mia))).toBe("saved");
    const newer = await at.sentLook();
    expect((await at.vms()).map(({ memberUserId }) => memberUserId)).toEqual([at.admin, at.mia]);
    await expect(at.answer(older)).rejects.toThrow();
    await at.wake();
    expect(await at.stepOf()).toMatchObject({ state: "running" });
    await at.answer(newer);
    await expect(at.answer(older)).rejects.toThrow();
    await at.wake();
    expect(await at.stepOf()).toMatchObject({ state: "done", gives: { text: "A leak." } });
  });
});

test("a repository that the workflow doesn't name gets no machine", async () => {
  const definition = flow({ when: "triage.unsure", with: { in: "acme/secret" } });
  const at = await world("automatic", { definition });
  await at.work();
  await at.work();
  expect(await at.stepOf()).toMatchObject({
    state: "failed",
    reason: "The workflow has to name one of its repositories for this step.",
  });
  expect(await at.vms()).toEqual([]);
});
