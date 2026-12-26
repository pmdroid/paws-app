import { MOVED_VM_OPTIONS, vmOptionDefaults } from "./vm-options-migration";
import { saveSettingsSections } from "./file";

export type IssueVmSettings = {
  perMember: number;
  workspaceMax: number;
  deleteAfterHours: number;
  exeDevImage: boolean;
  exeDevStandalone: boolean;
  boatPrepareSnapshot: boolean;
};

export type StoredIssueVmSettings = Partial<IssueVmSettings>;

const ISSUE_VM_KEYS = {
  per_member: { field: "perMember", min: 0, max: 50, fallback: 2 },
  workspace_max: { field: "workspaceMax", min: 0, max: 500, fallback: 10 },
  delete_after_hours: { field: "deleteAfterHours", min: 1, max: 1440, fallback: 1 },
} as const;

type IssueVmKey = keyof typeof ISSUE_VM_KEYS;

const KEYS = Object.keys(ISSUE_VM_KEYS) as IssueVmKey[];

function isIssueVmKey(key: string): key is IssueVmKey {
  return Object.hasOwn(ISSUE_VM_KEYS, key);
}

function assignIssueVmValue(settings: StoredIssueVmSettings, key: IssueVmKey, value: unknown) {
  const spec = ISSUE_VM_KEYS[key];
  const { min, max } = spec;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max)
    throw new Error(`issue_vm.${key} must be a whole number from ${min} to ${max}`);
  settings[spec.field] = value;
}

export function assignIssueVmKey(
  settings: StoredIssueVmSettings,
  key: string,
  value: string | number | boolean | string[],
): void {
  if (key === "delete_after_days" || MOVED_VM_OPTIONS.some((entry) => entry.key === key)) return;
  if (!isIssueVmKey(key))
    throw new Error(`Saved settings have an unknown key: issue_vm.${key} (use ${KEYS.join(", ")})`);
  try {
    assignIssueVmValue(settings, key, value);
  } catch (error) {
    throw new Error(`Saved settings ${(error as Error).message}`, { cause: error });
  }
}

export function issueVmSettings(stored: StoredIssueVmSettings | undefined): IssueVmSettings {
  return {
    perMember: stored?.perMember ?? ISSUE_VM_KEYS.per_member.fallback,
    workspaceMax: stored?.workspaceMax ?? ISSUE_VM_KEYS.workspace_max.fallback,
    deleteAfterHours: stored?.deleteAfterHours ?? ISSUE_VM_KEYS.delete_after_hours.fallback,
    ...vmOptionDefaults(stored),
  };
}

export function parseIssueVmSettings(value: unknown): StoredIssueVmSettings {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("issue_vm must be an object");
  if (MOVED_VM_OPTIONS.some(({ field }) => Object.hasOwn(value, field)))
    throw new Error("Change provider options in Workspace › Runner VMs.");
  const fields: string[] = KEYS.map((key) => ISSUE_VM_KEYS[key].field);
  const unknown = Object.keys(value).find((name) => !fields.includes(name));
  if (unknown !== undefined)
    throw new Error(`issue_vm has an unknown field: ${unknown} (use ${fields.join(", ")})`);
  const settings: StoredIssueVmSettings = {};
  for (const key of KEYS) {
    const spec = ISSUE_VM_KEYS[key];
    const raw = (value as Record<string, unknown>)[spec.field];
    if (raw !== undefined && raw !== null) assignIssueVmValue(settings, key, raw);
  }
  return settings;
}

export function writeIssueVmSettings(path: string, settings: StoredIssueVmSettings): Promise<void> {
  const section: Record<string, number | boolean> = Object.fromEntries(
    KEYS.flatMap((key) => {
      const value = settings[ISSUE_VM_KEYS[key].field];
      return value === undefined ? [] : [[key, value]];
    }),
  );
  return saveSettingsSections(path, (stored) => {
    const previous = stored["issue_vm"];
    if (previous !== null && typeof previous === "object" && !Array.isArray(previous)) {
      for (const [key, value] of Object.entries(previous)) {
        const moved = MOVED_VM_OPTIONS.find((entry) => entry.key === key.toLowerCase());
        if (moved && typeof value === "boolean") section[moved.key] = value;
      }
    }
    return { issue_vm: Object.keys(section).length ? section : undefined };
  });
}
