import { afterEach, describe, expect, test } from "bun:test";
import { createFakeGitReader, trustedMainFolder } from "../src/closeout-spec";
import {
  removeWorkflowTeamSteps,
  saveWorkflowSourceSteps,
  workflowFilesSteps,
  workflowSourceSteps,
} from "../src/db";
import { waitFor } from "./wait-for";
import { example, plan, ticket, workflowWorld, type WorldOptions } from "./workflow-files-world";

const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const shut of closers.splice(0).reverse()) await shut();
});
const ID = "support/storefront";
const good = example(ID);
const newer = good.replace("title: Storefront support", "title: Newer");
async function world(options?: WorldOptions) {
  const w = await workflowWorld({ [ID]: good }, options);
  closers.push(w.close);
  const { repository } = w;
  return {
    ...w,
    files: () => w.db.run((q) => workflowFilesSteps(q, "w")),
    source: () => w.db.run((q) => workflowSourceSteps(q, "w")),
    /* Why: Another commit, a second later. */
    async commit(files: Record<string, string>, commit: string, by = w.first) {
      w.clock.advance(1_000);
      Object.assign(repository, { files, commit });
      await by.service.read();
    },
  };
}
const titleOf = (definition: unknown) => (definition as { title: string }).title;

test("a broken file keeps its last right version and shows the problem", async () => {
  const w = await world();
  await w.commit({ [ID]: good.replace("use: workflows/plan", "use: workflows/plans") }, "c2");
  const [file] = await w.files();
  expect(file).toMatchObject({
    problem: "plan: No installed plugin has the step workflows/plans.",
    commit: "c1",
  });
  await w.start("pylon", "ticket", ticket());
  expect(await w.run()).toMatchObject({
    commit: "c1",
    definition: { title: "Storefront support" },
  });
  await w.commit({ [ID]: newer }, "c3");
  expect((await w.files())[0]).toMatchObject({ problem: null, commit: "c3" });
});

test.each([
  ["a null character", (text: string) => `${text}# \0\n`],
  ["half an emoji", (text: string) => text.replace("title: Newer", 'title: "Newer \\ud83d"')],
])("%s in one file doesn't hold up the others", async (_name, odd) => {
  const w = await world();
  await w.commit({ [ID]: newer, "support/more": odd(newer) }, "c2");
  const files = await w.files();
  expect(files.map(({ workflow }) => workflow)).toEqual(["support/more", ID]);
  expect(files.map(({ commit }) => commit)).toEqual(["c2", "c2"]);
  expect(titleOf(files[1]!.definition)).toBe("Newer");
});

test("a changed file, and one that is gone, don't touch a run", async () => {
  const w = await world();
  await w.start("pylon", "ticket", ticket());
  await w.drain();
  await w.commit({ [ID]: good.replace("use: paws/start-work", "use: paws/save-work") }, "c2");
  await w.commit({}, "c3");
  expect(await w.files()).toEqual([]);
  await w.decide("decide", "go");
  expect((await w.drain()).state).toBe("done");
  expect(await w.work()).toMatchObject([{ title: plan.title, startedAt: w.clock.now() }]);
  expect(await w.start("pylon", "ticket", ticket("storefront", {}, "t2"))).toEqual([]);
});

test("another repository, or none, takes the files away and leaves the runs", async () => {
  const w = await world();
  await w.start("pylon", "ticket", ticket());
  const pick = (repository: string | null) =>
    w.db.transaction((q) => saveWorkflowSourceSteps(q, "w", repository));
  await pick("acme/other");
  expect([await w.files(), (await w.source())!.commit]).toEqual([[], null]);
  expect((await w.drain()).state).toBe("waiting");
  await w.commit({ [ID]: newer }, "o1");
  expect(await w.files()).toHaveLength(1);
  await pick(null);
  expect([await w.files(), await w.source()]).toEqual([[], null]);
  await w.first.service.read();
  expect(await w.files()).toEqual([]);
});

test("a folder that can't be read changes nothing and says why", async () => {
  const w = await world();
  const before = await w.files();
  w.repository.problem = "acme/config is not cloned";
  await w.commit({}, "c2");
  expect(await w.files()).toEqual(before);
  expect(await w.source()).toMatchObject({ commit: "c1", problem: "acme/config is not cloned" });
  w.repository.problem = null;
  await w.commit({ [ID]: good }, "c3");
  expect(await w.source()).toMatchObject({ commit: "c3", problem: null });
});

test("two control planes that read one commit at once give the same files", async () => {
  const w = await world({ connections: 4 });
  const second = await w.plane("two");
  w.clock.advance(1_000);
  Object.assign(w.repository, { files: { [ID]: newer, "support/more": good }, commit: "c2" });
  await Promise.all([w.first.service.read(), second.service.read(), w.first.service.read()]);
  expect((await w.files()).map(({ workflow, commit }) => [workflow, commit])).toEqual([
    ["support/more", "c2"],
    [ID, "c2"],
  ]);
});

