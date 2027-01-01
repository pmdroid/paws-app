import type { Db } from "../src/db";
import { sweepLiveness } from "../src/liveness";
import type { CloseoutMonitor } from "../src/loop";

export function checkCloseout(db: Db, { now, ...closeout }: CloseoutMonitor & { now: number }) {
  return sweepLiveness(db, now, { closeout });
}
