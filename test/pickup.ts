import type { Db } from "../src/db";
import { sweepLiveness, LIVENESS_STATES } from "../src/liveness";

export async function pickUpWork(db: Db, now: number) {
  return (await sweepLiveness(db, now, { pickup: LIVENESS_STATES })).pickedUp;
}
