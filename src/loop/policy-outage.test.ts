import { afterEach, describe, expect, test } from "bun:test";
import { asc, eq } from "drizzle-orm";
import { createFakeGitReader, readMainPolicy, type GitReader } from "../closeout-spec";
import { FakeClock, systemClock } from "../core";
import {
  JobLoop,
  OutboxDispatcher,
  beginImplementRun,
  bindWorkItemRepository,
  endPolicyOutageSteps,
  enterMergeQueue,
  getPolicyOutage,
  getWorkItem,
  insertQueuedItem,
  setPolicyOutageQuestionSteps,
  syncSteps,
  type Db,
  type WorkItemRecord,
} from "../db";
import { answerQuestionSteps, cancelItemQuestionsSteps, getQuestion } from "../questions";
import {
  readMirrorRepositoryConfig,
  createFakeRepositoryConfigReader,
  type RepositoryConfig,
} from "../repository-config";
import { attachOrchestrator } from "./orchestrator";
import {
  holdForPolicyOutage,
  policyLoadFailed,
  policyLoads,
  policyMissing,
  policyOutageNote,
  type MainPolicyError,
} from "./policy-outage";
import { tempStore } from "../../test/pglite";
import { seed } from "../../test/pglite-fixtures";
import { waitFor } from "../../test/wait-for";

const REPOSITORY = "acme/monorepo";
const BROKEN: MainPolicyError = {
  message: ".agents/closeout.yaml: /rules/0 must have required property 'probe'",
  path: ".agents/closeout.yaml",
  main: "a".repeat(40),
  commit: "c0ffee".padEnd(40, "0"),
};

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

async function queue(...ids: string[]) {
  const { db, close } = await tempStore();
  open.push(close);
  for (const id of ids) {
    await insertQueuedItem(db, { id, sessionKey: `ses-${id}`, now: 0 });
    await beginImplementRun(db, id, 1);
    await enterMergeQueue(db, id, { phase: "merge_queue", baseSha: "b", wipCommit: "h" });
  }
  return db;
}

async function hold(db: Db, id: string, now = 10, unreadable = BROKEN) {
  return holdForPolicyOutage(db, {
    item: (await getWorkItem(db, id))!,
    repository: REPOSITORY,
    unreadable,
    now,
    publicUrl: "https://paws.example",
  });
}

async function questions(db: Db) {
  return db.run((q) =>
    q.all(
      q.orm
        .select()
        .from(q.t.question)
        .where(eq(q.t.question.kind, "policy-outage"))
        .orderBy(asc(q.t.question.createdAt), asc(q.t.question.id)),
    ),
  );
}

