import type { PolicyProfiles, ResolvedRequirement } from "../types";

type Item = Pick<ResolvedRequirement, "id" | "optional">;

export function checkProfiles(
  items: readonly Item[],
  profiles: PolicyProfiles | undefined,
): string | undefined {
  const byId = new Map(items.map((item) => [item.id, item]));
  for (const [name, { skip = [], add = [] }] of Object.entries(profiles ?? {})) {
    for (const [list, ids] of Object.entries({ skip, add })) {
      for (const id of ids) {
        const item = byId.get(id);
        if (item === undefined) return `profiles.${name}.${list} names ${id}, which is not a check`;
        if (list === "add" && item.optional !== true)
          return `profiles.${name}.add names ${id}, which already runs without a profile; only an optional check can be added`;
        if (list === "skip" && item.optional === true)
          return `profiles.${name}.skip names ${id}, which is optional and only runs when a profile adds it`;
      }
    }
  }
  return undefined;
}
