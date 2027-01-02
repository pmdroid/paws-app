import { z } from "zod";
import { modelSchema, providerSchema } from "../config";
import type { HelperPick } from "../helper-models";
import { HELPER_SETTINGS, type Step } from "../plugins";
import type { Definition } from "./definition";

type Saved = Definition["steps"][string]["with"];

/* Invariant: `own` is what the plugin sees. Paws keeps the provider and the model of a helper question for itself. */
export function settingsOf(
  { needs }: Pick<Step, "needs">,
  saved: Saved,
): Readonly<{ own: Saved; pick: HelperPick | null; wrong: string | null }> {
  if (!needs.includes("helper")) return { own: saved, pick: null, wrong: null };
  const own = Object.fromEntries(
    Object.entries(saved).filter(([name]) => !HELPER_SETTINGS.some((one) => one === name)),
  );
  const no = (wrong: string) => ({ own, pick: null, wrong });
  const { provider, model, effort } = saved;
  if (effort !== undefined) return no("effort: a helper question has none. Take this line out.");
  if (provider === undefined && model === undefined) return { own, pick: null, wrong: null };
  const from = providerSchema.optional().safeParse(provider);
  if (!from.success) return no("provider: use the name of an inference provider.");
  if (model === undefined) return no("model: a step that names a provider also names its model.");
  const one = modelSchema.safeParse(model);
  if (!one.success) return no("model: use the ID of one model.");
  return { own, pick: { provider: from.data, model: one.data }, wrong: null };
}

/* Invariant: The settings of a step as its plugin gets them, or what is wrong with them. */
export function checkedSettings(step: Step, saved: Saved) {
  const { own, wrong } = settingsOf(step, saved);
  return { wrong, checked: (step.settings ?? z.strictObject({})).safeParse(own) };
}
