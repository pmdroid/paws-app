import { saveSettingsSection } from "./file";

export type PlanningSettings = { enabled: boolean };

export function planningSettings(section: unknown): PlanningSettings {
  const table =
    typeof section === "object" && section !== null && !Array.isArray(section)
      ? (section as Record<string, unknown>)
      : {};
  return { enabled: table["enabled"] === true };
}

export function parsePlanningSettings(value: unknown): PlanningSettings {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("planning must be an object");
  const body = value as Record<string, unknown>;
  const unknown = Object.keys(body).find((name) => name !== "enabled");
  if (unknown !== undefined)
    throw new Error(`planning has an unknown field: ${unknown} (use enabled)`);
  if (typeof body["enabled"] !== "boolean")
    throw new Error("planning.enabled must be true or false");
  return { enabled: body["enabled"] };
}

export function writePlanningSettings(home: string, settings: PlanningSettings): Promise<void> {
  return saveSettingsSection(home, "planning", { enabled: settings.enabled });
}
