import { vmProviderCheckSteps, type Db, type VmProviderCheckRow } from "../db";
import type { NetworkJoinOutcome } from "../provisioning";
import { networkFor } from "../network";
import { saveVmProviderCheck, type VmProviderCheckResult } from "./checks";

export type NetworkJoinRecord = { vm: string; outcome: NetworkJoinOutcome; at: number };

/* Why: A join adds what it proved to the setup check's facts instead of replacing them, so a fix
 * the check asked for stays in view after a VM joins.
 */
export async function recordNetworkJoin(
  db: Db,
  join: NetworkJoinRecord,
): Promise<VmProviderCheckRow> {
  const id = "network:" + (networkFor(db)?.settings.network ?? "direct");
  const previous = await db.run((q) => vmProviderCheckSteps(q, id));
  const result = networkJoinResult(join);
  const kept = previous?.facts.filter((fact) => fact.name !== "join") ?? [];
  const merged: VmProviderCheckResult = {
    ...result,
    ...(result.state === "working" && previous?.state === "limited" && kept.length > 0
      ? { state: "limited" }
      : {}),
    facts: [...kept, ...result.facts],
  };
  return saveVmProviderCheck(db, id, merged, join.at, previous);
}

function networkJoinResult({ vm, outcome, at }: NetworkJoinRecord): VmProviderCheckResult {
  const when = `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  switch (outcome) {
    case "joined":
      return {
        state: "working",
        message: "A new VM joined the network.",
        facts: [{ name: "join", text: `${vm} joined at ${when}`, level: "ok" }],
      };
    case "unapproved":
      return {
        state: "limited",
        message: "The key works, but new machines wait for approval in the network admin console.",
        facts: [{ name: "join", text: `${vm} waited for approval at ${when}`, level: "warn" }],
      };
    case "rejected":
      return {
        state: "rejected",
        message:
          "The network refused the key: it is expired or revoked, or the OAuth client can't make tagged keys.",
        facts: [{ name: "join", text: `${vm} was refused at ${when}`, level: "error" }],
      };
    case "failed":
      return {
        state: "unreachable",
        message: "The last network join failed for a reason other than the key.",
        facts: [{ name: "join", text: `${vm} could not join at ${when}`, level: "error" }],
      };
  }
}
