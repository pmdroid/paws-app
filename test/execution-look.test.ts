import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  infraUsageSteps,
  repairExecutionsSteps,
  retryExecutionSteps,
  runnerPayerSteps,
  saveIssueVmSpendSettingsSteps,
} from "../src/db";
import {
  handleIssueVmListRequest,
  issueVmPlacementSteps,
  issueVmSpendSteps,
} from "../src/issue-vm";
import { issueVmMemberSpendSteps } from "../src/issue-vm/spend";
import { HelperFencedError } from "../src/runner-helpers";
import { setJournalSink } from "../src/journal";
import type { WorkspacePrincipal } from "../src/workspace";
import { COMMIT, KEY, lookWorld, PROVIDER, type LookWorld } from "./execution-look-world";
import { inferenceModels } from "./inference-catalogue";
import { seed } from "./pglite-fixtures";
import { waitFor } from "./wait-for";
import { listing } from "./vm-providers";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});
async function world(...given: Parameters<typeof lookWorld>) {
  const at = await lookWorld(...given);
  closers.push(
    at.close,
    setJournalSink(() => undefined),
  );
  return at;
}
const created = (at: LookWorld) => at.provider.calls.filter(({ op }) => op === "create").length;
const gone = async (at: LookWorld) => {
  expect(at.provider.vms.size).toBe(0);
  for (const { state } of await at.vms()) expect(["deleted", "failed"]).toContain(state);
};

test("an execution gets a machine, its agent answers, and the machine is deleted", async () => {
  const at = await world();
  const id = await at.start("a");
  await at.pass();
  expect(await at.read(id)).toMatchObject({
    state: "waiting",
    reason: "Waiting for its virtual machine to be created",
  });
  expect(created(at)).toBe(0);
  const dispatchId = await at.sent(id);
  const { row, command } = await at.commandOf(dispatchId);
  expect(row).toMatchObject({ executionId: id, sessionId: null, purpose: "look" });
  expect(command).toMatchObject({
    account: { accountId: at.keyAccount },
    look: { commit: COMMIT, minutes: 20 },
  });
  expect((await at.helpers.commands(row.runnerId)).map(({ payload }) => payload.id)).toEqual([
    dispatchId,
  ]);
  const poll = new Request("https://paws.test/v1/helper-commands");
  const sent = await (await at.helpers.fetch(poll, row.runnerId))!.json();
  const [{ credential }] = (sent as { commands: [{ credential: { files: { data: string }[] } }] })
    .commands;
  expect(atob(credential.files[0]!.data)).toContain(KEY);
  await at.helpers.acknowledge(row.runnerId, dispatchId);
  expect(await at.helpers.commands(row.runnerId)).toEqual([]);
  await at.answer(dispatchId);
  expect(await at.read(id)).toMatchObject({
    state: "done",
    result: { answer: { why: "A leak." }, commands: ["bun test"], commit: COMMIT },
  });
  await at.sweep();
  await gone(at);
  expect(await at.vms()).toMatchObject([{ state: "deleted", executionId: id, itemId: null }]);
  expect(created(at)).toBe(1);
});

