import { RunnerLivePreviewSchema, type RunnerLivePreview } from "../runner-protocol";
import type { RepositoryConfig } from "./parse";

export type RepositoryPreview = Omit<RunnerLivePreview, "timeLimitMinutes" | "expose"> & {
  install?: string;
  time_limit_minutes?: number;
  expose?: "node_port" | "service";
  secrets?: string[];
};
type Target = "checks" | "preview" | "agent";
export type RepositorySecrets = {
  provider: `secrets-provider:${string}`;
  default_for?: Target[];
  values: Record<string, string | { ref: string; for?: Target[] }>;
};

/* Invariant: `paths` and `except` only tell Closeout when an item is needed. Everything else runs every item. */
export type RepositorySetupItem = {
  id: string;
  run: string;
  timeoutSeconds: number;
  paths?: string[];
  except?: string[];
};
export type SetupEntry = Omit<RepositorySetupItem, "timeoutSeconds"> & { timeout?: string };

export type RunConfiguration = {
  preview?: RepositoryPreview;
  secrets?: RepositorySecrets;
  // Why: The plugins that this repository chose, each by its plain name, such as `findings` or `mcp/sentry`.
  plugins?: string[];
  // Why: Each part has the name that an event plugin declares as its `repositoryEvent`.
  events?: Record<string, { start?: "propose" | "start"; checks?: string[] } | undefined>;
};

const DEFAULT_SETUP_TIMEOUT = "10m";
const MAX_SETUP_SECONDS = 60 * 60;

// Why: A literal that starts with `/setup/` counts as an HTTP route in the dashboard route inventory.
export const setupField = (index: number, field: string): string =>
  ["", "setup", index, field].join("/");

export function setupItems(
  entries: readonly SetupEntry[] | undefined,
): RepositorySetupItem[] | undefined | string {
  const seen = new Set<string>();
  const items: RepositorySetupItem[] = [];
  for (const [index, { timeout = DEFAULT_SETUP_TIMEOUT, ...entry }] of (entries ?? []).entries()) {
    if (seen.has(entry.id)) return `${setupField(index, "id")} repeats the id ${entry.id}`;
    seen.add(entry.id);
    const timeoutSeconds = Number(timeout.slice(0, -1)) * (timeout.endsWith("m") ? 60 : 1);
    if (timeoutSeconds > MAX_SETUP_SECONDS)
      return `${setupField(index, "timeout")} must not exceed 60m`;
    items.push({ ...entry, timeoutSeconds });
  }
  return entries && items;
}

export function livePreviewFor(config: RunConfiguration): RunnerLivePreview | undefined {
  if (!config.preview) return;
  const { command, path, port, time_limit_minutes, fixtures, expose } = config.preview;
  return RunnerLivePreviewSchema.safeParse({
    command,
    path,
    port,
    timeLimitMinutes: time_limit_minutes,
    fixtures,
    expose,
  }).data;
}

export function secretsForRun(config: RepositoryConfig, run: "implementer" | "checks" | "preview") {
  const secrets = config.secrets;
  if (!secrets) return [];
  return Object.entries(secrets.values).flatMap(([name, value]) => {
    const { ref, for: assigned } =
      typeof value === "string" ? { ref: value, for: undefined } : value;
    const targets = (assigned ?? secrets.default_for ?? ["checks"]).filter((target) => {
      if (target === "preview")
        return (
          run !== "checks" && !!config.preview && (config.preview.secrets?.includes(name) ?? true)
        );
      return target === "agent" ? run === "implementer" : run === "checks";
    });
    return targets.length ? [{ name, ref, targets }] : [];
  });
}
