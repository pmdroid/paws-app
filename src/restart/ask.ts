import { ulid } from "../core";
import { readSettingSteps, updateSettingSteps, type Db, type Q } from "../db";
import { journal } from "../journal";

const RESTART_KEY = "paws.restart";

export function* askAllToRestartSteps(q: Q, now: number) {
  yield* updateSettingSteps(q, RESTART_KEY, () => ulid(now), now);
}

/* Why: Every process on the database runs the plugins, so all of them have to restart. Each one compares with what it read at its own start, so clocks that differ between hosts can't make one restart again and again. */
export async function watchForRestart(store: Db, restart: () => void) {
  const atStart = await store.run((q) => readSettingSteps(q, RESTART_KEY));
  return async () => {
    if ((await store.run((q) => readSettingSteps(q, RESTART_KEY))) === atStart) return;
    journal("Paws restarts: another process of this Paws was asked to.");
    restart();
  };
}
