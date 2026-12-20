import { upgradeSettingSections } from "./member-vm";
import type { SettingSections } from "./settings-store";

type Table = Record<string, unknown>;

const isTable = (value: unknown): value is Table =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Replaces `sections[name]` with `next`, dropping the section when nothing is left in it. */
export function withSection(sections: SettingSections, name: string, next: Table): SettingSections {
  const { [name]: _dropped, ...rest } = sections;
  return Object.keys(next).length ? { ...rest, [name]: next } : rest;
}

export function sectionTable(sections: SettingSections, name: string): Table | undefined {
  const value = sections[name];
  return isTable(value) ? value : undefined;
}

// Each retired setting group drops (or converts) its stored keys once at startup, so old saved
// values never block reading the settings.

function retireAgentSettings(sections: SettingSections): SettingSections {
  const agents = sectionTable(sections, "agents");
  const defaults = agents && sectionTable(agents, "defaults");
  if (!agents || !defaults || !("reviewer_fallback" in defaults || "helper" in defaults))
    return sections;
  const { reviewer_fallback: _fallback, helper: _helper, ...kept } = defaults;
  return withSection(sections, "agents", withSection(agents, "defaults", kept));
}

function retireLimitSwitches(sections: SettingSections): SettingSections {
  return sections;
}

function retireVmSettings(sections: SettingSections): SettingSections {
  const vmSizes = sectionTable(sections, "vm_sizes");
  if (vmSizes === undefined) return sections;
  const kept = Object.entries(vmSizes).filter(([key]) => key.toLowerCase() !== "provider");
  if (kept.length === Object.keys(vmSizes).length) return sections;
  return withSection(sections, "vm_sizes", Object.fromEntries(kept));
}

function retireMergeSettings(sections: SettingSections): SettingSections {
  return sections;
}

/** The startup settings upgrade: legacy member VM sections, then the retired settings. */
export function upgradeStoredSettings(sections: SettingSections): SettingSections {
  return [retireAgentSettings, retireLimitSwitches, retireVmSettings, retireMergeSettings].reduce(
    (current, retire) => retire(current),
    upgradeSettingSections(sections),
  );
}
