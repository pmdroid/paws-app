import Ajv2020 from "ajv/dist/2020";
import type { ErrorObject } from "ajv/dist/2020";
import { parse } from "yaml";
import { z } from "zod";
import { repositoryAgentProfileSchema, type AgentProfiles } from "../config";
import schema from "./schema/paws.schema.json" with { type: "json" };

export const REPOSITORY_CONFIG_PATH = ".agents/paws.yaml";

export type RepositoryVmResources = { cpus?: number; memory_gb?: number; disk_gb?: number };

export type RepositoryVm = {
  resources?: RepositoryVmResources;
  packages: string[];
};

export type RepositoryRules = { mode?: "shadow" | "enforce" };

export type RepositoryConfig = {
  vm: RepositoryVm;
  agents?: Partial<Pick<AgentProfiles, "implementer" | "reviewer">>;
  rules?: RepositoryRules;
  mainCommit?: string;
  error?: string;
};

type ConfigDocument = {
  version: 1;
  vm?: Partial<RepositoryVm>;
  agents?: unknown;
  rules?: RepositoryRules;
};

const agentsSchema = z.object({
  implementer: repositoryAgentProfileSchema.optional(),
  reviewer: repositoryAgentProfileSchema.optional(),
});

const validate = new Ajv2020({ allErrors: true, strict: true }).compile<ConfigDocument>(schema);

export function parseRepositoryConfig(text: string): RepositoryConfig {
  let value: unknown;
  try {
    value = parse(text, { uniqueKeys: true, version: "1.2" });
  } catch (error) {
    return invalidRepositoryConfig(`invalid YAML: ${firstLine(error)}`);
  }
  if (!validate(value)) return invalidRepositoryConfig(schemaMessage(validate.errors?.[0]));
  const { resources, packages = [] } = value.vm ?? {};
  const agents = agentsSchema.optional().safeParse(value.agents);
  if (!agents.success) {
    const issue = agents.error.issues[0]!;
    return invalidRepositoryConfig(`${["", "agents", ...issue.path].join("/")} ${issue.message}`);
  }
  return {
    ...(value.rules === undefined ? {} : { rules: value.rules }),
    vm: { ...(resources !== undefined ? { resources } : {}), packages },
    ...(agents.data === undefined ? {} : { agents: agents.data }),
  };
}

export function invalidRepositoryConfig(reason: string): RepositoryConfig {
  return { vm: { packages: [] }, error: `\`${REPOSITORY_CONFIG_PATH}\` is invalid: ${reason}` };
}

function schemaMessage(error: ErrorObject | undefined): string {
  if (error === undefined) return "does not match the schema";
  const at = error.instancePath === "" ? "the file" : error.instancePath;
  if (error.keyword === "additionalProperties")
    return `${at} has unknown key "${String(error.params.additionalProperty)}"`;
  if (error.keyword === "const") return `${at} must be 1`;
  return `${at} ${error.message ?? "does not match the schema"}`;
}

function firstLine(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split("\n")[0] ?? "";
}
