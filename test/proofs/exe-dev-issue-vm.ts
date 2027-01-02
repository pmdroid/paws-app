import { fakeBoatAdapter } from "../fake-boat-plugin";
import { createExeDevVmPlugin, exeDevVmDefinition } from "../../packages/plugin-exe-dev/src/plugin";
import { TEST_VMS, testOwnVms } from "../vm-providers";
import { eq } from "drizzle-orm";
import { vmProviderTokenPath } from "../../src/config";
import { FakeClock, type WorkItemState } from "../../src/core";
import { writeSecretFile } from "../../src/credentials";
import {
  issueVmProviderIdSteps,
  latestItemIssueVmSteps,
  noteRunnerSeenSteps,
  recordRunnerSignInsSteps,
  type Db,
  type Q,
} from "../../src/db";
import {
  createIssueVmDrivers,
  createIssueVmSweep,
  enabledIssueVmProviders,
  issueVmHourlyUsd,
  issueVmName,
  itemIssueVmStatusSteps,
  issueVmPlacementSteps,
  issueVmSpendSteps,
} from "../../src/issue-vm";
import {
  ACCOUNT_HOMES_TMPFS_COMMAND,
  createFakeBoat,
  createFakeBootstrap,
} from "../../src/provisioning";
import { createFakeExeDev } from "../fake-exe-dev";
import { setJournalSink } from "../../src/journal";
import { dispatch } from "../../src/scheduler";
import { workspaceAdmission } from "../fake-workspace";
import { NOW, REPOSITORY, workspaceWithRunners } from "../runner-slot-fixture";
import { savePluginValues } from "../plugin-values";
import { seedSettings } from "../saved-settings";
import type { Proof } from "./harness";

const clock = new FakeClock(NOW);

