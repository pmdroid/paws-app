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

export type RunConfiguration = {
  preview?: RepositoryPreview;
  secrets?: RepositorySecrets;
  // Why: The plugins that this repository chose, each by its plain name, such as `findings` or `mcp/sentry`.
  plugins?: string[];
  // Why: Each part has the name that an event plugin declares as its `repositoryEvent`.
  events?: Record<string, { start?: "propose" | "start"; checks?: string[] } | undefined>;
};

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
