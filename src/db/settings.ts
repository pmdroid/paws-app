import { and, eq, inArray, like, lt, sql } from "drizzle-orm";
import { JOB_KIND } from "../core";
import { type Q, type Db } from "./db";
import { enqueueJobSteps } from "./jobs";

export const CONFIG_SETTINGS_KEY = "config.toml";

export function* readSettingSteps(q: Q, key: string) {
  const { setting } = q.t;
  const row = yield* q.one(
    q.orm.select({ value: setting.value }).from(setting).where(eq(setting.key, key)),
  );
  return row?.value ?? null;
}

export function* readSettingsByPrefixSteps(q: Q, prefix: string) {
  const { setting } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ key: setting.key, value: setting.value })
      .from(setting)
      .where(like(setting.key, prefix.replace(/[\\%_]/g, "\\$&") + "%")),
  );
  return new Map(rows.map(({ key, value }) => [key, value]));
}

/* Invariant: Holds the row until the transaction ends, so a reader and a writer of one setting take turns. */
export function* readSettingForUpdateSteps(q: Q, key: string) {
  const { setting } = q.t;
  const row = yield* q.one(
    q.orm.select({ value: setting.value }).from(setting).where(eq(setting.key, key)).for("update"),
  );
  return row?.value ?? null;
}

export async function readSetting(store: Db, key: string): Promise<string | null> {
  return await store.run((q) => readSettingSteps(q, key));
}

export function* updateSettingSteps(
  q: Q,
  key: string,
  change: (stored: string | null) => string,
  now = Date.now(),
) {
  const { setting } = q.t;
  const value = change(yield* readSettingSteps(q, key));
  yield* q.exec(
    q.orm
      .insert(setting)
      .values({ key, value, updatedAt: now })
      .onConflictDoUpdate({ target: setting.key, set: { value, updatedAt: now } }),
  );
}

export function* claimSettingSteps(q: Q, key: string, value: string, now: number) {
  const { setting } = q.t;
  const row = yield* q.one(
    q.orm
      .insert(setting)
      .values({ key, value, updatedAt: now })
      .onConflictDoNothing({ target: setting.key })
      .returning({ key: setting.key }),
  );
  return row !== undefined;
}

export async function replaceSetting(
  store: Db,
  key: string,
  expected: string | null,
  value: string,
) {
  return store.transaction(function* (q) {
    if (expected === null) return yield* claimSettingSteps(q, key, value, Date.now());
    const { setting } = q.t;
    return (
      (yield* q.one(
        q.orm
          .update(setting)
          .set({ value, updatedAt: Date.now() })
          .where(and(eq(setting.key, key), eq(setting.value, expected)))
          .returning({ key: setting.key }),
      )) !== undefined
    );
  });
}

export function* advanceSettingSteps(q: Q, key: string, value: string, now: number) {
  const { setting } = q.t;
  const row = yield* q.one(
    q.orm
      .insert(setting)
      .values({ key, value, updatedAt: now })
      .onConflictDoUpdate({
        target: setting.key,
        set: { value, updatedAt: now },
        setWhere: lt(setting.value, value),
      })
      .returning({ key: setting.key }),
  );
  return row !== undefined;
}

export async function updateSetting(
  store: Db,
  key: string,
  change: (stored: string | null) => string,
  now = Date.now(),
): Promise<void> {
  await store.transaction((q) => updateSettingSteps(q, key, change, now));
}

export const SETTINGS_SECTION_PREFIX = "settings.";

type Sections = Record<string, unknown>;

export function* deleteSettingSteps(q: Q, key: string) {
  const { setting } = q.t;
  yield* q.exec(q.orm.delete(setting).where(eq(setting.key, key)));
}

export function* readSettingSectionsSteps(q: Q, names: readonly string[]) {
  const { setting } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ key: setting.key, value: setting.value })
      .from(setting)
      .where(
        inArray(
          setting.key,
          names.map((name) => SETTINGS_SECTION_PREFIX + name),
        ),
      ),
  );
  const sections: Sections = {};
  for (const row of rows)
    sections[row.key.slice(SETTINGS_SECTION_PREFIX.length)] = JSON.parse(row.value);
  return sections;
}

// Invariant: Two first starts must serialize even before any settings rows exist.
export function* lockSettingSectionsSteps(q: Q) {
  yield* q.exec(
    q.orm
      .select({ lock: sql`pg_advisory_xact_lock(hashtextextended('settings-sections', 0))` })
      .from(sql`(SELECT 1) AS lock_scope`),
  );
}

export function* updateSettingSectionsSteps(
  q: Q,
  names: readonly string[],
  change: (stored: Sections) => Sections,
  now = Date.now(),
) {
  yield* lockSettingSectionsSteps(q);
  yield* writeLockedSectionsSteps(q, names, change, now);
}

function* writeLockedSectionsSteps(
  q: Q,
  names: readonly string[],
  change: (stored: Sections) => Sections,
  now: number,
) {
  const stored = yield* readSettingSectionsSteps(q, names);
  const next = change(stored);
  for (const name of names) {
    if (sectionJson(stored[name]) === sectionJson(next[name])) continue;
    const key = SETTINGS_SECTION_PREFIX + name;
    if (next[name] === undefined) yield* deleteSettingSteps(q, key);
    else yield* updateSettingSteps(q, key, () => JSON.stringify(next[name]), now);
    if (name === "item_limits") yield* enqueueJobSteps(q, { queue: JOB_KIND.itemLimitsSaved, now });
  }
}

function sectionJson(value: unknown): string | null {
  if (value === undefined) return null;
  return JSON.stringify(value, (_key, entry: unknown) =>
    typeof entry === "object" && entry !== null && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : entry,
  );
}

export type SettingsConversion = {
  names: readonly string[];
  sectionsOf: (text: string) => Sections;
  upgrade: (sections: Sections) => Sections;
};

export function* convertConfigSettingsSteps(
  q: Q,
  conversion: SettingsConversion,
  now = Date.now(),
) {
  yield* lockSettingSectionsSteps(q);
  const text = yield* readSettingSteps(q, CONFIG_SETTINGS_KEY);
  const sections = text === null ? null : conversion.sectionsOf(text);
  yield* writeLockedSectionsSteps(
    q,
    conversion.names,
    (stored) => conversion.upgrade(sections ?? stored),
    now,
  );
  if (text === null) return false;
  yield* deleteSettingSteps(q, CONFIG_SETTINGS_KEY);
  return true;
}

export function settingSectionsStore(store: Db, names: readonly string[]) {
  return {
    read: () => store.run((q) => readSettingSectionsSteps(q, names)),
    update: (change: (stored: Sections) => Sections) =>
      store.transaction((q) => updateSettingSectionsSteps(q, names, change)),
  };
}
