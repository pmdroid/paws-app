import { eq } from "drizzle-orm";
import { boatTokenPath, exeDevTokenPath } from "../../src/config";
import { writeSecretFile } from "../../src/credentials";
import {
  issueVmProviderIdSteps,
  latestItemIssueVmSteps,
  saveIssueVmSpendSettingsSteps,
  type Q,
} from "../../src/db";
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
import type { Proof } from "./harness";

export default {
  covers: ["src/issue-vm/exe-dev.ts", "src/issue-vm/cloud.ts"],
  summary: "A priced exe.dev issue VM is provisioned, paused, resumed, billed and deleted.",
  agent: () => [],
  async run(proof) {
    const db = proof.store;
    const { pair, queue, workspace, userId } = await workspaceWithRunners(db);
    const home = process.env.PAWS_HOME!;
    writeSecretFile(exeDevTokenPath(home), "fake-token");
    const exeDev = createFakeExeDev();
    exeDev.addPool("schnell");
    const bootstrap = createFakeBootstrap({
      enroll: async (name) => ({
        runnerId: await pair(name, 1, [REPOSITORY]),
        workspaceId: workspace.id,
      }),
    });
    const size = { cpu: 4, memoryGb: 16, diskGb: 256, pool: "schnell" };
    let now = NOW;
    const drivers = createIssueVmDrivers(db, undefined, {
      exeDev,
      exeDevSize: () => size,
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
          exeDevSize: size,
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
    const price = (boatHourlyUsd: number | null) =>
      db.run((q) =>
        saveIssueVmSpendSettingsSteps(q, {
          workspaceId: workspace.id,
          updatedBy: userId,
          now,
          defaultLimitUsd: 50,
          changes: { exeDevHourlyUsd: 2, boatHourlyUsd },
        }),
      );
    await queue("first");
    await db.transaction(placement());
    proof.expect("an unpriced token creates no VM", (await vm()) === null);
    await price(null);
    await db.transaction(placement(true));
    proof.expect("a disabled provider creates no VM", (await vm()) === null);
    const oversized = await db.transaction(placement(false, 8));
    proof.expect(
      "the configured size bounds admission",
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
      "the exe.dev-only workspace provisions and enrolls at the configured size",
      row.provider === "exe-dev" &&
        (await vm())?.state === "awake" &&
        created?.command === `new --name=${name} --cpu=4 --disk=256GB --memory=16GB --pool=schnell`,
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
    proof.expect("the two awake hours cost $4", spend.spentUsd === 4, spend);
    writeSecretFile(boatTokenPath(home), "fake-boat-token");
    await price(1);
    await queue("second");
    await place();
    proof.expect(
      "exe.dev is preferred over priced boat",
      (await vm("second"))?.provider === "exe-dev",
    );
  },
} satisfies Proof;
