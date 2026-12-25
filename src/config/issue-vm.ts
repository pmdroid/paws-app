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
  exe_dev_image: { field: "exeDevImage", fallback: false },
  exe_dev_standalone: { field: "exeDevStandalone", fallback: false },
  boat_prepare_snapshot: { field: "boatPrepareSnapshot", fallback: true },
} as const;

type IssueVmKey = keyof typeof ISSUE_VM_KEYS;

const KEYS = Object.keys(ISSUE_VM_KEYS) as IssueVmKey[];

function isIssueVmKey(key: string): key is IssueVmKey {
  return Object.hasOwn(ISSUE_VM_KEYS, key);
}

function assignIssueVmValue(settings: StoredIssueVmSettings, key: IssueVmKey, value: unknown) {
  const spec = ISSUE_VM_KEYS[key];
  if (!("min" in spec)) {
    if (typeof value !== "boolean") throw new Error(`issue_vm.${key} must be a boolean`);
    settings[spec.field] = value;
    return;
  }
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
  if (key === "delete_after_days") return;
  if (!isIssueVmKey(key))
    throw new Error(`Saved settings have an unknown key: issue_vm.${key} (use ${KEYS.join(", ")})`);
  try {
    assignIssueVmValue(settings, key, value);
  } catch (error) {
    throw new Error(`Saved settings ${(error as Error).message}`, { cause: error });
  }
}

export function issueVmSettings(stored: StoredIssueVmSettings | undefined): IssueVmSettings {
  return Object.fromEntries(
    KEYS.map((key) => {
      const { field, fallback } = ISSUE_VM_KEYS[key];
      return [field, stored?.[field] ?? fallback];
    }),
  ) as IssueVmSettings;
}

export function parseIssueVmSettings(value: unknown): StoredIssueVmSettings {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("issue_vm must be an object");
  const fields: string[] = KEYS.map((key) => ISSUE_VM_KEYS[key].field);
  const unknown = Object.keys(value).find((name) => !fields.includes(name));
  if (unknown !== undefined)
    throw new Error(`issue_vm has an unknown field: ${unknown} (use ${fields.join(", ")})`);
  const settings: StoredIssueVmSettings = {};
  for (const key of KEYS) {
    const spec = ISSUE_VM_KEYS[key];
    const raw = (value as Record<string, unknown>)[spec.field];
    if (raw !== undefined && (raw !== null || !("min" in spec)))
      assignIssueVmValue(settings, key, raw);
  }
  return settings;
}

export function writeIssueVmSettings(path: string, settings: StoredIssueVmSettings): Promise<void> {
  const section = Object.fromEntries(
    KEYS.flatMap((key) => {
      const value = settings[ISSUE_VM_KEYS[key].field];
      return value === undefined ? [] : [[key, value]];
    }),
  );
  return saveSettingsSections(path, (stored) => {
    const previous = stored["issue_vm"];
    if (previous !== null && typeof previous === "object" && !Array.isArray(previous)) {
      for (const key of ["exe_dev_image", "exe_dev_standalone", "boat_prepare_snapshot"] as const) {
        const value = (previous as Record<string, unknown>)[key];
        if (settings[ISSUE_VM_KEYS[key].field] === undefined && typeof value === "boolean")
          section[key] = value;
      }
    }
    return { issue_vm: Object.keys(section).length ? section : undefined };
  });
}

export function patchIssueVmPluginOptions(path: string, options: StoredIssueVmSettings) {
  return saveSettingsSections(path, (stored) => {
    const previous = stored["issue_vm"];
    return {
      issue_vm: {
        ...(previous !== null && typeof previous === "object" && !Array.isArray(previous)
          ? previous
          : {}),
        ...(options.exeDevImage === undefined ? {} : { exe_dev_image: options.exeDevImage }),
        ...(options.exeDevStandalone === undefined
          ? {}
          : { exe_dev_standalone: options.exeDevStandalone }),
        ...(options.boatPrepareSnapshot === undefined
          ? {}
          : { boat_prepare_snapshot: options.boatPrepareSnapshot }),
      },
    };
  });
}
