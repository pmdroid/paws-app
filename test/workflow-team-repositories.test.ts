import { afterEach, describe, expect, test } from "bun:test";
import { like } from "drizzle-orm";
import { saveWorkflowTeamSteps, workStartSteps } from "../src/db";
import { extension, Proposal, trigger, type Extension } from "../src/plugins/api";
import { reviseWork } from "../src/work-start";
import { createPeople } from "../src/workflows/people";
import { deskWorld, type Desk } from "./workflow-desk";
import { actor, flowFile, issueWorld, REPOSITORY, type IssueWorld } from "./issue-flow-world";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

/* Why: The file names no `repositories`, so only the team says which ones it may use. */
const FILE = `
title: Tickets
trigger: [{ use: desk/ticket }]
steps:
  decide:
    use: paws/decision
    takes: { show: trigger }
    with: { choices: { go: Start work } }
  start: { use: paws/start-work, takes: { proposal: decide }, when: decide.go }
`;
const desk = extension({
  definition: {
    ...{ kind: "extension", name: "desk", apiVersion: 1, implementationVersion: "1.0.0" },
    needs: ["workflows"],
  },
  workflows: { triggers: { ticket: trigger({ title: "A ticket", gives: Proposal }) } },
}) as unknown as Extension;
const plan = {
  ...{ title: "Fix it", problem: "It broke.", evidence: "", scope: "", accept: "It works." },
  repository: "acme/web",
};
const teamHas = ({ db }: Pick<Desk, "db">, ...repositories: string[]) =>
  db.transaction((q) =>
    saveWorkflowTeamSteps(q, "w", { name: "support", people: ["admin", "member"], repositories }),
  );
const works = ({ db }: Desk) =>
  db.run((q) =>
    q.all(
      q.orm
        .select({ repository: q.t.workStart.repository, startedBy: q.t.workStart.startedBy })
        .from(q.t.workStart)
        .where(like(q.t.workStart.idempotencyKey, "workflow:%")),
    ),
  );

describe("paws/start-work in a team workflow that names no repositories", () => {
  async function world() {
    const f = await deskWorld(desk, FILE);
    cleanups.push(f.close);
    const people = createPeople({
      store: f.db,
      own: { list: () => [] } as never,
      contextOf: f.workflows.contextOf,
    });
    /* Invariant: Exactly what the page sends when the person changed nothing: no `value`. */
    const click = async (run: string) =>
      people.press({ workspaceId: "w", userId: "member", keys: [] }, run, {
        ...{ do: "press", step: "decide", choice: "go" },
        seen: (await f.runOf(run)).revision,
      });
    return { f, click };
  }

  test("the team's own repository works, so this setup is right", async () => {
    const { f, click } = await world();
    const [run] = await f.start("a", plan);
    expect(await click(run!)).toMatchObject({ kind: "saved" });
    await f.work();
    expect(await works(f)).toEqual([{ repository: "acme/web", startedBy: "member" }]);
  });

  test("a click without an edit can't start work in a repository that the team doesn't have", async () => {
    const { f, click } = await world();
    await teamHas(f, "acme/app");
    const [run] = await f.start("a", plan);
    const answer = await click(run!);
    await f.work();
    expect({ kind: answer!.kind, work: await works(f) }).toEqual({ kind: "refused", work: [] });
  });

  test("a repository taken from the team after the click stops the start", async () => {
    const { f, click } = await world();
    const [run] = await f.start("a", plan);
    expect(await click(run!)).toMatchObject({ kind: "saved" });
    await teamHas(f, "acme/app");
    await f.work();
    expect(await works(f)).toEqual([]);
    expect((await f.runOf(run!)).steps.start).toMatchObject({ state: "failed" });
  });
});

describe("an issue that waits in the flow of a team", () => {
  const ASK = flowFile("ask-first").replace("\n    with: { label: ask first }", "");
  async function waiting() {
    const world: IssueWorld = await issueWorld({ "payments/default.yaml": ASK });
    cleanups.push(world.end);
    await world.team("payments");
    await world.hand("A-1");
    await world.settle();
    const run = await world.runOf("A-1");
    expect(run).toMatchObject({ workflow: "payments/default", team: "payments" });
    expect(run.steps.go!.state).toBe("asking");
    return world;
  }

  test("it can't move to a repository of another team and keep this flow", async () => {
    const world = await waiting();
    const { id } = await world.itemOf("A-1");
    const moved = await reviseWork(world.db, {
      ...{ actor: actor("bo"), itemId: id, repository: "acme/api", now: world.clock.now() },
    });
    await world.settle();
    const run = await world.runOf("A-1");
    expect({
      moved: moved.ok,
      stillAskedByPaymentsFor: run.team === "payments" ? run.input : null,
    }).toMatchObject({ moved: false, stillAskedByPaymentsFor: { repository: REPOSITORY } });
  });

  test("a yes of the team doesn't count once the repository was taken from it", async () => {
    const world = await waiting();
    await world.db.transaction((q) =>
      saveWorkflowTeamSteps(q, "workspace", {
        ...{ name: "payments", people: ["ada", "bo", "cy"], repositories: [] },
      }),
    );
    const answer = await world.decide("A-1", "go");
    await world.settle();
    const { id } = await world.itemOf("A-1");
    const start = (await world.db.run((q) => workStartSteps(q, id)))!;
    expect({ answer: answer.kind, started: start.startedAt !== null }).toEqual({
      answer: "refused",
      started: false,
    });
  });
});
