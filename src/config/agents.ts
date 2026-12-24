import { journal } from "../journal";
import { SUPPORTED_AGENTS } from "../core";
import { z } from "zod";
import { saveSettingsSections, type ImplementerName, type PawsConfigFile } from "./file";
import type { EnvSource } from "./env";
import { ENV_SETTINGS, envSetting, settingSources } from "./env-settings";
import { queueSection, type QueueSettings } from "./queue";

export type AgentProfile = {
  agent: ImplementerName;
  model: string | null;
  effort?: string;
};
export type AgentProfiles = {
  implementer: AgentProfile;
  reviewer: AgentProfile;
  reviewerFallback?: AgentProfile;
};
export type AgentPreset = { implementer: AgentProfile; reviewer: AgentProfile };
export type AgentSettings = {
  defaults: AgentProfiles;
  presets?: Record<string, AgentPreset>;
  retiredAgent?: boolean;
};

const modelSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine(
    (value) =>
      !/\s/.test(value) &&
      [...value].every((char) => char.charCodeAt(0) > 31 && char.charCodeAt(0) !== 127),
  );
export const profileSchema = z.strictObject({
  agent: z.enum(SUPPORTED_AGENTS),
  model: modelSchema.nullable(),
  effort: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^[a-zA-Z0-9_-]+$/)
    .optional(),
});
export const BUNDLED_AGENT_EFFORTS = {
  claude: ["low", "medium", "high", "xhigh", "max"],
  codex: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
};

let noted = false;
export function ignoredHelperProfile() {
  if (noted) return;
  journal("Ignoring PAWS_DEFAULT_HELPER_* and agents.helper. Helpers use the workspace key.");
  noted = true;
}
export function readDefaultProfiles(env: EnvSource): AgentProfiles {
  if (Object.keys(env).some((key) => key.startsWith("PAWS_DEFAULT_HELPER_")))
    ignoredHelperProfile();
  function read(role: "implementer" | "reviewer", fallback: ImplementerName): AgentProfile;
  function read(role: "reviewerFallback"): AgentProfile | undefined;
  function read(role: keyof AgentProfiles, fallback?: ImplementerName): AgentProfile | undefined {
    const variables = ENV_SETTINGS[role];
    const agent = envSetting(env, role, "agent");
    if (agent === "grok") return fallback ? { agent: fallback, model: null } : undefined;
    const model = envSetting(env, role, "model");
    const effort = envSetting(env, role, "effort");
    if (agent === undefined) {
      const sources = settingSources(env, role, {});
      for (const field of [sources.model, sources.effort])
        if (field.source === "environment")
          throw new Error(`${field.variable} requires ${variables.agent}`);
      if (fallback === undefined) return undefined;
    }
    const result = profileSchema.safeParse({
      agent: agent ?? fallback,
      model: model ?? null,
      effort,
    });
    if (!result.success) {
      const issue = result.error.issues[0]!;
      throw new Error(`${variables[issue.path[0] as keyof typeof variables]}: ${issue.message}`);
    }
    const profile = result.data;
    const efforts =
      profile.agent === "opencode"
        ? Object.values(BUNDLED_AGENT_EFFORTS).flat()
        : BUNDLED_AGENT_EFFORTS[profile.agent];
    if (profile.effort && !efforts.includes(profile.effort))
      throw new Error(`${variables.effort} is not a supported effort for ${profile.agent}`);
    return profile.effort === undefined ? { agent: profile.agent, model: profile.model } : profile;
  }
  const profiles = {
    implementer: read("implementer", "claude"),
    reviewer: read("reviewer", "codex"),
  };
  if (profiles.implementer.agent === profiles.reviewer.agent) {
    if (envSetting(env, "reviewer", "agent") === "grok")
      profiles.reviewer = { agent: "claude", model: null };
    else if (envSetting(env, "implementer", "agent") === "grok")
      profiles.implementer = { agent: "codex", model: null };
  }
  try {
    validateIndependence(profiles);
  } catch (error) {
    throw new Error(
      `${ENV_SETTINGS.implementer.agent}, ${ENV_SETTINGS.implementer.model}, ${ENV_SETTINGS.reviewer.agent}, ${ENV_SETTINGS.reviewer.model}: ${(error as Error).message}`,
      { cause: error },
    );
  }
  const reviewerFallback = read("reviewerFallback");
  const agent = reviewerFallback?.agent;
  if (agent && agent !== "claude" && agent !== "codex")
    throw new Error(`${ENV_SETTINGS.reviewerFallback.agent} must be claude or codex`);
  if (agent === profiles.reviewer.agent && envSetting(env, "reviewer", "agent") !== "grok")
    throw new Error(`${ENV_SETTINGS.reviewerFallback.agent} must differ from the reviewer`);
  return {
    ...profiles,
    ...(reviewerFallback &&
      reviewerFallback.agent !== profiles.reviewer.agent && { reviewerFallback }),
  };
}