describe("an unreadable Closeout policy on main", () => {
  test("two items in one repository ask one question, and both wait in the merge queue", async () => {
    const db = await queue("ENG-1", "ENG-2");
    const first = await hold(db, "ENG-1");
    const second = await hold(db, "ENG-2", 20);
    const asked = await questions(db);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ itemId: "ENG-1", status: "open" });
    expect(asked[0]!.body).toContain(".agents/closeout.yaml");
    expect(asked[0]!.body).toContain(BROKEN.message);
    expect(asked[0]!.body).toContain(BROKEN.commit!);
    const wait = `The Closeout policy on main doesn't load: ${BROKEN.message}. Paws merges again once it's fixed.`;
    expect(first).toBe(wait);
    expect(second).toBe(
      `${wait} [Open question](https://paws.example/dashboard/questions/${asked[0]!.id}).`,
    );
    expect((await getWorkItem(db, "ENG-1"))?.state).toBe("merge_queue");
    expect((await getWorkItem(db, "ENG-2"))?.state).toBe("merge_queue");
  });

  test("main loading again settles the question and ends the outage", async () => {
    const db = await queue("ENG-1");
    await hold(db, "ENG-1");
    const [question] = await questions(db);
    expect(await policyLoads(db, REPOSITORY, 30)).toMatchObject({
      questionId: question!.id,
    });
    expect((await getQuestion(db, question!.id))?.status).toBe("cancelled");
    expect(await getPolicyOutage(db, REPOSITORY)).toBeNull();
    expect(await policyLoads(db, REPOSITORY, 40)).toBeNull();
  });

  test("a different break on main replaces the question", async () => {
    const db = await queue("ENG-1", "ENG-2");
    await hold(db, "ENG-1");
    await hold(db, "ENG-2", 20, { ...BROKEN, message: "another error", commit: "d".repeat(40) });
    const asked = await questions(db);
    expect(
      await Promise.all(
        asked.map(async (question) => (await getQuestion(db, question.id))?.status),
      ),
    ).toEqual(["cancelled", "open"]);
    expect(asked[1]).toMatchObject({ itemId: "ENG-2" });
  });

  test("Closeout's own question names the breaking commit and links the repository question", async () => {
    const db = await queue("ENG-1", "ENG-2");
    await hold(db, "ENG-1");
    const [question] = await questions(db);
    const note = await policyOutageNote(db, REPOSITORY, "ENG-2", "https://paws.example");
    expect(note).toContain(BROKEN.commit!);
    expect(note).toContain(`https://paws.example/dashboard/questions/${question!.id}`);
    expect(
      policyLoadFailed({
        decision: "blocked",
        message: BROKEN.message,
        policy: { path: null, digest: null, absent: false },
        items: [],
        warnings: [],
      } as never),
    ).toBe(true);
    expect(
      policyLoadFailed({
        decision: "blocked",
        message: "origin/main is unavailable",
        warnings: [{ code: "policy-unread", message: "" }],
        policy: { path: null, digest: null, absent: false },
        items: [],
      } as never),
    ).toBe(false);
  });

  test("a missing policy is a field of the result, whatever its message says", () => {
    const blocked = (absent: boolean, message: string) =>
      ({
        decision: "blocked",
        message,
        policy: { path: null, digest: null, absent },
        items: [],
        warnings: [],
      }) as never;
    for (const message of ["No Closeout policy", "Zzyzx"]) {
      expect(policyMissing(blocked(true, message))).toBe(true);
      expect(policyMissing(blocked(false, message))).toBe(false);
    }
  });
});

