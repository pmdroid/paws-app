import type { Db } from "../src/db";
import { OPEN_PLACES } from "../src/core";
import { sweepLiveness } from "../src/liveness";

export async function pickUpWork(db: Db, now: number) {
  return (await sweepLiveness(db, now, { pickup: OPEN_PLACES })).pickedUp;
}
