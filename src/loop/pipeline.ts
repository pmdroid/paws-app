import { z } from "zod";
import { isVerifyConfig, type VerifyStages } from "../closeout-spec";
import { experimentalSettings } from "../config";
import {
  createPluginRegistry,
  missingStageNeeds,
  PluginConfigError,
  safeStageConfig,
} from "../plugins";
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
      const stage = stages.find(
        ({ plugin }) => plugin.definition.name === use && plugin.phase === "verify",
      );
      if (!definition || !stage)
        throw new PluginConfigError(
          `pipeline[${index}] needs the ${use} plugin, which isn't installed or didn't start`,
        );
      const lacking = stage.capabilities ? [] : missingStageNeeds(definition.needs);
      if (lacking.length)
        throw new PluginConfigError(
          `${label} needs ${lacking.join(" and ")}, and Paws can't give a check that yet`,
        );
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

export function changedStage(
  home: string,
  pipeline: Pipeline | undefined,
  registrations: readonly VerifyRegistration[] = [],
): string | undefined {
  if (!pipeline?.length || !experimentalSettings(home).pluginSystem) return;
  // Why: Closeout holds the work while a stage is missing. Its plugin can come back in the same version.
  return pipeline.find((pinned) =>
    registrations.some(
      ({ plugin: { definition } }) =>
        definition.name === pinned.stageId &&
        definition.implementationVersion !== pinned.implementationVersion,
    ),
  )?.stageId;
}

export function checkPipeline(
  home: string,
  pipeline: Pipeline | undefined,
  registrations: readonly VerifyRegistration[] = [],
) {
  if (!pipeline?.length || !experimentalSettings(home).pluginSystem) return;
  const changed = changedStage(home, pipeline, registrations);
  if (changed)
    throw new PluginConfigError(
      `The ${changed} plugin changed during this attempt. Retry to start a new attempt.`,
    );
  return pipeline;
}
