import type { AgentRole } from "./adapters";

export type TurnNeeds = Readonly<{
  /* Why: "branch" works on the item's own branch, "read-only" on a checkout it can't publish from. */
  workspace: "branch" | "read-only";
  tools: boolean;
  checkpoint: boolean;
  resume: boolean;
}>;

export type TurnStage = Readonly<{ name: string; needs: TurnNeeds }>;

const ROLE_NEEDS: Readonly<Record<AgentRole, TurnNeeds>> = {
  implementer: { workspace: "branch", tools: true, checkpoint: true, resume: true },
  reviewer: { workspace: "read-only", tools: false, checkpoint: false, resume: false },
};

export function turnNeeds(input: { role: AgentRole; stage?: TurnStage }): TurnNeeds {
  if (!input.stage) return ROLE_NEEDS[input.role];
  const { name, needs } = input.stage;
  /* Invariant: Runners know two commands for a turn. "run" gets the branch and "review" gets none of the rest, and each command names its role on the wire. */
  if (needs.workspace !== ROLE_NEEDS[input.role].workspace)
    throw new Error(`Stage ${name} needs a ${needs.workspace} workspace, not the ${input.role}'s`);
  const missing =
    needs.workspace === "read-only" &&
    (["tools", "checkpoint", "resume"] as const).filter((need) => needs[need]);
  if (missing && missing.length)
    throw new Error(`Stage ${name} needs ${missing.join(", ")}, which a read-only turn can't have`);
  return needs;
}
