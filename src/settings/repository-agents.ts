import { z } from "zod";
import {
  loadSettings,
  profileSchema,
  readAgentSettings,
  type AgentProfile,
  type AgentProfiles,
} from "../config";
import {
  listWorkspaceRepositoryNamesSteps,
  listWorkspaceRepositoriesSteps,
  repositoryAgentSettingsSteps,
  saveRepositoryAgentSettingsSteps,
  type Db,
  type RepositoryAgentSettings,
} from "../db";
import { journalCaught } from "../journal";
import { resolveRepositorySettings, type RepositoryConfigReader } from "../repository-config";
import { repositoryProfilePreviewSteps } from "../runner-models";
import { isWorkspaceAdmin } from "../workspace";
import { json, localRequest, readJson, sameToken } from "./handler";

export const REPOSITORY_AGENT_SETTINGS_PATH = "/api/settings/repository-agents";

const agent = profileSchema.shape.agent;
const settingsSchema = z.strictObject({
  allowedAgents: z.array(agent).nullable().default(null),
  allowedModels: z
    .partialRecord(agent, z.array(profileSchema.shape.model.unwrap()))
    .nullable()
    .default(null),
  maxEffort: z.partialRecord(agent, profileSchema.shape.effort.unwrap()).nullable().default(null),
  reviewer: profileSchema.nullable().default(null),
});

async function effectiveProfiles(
  store: Db,
  workspaceId: string,
  defaults: AgentProfiles,
  requested: Record<"implementer" | "reviewer", AgentProfile | null>,
  limits: RepositoryAgentSettings,
  override: AgentProfile | null,
) {
  const [implementer, reviewer] = await store.run(function* (q) {
    return [
      requested.implementer &&
        (yield* repositoryProfilePreviewSteps(q, workspaceId, requested.implementer, limits)),
      override || !requested.reviewer
        ? null
        : yield* repositoryProfilePreviewSteps(q, workspaceId, requested.reviewer, limits),
    ] as const;
  });
  const result = (role: keyof typeof requested, chosen: AgentProfile | string | null) =>
    typeof chosen === "string" || chosen === null
      ? { profile: defaults[role], reason: chosen ?? "Workspace default" }
      : {
          profile: chosen,
          reason:
            requested[role]?.effort && chosen.effort !== requested[role]?.effort
              ? `Clamped to ${chosen.effort}`
              : "Allowed",
        };
  const same = (a: AgentProfile, b: AgentProfile) => a.agent === b.agent && a.model === b.model;
  const first = result("implementer", implementer);
  const second = override
    ? { profile: override, reason: "Set by an admin" }
    : result("reviewer", reviewer);
  const conflict = "Implementer and reviewer must use different agents or models";
  if (same(first.profile, second.profile)) {
    if (reviewer && typeof reviewer !== "string" && !same(first.profile, defaults.reviewer))
      return { implementer: first, reviewer: result("reviewer", conflict) };
    return {
      implementer:
        typeof implementer === "object" && implementer ? result("implementer", conflict) : first,
      reviewer:
        reviewer && typeof reviewer !== "string" && same(defaults.implementer, reviewer)
          ? result("reviewer", conflict)
          : second,
    };
  }
  return { implementer: first, reviewer: second };
}

export async function handleRepositoryAgentSettingsRequest(
  request: Request,
  options: {
    store: Db;
    workspaceId: string;
    csrfToken: string;
    trustedOrigin?: string;
    role?: string;
    teamIds?: readonly string[];
    home: string;
    readConfig: RepositoryConfigReader;
    audit: (action: string, subject: string) => Promise<void>;
  },
): Promise<Response> {
  const admin = options.role === undefined || isWorkspaceAdmin(options.role);
  if (!localRequest(request, options.trustedOrigin) || (!admin && request.method !== "GET"))
    return json({ error: "Repository agent settings access denied." }, 403);
  if (request.method !== "GET" && request.method !== "PUT")
    return json({ error: "Method not allowed" }, 405);
  if (request.method === "PUT" && !sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return json({ error: "CSRF token missing" }, 403);
  const name = new URL(request.url).searchParams.get("repository");
  if (!name || !/^[\w.-]+\/[\w.-]+$/.test(name))
    return json({ error: "Send the repository as owner/repo." }, 400);
  const { store, workspaceId } = options;
  try {
    const names = await store.run(function* (q) {
      if (admin) return yield* listWorkspaceRepositoryNamesSteps(q, workspaceId);
      return (yield* listWorkspaceRepositoriesSteps(q, workspaceId))
        .filter(({ teamId }) => options.teamIds?.includes(teamId))
        .map(({ repository }) => repository);
    });
    const repository = names.find((candidate) => candidate.toLowerCase() === name.toLowerCase());
    if (!repository) return json({ error: "Repository is not in this workspace." }, 404);
    const [saved, file] = await Promise.all([
      store.run((q) => repositoryAgentSettingsSteps(q, workspaceId, repository)),
      options.readConfig(repository),
    ]);
    const { agents, agentSources: source } = resolveRepositorySettings(file, { agents: saved });
    if (request.method === "GET") {
      const requested = {
        implementer: file.agents?.implementer ?? null,
        reviewer: file.agents?.reviewer ?? null,
      };
      return json({
        repository,
        ...(admin ? { ...agents, source } : {}),
        requested,
        effective: await effectiveProfiles(
          store,
          workspaceId,
          readAgentSettings(loadSettings(options.home)).defaults,
          requested,
          agents,
          source.reviewer === "dashboard" ? agents.reviewer : null,
        ),
        mainCommit: file.mainCommit ?? null,
        ...(file.error === undefined
          ? {}
          : { error: admin ? file.error : "Could not read .agents/paws.yaml on main." }),
      });
    }
    let body: unknown;
    try {
      body = await readJson(request);
    } catch (error) {
      journalCaught(error, "repository-agents.readJson", null);
      return json({ error: "Expected a JSON body of at most 128 KiB" }, 400);
    }
    const settings = settingsSchema.safeParse(body);
    if (!settings.success) return json({ error: "Invalid repository agent settings" }, 400);
    const patch: Partial<RepositoryAgentSettings> = { ...settings.data };
    for (const key of Object.keys(source) as (keyof RepositoryAgentSettings)[]) {
      if (source[key] !== "paws.yaml") continue;
      if (Object.hasOwn(body as object, key))
        return json({ error: `${key} comes from .agents/paws.yaml on main` }, 409);
      delete patch[key];
    }
    if (Object.keys(patch).length) {
      await store.run((q) => saveRepositoryAgentSettingsSteps(q, workspaceId, repository, patch));
      await options.audit("settings.repository-agents", repository);
    }
    const updated = resolveRepositorySettings(file, { agents: { ...agents, ...patch } });
    return json({ repository, ...updated.agents, source: updated.agentSources });
  } catch (error) {
    journalCaught(error, "repository-agents.handleRequest", null);
    return json({ error: "Repository agent settings could not be read or saved" }, 503);
  }
}
