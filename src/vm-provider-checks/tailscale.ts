import { vmProviderCheckSteps, type Db, type VmProviderCheckRow } from "../db";
import type { TailnetJoinOutcome } from "../provisioning";
import { checkTailnetSetup, type TailnetKeys } from "../tailnet";
import {
  saveVmProviderCheck,
  type VmProviderCheckResult,
  type VmProviderOptionalKeyCheck,
} from "./checks";

export type TailnetJoin = { vm: string; outcome: TailnetJoinOutcome; at: number };

/* Why: Only an OAuth client can be checked from Paws. A pasted auth key is tested by the next join. */
export function tailnetSetupKeyCheck(keys: Pick<TailnetKeys, "api">): VmProviderOptionalKeyCheck {
  return async (signal) => {
    const api = keys.api();
    return api === null ? null : checkTailnetSetup(api, signal);
  };
}

/* Why: A join adds what it proved to the setup check's facts instead of replacing them, so a fix
 * the check asked for stays in view after a VM joins.
 */
export async function recordTailnetJoin(db: Db, join: TailnetJoin): Promise<VmProviderCheckRow> {
  const previous = await db.run((q) => vmProviderCheckSteps(q, "tailscale"));
  const result = tailnetJoinResult(join);
  const kept = previous?.facts.filter((fact) => fact.name !== "join") ?? [];
  const merged: VmProviderCheckResult = {
    ...result,
    ...(result.state === "working" && previous?.state === "limited" && kept.length > 0
      ? { state: "limited" }
      : {}),
    facts: [...kept, ...result.facts],
  };
  return saveVmProviderCheck(db, "tailscale", merged, join.at, previous);
}

function tailnetJoinResult({ vm, outcome, at }: TailnetJoin): VmProviderCheckResult {
  const when = `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  switch (outcome) {
    case "joined":
      return {
        state: "working",
        message: "A new VM joined the tailnet.",
        facts: [{ name: "join", text: `${vm} joined at ${when}`, level: "ok" }],
      };
    case "unapproved":
      return {
        state: "limited",
        message:
          "The key works, but new machines wait for approval in the Tailscale admin console.",
        facts: [{ name: "join", text: `${vm} waited for approval at ${when}`, level: "warn" }],
      };
    case "rejected":
      return {
        state: "rejected",
        message:
          "Tailscale refused the key: it is expired or revoked, or the OAuth client can't make tagged keys.",
        facts: [{ name: "join", text: `${vm} was refused at ${when}`, level: "error" }],
      };
    case "failed":
      return {
        state: "unreachable",
        message: "The last tailnet join failed for a reason other than the key.",
        facts: [{ name: "join", text: `${vm} could not join at ${when}`, level: "error" }],
      };
  }
}