describe("questions of one outage", () => {
  const SETTINGS = { ...BROKEN, path: ".agents/paws.yaml", message: "invalid YAML" };
  const binding = {
    owner: "Acme",
    repo: "monorepo",
    remoteUrl: "https://github.com/acme/monorepo",
  };

  async function askOn(paths: Record<string, MainPolicyError>, bound = true) {
    const { db, close } = await tempStore();
    open.push(close);
    for (const [id, unreadable] of Object.entries(paths)) {
      await insertQueuedItem(db, { id, sessionKey: `ses-${id}`, now: 0 });
      if (bound) await bindWorkItemRepository(db, id, binding);
      if (unreadable === BROKEN)
        await db.transaction((q) => setPolicyOutageQuestionSteps(q, REPOSITORY, null));
      await hold(db, id, 10, unreadable);
    }
    return db;
  }

  const statuses = async (db: Db) =>
    Object.fromEntries(
      await Promise.all(
        (await questions(db)).map(
          async ({ id, itemId }) => [itemId, (await getQuestion(db, id))?.status] as const,
        ),
      ),
    );

  test.each([
    [".agents/paws.yaml", SETTINGS],
    [".agents/closeout.yaml", BROKEN],
  ])("%s loading again settles them all and keeps an answer", async (path, unreadable) => {
    const db = await askOn({ "ENG-1": unreadable, "ENG-2": unreadable, "ENG-3": unreadable });
    expect(await statuses(db)).toEqual({ "ENG-1": "open", "ENG-2": "open", "ENG-3": "open" });
    const answered = (await questions(db)).find(({ itemId }) => itemId === "ENG-2")!;
    await db.transaction((q) =>
      answerQuestionSteps(q, answered.id, { answer: "Fixed", answeredBy: "ada", now: 20 }),
    );
    const before = await getQuestion(db, answered.id);
    await policyLoads(db, REPOSITORY, 30, path);
    expect(await statuses(db)).toEqual({
      "ENG-1": "cancelled",
      "ENG-2": "answered",
      "ENG-3": "cancelled",
    });
    expect(await getQuestion(db, answered.id)).toEqual(before);
  });

  test("an item that is not bound yet settles too, and one asked by an older Paws", async () => {
    const db = await askOn({ "ENG-1": SETTINGS, "ENG-2": SETTINGS, "ENG-3": SETTINGS }, false);
    await bindWorkItemRepository(db, "ENG-3", binding);
    await seed(db, (q) =>
      q.orm
        .update(q.t.question)
        .set({ reason: "policy_outage" })
        .where(eq(q.t.question.itemId, "ENG-3")),
    );
    await policyLoads(db, REPOSITORY, 30, SETTINGS.path);
    expect(await statuses(db)).toEqual({
      "ENG-1": "cancelled",
      "ENG-2": "cancelled",
      "ENG-3": "cancelled",
    });
  });

  test("an answer while the file is still broken asks that item nothing new", async () => {
    const db = await askOn({ "ENG-1": SETTINGS });
    const [first] = await questions(db);
    await db.transaction((q) =>
      answerQuestionSteps(q, first!.id, { answer: "Fixed", answeredBy: "ada", now: 20 }),
    );
    await hold(db, "ENG-1", 30, SETTINGS);
    expect(await statuses(db)).toEqual({ "ENG-1": "answered" });
  });

  test("a folder named like a Closeout question still asks about its settings", async () => {
    const db = await askOn({ "ENG-1": SETTINGS });
    const [first] = await questions(db);
    const body = first!.body.replace(REPOSITORY, "The Closeout policy on call");
    await seed(db, (q) =>
      q.orm.update(q.t.question).set({ body }).where(eq(q.t.question.id, first!.id)),
    );
    await db.transaction((q) => endPolicyOutageSteps(q, REPOSITORY, SETTINGS.path));
    await policyLoads(db, REPOSITORY, 30);
    expect(await statuses(db)).toEqual({ "ENG-1": "open" });
    await policyLoads(db, REPOSITORY, 30, SETTINGS.path);
    expect(await statuses(db)).toEqual({ "ENG-1": "cancelled" });
  });

  test("questions left from an ended outage settle, and ones about the other file stay", async () => {
    const db = await askOn({ "ENG-1": SETTINGS });
    await db.transaction((q) => endPolicyOutageSteps(q, REPOSITORY, SETTINGS.path));
    await policyLoads(db, REPOSITORY, 30);
    expect(await statuses(db)).toEqual({ "ENG-1": "open" });
    await policyLoads(db, "acme/other", 30, SETTINGS.path);
    expect(await statuses(db)).toEqual({ "ENG-1": "open" });
    await policyLoads(db, REPOSITORY, 30, SETTINGS.path);
    expect(await statuses(db)).toEqual({ "ENG-1": "cancelled" });
  });

  test("a second ask on the same item reuses its open question", async () => {
    const db = await askOn({ "ENG-1": SETTINGS });
    const [first] = await questions(db);
    await hold(db, "ENG-1", 20, SETTINGS);
    expect(await questions(db)).toHaveLength(1);
    expect(await getPolicyOutage(db, REPOSITORY)).toMatchObject({
      questionId: first!.id,
      questionItemId: "ENG-1",
    });
  });
});

const AGENTS = "agents: { implementer: { agent: claude }, reviewer: { agent: codex } }\n";

