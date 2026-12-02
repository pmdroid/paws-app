import Ajv2020 from "ajv/dist/2020";
import type { ErrorObject } from "ajv/dist/2020";
import { parse } from "yaml";
import schema from "./schema/paws.schema.json" with { type: "json" };

export const REPOSITORY_CONFIG_PATH = ".agents/paws.yaml";

export type RepositoryVmResources = { cpus?: number; memory_gb?: number; disk_gb?: number };

export type RepositoryVm = {
  resources?: RepositoryVmResources;
  packages: string[];
};

export type RepositoryConfig = { vm: RepositoryVm; error?: string };

type ConfigDocument = { version: 1; vm?: Partial<RepositoryVm> };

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
  return { vm: { ...(resources !== undefined ? { resources } : {}), packages } };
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