describe("one machine for one execution", () => {
  test("with two control planes that do everything at once", async () => {
    const at = await world();
    const id = await at.start("a");
    const other = at.controlPlane();
    closers.push(() => other.stop());
    for (let round = 0; round < 5 && !(await at.read(id)).dispatchId; round += 1) {
      await Promise.all([at.pass("one"), at.pass("two")]);
      await Promise.all([at.machines(), other()]);
      await at.later(10_000);
    }
    expect((await at.read(id)).state).toBe("away");
    expect(await at.vms()).toHaveLength(1);
    expect(created(at)).toBe(1);
    const commands = await at.db.run((q) => q.all(q.orm.select().from(q.t.runnerHelper)));
    expect(commands).toHaveLength(1);
  });

  test("when a control plane dies after each step", async () => {
    const at = await world();
    const id = await at.start("a");
    const dies = async (run: typeof at.kind.run) => {
      const reached = Promise.withResolvers<void>();
      const never = new Promise<never>(() => undefined);
      void at.pass("dead", async (...given) => {
        await run(...given);
        reached.resolve();
        return never;
      });
      await reached.promise;
      await at.later(MINUTE);
      await at.db.run((q) => repairExecutionsSteps(q, at.now()));
    };
    await dies(at.kind.run);
    expect(await at.vms()).toHaveLength(1);
    await at.pass("two");
    await at.machines();
    await at.later(10_000);
    await dies(at.kind.run);
    /* Why: The command was saved with the state, so the new control plane only waits for its answer. */
    const { state, dispatchId } = await at.read(id);
    expect(state).toBe("away");
    await at.pass("two");
    expect(await at.read(id)).toMatchObject({ state: "away", dispatchId });
    await at.answer(dispatchId!);
    expect((await at.read(id)).state).toBe("done");
    expect(created(at)).toBe(1);
  });

  test("a control plane that lost the execution saves no machine", async () => {
    const at = await world();
    const id = await at.start("a");
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const slow = at.pass("slow", async (...given) => {
      reached.resolve();
      await release.promise;
      return at.kind.run(...given);
    });
    await reached.promise;
    await at.stop(id);
    release.resolve();
    await slow;
    expect(await at.vms()).toEqual([]);
    expect((await at.read(id)).state).toBe("cancelled");
  });

  test("a lost reply after the machine was made: nobody makes a second one, and the first is deleted", async () => {
    const at = await world();
    const id = await at.start("a");
    await at.pass();
    at.provider.aroundNext("create", async (run) => {
      await run();
      throw new Error("The connection was closed");
    });
    await at.machines();
    await at.later(10_000);
    await at.pass();
    expect(await at.read(id)).toMatchObject({
      state: "failed",
      reason: "The virtual machine didn't start. The connection was closed",
    });
    await at.sweep();
    await gone(at);
    expect(created(at)).toBe(1);
  });

  test("a control plane that stops while it makes the machine: the next one finds the same machine", async () => {
    const at = await world({ boots: false });
    const id = await at.start("a");
    await at.pass();
    const old = at.controlPlane();
    const made = Promise.withResolvers<void>();
    at.provider.aroundNext("create", async (run) => {
      await run();
      made.resolve();
      return new Promise(() => undefined);
    });
    void old();
    await made.promise;
    await old.stop();
    const [vm] = await at.vms();
    expect(vm!.state).toBe("unknown");
    await at.boot(vm!.id);
    const dispatchId = await at.sent(id);
    await at.answer(dispatchId);
    expect((await at.read(id)).state).toBe("done");
    expect(created(at)).toBe(1);
    await at.sweep();
    await gone(at);
  });

  test("a provider that can't say whether it made the machine: the execution ends unclear", async () => {
    const at = await world({ boots: false });
    const id = await at.start("a");
    await at.pass();
    const old = at.controlPlane();
    const asked = Promise.withResolvers<void>();
    at.provider.aroundNext("create", async () => {
      asked.resolve();
      return new Promise(() => undefined);
    });
    void old();
    await asked.promise;
    await old.stop();
    const silent = () => Promise.reject(new Error("503"));
    for (let minute = 0; minute < 11; minute += 1) {
      at.provider.aroundNext("reconcile", silent);
      await at.machines();
      await at.pass();
      expect((await at.read(id)).state).toBe(minute < 10 ? "waiting" : "unclear");
      await at.later(MINUTE);
    }
    expect((await at.read(id)).reason).toBe(
      `${PROVIDER} doesn't say whether the virtual machine exists.`,
    );
    expect(await at.vms()).toHaveLength(1);
    expect(created(at)).toBe(1);
  });
});