describe("settings that break just as work starts", () => {
  const main = "b".repeat(40);
  const POLICY = 'specVersion: "0.1"\nitems: []\n';

  async function queueWith(files: Record<string, string>) {
    const { db, close } = await tempStore();
    open.push(close);
    for (const id of ["ENG-1", "ENG-2"])
      await insertQueuedItem(db, { id, sessionKey: `ses-${id}`, now: Date.now() });
    const git: { outage?: string } = {};
    const reader = (): GitReader => {
      const fake = createFakeGitReader(files);
      return {
        ...fake,
        listBlobs: async (repo, commit, path) =>
          git.outage && path === ".agents/closeout.yaml"
            ? { ok: false, stderr: "missing object" }
            : fake.listBlobs(repo, commit, path),
        fill: async () =>
          git.outage !== undefined && { ok: false, stderr: git.outage, kind: "unavailable" },
      };
    };
    const orchestrator = attachOrchestrator({
      store: db,
      jobs: new JobLoop(db, systemClock),
      outbox: new OutboxDispatcher(db, systemClock),
      pawsRoot: "/tmp/paws-settings-at-start-test",
      repositories: [
        { owner: "acme", repo: "monorepo", remoteUrl: "https://github.com/acme/monorepo" },
      ],
      readRepositoryConfig: (mirror) => readMirrorRepositoryConfig(mirror, reader()),
      itemRunners: () => syncSteps(() => null),
    });
    open.unshift(() => orchestrator.shutdown());
    // Why: A start reads the Closeout policy before the settings, and records its fault without a question.
    const policy = await readMainPolicy("/mirror", main, createFakeGitReader(files));
    if (!("ok" in policy)) throw new Error("The Closeout policy loads");
    await holdForPolicyOutage(db, { repository: REPOSITORY, unreadable: policy, now: 5 });
    expect(await questions(db)).toEqual([]);
    return { db, orchestrator, policy, files, git };
  }

  test.each([
    ["don't parse", "version: ["],
    ["have an invalid probe", "version: 1\n" + AGENTS + "probes: [{ id: x }]\n"],
    [
      "name a probe that isn't there",
      "version: 1\n" + AGENTS + "probes: [{ id: x, probe: gone.ts, summary: Gone, failOn: P1 }]\n",
    ],
  ])("each queued item asks once for settings that %s", async (_, yaml) => {
    const { db, orchestrator, policy, files } = await queueWith({
      ".agents/paws.yaml": yaml,
      ".agents/closeout.yaml": POLICY,
    });
    await orchestrator.reconcileExecution();
    await waitFor(async () => (await questions(db)).length > 1);
    for (let look = 0; look < 2; look++) {
      await holdForPolicyOutage(db, { repository: REPOSITORY, unreadable: policy, now: 6 });
      await orchestrator.checkPolicyBlocks();
      await orchestrator.reconcileExecution();
    }

    const asked = await questions(db);
    expect(asked.map(({ itemId }) => itemId).sort()).toEqual(["ENG-1", "ENG-2"]);
    for (const { id, body } of asked) {
      expect(body).toContain("Please fix and commit `.agents/paws.yaml` on main");
      expect(body).toContain(policy.message);
      expect((await getQuestion(db, id))?.status).toBe("open");
    }

    files[".agents/paws.yaml"] = "version: 1\n" + AGENTS;
    await orchestrator.checkPolicyBlocks();
    for (const { id } of asked) expect((await getQuestion(db, id))?.status).toBe("cancelled");
    expect(await getPolicyOutage(db, REPOSITORY)).toBeNull();
  });

  test("GitHub not answering keeps the question about a faulty probe", async () => {
    const { db, orchestrator, files, git } = await queueWith({
      ".agents/paws.yaml": "version: 1\n" + AGENTS + "probes: [{ id: x }]\n",
      ".agents/closeout.yaml": POLICY,
    });
    await orchestrator.reconcileExecution();
    await waitFor(async () => (await questions(db)).length > 0);
    const outage = await getPolicyOutage(db, REPOSITORY);

    files[".agents/paws.yaml"] =
      "version: 1\n" + AGENTS + "probes: [{ id: x, probe: gone.ts, summary: Gone, failOn: P1 }]\n";
    git.outage = "GitHub is down";
    await orchestrator.checkPolicyBlocks();
    expect(await getPolicyOutage(db, REPOSITORY)).toEqual(outage);
    expect((await getQuestion(db, outage!.questionId!))?.status).toBe("open");
  });

  test("a Closeout policy with a fault of its own holds the work without a question", async () => {
    const { db, orchestrator } = await queueWith({
      ".agents/paws.yaml": "version: 1\n" + AGENTS,
      ".agents/closeout.yaml": "items: [",
    });
    const outage = await getPolicyOutage(db, REPOSITORY);
    expect(outage).toMatchObject({ path: ".agents/closeout.yaml", questionId: null });
    await orchestrator.reconcileExecution();
    await orchestrator.reconcileExecution();
    await hold(db, "ENG-1", 10, {
      ...BROKEN,
      path: ".agents/paws.yaml",
      message: "Unknown plugin namespace",
    });
    expect(await getPolicyOutage(db, REPOSITORY)).toEqual(outage);
    expect(await questions(db)).toEqual([]);
  });

  test("a question that is already open stays the only one", async () => {
    const db = await queue("ENG-1");
    await insertQueuedItem(db, { id: "ENG-2", sessionKey: "ses-ENG-2", now: 0 });
    await hold(db, "ENG-1");
    const outage = await getPolicyOutage(db, REPOSITORY);
    await hold(db, "ENG-2", 20, { ...BROKEN, path: ".agents/paws.yaml" });
    const asked = await questions(db);
    expect(asked).toHaveLength(1);
    expect((await getQuestion(db, asked[0]!.id))?.status).toBe("open");
    expect(await getPolicyOutage(db, REPOSITORY)).toEqual(outage);
  });

  test("a repair that leaves another fault gets a question about that fault", async () => {
    const { db, orchestrator, files } = await queueWith({
      ".agents/paws.yaml": "version: [",
      ".agents/closeout.yaml": POLICY,
    });
    await orchestrator.reconcileExecution();
    await waitFor(async () => (await questions(db)).length > 1);
    const before = await questions(db);

    files[".agents/paws.yaml"] = "version: 1\n" + AGENTS + "probes: [{ id: x }]\n";
    await orchestrator.checkPolicyBlocks();
    for (const { id } of before) expect((await getQuestion(db, id))?.status).toBe("cancelled");
    const policy = await readMainPolicy("/mirror", main, createFakeGitReader(files));
    if (!("ok" in policy)) throw new Error("The Closeout policy loads");
    await holdForPolicyOutage(db, { repository: REPOSITORY, unreadable: policy, now: Date.now() });
    await orchestrator.reconcileExecution();
    await waitFor(async () => (await questions(db)).length > 3);
    await orchestrator.checkPolicyBlocks();
    const asked = (await questions(db)).filter(({ id }) => !before.some((old) => old.id === id));
    expect(asked).toHaveLength(2);
    for (const { id, body } of asked) {
      expect(body).toContain(policy.message);
      expect((await getQuestion(db, id))?.status).toBe("open");
    }
  });

  test("an item that waits to merge asks when the queued item with the question left", async () => {
    const { db, orchestrator, policy } = await queueWith({
      ".agents/paws.yaml": "version: 1\n" + AGENTS + "probes: [{ id: x }]\n",
      ".agents/closeout.yaml": POLICY,
    });
    await orchestrator.reconcileExecution();
    await waitFor(async () => (await questions(db)).length > 0);
    const [first] = await questions(db);
    await db.transaction((q) => cancelItemQuestionsSteps(q, first!.itemId, Date.now()));
    const other = first!.itemId === "ENG-1" ? "ENG-2" : "ENG-1";
    await beginImplementRun(db, other, 1);
    await enterMergeQueue(db, other, { phase: "merge_queue", baseSha: "b", wipCommit: "h" });
    await hold(db, other, Date.now(), policy);
    await hold(db, other, Date.now(), policy);
    const asked = await questions(db);
    expect(asked).toHaveLength(2);
    const second = asked.find((question) => question.id !== first!.id)!;
    expect(second).toMatchObject({ itemId: other });
    expect((await getQuestion(db, second.id))?.status).toBe("open");
  });

  test("a waiting item keeps its question when another one leaves", async () => {
    const { db, orchestrator } = await queueWith({
      ".agents/paws.yaml": "version: 1\n" + AGENTS + "probes: [{ id: x }]\n",
      ".agents/closeout.yaml": POLICY,
    });
    await orchestrator.reconcileExecution();
    await waitFor(async () => (await questions(db)).length > 0);
    const [first] = await questions(db);
    const other = first!.itemId === "ENG-1" ? "ENG-2" : "ENG-1";
    const outage = (await getPolicyOutage(db, REPOSITORY))!;
    const again = async () =>
      holdForPolicyOutage(db, {
        item: (await getWorkItem(db, other))!,
        repository: REPOSITORY,
        unreadable: { path: outage.path, message: outage.error, main, commit: null },
        now: Date.now(),
      });
    await again();
    expect(await questions(db)).toHaveLength(2);
    await db.transaction((q) => cancelItemQuestionsSteps(q, first!.itemId, Date.now()));
    await again();
    await again();
    const asked = await questions(db);
    expect(asked).toHaveLength(2);
    const second = asked.find((question) => question.id !== first!.id)!;
    expect(second.itemId).toBe(other);
    expect((await getQuestion(db, second.id))?.status).toBe("open");
  });
});

