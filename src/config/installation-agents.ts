import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { agentProfileSchema, profilesProblem, type AgentProfiles } from "./agents";
import { loadDeploymentDefaults } from "./env";
import { readSettingsDefaults } from "./settings-store";

const HERE = "The installation's `paws.yaml`";

// Why: One line, so that it reads the same inside a sentence, a question and a note.
export const AGENTS_EXAMPLE_LINE =
  "`{version: 1, agents: {implementer: {agent: claude}, reviewer: {agent: codex}}}`";

export const AGENTS_EXAMPLE = `version: 1
agents:
  implementer:
    agent: claude
  reviewer:
    agent: codex
`;

const fileSchema = z.strictObject({
  version: z.literal(1),
  agents: z.strictObject({ implementer: agentProfileSchema, reviewer: agentProfileSchema }),
});

export type InstallationAgents =
  | { path: string; profiles: AgentProfiles; error?: undefined; example?: undefined }
  | { path: string; profiles?: undefined; error: string; example?: string };

/* Invariant: Reads the file on each call, so an edit applies without a restart.
 * Security: Everyone who can see the work sees `error`, so only `path` names a place on the host. */
export function readInstallationAgents(home: string): InstallationAgents {
  const defaults = readSettingsDefaults(home) ?? loadDeploymentDefaults();
  const path = defaults.agentsFile ?? join(home, "paws.yaml");
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      return {
        path,
        error: `${HERE} could not be read (${(error as NodeJS.ErrnoException).code ?? "unknown error"}).`,
      };
    return {
      path,
      example: AGENTS_EXAMPLE,
      error: `Work without a repository takes its agents from the installation's \`paws.yaml\`, and that file does not exist. An admin creates it on the Paws host, usually as \`~/.paws/paws.yaml\`, for example with ${AGENTS_EXAMPLE_LINE}.`,
    };
  }
  const invalid = (reason: string) => ({ path, error: `${HERE} is invalid: ${reason}.` });
  let value: unknown;
  try {
    value = parse(text, { uniqueKeys: true, version: "1.2" });
  } catch (error) {
    return invalid(`invalid YAML: ${(error as Error).message.split("\n")[0]}`);
  }
  const file = fileSchema.safeParse(value);
  if (!file.success) {
    const issue = file.error.issues[0]!;
    return invalid(`${["", ...issue.path].join("/") || "the file"} ${issue.message}`);
  }
  const problem = profilesProblem(file.data.agents);
  return problem ? invalid(`/agents ${problem}`) : { path, profiles: file.data.agents };
}