describe("Stop", () => {
  test("before a provider was asked: nobody asks one", async () => {
    const at = await world();
    const id = await at.start("a");
    await at.pass();
    await at.stop(id);
    await at.sweep();
    expect(created(at)).toBe(0);
    expect((await at.vms())[0]!.state).toBe("deleted");
  });

  test("while the machine is being made: it is deleted once it exists", async () => {
    const at = await world();
    const id = await at.start("a");
    await at.pass();
    const asked = Promise.withResolvers<void>();
    const answers = Promise.withResolvers<void>();
    at.provider.aroundNext("create", async (run) => {
      asked.resolve();
      await answers.promise;
      return run();
    });
    const making = at.machines();
    await asked.promise;
    await at.stop(id);
    expect((await at.read(id)).state).toBe("cancelled");
    expect((await at.vmOf(id))!.releasedAt).not.toBeNull();
    answers.resolve();
    await making;
    expect(at.provider.vms.size).toBe(1);
    await at.sweep(3);
    await gone(at);
    expect(created(at)).toBe(1);
  });

  test("a provider that makes the machine after the delete: it is deleted once more", async () => {
    const at = await world({ boots: false });
    const id = await at.start("a");
    await at.pass();
    const asked = Promise.withResolvers<void>();
    const answers = Promise.withResolvers<void>();
    at.provider.aroundNext("create", async (run) => {
      asked.resolve();
      await answers.promise;
      return run();
    });
    const old = at.controlPlane();
    void old();
    await asked.promise;
    await old.stop();
    await at.stop(id);
    await at.sweep(4);
    expect((await at.vmOf(id))!.state).toMatch(/deleted|failed/);
    expect((await at.vmOf(id))!.deletedAt).not.toBeNull();

    answers.resolve();
    await waitFor(async () => (await at.vmOf(id))!.state === "deleting");
    expect(at.provider.vms.size).toBe(1);
    await at.sweep();
    await gone(at);
  });

  test.each([
    ["failed", false],
    ["deleting", true],
  ] as const)(
    "a provider that makes the %s machine while its delete is on its way: it is deleted once more",
    async (state, retireInsteadOfSleep) => {
      const at = await world({ boots: false });
      Object.assign(at.driver, { retireInsteadOfSleep });
      const id = await at.start("a");
      await at.pass();
      const asked = Promise.withResolvers<void>();
      const answers = Promise.withResolvers<void>();
      at.provider.aroundNext("create", async (run) => {
        asked.resolve();
        await answers.promise;
        return run();
      });
      const deletes = Promise.withResolvers<void>();
      const deleted = Promise.withResolvers<void>();
      at.provider.aroundNext("delete", async (run) => {
        const came = await run();
        deletes.resolve();
        await deleted.promise;
        return came;
      });
      const old = at.controlPlane();
      void old();
      await asked.promise;
      await old.stop();
      await at.stop(id);
      const sweeping = at.sweep(4);
      await deletes.promise;
      const { generation } = (await at.vmOf(id))!;
      expect((await at.vmOf(id))!.state).toBe(state);
      answers.resolve();
      await waitFor(async () => (await at.vmOf(id))!.generation > generation);
      expect(at.provider.vms.size).toBe(1);
      deleted.resolve();
      await sweeping;
      await at.sweep(2);
      await gone(at);
    },
  );

  test("while the agent works: the runner is told to stop, its late answer is refused, and the machine goes", async () => {
    const at = await world();
    const id = await at.start("a");
    const dispatchId = await at.sent(id);
    const { runnerId } = (await at.commandOf(dispatchId)).row;
    await at.stop(id);
    expect(await at.helpers.commands(runnerId)).toEqual([]);
    const lease = new Request(`https://paws.test/v1/helper-commands/${dispatchId}/lease`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect((await at.helpers.fetch(lease, runnerId))!.status).toBe(409);
    await expect(at.answer(dispatchId)).rejects.toBeInstanceOf(HelperFencedError);
    expect(await at.read(id)).toMatchObject({ state: "cancelled", result: null });
    await at.sweep();
    await gone(at);
    await expect(at.answer(dispatchId)).rejects.toThrow();
    expect((await at.read(id)).state).toBe("cancelled");
  });

  test("the tokens of an agent that was stopped are recorded once, and nothing else of its answer", async () => {
    const at = await world();
    const id = await at.start("a");
    const dispatchId = await at.sent(id);
    await at.stop(id);
    const usage = { tokens: { input: 900, output: 100, total: 1_000 } };
    const spent = () => at.db.run((q) => q.all(q.orm.select().from(q.t.agentUsage)));
    for (const tokens of [usage, usage, { tokens: { ...usage.tokens, total: 9_000 } }])
      await expect(at.answer(dispatchId, { usage: tokens })).rejects.toBeInstanceOf(
        HelperFencedError,
      );
    expect(await spent()).toMatchObject([
      { commandId: dispatchId, workspaceId: at.workspaceId, inputTokens: 900, outputTokens: 100 },
    ]);
    expect(await at.read(id)).toMatchObject({ state: "cancelled", result: null });
  });

  test("Stop and the answer at once: only one of them counts", async () => {
    const at = await world();
    const id = await at.start("a");
    const dispatchId = await at.sent(id);
    const [stopped, answered] = await Promise.allSettled([at.stop(id), at.answer(dispatchId)]);
    const { state, result } = await at.read(id);
    if (state === "done") {
      expect(answered.status).toBe("fulfilled");
      expect(stopped).toMatchObject({ value: null });
    } else {
      expect({ state, result }).toEqual({ state: "cancelled", result: null });
      expect(answered.status).toBe("rejected");
    }
    await at.sweep();
    await gone(at);
  });
});

describe("the end of a job", () => {
  test("the same answer twice is taken once, and another one is refused", async () => {
    const at = await world();
    const id = await at.start("a");
    const dispatchId = await at.sent(id);
    expect(await at.answer(dispatchId)).toEqual({ duplicate: false });
    expect(await at.answer(dispatchId)).toEqual({ duplicate: true });
    const other = { answer: { why: "Other." }, commands: [], commit: COMMIT };
    await expect(at.answer(dispatchId, { look: other })).rejects.toBeInstanceOf(HelperFencedError);
    expect((await at.read(id)).result).toMatchObject({ answer: { why: "A leak." } });
  });

  test("an answer with characters that the database can't keep counts all the same", async () => {
    const at = await world();
    const id = await at.start("a");
    const dispatchId = await at.sent(id);
    const answer = { why: "A \0 in the file." };
    const look = { answer, commands: ["echo \u{1F408}".slice(0, -1)], commit: COMMIT };
    expect(await at.answer(dispatchId, { look })).toEqual({ duplicate: false });
    expect(await at.answer(dispatchId, { look })).toEqual({ duplicate: true });
    expect(await at.read(id)).toMatchObject({
      state: "done",
      result: { answer: { why: "A  in the file." }, commands: ["echo \uFFFD"] },
    });
  });

  test("an answer about another commit is refused", async () => {
    const at = await world();
    const id = await at.start("a");
    const dispatchId = await at.sent(id);
    const look = { answer: { why: "x" }, commands: [], commit: "b".repeat(40) };
    await expect(at.answer(dispatchId, { look })).rejects.toThrow("commit does not match");
    expect((await at.read(id)).state).toBe("away");
  });

  test("a runner that failed gives its reason without secrets, and the machine goes", async () => {
    const at = await world();
    const id = await at.start("a");
    const dispatchId = await at.sent(id);
    const token = `ghp_${"a".repeat(36)}`;
    await at.answer(dispatchId, {
      look: undefined,
      errorMessage: `The runner restarted with ${token}`,
    });
    const { state, reason } = await at.read(id);
    expect(state).toBe("failed");
    expect(reason).toStartWith("The runner restarted with ");
    expect(reason).not.toContain(token);
    await at.sweep();
    await gone(at);
  });

  test("a runner that is silent: the time limit ends the execution and the machine", async () => {
    const at = await world();
    const id = await at.start("a");
    await at.sent(id);
    const { deadlineAt } = await at.read(id);
    expect(deadlineAt! - at.now()).toBeGreaterThan(20 * MINUTE);
    at.clock.advance(deadlineAt! - at.now() + 1);
    await at.pass();
    expect((await at.read(id)).state).toBe("failed");
    await at.sweep();
    await gone(at);
  });

  test("Retry is a new execution with a new machine", async () => {
    const at = await world();
    const id = await at.start("a");
    await at.answer(await at.sent(id));
    await at.sweep();
    const again = await at.db.transaction((q) => retryExecutionSteps(q, id, at.userId, at.now()));
    await at.sent(again);
    expect((await at.vms()).map(({ executionId }) => executionId).sort()).toEqual(
      [id, again].sort(),
    );
    expect(created(at)).toBe(2);
  });

  test("a runner that is too old, or says nothing, gets no job", async () => {
    const old = await world({ runner: "0.1.156" });
    const id = await old.start("a");
    await old.pass();
    await old.machines();
    await old.later(10_000);
    await old.pass();
    expect(await old.read(id)).toMatchObject({
      state: "failed",
      reason: "The runner of the new virtual machine is too old for this step.",
    });
    await old.sweep();
    await gone(old);

    const silent = await world({ runner: null });
    const waits = await silent.start("a");
    await silent.pass();
    await silent.machines();
    await silent.later(10_000);
    await silent.pass();
    expect((await silent.read(waits)).state).toBe("waiting");
    await silent.later(16 * MINUTE);
    await silent.pass();
    expect((await silent.read(waits)).state).toBe("failed");
    await silent.sweep();
    await gone(silent);
  });
});

describe("limits and costs", () => {
  test("two machines at once in a workspace, and the third waits for a place", async () => {
    const at = await world();
    const ids = await Promise.all(["a", "b", "c", "d"].map((key) => at.start(key)));
    await Promise.all(ids.map((_, index) => at.pass(`plane-${index}`)));
    expect(await at.vms()).toHaveLength(2);
    const waiting = await Promise.all(ids.map((id) => at.read(id)));
    expect(waiting.map(({ state }) => state)).toEqual(ids.map(() => "waiting"));
    const full = "Waiting for a virtual machine: 2 of 2 run now";
    expect(waiting.filter(({ reason }) => reason === full)).toHaveLength(2);

    const first = (await at.vms())[0]!.executionId!;
    await at.answer(await at.sent(first));
    await at.sweep();
    await at.later(MINUTE);
    for (const _ of ids) await at.pass();
    expect(await at.vms()).toHaveLength(3);
  });

  test("ten machines a day, and the eleventh waits for the next day without an error", async () => {
    const at = await world();
    await seed(at.db, (q) =>
      q.orm.insert(q.t.execution).values(
        Array.from({ length: 10 }, (_, index) => ({
          ...{ id: `old-${index}`, workspaceId: at.workspaceId, kind: "look", key: `old-${index}` },
          ...{ number: 1, input: {}, changes: false, limitMs: MINUTE, state: "done" as const },
          ...{ createdAt: at.now(), endedAt: at.now(), result: { value: 1 } },
        })),
      ),
    );
    await seed(at.db, (q) =>
      q.orm.insert(q.t.issueVm).values(
        Array.from({ length: 10 }, (_, index) => ({
          ...{ id: `vm-${index}`, workspaceId: at.workspaceId, executionId: `old-${index}` },
          ...{ memberUserId: at.userId, provider: PROVIDER, state: "deleted" as const },
          ...{ createdAt: at.now(), stateAt: at.now(), wantAt: at.now(), deletedAt: at.now() },
        })),
      ),
    );
    const id = await at.start("a");
    await at.pass();
    expect(await at.read(id)).toMatchObject({
      state: "waiting",
      errors: 0,
      reason: "Waiting for tomorrow: workflows started 10 virtual machines today",
    });
    await at.later(24 * HOUR);
    await at.pass();
    expect(await at.vmOf(id)).toBeDefined();
  });

  test("the workspace pays, and a member's own limit doesn't count", async () => {
    const at = await world();
    const limits = (monthlyLimitUsd: number, memberMonthlyLimitUsd: number) =>
      at.db.transaction((q) =>
        saveIssueVmSpendSettingsSteps(q, {
          ...{ workspaceId: at.workspaceId, defaultLimitUsd: 50 },
          changes: { monthlyLimitUsd, memberMonthlyLimitUsd },
          ...{ now: at.now(), updatedBy: at.userId },
        }),
      );
    await limits(50, 0);
    const id = await at.start("a");
    const dispatchId = await at.sent(id);
    const { runnerId } = (await at.commandOf(dispatchId)).row;
    expect(await at.db.run((q) => runnerPayerSteps(q, runnerId))).toBe("workspace");
    await at.later(HOUR);

    const spent = (memberUserId?: string) =>
      at.db.run(function* (q) {
        const of = { workspaceId: at.workspaceId, at: at.now() };
        return memberUserId
          ? yield* issueVmMemberSpendSteps(q, { ...of, memberUserId })
          : yield* issueVmSpendSteps(q, of);
      });
    expect((await spent()).spentUsd).toBeGreaterThan(0);
    expect((await spent(at.userId)).spentUsd).toBe(0);
    const { vms } = await at.db.run((q) => infraUsageSteps(q, at.now() - 24 * HOUR, at.now()));
    expect(vms).toMatchObject([
      { itemId: null, ownerUserId: null, memberUserId: at.userId, provider: PROVIDER },
    ]);

    await limits(0, 50);
    const next = await at.start("b");
    while (await at.pass());
    expect(await at.vmOf(next)).toBeUndefined();
    expect((await at.read(next)).state).toBe("waiting");
    expect((await at.read(next)).reason).toContain("limit");
  });

  test("a workspace without a key for the agent makes no machine", async () => {
    const at = await world({ key: false });
    const id = await at.start("a");
    await at.pass();
    expect(await at.read(id)).toMatchObject({
      state: "failed",
      reason: "The workspace has no API key that claude can work with. An admin can add one.",
    });
    expect(await at.vms()).toEqual([]);
  });

  test("a repository that allows other providers only, or has an unreadable file, makes no machine", async () => {
    const at = await world();
    at.wanted.repository = {
      ...at.wanted.repository,
      read: () => ({ packages: [], providers: ["other-cloud"] }),
    };
    const id = await at.start("a");
    await at.pass();
    expect((await at.read(id)).reason).toContain("other-cloud isn't installed");
    at.wanted.repository = {
      ...at.wanted.repository,
      read: () => ({ packages: [], error: "`.agents/paws.yaml` could not be read" }),
    };
    await at.later(MINUTE);
    await at.pass();
    expect((await at.read(id)).reason).toContain("`.agents/paws.yaml` could not be read");
    expect(await at.vms()).toEqual([]);

    at.wanted.repository = {
      ...at.wanted.repository,
      read: () => ({ packages: [], providers: [PROVIDER] }),
    };
    await at.later(MINUTE);
    await at.pass();
    expect((await at.vmOf(id))?.spec?.providers).toEqual([PROVIDER]);
  });

  test("the database refuses a second machine, also after the first was deleted", async () => {
    const at = await world();
    const id = await at.start("a");
    await at.answer(await at.sent(id));
    await at.sweep();
    const [vm] = await at.db.run((q) =>
      q.all(q.orm.select().from(q.t.issueVm).where(eq(q.t.issueVm.executionId, id))),
    );
    const copy = (more: object) =>
      seed(at.db, (q) =>
        q.orm.insert(q.t.issueVm).values({ ...vm!, id: "second", runnerId: null, ...more }),
      );
    await expect(copy({})).rejects.toThrow();
    await expect(copy({ executionId: null })).rejects.toThrow();
  });
});

test("an admin sees the machine in the list, without an issue, and nobody sees it as their own", async () => {
  const at = await world();
  const id = await at.start("a", { input: { run: "r", step: "look" } });
  await at.sent(id);
  const listed = async (role: "admin" | "member", query = "") => {
    const response = await handleIssueVmListRequest(
      new Request(`https://paws.test/api/runners/issue-vms${query}`),
      at.db,
      { workspaceId: at.workspaceId, userId: at.userId, role } as WorkspacePrincipal,
      [],
    );
    return ((await response.json()) as { vms: object[] }).vms;
  };
  expect(await listed("admin")).toMatchObject([
    { identifier: null, title: "look", state: "awake", own: true },
  ]);
  expect(await listed("admin", "?own=1")).toEqual([]);
  expect(await listed("member")).toEqual([]);
});

test("another provider's key works through a route", async () => {
  const at = await world({ provider: "north", model: "north-large" });
  const early = await at.start("early");
  await at.pass();
  expect(await at.read(early)).toMatchObject({ state: "failed" });
  expect((await at.read(early)).reason).toContain("no list of North's models yet");
  expect(await at.vms()).toEqual([]);
  await seed(at.db, inferenceModels("north", { model: "north-large" }));
  const id = await at.start("a");
  const { command } = await at.commandOf(await at.sent(id));
  expect(command).toMatchObject({
    profile: { agent: "claude", model: "north-large" },
    account: { accountId: at.keyAccount, route: { provider: "north", model: "north-large" } },
  });
  const poll = new Request("https://paws.test/v1/helper-commands");
  const sent = await (await at.helpers.fetch(poll, command.runnerId as string))!.json();
  expect(sent).toMatchObject({ commands: [{ credential: { files: [{}] } }] });
});

test("the machine of an execution takes no issue's work", async () => {
  const at = await world();
  await at.sent(await at.start("a"));
  const [vm] = await at.vms();
  await at.queue("PAS-1");
  const placed = await at.db.transaction((q) =>
    issueVmPlacementSteps(q, {
      ...{ workspaceId: at.workspaceId, memberUserId: at.userId, itemId: "PAS-1" },
      ...{ repository: listing(PROVIDER), providers: [PROVIDER], now: at.now() },
    }),
  );
  expect(placed).not.toEqual({ runnerId: vm!.runnerId });
});
