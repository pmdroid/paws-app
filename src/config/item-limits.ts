import { z } from "zod";
import { saveSettingsSection } from "./file";
import type { SettingSections } from "./settings-store";

export type ItemLimits = { turns: number; spendUsd: number };
export type StoredItemLimits = Partial<ItemLimits>;
export type ItemLimitSettings = {
  saved: StoredItemLimits;
  default: ItemLimits;
  effective: ItemLimits;
};
export type RepositoryItemLimits = { item_turns?: number; item_spend_usd?: number };

export const DEFAULT_ITEM_LIMITS: ItemLimits = { turns: 15, spendUsd: 60 };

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

export function effectiveItemLimits(
  sections: SettingSections,
  repository?: RepositoryItemLimits | null,
): ItemLimits {
  const saved = storedItemLimits(sections);
  return {
    turns: repository?.item_turns ?? saved.turns ?? DEFAULT_ITEM_LIMITS.turns,
    spendUsd: repository?.item_spend_usd ?? saved.spendUsd ?? DEFAULT_ITEM_LIMITS.spendUsd,
  };
}

export function readItemLimitSettings(sections: SettingSections): ItemLimitSettings {
  return {
    saved: storedItemLimits(sections),
    default: { ...DEFAULT_ITEM_LIMITS },
    effective: effectiveItemLimits(sections),
  };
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