test("a slow read of an older commit can't take a newer one back", async () => {
  const w = await world();
  const second = await w.plane("two");
  const { promise, resolve } = Promise.withResolvers<void>();
  w.repository.held = promise;
  const { reads } = w.repository;
  const slow = second.service.read();
  await waitFor(() => w.repository.reads > reads);
  w.repository.held = null;
  await w.commit({ [ID]: newer }, "c2");
  resolve();
  await slow;
  expect((await w.files()).map(({ definition }) => titleOf(definition))).toEqual(["Newer"]);
  expect((await w.source())!.commit).toBe("c2");
});

test("a source of another repository that was picked during the read gets none of the old files", async () => {
  const w = await world();
  const { promise, resolve } = Promise.withResolvers<void>();
  w.clock.advance(1_000);
  w.repository.held = promise;
  const { reads } = w.repository;
  const slow = w.first.service.read();
  await waitFor(() => w.repository.reads > reads);
  await w.db.transaction((q) => saveWorkflowSourceSteps(q, "w", "acme/other"));
  resolve();
  await slow;
  expect([await w.files(), (await w.source())!.readAt]).toEqual([[], null]);
});

test("a file of an unknown team starts nothing until an admin adds the team", async () => {
  const w = await world();
  await w.commit({ "billing/tickets": good }, "c2");
  expect(await w.start("pylon", "ticket", ticket())).toEqual([]);
  await w.team("billing", ["member"], ["acme/billing"]);
  expect(await w.start("pylon", "ticket", ticket())).toEqual([]);
  await w.team("billing");
  expect(await w.start("pylon", "ticket", ticket())).toHaveLength(1);
});

test("a team that is gone stops its runs with the reason, and Retry works once it is back", async () => {
  const w = await world();
  await w.start("pylon", "ticket", ticket());
  await w.db.transaction((q) => removeWorkflowTeamSteps(q, "w", "support", w.clock.now()));
  expect(await w.drain()).toMatchObject({
    state: "stopped",
    rows: { known: { reason: "Paws has no team support any more. An admin can add it." } },
  });
  expect(w.asked).toEqual([]);
  expect(await w.retry("known", undefined, { by: "admin" })).toContain("Paws has no team support");
  await w.team("support");
  expect(await w.retry("known")).toBe("saved");
});

test("a plugin that goes makes its files wrong without a new commit, and right again when it is back", async () => {
  const w = await world();
  const [workflows] = w.plugins.splice(0, 1);
  await w.first.service.pluginsChanged();
  const [file] = await w.files();
  expect(file!.problem).toBe(
    "known: No installed plugin has the step workflows/find-work. cause: No installed plugin has the step workflows/investigate. plan: No installed plugin has the step workflows/plan.",
  );
  expect(titleOf(file!.definition)).toBe("Storefront support");
  expect(await w.start("pylon", "ticket", ticket())).toEqual([]);
  w.plugins.unshift(workflows!);
  await w.first.service.pluginsChanged();
  expect((await w.files())[0]).toMatchObject({ problem: null, commit: "c1" });
  expect(await w.start("pylon", "ticket", ticket())).toHaveLength(1);
});

describe("the folder on the main branch", () => {
  const FOLDER = ".paws/workflows";
  const read = (files: Record<string, string>) =>
    trustedMainFolder("acme/config", FOLDER, createFakeGitReader(files));
  const many = (count: number) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, at) => [`${FOLDER}/f${at}.yaml`, `${at}`]),
    );

  test("gives only its yaml files, with the commit", async () => {
    const git = createFakeGitReader({
      ...{ [`${FOLDER}/a/b.yaml`]: "one", [`${FOLDER}/README.md`]: "no", ".paws/x.yaml": "no" },
    });
    git.put(`${FOLDER}/link.yaml`, "/etc/passwd", "120000");
    expect(await trustedMainFolder("acme/config", FOLDER, git)).toEqual({
      ...{ ok: true, commit: "a".repeat(40) },
      files: [{ path: `${FOLDER}/a/b.yaml`, object: expect.any(String), text: "one" }],
    });
    expect(await read({})).toMatchObject({ ok: true, files: [] });
  });

  test("200 files of 32 KB are the most", async () => {
    expect(await read(many(200))).toMatchObject({ ok: true });
    expect(await read(many(201))).toMatchObject({
      ...{ ok: false, message: ".paws/workflows has more than 200 files." },
    });
    expect(await read({ [`${FOLDER}/a.yaml`]: "x".repeat(32 * 1024) })).toMatchObject({ ok: true });
    expect(await read({ [`${FOLDER}/a.yaml`]: "x".repeat(32 * 1024 + 1) })).toMatchObject({
      ...{ ok: false, message: ".paws/workflows/a.yaml is larger than 32 KB." },
    });
  });

  test("an error while reading gives no half folder", async () => {
    for (const error of ["listError", "readError"] as const) {
      const git = createFakeGitReader(many(2));
      git[error] = "timeout";
      expect(await trustedMainFolder("acme/config", FOLDER, git)).toMatchObject({
        ...{ ok: false, message: "could not read .paws/workflows on origin/main" },
      });
    }
  });
});