describe("a repository that can't be read for 30 minutes", () => {
  const FOLDER = "local:01J00000000000000000000000";

  async function unanswered(
    repository: { owner: string; repo: string; remoteUrl: string },
    fails: () => RepositoryConfig = () => ({
      vm: { packages: [] },
      kind: "unavailable",
      error: "HTTP 500",
    }),
  ) {
    const { db, close } = await tempStore();
    open.push(close);
    const clock = new FakeClock(1_000_000);
    await insertQueuedItem(db, { id: "queued", sessionKey: "ses-queued", now: clock.now() });
    await bindWorkItemRepository(db, "queued", repository);
    const git = { answers: false, yaml: "version: [" };
    const lines: string[] = [];
    const orchestrator = attachOrchestrator({
      store: db,
      clock,
      jobs: new JobLoop(db, clock),
      outbox: new OutboxDispatcher(db, clock),
      pawsRoot: "/tmp/paws-unanswered-policy-test",
      repositories: [repository],
      codeHostLabel: "Example Host",
      readRepositoryConfig: async (mirror) =>
        git.answers
          ? readMirrorRepositoryConfig(
              mirror,
              createFakeGitReader({ ".agents/paws.yaml": git.yaml }),
            )
          : fails(),
      itemRunners: () => syncSteps(() => null),
      journal: (line) => lines.push(line),
    });
    open.unshift(() => orchestrator.shutdown());
    const internal = orchestrator as unknown as {
      readRepositoryAdmission(item: WorkItemRecord): Promise<void>;
    };
    const look = async () => internal.readRepositoryAdmission((await getWorkItem(db, "queued"))!);
    for (let minute = 0; minute <= 32; minute++) {
      await look();
      clock.advance(60_000);
    }
    return { db, clock, git, lines, orchestrator };
  }

  test("work waits for the code host by its own name, then for the broken file", async () => {
    const { db, clock, git, lines, orchestrator } = await unanswered({
      ...{ owner: "acme", repo: "monorepo", remoteUrl: "https://host.example/acme/monorepo" },
    });
    expect(await getPolicyOutage(db, REPOSITORY)).toMatchObject({
      reason: "no-answer",
      error: "HTTP 500",
      questionId: null,
    });
    await orchestrator.reconcileExecution();
    await waitFor(() => lines.some((line) => line.includes("is waiting for Example Host")));
    expect(lines.join("\n")).not.toContain("GitHub");
    expect(await questions(db)).toEqual([]);

    git.answers = true;
    clock.advance(120_000);
    await orchestrator.checkPolicyBlocks();
    const outage = await getPolicyOutage(db, REPOSITORY);
    expect(outage).toMatchObject({ reason: "unreadable", path: ".agents/paws.yaml" });
    expect(outage?.error).toContain("invalid YAML");
    clock.advance(60_000);
    await orchestrator.reconcileExecution();
    await waitFor(async () => (await questions(db)).length > 0);
    const [question] = await questions(db);
    expect(question?.body).toContain("invalid YAML");
    expect(question?.body).not.toContain("HTTP 500");
    await orchestrator.reconcileExecution();
    await waitFor(() => lines.some((line) => line.includes("has no usable `.agents/paws.yaml`")));

    git.yaml = "version: 1\n" + AGENTS;
    await orchestrator.checkPolicyBlocks();
    expect(await getPolicyOutage(db, REPOSITORY)).toBeNull();
  });

  test("a mirror read that keeps throwing holds the work without a question", async () => {
    const { db, clock, git, orchestrator } = await unanswered(
      { owner: "acme", repo: "monorepo", remoteUrl: "https://host.example/acme/monorepo" },
      () => {
        throw new Error("Git took too long to answer.");
      },
    );
    await orchestrator.reconcileExecution();
    expect(await getPolicyOutage(db, REPOSITORY)).toMatchObject({ reason: "no-answer" });
    expect(await getWorkItem(db, "queued")).toMatchObject({ state: "queued" });
    expect(await questions(db)).toEqual([]);

    git.answers = true;
    git.yaml = "version: 1\n" + AGENTS;
    clock.advance(120_000);
    await orchestrator.checkPolicyBlocks();
    expect(await getPolicyOutage(db, REPOSITORY)).toBeNull();
    expect(await questions(db)).toEqual([]);
  });

  test("work in a folder names no code host", async () => {
    const { db, lines, orchestrator } = await unanswered({
      ...{ owner: FOLDER, repo: "", remoteUrl: "" },
    });
    expect(await getPolicyOutage(db, FOLDER)).toMatchObject({ reason: "folder" });
    await orchestrator.reconcileExecution();
    await waitFor(() => lines.some((line) => line.includes("Paws could not read its copy")));
    expect(lines.join("\n")).not.toMatch(/Example Host|GitHub|code host/);
  });
});