export default {
  covers: [
    "src/issue-vm/{exe-dev,boat,driver,cloud,resources,spend,dispatch,delete,phase}.ts",
    "src/db/issue-vms.ts",
    "src/provisioning/names.ts",
    "packages/plugin-exe-dev/src/**/*.ts",
    "src/provisioning/bootstrap.ts",
  ],
  summary:
    "An exe.dev issue VM works for one issue only, wakes for its next turn, is deleted once the issue is finished, and keeps standalone placement when a release image is unavailable.",
  clock,
  agent: () => [],
  async run(proof) {
    const db = proof.store;
    const { pair, queue: queueItem, workspace, userId } = await workspaceWithRunners(db);
    await seedSettings(db, "[issue_vm]\nper_member = 5\n");
    const home = process.env.PAWS_HOME!;
    writeSecretFile(vmProviderTokenPath(home, "exe-dev"), "fake-token");
    const exeDev = createFakeExeDev();
    const runnerVersion = "1.2.3";
    const bootstrap = createFakeBootstrap({
      runnerVersion,
      async enroll(name) {
        const runnerId = await pair(name);
        await db.run((q) => noteRunnerSeenSteps(q, runnerId, now));
        return { runnerId, workspaceId: workspace.id };
      },
    });
    const starts: Array<string | undefined> = [];
    let now = NOW;
    const phases = new Map<string, string[]>();
    const note = async (itemId: string) => {
      const { phase } = await db.run((q) => itemIssueVmStatusSteps(q, itemId, now));
      const seen = phases.get(itemId)!;
      if (phase && seen.at(-1) !== phase.phase) seen.push(phase.phase);
    };
    const queue = async (itemId: string) => {
      await queueItem(itemId);
      phases.set(itemId, []);
    };
    /* Why: Each phase that a write leaves is one that the pages can show. */
    const watched: Db = Object.create(db, {
      transaction: {
        async value(...args: Parameters<Db["transaction"]>) {
          const result = await db.transaction(...args);
          for (const itemId of phases.keys()) await note(itemId);
          return result;
        },
      },
    });
    const drivers = createIssueVmDrivers(watched, undefined, {
      ...testOwnVms({
        exeDev: createExeDevVmPlugin(exeDev, () => false).adapter,
        boat: fakeBoatAdapter(createFakeBoat()),
      }),
      now: () => now,
      bootstrap: async () => ({
        ...bootstrap,
        startRunner(vm, mode) {
          starts.push(mode);
          return bootstrap.startRunner(vm);
        },
      }),
      readToken: () => "fake-token",
      clock: { now: () => now, sleep: async () => {} },
    });
    const sweepVms = createIssueVmSweep(watched, { drivers, now: () => now });
    const sweep = async () => {
      for (const itemId of phases.keys()) await note(itemId);
      await sweepVms();
    };
    const placement =
      (off = false, cpus = 4, disk_gb?: number, packages = ["binutils"]) =>
      (q: Q, itemId = "first") =>
        issueVmPlacementSteps(q, {
          workspaceId: workspace.id,
          memberUserId: userId,
          itemId,
          now,
          providers: enabledIssueVmProviders(
            drivers,
            home,
            off ? { offProviders: ["exe-dev"] } : {},
          ),
          repository: {
            kind: "repository",
            source: {
              name: REPOSITORY,
              read: () => ({ resources: { cpus, disk_gb }, packages }),
            },
          },
        });
    const place = (diskGb?: number, packages?: string[]) =>
      dispatch(db, {
        now,
        admission: workspaceAdmission(db),
        issueVm: placement(false, 4, diskGb, packages),
      });
    const vm = (id = "first") => db.run((q) => latestItemIssueVmSteps(q, id));
    const signedOut = async (id: string) => {
      const runnerId = (await vm(id))?.runnerId;
      if (runnerId) await db.run((q) => recordRunnerSignInsSteps(q, runnerId, [], now));
    };
    await queue("first");
    await db.transaction(placement(true));
    proof.expect("a disabled provider creates no VM", (await vm()) === null);
    const oversized = await db.transaction(placement(false, 33));
    proof.expect(
      "the largest catalog size bounds admission",
      !!oversized && "wait" in oversized,
      oversized,
    );
    await place();
    const row = (await vm())!;
    const name = issueVmName(row.id, "exe-dev");
    exeDev.scriptExec(name, ACCOUNT_HOMES_TMPFS_COMMAND, {});
    exeDev.scriptExec(name, /apt-get install .* -- binutils/, {});
    exeDev.scriptExec(name, /^if \[ -s \/tmp\/paws-iv-packages/, [
      { stdout: "running\n" },
      { stdout: "exited 0\n" },
    ]);
    await sweep();
    const packageCommand = exeDev.calls
      .filter((call) => call.operation === "execVm")
      .find((call) => call.command.includes("apt-get install"))?.command;
    proof.expect(
      "the VM attempts noninteractive dpkg repair before apt installs repository packages",
      packageCommand?.includes(
        "DEBIAN_FRONTEND=noninteractive dpkg --force-confdef --force-confold --configure -a || true; } && " +
          "sudo apt-get update && " +
          "sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y " +
          "-o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold -- binutils",
      ) === true,
      packageCommand,
    );
    const provisioned = ["requested", "creating", "packages", "installing", "connecting", "online"];
    proof.expect(
      "exe.dev reports each provisioning phase and waits online until dispatch",
      Bun.deepEquals(phases.get("first"), provisioned),
      [...phases.get("first")!],
    );
    await place();
    for (let poll = 0; poll < 3; poll++) await note("first");
    proof.expect(
      "dispatch moves the connected VM from online to ready",
      Bun.deepEquals(phases.get("first"), [...provisioned, "ready"]),
      [...phases.get("first")!],
    );
    const created = exeDev.calls.find((call) => call.operation === "createVm");
    proof.expect(
      "exe.dev provisions and enrolls at the repository size with default placement and no saved price",
      row.provider === "exe-dev" &&
        (await vm())?.state === "awake" &&
        created?.command === `new --name=${name} --cpu=4 --disk=25GB --memory=8GB`,
      { created, vm: await vm() },
    );
    proof.expect(
      "the created VM's exe.dev id is stored for presence checks",
      (await db.run((q) => issueVmProviderIdSteps(q, row.id))) === name,
    );
    const hour = 3_600_000;
    const setState = async (itemId: string, state: WorkItemState) => {
      await db.run((q) =>
        q.exec(q.orm.update(q.t.workItem).set({ state }).where(eq(q.t.workItem.id, itemId))),
      );
    };
    now += hour;
    await setState("first", "merged");
    await sweep();
    proof.expect(
      "a VM whose runner hasn't said that no sign-in is left stays awake",
      (await vm())?.state === "awake" && (await vm())?.want === "asleep",
    );
    await signedOut("first");
    await sweep();
    proof.expect("merge puts the VM to sleep", (await vm())?.state === "asleep");
    await queue("second");
    await place();
    const second = await vm("second");
    proof.expect(
      "the next item gets a VM of its own while the merged item's VM still sleeps",
      second !== null && second.id !== row.id && (await vm())?.state === "asleep",
      second,
    );
    const secondName = issueVmName(second!.id, "exe-dev");
    exeDev.scriptExec(secondName, ACCOUNT_HOMES_TMPFS_COMMAND, {});
    exeDev.scriptExec(secondName, /apt-get install .* -- binutils/, {});
    exeDev.scriptExec(secondName, /^if \[ -s \/tmp\/paws-iv-packages/, { stdout: "exited 0\n" });
    await sweep();
    proof.expect(
      "the merged item's VM is deleted at the next sweep",
      (await vm())?.state === "deleted" &&
        exeDev.calls.some((call) => call.operation === "deleteVm" && call.vm === name),
    );
    now += hour;
    await setState("second", "awaiting_input");
    await signedOut("second");
    await sweep();
    now += 60_000;
    await setState("second", "queued");
    await db.transaction((q) => placement()(q, "second"));
    await sweep();
    proof.expect(
      "an item that waited for an answer wakes its own VM without repeating its setup",
      (await vm("second"))?.id === second!.id &&
        (await vm("second"))?.state === "awake" &&
        exeDev.calls.some((call) => call.operation === "resumeVm") &&
        exeDev.calls.filter((call) => call.operation === "createVm").length === 2 &&
        Bun.deepEquals(starts, ["issue-vm", "issue-vm"]),
    );
    await setState("second", "cancelled");
    await sweep();
    await sweep();
    proof.expect("a cancelled item's VM is deleted too", (await vm("second"))?.state === "deleted");
    const spend = await db.run((q) => issueVmSpendSteps(q, { workspaceId: workspace.id, at: now }));
    proof.expect("the two awake hours cost $0.42", spend.spentUsd === 0.42, spend);
    writeSecretFile(vmProviderTokenPath(home, "boat"), "fake-boat-token");
    await seedSettings(db, "[issue_vm]\nper_member = 5\n");
    await savePluginValues(db, exeDevVmDefinition, null, {
      exeDevImage: true,
      exeDevStandalone: true,
    });
    await queue("third");
    await place(40, []);
    const third = await vm("third");
    const thirdName = third && issueVmName(third.id, "exe-dev");
    const journalLines: string[] = [];
    const restore = setJournalSink((line) => journalLines.push(line));
    try {
      exeDev.fail("createVm", "missing");
      await sweep();
    } finally {
      restore();
    }
    const attempts = exeDev.calls.flatMap((call) =>
      call.operation === "createVm" && call.vm === thirdName ? [call.command] : [],
    );
    proof.expect(
      "an unavailable runner image triggers one image-free create and both attempts use standalone placement",
      attempts.length === 2 &&
        attempts[0]?.includes(`--image=ghcr.io/pmdroid/paws-runner-vm:${runnerVersion}`) === true &&
        attempts[1]?.includes("--image=") === false &&
        attempts.every((attempt) => attempt?.endsWith(" --standalone")) &&
        journalLines.some((line) =>
          line.includes(
            `issue_vm_image_fallback vm=${thirdName} version=${runnerVersion} reason=missing`,
          ),
        ) &&
        journalLines.some((line) => line.includes(`issue_vm_created vm=${thirdName} image=no ms=`)),
      attempts,
    );
    const larger = await vm("third");
    const createLarger = exeDev.calls.findLast((call) => call.operation === "createVm");
    proof.expect(
      "exe.dev remains preferred over Boat with a 40 GB request and records the provisioned size and price",
      larger?.provider === "exe-dev" &&
        larger.state === "awake" &&
        Bun.deepEquals(larger.provisionedSize, { vcpus: 4, memoryGb: 8, diskGb: 40 }) &&
        createLarger?.vm === thirdName &&
        createLarger?.command?.includes("--disk=40GB") === true &&
        issueVmHourlyUsd(larger, TEST_VMS) === 0.21 + (15 * 0.08) / 730.5,
      { larger, createLarger },
    );
    proof.expect(
      "exe.dev skips the packages phase when there are no packages",
      Bun.deepEquals(
        phases.get("third"),
        provisioned.filter((phase) => phase !== "packages"),
      ),
      phases.get("third"),
    );
    await setState("third", "cancelled");
    await sweep();
    for (const [provider, packages] of [
      ["boat", []],
      ["boat", ["binutils"]],
    ] as const) {
      const itemId = `${provider}-${packages.length ? "packages" : "plain"}`;
      await queue(itemId);
      await db.transaction((q) =>
        issueVmPlacementSteps(q, {
          workspaceId: workspace.id,
          memberUserId: userId,
          itemId,
          now,
          providers: [provider],
          repository: {
            kind: "repository",
            source: { name: REPOSITORY, read: () => ({ packages: [...packages] }) },
          },
        }),
      );
      await sweep();
      const seen = phases.get(itemId);
      const expected = provisioned.filter((phase) => packages.length || phase !== "packages");
      proof.expect(
        `Boat reports the provisioning phases for ${itemId}`,
        Bun.deepEquals(seen, expected),
        [...(seen ?? [])],
      );
      await setState(itemId, "cancelled");
      await sweep();
    }
    for (let index = 0; index < provisioned.length; index += 1) {
      clock.advance(31_000);
      await proof.flushPosts();
    }
    for (const [itemId, count] of [
      ["first", 1],
      ["third", 0],
      ["boat-packages", 1],
      ["boat-plain", 0],
    ] as const) {
      const lines = (await proof.posts()).filter(
        ({ itemId: posted, kind, body }) =>
          posted === itemId &&
          kind === "thought" &&
          body === "Installing the repository's packages on the issue VM.",
      );
      proof.expect(
        `The session gets the package phase ${count} time(s) for ${itemId}`,
        lines.length === count,
        lines,
      );
    }
  },
} satisfies Proof;
