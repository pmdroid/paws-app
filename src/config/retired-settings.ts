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
  return sections;
}

function retireLimitSwitches(sections: SettingSections): SettingSections {
  return sections;
}

function retireVmSettings(sections: SettingSections): SettingSections {
  return sections;
}

/** `[merge]` keys with no setting behind them any more. */
const RETIRED_MERGE_KEYS = new Set(["review_wait_max_seconds", "ci_fix_attempts", "projects"]);

/**
 * Drops the review wait, the saved CI fix attempts and the project lane overrides from `[merge]`,
 * and reads the GitHub merge queue order as the default merge queue order.
 */
function retireMergeSettings(sections: SettingSections): SettingSections {
  const merge = sectionTable(sections, "merge");
  if (merge === undefined) return sections;
  const next: Table = {};
  for (const [key, value] of Object.entries(merge)) {
    if (RETIRED_MERGE_KEYS.has(key.toLowerCase())) continue;
    next[key] = key.toLowerCase() === "order" && value === "github-queue" ? "queue" : value;
  }
  return withSection(sections, "merge", next);
}

/** The startup settings upgrade: legacy member VM sections, then the retired settings. */
export function upgradeStoredSettings(sections: SettingSections): SettingSections {
  return [retireAgentSettings, retireLimitSwitches, retireVmSettings, retireMergeSettings].reduce(
    (current, retire) => retire(current),
    upgradeSettingSections(sections),
  );
}