test("an outage saved without a reason gets one with the next read", async () => {
  const db = await queue("ENG-1");
  await seed(db, (q) =>
    q.orm.insert(q.t.closeoutPolicyOutage).values({
      ...{ repository: REPOSITORY, startedAt: 1, error: BROKEN.message },
      ...{ policyPath: BROKEN.path, mainSha: BROKEN.main, changedBySha: BROKEN.commit },
    }),
  );
  expect(await getPolicyOutage(db, REPOSITORY)).toMatchObject({ reason: "unreadable" });
  await holdForPolicyOutage(db, {
    repository: REPOSITORY,
    unreadable: { ...BROKEN, message: "HTTP 500" },
    reason: "no-answer",
    now: 20,
  });
  expect(await getPolicyOutage(db, REPOSITORY)).toMatchObject({
    reason: "no-answer",
    startedAt: 20,
  });
  await hold(db, "ENG-1", 30);
  expect(await getPolicyOutage(db, REPOSITORY)).toMatchObject({
    reason: "unreadable",
    error: BROKEN.message,
    questionItemId: "ENG-1",
  });
});

test("an invalid repository config holds a new start while an existing run stays active", async () => {
  const { db, close } = await tempStore();
  open.push(close);
  const now = Date.now();
  const repository = {
    owner: "acme",
    repo: "monorepo",
    remoteUrl: "https://github.com/acme/monorepo",
  };
  const path = ".agents/paws.yaml";
  const fake = createFakeRepositoryConfigReader({ [REPOSITORY]: "version: [" });
  const lines: string[] = [];
  const orchestrator = attachOrchestrator({
    store: db,
    jobs: new JobLoop(db, systemClock),
    outbox: new OutboxDispatcher(db, systemClock),
    pawsRoot: "/tmp/paws-policy-outage-test",
    repositories: [repository],
    readRepositoryConfig: () => fake.read(REPOSITORY),
    itemRunners: () => syncSteps(() => null),
    journal: (line) => lines.push(line),
  });
  open.unshift(() => orchestrator.shutdown());
  await insertQueuedItem(db, { id: "running", sessionKey: "ses-running", now });
  await bindWorkItemRepository(db, "running", repository);
  await beginImplementRun(db, "running", now);
  const running = await getWorkItem(db, "running");
  await insertQueuedItem(db, { id: "queued", sessionKey: "ses-queued", now });

  const error = (await fake.read(REPOSITORY)).error!;
  await orchestrator.reconcileExecution();
  await waitFor(() =>
    lines.some((line) => line.includes(`has no usable \`${path}\` on main (${error})`)),
  );
  const outage = await getPolicyOutage(db, REPOSITORY);
  expect(error).toContain("invalid YAML");
  expect(outage).toMatchObject({ path, error, questionItemId: "queued" });
  expect(await getWorkItem(db, "queued")).toMatchObject({ state: "queued", currentRunId: null });
  expect(running?.state).toBe("running");
  expect(await getWorkItem(db, "running")).toEqual(running);

  expect(await policyLoads(db, REPOSITORY, now)).toBeNull();
  await hold(db, "running");
  expect(await getPolicyOutage(db, REPOSITORY)).toEqual(outage);
  expect(await questions(db)).toHaveLength(1);
});

