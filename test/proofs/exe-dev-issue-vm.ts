import { eq } from "drizzle-orm";
import { boatTokenPath, exeDevTokenPath } from "../../src/config";
import { writeSecretFile } from "../../src/credentials";
import { issueVmProviderIdSteps, latestItemIssueVmSteps, type Q } from "../../src/db";
import {
  createIssueVmDrivers,
  createIssueVmSweep,
  enabledIssueVmProviders,
  issueVmName,
  issueVmPlacementSteps,
  issueVmSpendSteps,
} from "../../src/issue-vm";
import {
  createFakeBoat,
  createFakeBootstrap,
  createFakeExeDev,
  createFakeInstaBox,
} from "../../src/provisioning";
import { dispatch } from "../../src/scheduler";
import { workspaceAdmission } from "../fake-workspace";
import { NOW, REPOSITORY, workspaceWithRunners } from "../runner-slot-fixture";
import { seedSettings } from "../saved-settings";
import type { Proof } from "./harness";

export default {
  covers: ["src/issue-vm/{exe-dev,cloud,resources,spend}.ts"],
  summary: "A priced exe.dev issue VM is provisioned, paused, resumed, billed and deleted.",
  agent: () => [],
  async run(proof) {
    const db = proof.store;
    const { pair, queue, workspace, userId } = await workspaceWithRunners(db);
    await seedSettings(
      db,
      '[vm_sizes.exe-dev]\ncpu = 8\nmemory_gb = 16\ndisk_gb = 256\npool = "schnell"\n',
    );
    const home = process.env.PAWS_HOME!;
    writeSecretFile(exeDevTokenPath(home), "fake-token");
    const exeDev = createFakeExeDev();
    const bootstrap = createFakeBootstrap({
      enroll: async (name) => ({
        runnerId: await pair(name, 1, [REPOSITORY]),
        workspaceId: workspace.id,
      }),
    });
    let now = NOW;
    const drivers = createIssueVmDrivers(db, undefined, {
      exeDev,
      boat: createFakeBoat(),
      instaBox: createFakeInstaBox(),
      bootstrap: async () => bootstrap,
      readToken: () => "fake-token",
      clock: { now: () => now, sleep: async () => {} },
    });
    const sweep = createIssueVmSweep(db, { drivers, now: () => now });
    const placement =
      (off = false, cpus = 4) =>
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
            name: REPOSITORY,
            read: () => ({ resources: { cpus }, packages: ["binutils"] }),
          },
        });
    const place = () =>
      dispatch(db, {
        now,
        admission: workspaceAdmission(db),
        issueVm: placement(),
      });
    const vm = (id = "first") => db.run((q) => latestItemIssueVmSteps(q, id));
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
    exeDev.scriptExec(name, /install -y -- binutils|runner sleep-check/, {});
    exeDev.scriptExec(name, /^if \[ -s \/tmp\/paws-iv-packages/, [
      { stdout: "running\n" },
      { stdout: "exited 0\n" },
    ]);
    await sweep();
    const created = exeDev.calls.find((call) => call.operation === "createVm");
    proof.expect(
      "exe.dev provisions and enrolls at the repository size without any saved price",
      row.provider === "exe-dev" &&
        (await vm())?.state === "awake" &&
        created?.command === `new --name=${name} --cpu=4 --disk=25GB --memory=8GB --standalone`,
      { created, vm: await vm() },
    );
    proof.expect(
      "the created VM's exe.dev id is stored for presence checks",
      (await db.run((q) => issueVmProviderIdSteps(q, row.id))) === name,
    );
    for (const [itemState, vmState, operation] of [
      ["awaiting_input", "asleep", "pauseVm"],
      ["running", "awake", "resumeVm"],
      ["cancelled", "deleted", "deleteVm"],
    ]) {
      now += 3_600_000;
      await db.run((q) =>
        q.exec(
          q.orm.update(q.t.workItem).set({ state: itemState }).where(eq(q.t.workItem.id, "first")),
        ),
      );
      await sweep();
      proof.expect(
        `${operation} moves the VM to ${vmState}`,
        (await vm())?.state === vmState &&
          exeDev.calls.some((call) => call.operation === operation),
      );
    }
    const spend = await db.run((q) => issueVmSpendSteps(q, { workspaceId: workspace.id, at: now }));
    proof.expect("the two awake hours cost $0.42", spend.spentUsd === 0.42, spend);
    writeSecretFile(boatTokenPath(home), "fake-boat-token");
    await queue("second");
    await place();
    proof.expect("exe.dev is preferred over Boat", (await vm("second"))?.provider === "exe-dev");
  },
} satisfies Proof;