export const repositoryAgentProfileSchema = profileSchema.extend({
  model: profileSchema.shape.model.default(null),
  /** Fast mode is retired: a repository file that still sets it loads, and the value is ignored. */
  fast: z.boolean().optional(),
});

/** A saved or repository profile without the retired `fast` key. */
export function withoutFast<T extends object>(profile: T): Omit<T, "fast"> {
  const { fast: _fast, ...rest } = profile as T & { fast?: unknown };
  return rest;
}

export function versionedModel(id: string) {
  const match = /^[a-z]+-(\d+(?:\.\d+)*)-(.+)$/.exec(id);
  if (match) return { family: match[2]!.toLowerCase(), version: match[1]!.split(".").map(BigInt) };
  const named = /^claude-([a-z]+)-(\d+(?:-\d+)*)$/.exec(id);
  if (named) return { family: named[1]!, version: named[2]!.split("-").map(BigInt) };
}

const settingsSchema = z.strictObject({
  defaults: z.strictObject({
    implementer: profileSchema,
    reviewer: profileSchema,
    reviewerFallback: profileSchema.optional(),
  }),
  presets: z
    .record(
      z
        .string()
        .refine(
          (name) =>
            name.trim().length >= 1 && name.trim().length <= 40 && /^[a-zA-Z0-9 ._-]+$/.test(name),
        ),
      z.strictObject({ implementer: profileSchema, reviewer: profileSchema }),
    )
    .optional(),
});

export function parseAgentSettings(value: unknown): AgentSettings {
  const settings = settingsSchema.parse(value);
  const names = new Set<string>();
  for (const name of Object.keys(settings.presets ?? {})) {
    const key = name.trim().toLowerCase();
    if (names.has(key)) throw new Error(`Duplicate preset: ${name}`);
    names.add(key);
  }
  for (const [name, preset] of Object.entries(settings.presets ?? {})) {
    try {
      validateIndependence(preset);
    } catch (error) {
      throw new Error(`Preset ${name}: ${(error as Error).message}`, { cause: error });
    }
  }
  validateIndependence(settings.defaults);
  if (settings.defaults.reviewerFallback?.agent === settings.defaults.reviewer.agent)
    throw new Error("The reviewer fallback must use a different agent than the reviewer");
  return settings;
}

const REVIEW_PATHS: Partial<Record<ImplementerName, "review command" | "ACP reviewer">> = {
  claude: "review command",
  codex: "review command",
  opencode: "ACP reviewer",
};

function validateIndependence(profiles: AgentProfiles): void {
  for (const reviewer of [profiles.reviewer, profiles.reviewerFallback])
    if (reviewer && REVIEW_PATHS[reviewer.agent] === undefined)
      throw new Error(`Paws has no review path for ${reviewer.agent}; choose another reviewer`);
  if (
    profiles.implementer.agent === profiles.reviewer.agent &&
    profiles.implementer.model === profiles.reviewer.model
  ) {
    throw new Error("Implementer and reviewer must use different agents or different models");
  }
}

export function readAgentSettings(config: PawsConfigFile): AgentSettings {
  return structuredClone(config.agentSettings ?? { defaults: config.deploymentDefaults.profiles });
}

export function resolveAgentProfiles(config: PawsConfigFile): AgentProfiles {
  const { defaults } = readAgentSettings(config);
  const { implementer, reviewer, reviewerFallback: fallback } = defaults;
  return {
    implementer,
    reviewer,

    ...(fallback && fallback.agent !== reviewer.agent ? { reviewerFallback: fallback } : {}),
  };
}

