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
  helper?: AgentProfile;
};
export type AgentPreset = { implementer: AgentProfile; reviewer: AgentProfile };
const failoverContextSchema = z.enum(["note", "recent", "full"]);
export type AgentSettings = {
  failoverContext?: z.infer<typeof failoverContextSchema>;
  defaults: AgentProfiles;
  presets?: Record<string, AgentPreset>;
  allowed?: z.infer<typeof allowlistSchema>;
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
  agent: z.enum(["claude", "grok", "codex", "opencode"]),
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
  grok: ["low", "medium", "high", "xhigh"],
};

export function readDefaultProfiles(env: EnvSource): AgentProfiles {
  function read(role: "implementer" | "reviewer", fallback: ImplementerName): AgentProfile;
  function read(role: "reviewerFallback" | "helper"): AgentProfile | undefined;
  function read(role: keyof AgentProfiles, fallback?: ImplementerName): AgentProfile | undefined {
    const variables = ENV_SETTINGS[role];
    const agent = envSetting(env, role, "agent");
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
  try {
    validateIndependence(profiles);
  } catch (error) {
    throw new Error(
      `${ENV_SETTINGS.implementer.agent}, ${ENV_SETTINGS.implementer.model}, ${ENV_SETTINGS.reviewer.agent}, ${ENV_SETTINGS.reviewer.model}: ${(error as Error).message}`,
      { cause: error },
    );
  }
  const reviewerFallback = read("reviewerFallback");
  const helper = read("helper");
  const agent = reviewerFallback?.agent;
  if (agent && agent !== "claude" && agent !== "codex")
    throw new Error(`${ENV_SETTINGS.reviewerFallback.agent} must be claude or codex`);
  if (agent === profiles.reviewer.agent)
    throw new Error(`${ENV_SETTINGS.reviewerFallback.agent} must differ from the reviewer`);
  return { ...profiles, ...(reviewerFallback && { reviewerFallback }), ...(helper && { helper }) };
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

export function modelMatches(id: string, selection: string): boolean {
  return id === selection || versionedModel(id)?.family === selection.toLowerCase();
}

const allowlistSchema = z.strictObject({
  agents: z.array(profileSchema.shape.agent).optional(),
  models: z.partialRecord(profileSchema.shape.agent, z.array(modelSchema)).optional(),
});

export function workspaceProfileAllowed(
  { agent, model }: AgentProfile,
  allowed: AgentSettings["allowed"],
): boolean {
  const models = allowed?.models?.[agent];
  return (
    (!allowed?.agents || allowed.agents.includes(agent)) &&
    (!models || (model !== null && models.some((selection) => modelMatches(model, selection))))
  );
}

const settingsSchema = z.strictObject({
  failoverContext: failoverContextSchema.optional(),
  allowed: allowlistSchema.optional(),
  defaults: z.strictObject({
    implementer: profileSchema,
    reviewer: profileSchema,
    reviewerFallback: profileSchema.optional(),
    helper: profileSchema.optional(),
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
  for (const role of ["implementer", "reviewer", "reviewerFallback"] as const) {
    const profile = settings.defaults[role];
    if (profile && !workspaceProfileAllowed(profile, settings.allowed))
      throw new Error(`The ${role} default is not allowed for this workspace`);
  }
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
  grok: "ACP reviewer",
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

export type AgentLabelProblem = {
  role: "implementer" | "reviewer";
  label: string;
  reason: "unknown_preset" | "conflicting_presets";
};

export function resolveAgentProfiles(
  config: PawsConfigFile,
  labels?: { implementer?: string; reviewer?: string },
): AgentProfiles & { labelProblems?: AgentLabelProblem[] } {
  const settings = readAgentSettings(config);
  const labelProblems: AgentLabelProblem[] = [];
  const key = (name: string) => name.trim().toLowerCase();
  const found: { role: "implementer" | "reviewer"; label: string; name: string }[] = [];
  for (const role of ["implementer", "reviewer"] as const) {
    const label = labels?.[role];
    if (label === undefined) continue;
    const name = Object.keys(settings.presets ?? {}).find((preset) => key(preset) === key(label));
    if (name === undefined) labelProblems.push({ role, label, reason: "unknown_preset" });
    else found.push({ role, label, name });
  }
  let { implementer, reviewer } = settings.defaults;
  if (new Set(found.map((entry) => key(entry.name))).size > 1)
    for (const { role, label } of found)
      labelProblems.push({ role, label, reason: "conflicting_presets" });
  else if (found[0] && labelProblems.length === 0)
    ({ implementer, reviewer } = settings.presets![found[0].name]!);
  const fallback = settings.defaults.reviewerFallback;
  return {
    implementer,
    ...(labels === undefined ? {} : { labelProblems }),
    reviewer,
    ...(settings.defaults.helper ? { helper: settings.defaults.helper } : {}),
    ...(fallback && fallback.agent !== reviewer.agent ? { reviewerFallback: fallback } : {}),
  };
}

export function parseAgentSettingsSection(
  section: unknown,
  profiles: AgentProfiles,
): AgentSettings | null {
  const agents = section as
    | {
        failover_context?: AgentSettings["failoverContext"];
        allowed?: AgentSettings["allowed"];
        presets?: Record<string, Partial<Record<keyof AgentPreset, object>>>;
      }
    | undefined;
  if (
    agents?.presets === undefined &&
    agents?.allowed === undefined &&
    agents?.failover_context === undefined
  )
    return null;
  return parseAgentSettings({
    defaults: profiles,
    ...(agents?.allowed === undefined ? {} : { allowed: agents.allowed }),
    ...(agents?.failover_context === undefined ? {} : { failoverContext: agents.failover_context }),
    ...(agents?.presets === undefined
      ? {}
      : {
          presets: Object.fromEntries(
            Object.entries(agents.presets).map(([name, preset]) => [
              name,
              {
                implementer: { model: null, ...withoutFast(preset.implementer ?? {}) },
                reviewer: { model: null, ...withoutFast(preset.reviewer ?? {}) },
              },
            ]),
          ),
        }),
  });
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
    ...rest
  } = (typeof current === "object" && current !== null ? current : {}) as Record<string, unknown>;
  const legacyDefaults = { ...(previousDefaults as Record<string, unknown> | undefined) };
  delete legacyDefaults.reviewer_fallback;
  delete legacyDefaults.helper;
  return {
    ...rest,
    ...(settings.allowed === undefined ? {} : { allowed: settings.allowed }),
    ...(settings.failoverContext === undefined
      ? {}
      : { failover_context: settings.failoverContext }),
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