test.each([
  ["plugin_settings:\n  stage:unknown:\n    token: marker", "stage:unknown isn't installed"],
  [
    "pipeline: [{use: unknown, with: {key: marker}}]",
    "replace pipeline with items in .agents/closeout.yaml, one for each plugin check.",
  ],
])("%s holds the queued item without logging YAML values", async (yaml, reason) => {
  const { db, close } = await tempStore();
  open.push(close);
  const home = "/tmp/paws-plugin-outage-test";
  const files = { ".agents/paws.yaml": "version: 1\n" + AGENTS + yaml + "\n" };
  const lines: string[] = [];
  const orchestrator = attachOrchestrator({
    store: db,
    jobs: new JobLoop(db, systemClock),
    outbox: new OutboxDispatcher(db, systemClock),
    pawsRoot: home,
    repositories: [
      { owner: "acme", repo: "monorepo", remoteUrl: "https://github.com/acme/monorepo" },
    ],
    readRepositoryConfig: (mirror) =>
      readMirrorRepositoryConfig(mirror, createFakeGitReader(files)),
    itemRunners: () => syncSteps(() => null),
    journal: (line) => lines.push(line),
  });
  open.unshift(() => orchestrator.shutdown());
  await insertQueuedItem(db, { id: "queued", sessionKey: "ses-queued", now: Date.now() });
  await orchestrator.reconcileExecution();
  await waitFor(() => lines.some((line) => line.includes(reason)));
  await waitFor(async () => (await questions(db)).length > 0);
  const [question] = await questions(db);
  for (let look = 0; look < 2; look++) {
    await orchestrator.checkPolicyBlocks();
    await orchestrator.reconcileExecution();
  }
  expect((await getQuestion(db, question!.id))?.status).toBe("open");
  expect(await questions(db)).toHaveLength(1);
  expect(await getWorkItem(db, "queued")).toMatchObject({ state: "queued", currentRunId: null });
  expect(
    JSON.stringify([lines, await getPolicyOutage(db, REPOSITORY), await questions(db)]),
  ).not.toContain("marker");

  files[".agents/paws.yaml"] = "version: 1\n" + AGENTS;
  await orchestrator.checkPolicyBlocks();
  expect((await getQuestion(db, question!.id))?.status).toBe("cancelled");
  expect(await getPolicyOutage(db, REPOSITORY)).toBeNull();
});
