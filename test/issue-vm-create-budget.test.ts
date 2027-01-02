import { fakeBoatAdapter } from "./fake-boat-plugin";
import { createExeDevVmPlugin } from "../packages/plugin-exe-dev/src/plugin";
import { testOwnVms } from "./vm-providers";
import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { IssueVm } from "../src/db";
import {
  createIssueVmDrivers,
  createIssueVmLifecycle,
  issueVmName,
  itemIssueVmAttemptsSteps,
  requestIssueVmAwakeSteps,
  type IssueVmDriver,
  type IssueVmLifecycle,
} from "../src/issue-vm";
import { setJournalSink } from "../src/journal";
import {
  BootstrapError,
  createFakeBoat,
  createFakeBootstrap,
  type RunnerBootstrap,
  type FakeBootstrap,
} from "../src/provisioning";
import type { VmWords } from "../src/plugins";
import { createFakeExeDev } from "./fake-exe-dev";
import { seed, withoutForeignKeys } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const MINUTE = 60_000;
const closers: (() => Promise<void>)[] = [];
const restores: (() => void)[] = [];
afterEach(async () => {
  for (const restore of restores.splice(0)) restore();
  for (const close of closers.splice(0)) await close();
});

type Step = Exclude<keyof RunnerBootstrap, "runnerVersion">;
type Hook = (step: Step) => void | Promise<void>;

type Provider = "exe-dev" | "boat";

async function world(
  options: {
    packages?: string[];
    installPolls?: number;
    provider?: Provider;
    words?: VmWords;
  } = {},
) {
  const provider = options.provider ?? "exe-dev";
  const { db, close } = await tempStore();
  closers.push(close);
  await withoutForeignKeys(db);
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id: "ada", linearUserId: "lin-ada", name: "Ada", email: "ada@example.test" }),
    (q) =>
      q.orm.insert(q.t.workspaceMember).values({
        workspaceId: "acme",
        userId: "ada",
        role: "member",
        source: "manual",
        active: 1,
        checkedAt: 0,
      }),
  );
  let now = 1_000_000;
  const sleeps: number[] = [];
  const clock = {
    now: () => now,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      now += ms;
    },
  };
  const fake = createFakeBootstrap({ installPolls: options.installPolls ?? 2 });
  const hooks: Hook[] = [];
  const bootstrap = Object.fromEntries(
    (Object.keys(fake) as (keyof FakeBootstrap)[]).map((key) => {
      const value = fake[key];
      if (typeof value !== "function" || key === "fail" || key === "scriptInstallStatus")
        return [key, value];
      return [
        key,
        async (...args: unknown[]) => {
          for (const hook of hooks) await hook(key as Step);
          return (value as (...given: unknown[]) => unknown)(...args);
        },
      ];
    }),
  ) as unknown as RunnerBootstrap;
  const exeDev = createFakeExeDev();
  const own = testOwnVms({
    exeDev: createExeDevVmPlugin(exeDev, () => false).adapter,
    boat: fakeBoatAdapter(createFakeBoat()),
  });
  const drivers = createIssueVmDrivers(db, undefined, {
    ...own,
    remoteVms: own.remoteVms.map((vm) => ({ ...vm, words: options.words })),
    readToken: () => "fake-key",
    bootstrap: async () => bootstrap,
    clock,
    now: clock.now,
  });
  let created: Promise<unknown> = Promise.resolve();
  const driver: IssueVmDriver = {
    ...drivers[provider]!,
    create(id, call) {
      const running = drivers[provider]!.create(id, call);
      created = running.then(
        () => null,
        (error: unknown) => error,
      );
      return running;
    },
  };
  const lifecycle = (deadlineMs = 15 * MINUTE) =>
    createIssueVmLifecycle(db, {
      drivers: { [provider]: driver },
      now: clock.now,
      deadlineMs: { create: deadlineMs },
    });
  const readiness = await db.transaction((q) =>
    requestIssueVmAwakeSteps(q, {
      workspaceId: "acme",
      itemId: "item-1",
      memberUserId: "ada",
      provider,
      spec: {
        vcpus: 2,
        memoryGb: 4,
        diskGb: null,
        packages: options.packages ?? [],
      },
      now: clock.now(),
    }),
  );
  if (!readiness.ok) throw new Error(`refused: ${JSON.stringify(readiness)}`);
  const id = readiness.vm.id;
  const name = issueVmName(id, provider);
  return {
    db,
    id,
    name,
    fake,
    exeDev,
    clock,
    sleeps,
    lifecycle,
    on: (hook: Hook) => void hooks.push(hook),
    finished: () => created,
    row: async () =>
      (
        await db.run((q) => q.all(q.orm.select().from(q.t.issueVm).where(eq(q.t.issueVm.id, id))))
      )[0] as IssueVm,
    attempt: async () => (await db.run((q) => itemIssueVmAttemptsSteps(q, "item-1")))[0]!,
    enrollments: () => db.run((q) => q.all(q.orm.select().from(q.t.runnerEnrollment))),
    steps: () => fake.calls.map((call) => call.step),
  };
}

