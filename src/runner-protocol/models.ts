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

export function catalogModelId(model: string, models: readonly ModelChoice[]): string | undefined {
  if (models.some((entry) => entry.id === model)) return model;
  const match = /^claude-([a-z]+)-(\d+)(?:-(\d+))?$/.exec(model);
  if (!match || match[1] === "default") return undefined;
  const [, family, major, minor] = match as unknown as [string, string, string, string?];
  const name = `${family} ${minor === undefined ? major : `${major}.${minor}`}`;
  return models.find((entry) => entry.id === family && entry.name.trim().toLowerCase() === name)
    ?.id;
}

export const GOOGLE_AI_PLAN_MODELS = [
  "gemini-4-hydrogen",
  "gemini-4-neon",
  "gemini-4-carbon",
  "gemini-3.5-flash-lite",
  "gemini-flash-lite-latest",
].map((id) => `google-ai-plan/${id}`);

export const googleAiPlanModel = (model: string | null | undefined) =>
  model?.startsWith("google-ai-plan/") ?? false;
