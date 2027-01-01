import type { InstalledExtension } from "../plugin-packages";
import type { OwnExtensions } from "../extensions";
import type { Step, Trigger } from "../plugins";
import type { Kit } from "./definition";
import { ownParts, type Work } from "./own-steps";

export type Offered = Kit & Readonly<{ owners: ReadonlyMap<string, InstalledExtension> }>;

/* Invariant: What this workspace can use now. A plugin that an admin turned off offers nothing. */
export async function offeredKit(
  own: Pick<OwnExtensions, "list" | "ready">,
  workspaceId: string,
  work: Work,
): Promise<Offered> {
  const paws = ownParts(work);
  const triggers = new Map<string, Trigger>();
  const steps = new Map<string, Step>();
  const owners = new Map<string, InstalledExtension>();
  const unset = new Set<string>();
  for (const [name, one] of Object.entries(paws.triggers)) triggers.set(`paws/${name}`, one);
  for (const [name, one] of Object.entries(paws.steps)) steps.set(`paws/${name}`, one);
  for (const installed of own.list()) {
    const { definition, workflows } = installed.extension;
    if (!workflows) continue;
    const ready = await own.ready(workspaceId, installed);
    if (ready === "off") continue;
    for (const [name, one] of Object.entries(workflows.triggers ?? {}))
      triggers.set(`${definition.name}/${name}`, one);
    for (const [name, one] of Object.entries(workflows.steps ?? {})) {
      steps.set(`${definition.name}/${name}`, one);
      owners.set(`${definition.name}/${name}`, installed);
      if (typeof ready === "string") unset.add(`${definition.name}/${name}`);
    }
  }
  return { triggers, steps, owners, unset };
}