function scriptPackages(
  subject: Awaited<ReturnType<typeof world>>,
  polls: number,
  onPoll?: (count: number) => void,
) {
  subject.exeDev.scriptExec(subject.name, /setsid nohup/, { exitCode: 0 });
  let count = 0;
  subject.exeDev.scriptExec(subject.name, /paws-iv-packages\.exit \]/, () => {
    count += 1;
    onPoll?.(count);
    return { exitCode: 0, stdout: count >= polls ? "exited 0\n" : "running\n" };
  });
}

function journalLines() {
  const lines: string[] = [];
  restores.push(setJournalSink((line) => void lines.push(line)));
  return lines;
}

test("a create that finishes in time enrolls, starts the runner and records it once", async () => {
  const subject = await world({ packages: ["libc6-dev"] });
  scriptPackages(subject, 3);
  await subject.lifecycle().sweep();
  expect(await subject.finished()).toBeNull();
  expect(subject.steps()).toEqual([
    "startInstall",
    "installStatus",
    "installStatus",
    "installStatus",
    "stageToken",
    "joinNetwork",
    "enroll",
    "startRunner",
  ]);
  expect(await subject.row()).toMatchObject({
    state: "awake",
    runnerId: `runner-${subject.name}`,
    failure: null,
  });
  expect(subject.fake.tokens).toHaveLength(2);
});

test("stopping during the package install starts no runner install and mints no token", async () => {
  const subject = await world({ packages: ["libc6-dev"] });
  let lifecycle: IssueVmLifecycle | undefined;
  let stopped: Promise<void> | undefined;
  scriptPackages(subject, 100, (count) => {
    if (count === 2) stopped = lifecycle!.stop();
  });
  lifecycle = subject.lifecycle();
  await lifecycle.sweep();
  expect(await subject.finished()).toBeInstanceOf(Error);
  await stopped;
  expect(subject.steps()).toEqual([]);
  expect(await subject.enrollments()).toHaveLength(0);
  expect(await subject.row()).toMatchObject({ state: "unknown", runnerId: null });
});

test("stopping during the runner install requests no second token and never enrolls", async () => {
  const subject = await world({ installPolls: 100 });
  const lines = journalLines();
  let lifecycle: IssueVmLifecycle | undefined;
  let stopped: Promise<void> | undefined;
  let polls = 0;
  subject.on((step) => {
    if (step === "installStatus" && (polls += 1) === 2) stopped = lifecycle!.stop();
  });
  lifecycle = subject.lifecycle();
  await lifecycle.sweep();
  expect(await subject.finished()).toBeInstanceOf(Error);
  await stopped;
  expect(subject.steps()).toEqual(["startInstall", "installStatus", "installStatus"]);
  expect(await subject.enrollments()).toHaveLength(1);
  expect(await subject.row()).toMatchObject({ state: "unknown", runnerId: null });
  expect(lines.some((line) => line.includes(`issue_vm_result_ignored vm=${subject.id}`))).toBe(
    true,
  );

  await subject.lifecycle().sweep();
  expect(await subject.row()).toMatchObject({
    state: "failed",
    runnerId: null,
    failure: "Paws stopped during create",
  });
  expect(subject.steps()).toEqual(["startInstall", "installStatus", "installStatus"]);
});

test("stopping while the runner enrolls does not start it or record it", async () => {
  const subject = await world();
  let lifecycle: IssueVmLifecycle | undefined;
  let stopped: Promise<void> | undefined;
  subject.on((step) => {
    if (step === "enroll") stopped = lifecycle!.stop();
  });
  lifecycle = subject.lifecycle();
  await lifecycle.sweep();
  expect(await subject.finished()).toBeInstanceOf(Error);
  await stopped;
  expect(subject.steps()).not.toContain("startRunner");
  expect(subject.steps().at(-1)).toBe("enroll");
  expect(await subject.row()).toMatchObject({ state: "unknown", runnerId: null });
});

test("a create whose generation was taken over does not start or attach its runner", async () => {
  const subject = await world();
  const bump = () =>
    seed(subject.db, (q) =>
      q.orm.update(q.t.issueVm).set({ generation: 99 }).where(eq(q.t.issueVm.id, subject.id)),
    );
  subject.on(async (step) => {
    if (step === "enroll") await bump();
  });
  await subject.lifecycle().sweep();
  const error = await subject.finished();
  expect(String(error)).toContain("is no longer being created by generation");
  expect(subject.steps()).not.toContain("startRunner");
  expect((await subject.row()).runnerId).toBeNull();
});

