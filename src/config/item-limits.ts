import { z } from "zod";
import { saveSettingsSection } from "./file";
import type { SettingSections } from "./settings-store";

/** A limit of 0 is off. */
export type ItemLimits = { turns: number; spendUsd: number };
export type StoredItemLimits = Partial<ItemLimits>;
export type ItemLimitSettings = { saved: StoredItemLimits; effective: ItemLimits };
export type RepositoryItemLimits = { item_turns?: number; item_spend_usd?: number };

const whole = (max: number) =>
  z
    .number("must be a number")
    .int("must be a whole number")
    .min(0, "must be at least 0")
    .max(max, `must be at most ${max}`);
const turns = whole(1_000);
const spendUsd = whole(10_000);
const settingsSchema = z.strictObject({ turns: turns.optional(), spendUsd: spendUsd.optional() });
const storedSchema = z.object({ turns: turns.optional(), spend_usd: spendUsd.optional() });

export function storedItemLimits(sections: SettingSections): StoredItemLimits {
  const parsed = storedSchema.safeParse(sections["item_limits"] ?? {});
  if (!parsed.success) return {};
  const stored = parsed.data;
  return {
    ...(stored.turns === undefined ? {} : { turns: stored.turns }),
    ...(stored.spend_usd === undefined ? {} : { spendUsd: stored.spend_usd }),
  };
}

/** Which limits the workspace turned on: a saved value above 0. */
export function itemLimitsOn(sections: SettingSections): { turns: boolean; spendUsd: boolean } {
  const saved = storedItemLimits(sections);
  return { turns: (saved.turns ?? 0) > 0, spendUsd: (saved.spendUsd ?? 0) > 0 };
}

/**
 * A limit applies only when the workspace saved one above 0; a repository's value then wins over
 * the saved one. A limit that is off is 0.
 */
export function effectiveItemLimits(
  sections: SettingSections,
  repository?: RepositoryItemLimits | null,
): ItemLimits {
  const saved = storedItemLimits(sections);
  const on = itemLimitsOn(sections);
  return {
    turns: on.turns ? (repository?.item_turns ?? saved.turns ?? 0) : 0,
    spendUsd: on.spendUsd ? (repository?.item_spend_usd ?? saved.spendUsd ?? 0) : 0,
  };
}

export function readItemLimitSettings(sections: SettingSections): ItemLimitSettings {
  return { saved: storedItemLimits(sections), effective: effectiveItemLimits(sections) };
}

export function parseItemLimitSettings(value: unknown): StoredItemLimits {
  const result = settingsSchema.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0];
    const field = issue?.path.join(".");
    throw new Error(
      `${field ? `Item limit ${field}` : "Item limits"} ${issue?.message ?? "is invalid"}`,
    );
  }
  return result.data;
}

export function writeItemLimits(path: string, settings: StoredItemLimits): Promise<void> {
  const value = {
    ...(settings.turns === undefined ? {} : { turns: settings.turns }),
    ...(settings.spendUsd === undefined ? {} : { spend_usd: settings.spendUsd }),
  };
  return saveSettingsSection(path, "item_limits", Object.keys(value).length ? value : undefined);
}
