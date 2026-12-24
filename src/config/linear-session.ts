import { saveSettingsSections } from "./file";

export const LINEAR_SESSION_DETAILS = ["quiet", "standard", "detailed"] as const;

export type LinearSessionDetail = (typeof LINEAR_SESSION_DETAILS)[number];

export function isLinearSessionDetail(value: unknown): value is LinearSessionDetail {
  return (LINEAR_SESSION_DETAILS as readonly unknown[]).includes(value);
}

function sectionField(section: unknown, name: string): unknown {
  return typeof section === "object" && section !== null && !Array.isArray(section)
    ? (section as Record<string, unknown>)[name]
    : undefined;
}

export function linearSessionDetail(section: unknown): LinearSessionDetail {
  const detail = sectionField(section, "detail");
  return isLinearSessionDetail(detail) ? detail : "standard";
}

/* Invariant: Whether questions are mirrored to the Linear agent session. On unless an admin switched it off, so every existing workspace keeps Linear as it is. */
export function linearQuestionMirror(section: unknown): boolean {
  return sectionField(section, "mirror_questions") !== false;
}

function saveLinearSession(home: string, change: Record<string, unknown>): Promise<void> {
  return saveSettingsSections(home, (stored) => {
    const current = stored["linear_session"];
    const section =
      typeof current === "object" && current !== null && !Array.isArray(current)
        ? (current as Record<string, unknown>)
        : {};
    return { linear_session: { ...section, ...change } };
  });
}

export function writeLinearSessionDetail(home: string, detail: LinearSessionDetail): Promise<void> {
  return saveLinearSession(home, { detail });
}

export function writeLinearQuestionMirror(home: string, on: boolean): Promise<void> {
  return saveLinearSession(home, { mirror_questions: on });
}
