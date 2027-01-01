import { setTimeout as delay } from "node:timers/promises";
import type { BoatAccount, BoatVm } from "./boat";

const HOUR = 60 * 60_000;
export const LEFT_OVER_AFTER_MS = 3 * HOUR;
const GONE_WITHIN_MS = 2 * 60_000;

type Options = {
  boat: BoatAccount;
  account: string;
  dry: boolean;
  say(line: string): void;
  now?: () => number;
  wait?: (ms: number) => Promise<unknown>;
};

/* Why: A killed test run can't remove its own VM, and a VM costs money until it is gone. This
 * needs nothing from the run: a VM older than any run may take is a leftover.
 */
export async function cleanUp(options: Options): Promise<{ left: number; failed: number }> {
  const { boat, account, dry, say, now = Date.now, wait = delay } = options;
  await boat.assertTestAccount();
  const vms = await boat.runnerVms();
  let left = 0;
  let failed = 0;
  for (const vm of vms) {
    const age = vm.createdAt === null ? null : now() - Date.parse(vm.createdAt);
    const about = `${vm.id} (${vm.name ?? "no name"}, ${age === null ? "unknown age" : `${(age / HOUR).toFixed(1)} hours old`})`;
    if (vm.createdById !== account || age === null) {
      say(`Kept ${about}: Boat doesn't show that the test account created it, and when.`);
      failed++;
    } else if (age < LEFT_OVER_AFTER_MS) {
      say(`Kept ${about}: a run may still use it.`);
      left++;
    } else if (dry) {
      say(`Would delete ${about}.`);
      left++;
    } else if (await remove(vm, about)) say(`Deleted ${about}.`);
    else failed++;
  }
  if (vms.length === 0) say("No VM is left over.");
  return { left, failed };

  async function remove(listed: BoatVm, about: string): Promise<boolean> {
    try {
      const current = await boat.vm(listed.id);
      if (current === null) return true;
      if (!sameVm(listed, current)) {
        say(`Kept ${about}: it changed since Boat listed it.`);
        return false;
      }
      await boat.remove(listed.id);
      const deadline = now() + GONE_WITHIN_MS;
      while ((await boat.vm(listed.id)) !== null) {
        if (now() >= deadline) throw new Error("Boat still has it after two minutes.");
        await wait(3_000);
      }
      return true;
    } catch (error) {
      say(`Could not delete ${about}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }
}

function sameVm(listed: BoatVm, current: BoatVm): boolean {
  return (
    current.id === listed.id &&
    current.name === listed.name &&
    current.createdAt === listed.createdAt &&
    current.labels?.paws === "runner"
  );
}
