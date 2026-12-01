import Ajv2020 from "ajv/dist/2020";
import type { ErrorObject } from "ajv/dist/2020";
import { parse } from "yaml";
import schema from "./schema/vm.schema.json" with { type: "json" };

export const REPOSITORY_VM_PATH = ".agents/vm.yaml";

export type RepositoryVmResources = { cpus?: number; memory_gb?: number; disk_gb?: number };

export type RepositoryVm = {
  resources?: RepositoryVmResources;
  packages: string[];
  error?: string;
};

type VmDocument = { specVersion: "1"; resources?: RepositoryVmResources; packages?: string[] };

const validate = new Ajv2020({ allErrors: true, strict: true }).compile<VmDocument>(schema);

export function parseRepositoryVm(text: string): RepositoryVm {
  let value: unknown;
  try {
    value = parse(text, { uniqueKeys: true, version: "1.2" });
  } catch (error) {
    return invalidRepositoryVm(`invalid YAML: ${firstLine(error)}`);
  }
  if (!validate(value)) return invalidRepositoryVm(schemaMessage(validate.errors?.[0]));
  return {
    ...(value.resources !== undefined ? { resources: { ...value.resources } } : {}),
    packages: [...(value.packages ?? [])],
  };
}

export function invalidRepositoryVm(reason: string): RepositoryVm {
  return { packages: [], error: `\`${REPOSITORY_VM_PATH}\` is invalid: ${reason}` };
}

function schemaMessage(error: ErrorObject | undefined): string {
  if (error === undefined) return "does not match the schema";
  const at = error.instancePath === "" ? "the file" : error.instancePath;
  if (error.keyword === "additionalProperties")
    return `${at} has unknown key "${String(error.params.additionalProperty)}"`;
  if (error.keyword === "const") return `${at} must be "1"`;
  return `${at} ${error.message ?? "does not match the schema"}`;
}

function firstLine(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split("\n")[0] ?? "";
}
