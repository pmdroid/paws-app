import { upgradeSettingSections } from "./member-vm";
import { RETIRED_SETTINGS_SECTIONS, type SettingSections } from "./settings-store";

type Table = Record<string, unknown>;

const isTable = (value: unknown): value is Table =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Replaces `sections[name]` with `next`, dropping the section when nothing is left in it. */
function withSection(sections: SettingSections, name: string, next: Table): SettingSections {
  const { [name]: _dropped, ...rest } = sections;
  return Object.keys(next).length ? { ...rest, [name]: next } : rest;
}

function sectionTable(sections: SettingSections, name: string): Table | undefined {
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

/** Fast mode is retired: drops `fast` from every saved default and preset profile. */
function retireFastMode(sections: SettingSections): SettingSections {
  const agents = sectionTable(sections, "agents");
  if (!agents) return sections;
  let changed = false;
  const withoutFast = (profiles: Table | undefined) =>
    profiles &&
    Object.fromEntries(
      Object.entries(profiles).map(([role, profile]) => {
        if (!isTable(profile) || !("fast" in profile)) return [role, profile];
        changed = true;
        const { fast: _fast, ...rest } = profile;
        return [role, rest];
      }),
    );
  const defaults = withoutFast(sectionTable(agents, "defaults"));
  const presetTable = sectionTable(agents, "presets");
  const presets =
    presetTable &&
    Object.fromEntries(
      Object.entries(presetTable).map(([name, preset]) => [
        name,
        isTable(preset) ? withoutFast(preset) : preset,
      ]),
    );
  if (!changed) return sections;
  return withSection(sections, "agents", {
    ...agents,
    ...(defaults ? { defaults } : {}),
    ...(presets ? { presets } : {}),
  });
}

const LIMIT_SWITCHES = [
  { key: "agent_turn_limit", limit: "turns", old: 15 },
  { key: "item_spend_budget", limit: "spend_usd", old: 60 },
] as const;

/** Item limits now apply on their own. A switch that was on keeps its old default when no value was saved. */
function retireLimitSwitches(sections: SettingSections): SettingSections {
  const experimental = sectionTable(sections, "experimental");
  if (!experimental || !LIMIT_SWITCHES.some(({ key }) => Object.hasOwn(experimental, key)))
    return sections;
  const limits = { ...sectionTable(sections, "item_limits") };
  const rest = { ...experimental };
  for (const { key, limit, old } of LIMIT_SWITCHES) {
    if (experimental[key] === true && limits[limit] === undefined) limits[limit] = old;
    delete rest[key];
  }
  return withSection(withSection(sections, "item_limits", limits), "experimental", rest);
}

function retireVmSettings(sections: SettingSections): SettingSections {
  const vmSizes = sectionTable(sections, "vm_sizes");
  if (vmSizes === undefined) return sections;
  const kept = Object.entries(vmSizes).filter(([key]) => key.toLowerCase() !== "provider");
  if (kept.length === Object.keys(vmSizes).length) return sections;
  return withSection(sections, "vm_sizes", Object.fromEntries(kept));
}

/** `[merge]` keys with no setting behind them any more. */
const RETIRED_MERGE_KEYS = new Set(["review_wait_max_seconds", "ci_fix_attempts", "projects"]);

/**
 * Drops the review wait, the saved CI fix attempts and the project lane overrides from `[merge]`,
 * and rewrites the GitHub merge queue order as `ci-green` (a branch with a merge queue always uses it).
 */
function retireMergeSettings(sections: SettingSections): SettingSections {
  const merge = sectionTable(sections, "merge");
  if (merge === undefined) return sections;
  const next: Table = {};
  for (const [key, value] of Object.entries(merge)) {
    if (RETIRED_MERGE_KEYS.has(key.toLowerCase())) continue;
    next[key] = key.toLowerCase() === "order" && value === "github-queue" ? "ci-green" : value;
  }
  return withSection(sections, "merge", next);
}

/** Saved keys with no setting behind them any more, by section. Matching ignores case. */
const RETIRED_KEYS: Record<string, readonly string[]> = {
  time_limits: ["fixes_minutes", "closeout_minutes"],
  experimental: ["move_stored_sessions"],
  agents: ["allowed", "failover_context"],
  merge: ["lanes", "lane", "no_project", "comment_quiet_seconds", "comment_max_wait_seconds"],
};

/** Drops the keys in `RETIRED_KEYS`, and every section in `RETIRED_SETTINGS_SECTIONS`. */
function retireKeys(sections: SettingSections): SettingSections {
  let next = sections;
  for (const name of RETIRED_SETTINGS_SECTIONS)
    if (name in next) next = withSection(next, name, {});
  for (const [name, keys] of Object.entries(RETIRED_KEYS)) {
    const table = sectionTable(next, name);
    if (table === undefined) continue;
    const kept = Object.entries(table).filter(([key]) => !keys.includes(key.toLowerCase()));
    if (kept.length !== Object.keys(table).length)
      next = withSection(next, name, Object.fromEntries(kept));
  }
  return next;
}

/** The startup settings upgrade: legacy member VM sections, then the retired settings. */
export function upgradeStoredSettings(sections: SettingSections): SettingSections {
  return [
    retireAgentSettings,
    retireFastMode,
    retireLimitSwitches,
    retireVmSettings,
    retireMergeSettings,
    retireKeys,
  ].reduce((current, retire) => retire(current), upgradeSettingSections(sections));
}
