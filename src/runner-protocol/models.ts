import type { ModelFamily } from "../core";

type ModelChoice = { id: string; name: string; description?: string };

const LONG_CONTEXT = /\s*\(1M context\)\s*/i;

export function longContextModel(model: ModelChoice): boolean {
  return (
    model.id.toLowerCase().endsWith("[1m]") ||
    LONG_CONTEXT.test(model.name) ||
    LONG_CONTEXT.test(model.description ?? "")
  );
}

export function labelModels<T extends ModelChoice>(
  models: readonly T[],
): Array<T & { longContext: boolean }> {
  return models.map((model) => {
    if (!longContextModel(model)) return { ...model, longContext: false };
    const id = model.id.replace(/\[1m\]$/i, "");
    const standard = models.find(
      (entry) => entry.id !== model.id && entry.id === id && !longContextModel(entry),
    );
    const name = standard?.name ?? (model.name.replace(LONG_CONTEXT, " ").trim() || id);
    return { ...model, name: `${name} · 1M context`, longContext: true };
  });
}

/* Why: An agent can list its newest models by family, as "opus" with the name "Opus 4.6". `modelFamily`
 * is what the agent's plugin makes of a model's ID. */
export function catalogModelId(
  model: string,
  models: readonly ModelChoice[],
  modelFamily?: (model: string) => ModelFamily | null,
): string | undefined {
  if (models.some((entry) => entry.id === model)) return model;
  const named = modelFamily?.(model);
  if (!named || named.version.length > 2 || named.family === "default") return undefined;
  const name = `${named.family} ${named.version.join(".")}`;
  return models.find(
    (entry) => entry.id === named.family && entry.name.trim().toLowerCase() === name,
  )?.id;
}
