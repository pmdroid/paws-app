import {
  applyWorkItemEvent,
  insertQueuedItem,
  latestItemIssueVmSteps,
  TransitionRejectedError,
  type Db,
} from "../../src/db";
import { requestIssueVmAsleepSteps, requestIssueVmAwakeSteps } from "../../src/issue-vm";
import { workspaceId as newId } from "../../src/workspace";
import type { BoatAccount } from "./boat";
import { check, until, type Steps, type Wait } from "./steps";

const MINUTE = 60_000;
const MARK = "/var/tmp/paws-real-run";

const machineOf = (vmId: string) => `paws-iv-${vmId.toLowerCase()}`;

type VmLife = {
  store: Db;
  workspaceId: string;
  userId: string;
  boat: BoatAccount;
  network: {
    machines(): Promise<string[]>;
    remove(machine: string): Promise<void>;
  };
  steps: Steps;
  say(line: string): void;
  /* Why: One more check on the VM while it is awake, such as an installed agent that answers. */
  whileAwake?(vmId: string): Promise<void>;
  wait?: Wait;
};

/* Why: Runs Paws' own VM code against the real Boat with no agent in the way. Every claim is checked
 * at Boat or on the VM, because Paws' own table is what the run tests.
 */
export async function vmLife(run: VmLife): Promise<void> {
  const { store, boat, steps, wait } = run;
  const { step } = steps;
  const itemId = newId();
  // Why: Paws leaves the VM of waiting work alone, so only this run decides when it sleeps and wakes.
  await insertQueuedItem(store, { id: itemId, now: Date.now(), title: `Real VM run ${itemId}` });
  const vmNow = () => store.run((q) => latestItemIssueVmSteps(q, itemId));
  let ended = false;
  try {
    await boat.assertTestAccount();
    await boat.assertCanStart();
    const made = await step("Paws made one VM and its runner answers", async () => {
      await awake();
      return ready(20 * MINUTE);
    });
    await step("Boat shows it closed to the internet", async () => {
      const seen = await boat.vm(made.boatId);
      check(seen !== null, "Boat doesn't have the VM.");
      check(seen.labels?.paws === "runner", "The VM has no label, so the clean-up can't find it.");
      check(await boat.inboundClosed(made.boatId), "The VM takes connections from the internet.");
    });
    if (run.whileAwake) await run.whileAwake(made.boatId);
    await step("A file is on its disk", () => boat.run(made.boatId, `echo ${itemId} > ${MARK}`));
    await step("Paws put it to sleep", async () => {
      await store.transaction((q) => requestIssueVmAsleepSteps(q, { itemId, now: Date.now() }));
      await vmState("asleep", 5 * MINUTE);
      await until("Boat's sleep", async () => (await boat.vm(made.boatId))?.state === "archived", {
        withinMs: 2 * MINUTE,
        wait,
      });
    });
    await step("It woke up as the same VM and runner, with the file", async () => {
      await awake();
      const again = await ready(10 * MINUTE);
      check(again.id === made.id && again.boatId === made.boatId, "Paws made another VM.");
      check(again.runnerId === made.runnerId, "Another runner answers on the VM.");
      const kept = (await boat.run(made.boatId, `cat ${MARK}`)).trim();
      check(kept === itemId, "The file is gone from the VM's disk.");
      check(await boat.inboundClosed(made.boatId), "The VM takes connections from the internet.");
    });
    await step("Paws deleted it, at Boat and in the network", async () => {
      const machine = machineOf(made.id);
      check(
        (await run.network.machines()).includes(machine),
        `The network doesn't show ${machine}.`,
      );
      await applyWorkItemEvent(store, itemId, "cancel");
      await vmState("deleted", 10 * MINUTE);
      await goneAtBoat(boat, made.boatId, wait);
      await until(
        "The network's removal of the machine",
        async () => !(await run.network.machines()).includes(machine),
        { withinMs: 2 * MINUTE, wait },
      );
      ended = true;
    });
  } finally {
    if (!ended) await removeVmNow({ ...run, itemId });
  }

  async function awake() {
    const { workspaceId, userId: memberUserId } = run;
    const asked = await store.transaction((q) =>
      requestIssueVmAwakeSteps(q, {
        ...{ workspaceId, itemId, memberUserId, provider: "boat", now: Date.now() },
      }),
    );
    if (!asked.ok)
      throw new Error(
        asked.reason === "refused"
          ? `Paws refused the VM: ${JSON.stringify(asked.refusal)}`
          : `The VM failed: ${asked.vm.failure}`,
      );
  }

  async function ready(withinMs: number) {
    return until(
      "A VM with an answering runner",
      async () => {
        const vm = await vmNow();
        if (vm?.state === "failed") throw new Error(`The VM failed: ${vm.failure}`);
        if (!vm || vm.state !== "awake" || vm.operation !== null) return null;
        if (!vm.runnerId || !vm.providerVmId) return null;
        return { id: vm.id, boatId: vm.providerVmId, runnerId: vm.runnerId };
      },
      { withinMs, wait },
    );
  }

  function vmState(state: "asleep" | "deleted", withinMs: number) {
    return until(
      `The VM ${state} in Paws`,
      async () => {
        const vm = await vmNow();
        if (vm?.state === "failed") throw new Error(`The VM failed: ${vm.failure}`);
        return vm?.state === state;
      },
      { withinMs, wait },
    );
  }
}

export function goneAtBoat(boat: Pick<BoatAccount, "vm">, id: string, wait?: Wait) {
  return until("The VM's end at Boat", async () => (await boat.vm(id)) === null, {
    withinMs: 2 * MINUTE,
    wait,
  });
}

/* Invariant: A stopped run can't wait through its own `wait` any more, and the VM still has to go. So
 * this takes none.
 */
export async function removeVmNow(
  run: Pick<VmLife, "store" | "say"> & {
    boat: Pick<BoatAccount, "vm" | "runnerVms" | "remove">;
    network: Pick<VmLife["network"], "remove">;
    itemId: string;
  },
): Promise<void> {
  const { store, boat, network, itemId, say } = run;
  say("Deleting the VM, because the run stopped early.");
  try {
    // Why: Paws must not make the VM again while this run deletes it. Work that ended can't be cancelled.
    await applyWorkItemEvent(store, itemId, "cancel").catch((error) => {
      if (!(error instanceof TransitionRejectedError)) throw error;
    });
    const vm = await store.run((q) => latestItemIssueVmSteps(q, itemId));
    if (!vm) return;
    // Why: Boat may have made a VM whose ID Paws never got, so its name decides.
    const name = `paws-${vm.id.toLowerCase()}`;
    const named = (await boat.runnerVms()).filter((one) => one.name === name);
    const ids = [vm.providerVmId ?? [], named.map(({ id }) => id)].flat();
    for (const id of new Set(ids)) {
      await boat.remove(id);
      await goneAtBoat(boat, id);
      say(`Deleted ${id}.`);
    }
    await network.remove(machineOf(vm.id));
  } catch {
    say("The VM may still run and cost money. Delete it at Boat, or run clean-up in 3 hours.");
  }
}
