import { expect, test } from "bun:test";
import { createLiveStatusProvider } from "../src/dashboard";
import { workspaceSessionIds } from "../src/db";
import {
  createLiveRuntimeReader,
  createMember,
  fakeRuntimeReader,
  repositoryOf,
} from "../src/outside-requests";
import { EXAMPLES, REPO, STATUS } from "./mcp-runtime-fixtures";
import { flowFile, issueWorld, labelled, REPOSITORY } from "./issue-flow-world";

test("an MCP client reads the status that its person reads in Paws, without the detail and the button", async () => {
  const world = await issueWorld({
    "default.yaml": flowFile("default"),
    "ask-first.yaml": flowFile("ask-first"),
  });
  try {
    const now = () => new Date(world.clock.now());
    await world.team("ask-first");
    await world.hand("A-1", labelled("A-1", "ask first"));
    await world.hand("A-2");
    await world.settle();
    const dashboard = { runSights: world.sights };
    const reader = createLiveRuntimeReader({
      ...{ store: world.db, linearClientId: () => null, now, env: {}, dashboard },
    });
    const said: unknown[] = [];
    for (const userId of ["bo", "ada"]) {
      const scope = {
        ...{ workspaceId: "workspace", userId, grantId: "grant", clientId: "client" },
        ...{ repositories: [REPOSITORY], sessions: null },
      };
      const { work } = createMember(scope, { reader, takeWrite: () => ({ allowed: true }), now });
      const sessionIds = await workspaceSessionIds(world.db, "workspace", userId, "");
      const viewer = { workspaceId: "workspace", userId, admin: userId === "ada" };
      const pages = createLiveStatusProvider(world.db, {
        ...{ ...dashboard, sessionIds, viewer, now, env: {} },
      });
      const list = await work.list();
      for (const key of ["A-1", "A-2"]) {
        const page = (await pages.issue(key))!;
        const got = await work.get(key);
        if ("refused" in got || "refused" in list) throw new Error("refused");
        const { status, steps } = got.work;
        const { facts: _f, act, silent: _s, step, ...rest } = page.issue.status;
        expect(status).toEqual({ ...rest, step: step && { id: step.id, title: step.title } });
        expect(list.items.find((item) => item.id === key)!.status).toEqual(status);
        expect(steps.map(({ id: at, line }) => [at, line])).toEqual(
          page.statusParts.steps.map(({ id: at, line }) => [at, line]),
        );
        if (key === "A-1") said.push([status.means, status.line, status.who, act?.kind]);
      }
    }
    const asks = ["person", "Waiting for a decision"];
    expect(said).toEqual([
      [...asks, { kind: "you", name: null }, "open-run"],
      [...asks, { kind: "starter", name: "bo" }, "open-run"],
    ]);
  } finally {
    await world.end();
  }
});

test("the detail, the button and the numbers of a status stay in Paws", async () => {
  const act = { kind: "open-run", label: "Open the secret run", href: "/secret" };
  const status = { ...STATUS, act, facts: { secret: 7 } };
  const line = { ...status, id: "build", title: "Build", plugin: "secret-plugin" };
  const item = { ...EXAMPLES.executing, status };
  const steps = [
    { ...line, optional: false, again: false, tries: null, asks: false, silent: false },
  ];
  const statusParts = { detail: "ENOENT /srv/secret-path", steps, rounds: [] };
  const member = createMember(
    {
      ...{ workspaceId: "workspace", userId: "bo", grantId: "grant", clientId: "client" },
      ...{ repositories: [REPO], sessions: null },
    },
    {
      reader: fakeRuntimeReader({
        ...{ items: [item], repositoryOf },
        details: { [item.id]: { blocks: [], verdicts: [], followUps: [], statusParts } },
      }),
      takeWrite: () => ({ allowed: true }),
    },
  );
  const answers = [await member.work.list(), await member.work.get(item.id)];
  expect(answers[1]).toMatchObject({
    work: {
      status: { means: "working", line: "Running" },
      steps: [{ id: "build", title: "Build", means: "working", line: "Running" }],
    },
  });
  expect(JSON.stringify(answers)).not.toMatch(/secret/);
});