export function parseAgentSettingsSection(
  section: unknown,
  profiles: AgentProfiles,
): AgentSettings | null {
  // The retired `allowed` list and `failover_context` choice still load and are ignored; the
  // startup settings upgrade drops them.
  const agents = section as
    | {
        implementer?: unknown;
        defaults?: Record<string, Partial<AgentProfile>>;
        presets?: Record<string, Partial<AgentPreset>>;
      }
    | undefined;
  let retiredAgent =
    agents?.implementer === "grok" ||
    Object.values(agents?.defaults ?? {}).some((profile) => profile?.agent === "grok");
  if (!agents?.presets) return retiredAgent ? { defaults: profiles, retiredAgent } : null;
  const presets = Object.fromEntries(
    Object.entries(agents.presets).map(([name, preset]) => {
      const role = (key: keyof AgentPreset): Partial<AgentProfile> => {
        const saved = preset[key];
        if (saved?.agent !== "grok") return { model: null, ...withoutFast(saved ?? {}) };
        retiredAgent = true;
        return profiles[key];
      };
      const implementer = role("implementer"),
        reviewer = role("reviewer");
      if (
        (preset.implementer?.agent === "grok" || preset.reviewer?.agent === "grok") &&
        implementer.agent === reviewer.agent
      )
        return [name, { implementer: profiles.implementer, reviewer: profiles.reviewer }];
      return [name, { implementer, reviewer }];
    }),
  );
  const result = parseAgentSettings({ defaults: profiles, presets });
  return retiredAgent ? { ...result, retiredAgent } : result;
}

export function ignoredAgentDefaults(section: unknown): string | undefined {
  const defaults = (section as { defaults?: Record<string, Partial<AgentProfile>> } | undefined)
    ?.defaults;
  const dropped: string[] = [];
  for (const key of ["reviewer_fallback", "helper"]) {
    if (!defaults || !Object.hasOwn(defaults, key)) continue;
    const { agent, model } = defaults[key] ?? {};
    const values = [agent, model].map((value) => (typeof value === "string" ? value : null));
    dropped.push(`agents.defaults.${key}=${JSON.stringify(values)}`);
  }
  if (dropped.length) return `Ignored saved agent defaults ${dropped.join(", ")}`;
}

export function agentsSection(current: unknown, input: AgentSettings): Record<string, unknown> {
  const settings = parseAgentSettings(input);
  const {
    defaults: previousDefaults,
    presets: _presets,
    allowed: _allowed,
    failover_context: _failoverContext,
    ...rest
  } = (typeof current === "object" && current !== null ? current : {}) as Record<string, unknown>;
  const legacyDefaults = { ...(previousDefaults as Record<string, unknown> | undefined) };
  if (rest.implementer === "grok") delete rest.implementer;
  for (const [key, profile] of Object.entries(legacyDefaults))
    if ((profile as Partial<AgentProfile> | null)?.agent === "grok") delete legacyDefaults[key];
  delete legacyDefaults.reviewer_fallback;
  delete legacyDefaults.helper;
  return {
    ...rest,
    ...(Object.keys(legacyDefaults).length ? { defaults: legacyDefaults } : {}),
    ...(settings.presets && Object.keys(settings.presets).length > 0
      ? {
          presets: Object.fromEntries(
            Object.entries(settings.presets).map(([name, preset]) => [
              name,
              {
                implementer: profileSection(preset.implementer),
                reviewer: profileSection(preset.reviewer),
              },
            ]),
          ),
        }
      : {}),
  };
}

export function writeAgentSettings(
  path: string,
  input: AgentSettings,
  queue?: QueueSettings,
): Promise<void> {
  return saveSettingsSections(path, (stored) => ({
    agents: agentsSection(stored["agents"], input),
    ...(queue === undefined ? {} : { queue: queueSection(queue) }),
  }));
}

function profileSection(profile: AgentProfile): Record<string, unknown> {
  return {
    agent: profile.agent,
    ...(profile.model === null ? {} : { model: profile.model }),
    ...(profile.effort === undefined ? {} : { effort: profile.effort }),
  };
}