test("a late enrollment answer cannot attach its runner after the generation moved on", async () => {
  const subject = await world();
  subject.on(async (step) => {
    if (step === "startRunner")
      await seed(subject.db, (q) =>
        q.orm.update(q.t.issueVm).set({ generation: 99 }).where(eq(q.t.issueVm.id, subject.id)),
      );
  });
  await subject.lifecycle().sweep();
  expect(String(await subject.finished())).toContain("is no longer being created by generation");
  expect((await subject.row()).runnerId).toBeNull();
});

test("time spent installing packages comes out of the runner install budget", async () => {
  const subject = await world({ packages: ["libc6-dev"], installPolls: 100_000 });
  scriptPackages(subject, 300);
  const started = subject.clock.now();
  await subject.lifecycle().sweep();
  const error = await subject.finished();
  expect(String(error)).toContain("runner install timed out");
  expect(subject.clock.now() - started).toBeLessThanOrEqual(15 * MINUTE + 2_000);
  const polls = subject.steps().filter((step) => step === "installStatus").length;
  expect(polls).toBeGreaterThan(250);
  expect(polls).toBeLessThan(310);
  expect(subject.steps()).not.toContain("stageToken");
  expect(await subject.row()).toMatchObject({
    state: "failed",
    runnerId: null,
    failure: `${subject.name}: runner install timed out`,
  });
  expect(await subject.attempt()).toMatchObject({ state: "failed", timedOut: true });
});

test("a VM that took too long fails with the words of its provider", async () => {
  const line = "The VM at Boat was not ready in time";
  const stages = { installing_runner: "Boat installs what the agent needs" };
  const failures = { timed_out: { line, who: "admin" as const } };
  for (const words of [{ stages, failures }, undefined]) {
    const subject = await world({ installPolls: 100_000, ...(words ? { words } : {}) });
    const seen = new Set<string | undefined>();
    subject.on(async () => void seen.add((await subject.row()).providerProgress?.line));
    await subject.lifecycle().sweep();
    await subject.finished();
    expect((await subject.row()).providerProgress).toMatchObject({
      ...{ stage: "failed", code: "timed_out" },
      ...(words ? failures.timed_out : {}),
    });
    const core = "The provider did not finish in time.";
    expect(await subject.attempt()).toMatchObject({ timedOut: true, line: words ? line : core });
    expect(seen.has(stages.installing_runner)).toBe(words !== undefined);
  }
});

test("the error says that a setup step ran out of time, not its words", async () => {
  for (const timedOut of [true, undefined] as const) {
    const subject = await world();
    const error = new BootstrapError("start", "Zzyzx", timedOut ? { timedOut } : {});
    subject.on((step) => {
      if (step === "startRunner") throw error;
    });
    await subject.lifecycle().sweep();
    expect(await subject.row()).toMatchObject({ state: "failed", failure: "Zzyzx" });
    expect((await subject.attempt()).timedOut === true).toBe(timedOut === true);
  }
});

test("a failed create keeps its failure with secrets redacted", async () => {
  const subject = await world();
  subject.fake.fail("joinNetwork", "tailscale up refused auth_token=tskey-auth-k1234567890abcdef");
  await subject.lifecycle().sweep();
  const { state, failure } = await subject.row();
  expect(state).toBe("failed");
  expect(failure).toContain("tailscale up refused auth_token=[redacted]");
  expect(failure).not.toContain("tskey-auth");
  expect(subject.steps()).not.toContain("enroll");
});

for (const provider of ["boat"] as const)
  test(`stopping during the ${provider} runner install stages no token and never enrolls`, async () => {
    const subject = await world({ provider, installPolls: 100 });
    let lifecycle: IssueVmLifecycle | undefined;
    let stopped: Promise<void> | undefined;
    let polls = 0;
    subject.on((step) => {
      if (step === "installStatus" && (polls += 1) === 2) stopped = lifecycle!.stop();
    });
    lifecycle = subject.lifecycle();
    await lifecycle.sweep();
    expect(await subject.finished()).toBeInstanceOf(Error);
    await stopped;
    expect(subject.steps()).toEqual(["startInstall", "installStatus", "installStatus"]);
    expect(await subject.row()).toMatchObject({ state: "unknown", runnerId: null });
  });

test("a restart in the middle of an exe.dev install fails the VM and never enrols it with the old token", async () => {
  const subject = await world({ installPolls: 3 });
  const first = subject.lifecycle();
  let stopping: Promise<unknown> | undefined;
  subject.on((step) => {
    if (step === "installStatus") stopping ??= first.stop();
  });
  await first.sweep();
  await stopping;
  expect(await subject.finished()).toBeInstanceOf(Error);
  const second = subject.lifecycle();
  await second.sweep();
  await second.sweep();
  expect(subject.steps()).toEqual(["startInstall", "installStatus"]);
  expect(await subject.row()).toMatchObject({
    state: "failed",
    failure: "Paws stopped during create",
    operation: null,
    runnerId: null,
  });
  expect(await subject.enrollments()).toEqual([
    expect.objectContaining({ usedAt: null, runnerId: null }),
  ]);
});
