import { z } from "zod";
import { profileSchema } from "../config";
import {
  listWorkspaceRepositoryNamesSteps,
  repositoryAgentSettingsSteps,
  saveRepositoryAgentSettingsSteps,
  type Db,
} from "../db";
import { journalCaught } from "../journal";
import type { RepositoryConfigReader } from "../repository-config";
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

export async function handleRepositoryAgentSettingsRequest(
  request: Request,
  options: {
    store: Db;
    workspaceId: string;
    csrfToken: string;
    trustedOrigin?: string;
    role?: string;
    readConfig: RepositoryConfigReader;
    audit: (action: string, subject: string) => Promise<void>;
  },
): Promise<Response> {
  if (
    !localRequest(request, options.trustedOrigin) ||
    (options.role !== undefined && !isWorkspaceAdmin(options.role))
  )
    return json(
      { error: "Only workspace admins can read or change repository agent settings." },
      403,
    );
  if (request.method !== "GET" && request.method !== "PUT")
    return json({ error: "Method not allowed" }, 405);
  if (request.method === "PUT" && !sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return json({ error: "CSRF token missing" }, 403);
  const name = new URL(request.url).searchParams.get("repository");
  if (!name || !/^[\w.-]+\/[\w.-]+$/.test(name))
    return json({ error: "Send the repository as owner/repo." }, 400);
  const { store, workspaceId } = options;
  try {
    const names = await store.run((q) => listWorkspaceRepositoryNamesSteps(q, workspaceId));
    const repository = names.find((candidate) => candidate.toLowerCase() === name.toLowerCase());
    if (!repository) return json({ error: "Repository is not in this workspace." }, 404);
    if (request.method === "GET") {
      const [saved, file] = await Promise.all([
        store.run((q) => repositoryAgentSettingsSteps(q, workspaceId, repository)),
        options.readConfig(repository),
      ]);
      return json({
        repository,
        ...(saved ?? settingsSchema.parse({})),
        requested: {
          implementer: file.agents?.implementer ?? null,
          reviewer: file.agents?.reviewer ?? null,
        },
        mainCommit: file.mainCommit ?? null,
        ...(file.error === undefined ? {} : { error: file.error }),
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
    await store.run((q) =>
      saveRepositoryAgentSettingsSteps(q, workspaceId, repository, settings.data),
    );
    await options.audit("settings.repository-agents", repository);
    return json({ repository, ...settings.data });
  } catch (error) {
    journalCaught(error, "repository-agents.handleRequest", null);
    return json({ error: "Repository agent settings could not be read or saved" }, 503);
  }
}
