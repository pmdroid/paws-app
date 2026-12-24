import { z } from "zod";
import { isVerifyConfig, type VerifyStages } from "../closeout-spec";
import { experimentalSettings } from "../config";
import { createPluginRegistry, PluginConfigError, safeStageConfig } from "../plugins";
import { trustedPipeline, type RepositoryConfig } from "../repository-config";
import type { VerifyRegistration } from "./verify-stages";

const entries = z.array(
  z.strictObject({ use: z.string().regex(/^[a-z][a-z0-9-]*$/), with: z.unknown().optional() }),
);
export type Pipeline = NonNullable<VerifyStages["pipeline"]>;

export function resolvePipeline(
  home: string,
  file?: RepositoryConfig,
  stages: readonly VerifyRegistration[] = [],
): Pipeline | undefined {
  if (!file || !experimentalSettings(home).pluginSystem) return;
  const source = trustedPipeline(file);
  if (!source) return;
  if (source.commit !== file.mainCommit)
    throw new PluginConfigError("Pipeline must come from the approved main commit");
  const parsed = entries.safeParse(source.entries);
  if (!parsed.success)
    throw new PluginConfigError(
      "Invalid pipeline. Use a list of verify stages with only use and optional with.",
    );
  if (!parsed.data.length) return;
  const registry = createPluginRegistry(
    stages.map(({ plugin }) => ({ definition: plugin.definition })),
  );
  return Object.freeze(
    parsed.data.map(({ use, with: settings }, index) => {
      const definition = registry.resolveInstalled("stage", use);
      const label = "pipeline[" + index + "] " + use;
      if (
        !definition ||
        !stages.some(({ plugin }) => plugin.definition.name === use && plugin.phase === "verify")
      )
        throw new PluginConfigError(label + " is not an installed verify stage");
      const config = settings === undefined ? {} : settings;
      if (
        !safeStageConfig(config, definition) ||
        !isVerifyConfig(config) ||
        !registry.validateConfig("stage:" + use, config)
      )
        throw new PluginConfigError(label + " has invalid or forbidden settings");
      return Object.freeze({
        stageId: use,
        implementationVersion: definition.implementationVersion,
        config: structuredClone(config),
      });
    }),
  );
}

export function checkPipeline(
  home: string,
  pipeline: Pipeline | undefined,
  registrations: readonly VerifyRegistration[] = [],
) {
  if (!pipeline?.length || !experimentalSettings(home).pluginSystem) return;
  for (const pinned of pipeline) {
    const matches = registrations.filter(({ plugin }) => plugin.definition.name === pinned.stageId);
    const stage = matches[0]?.plugin;
    if (
      matches.length !== 1 ||
      !stage ||
      stage.phase !== "verify" ||
      stage.definition.implementationVersion !== pinned.implementationVersion
    )
      throw new PluginConfigError("Pipeline stage changed. Start a new attempt.");
  }
  return pipeline;
}
