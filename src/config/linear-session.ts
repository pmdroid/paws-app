import { saveSettingsSection } from "./file";

export const LINEAR_SESSION_DETAILS = ["quiet", "standard", "detailed"] as const;

export type LinearSessionDetail = (typeof LINEAR_SESSION_DETAILS)[number];

export function isLinearSessionDetail(value: unknown): value is LinearSessionDetail {
  return (LINEAR_SESSION_DETAILS as readonly unknown[]).includes(value);
}

export function linearSessionDetail(section: unknown): LinearSessionDetail {
  const detail =
    typeof section === "object" && section !== null && !Array.isArray(section)
      ? (section as Record<string, unknown>)["detail"]
      : undefined;
  return isLinearSessionDetail(detail) ? detail : "standard";
}

export function writeLinearSessionDetail(home: string, detail: LinearSessionDetail): Promise<void> {
  return saveSettingsSection(home, "linear_session", { detail });
}
