import { saveSettingsSections } from "./file";
import { readSettingSections, type SettingSections } from "./settings-store";

export type ExperimentalSettings = {
  prLabelTool: boolean;
  pullRequestArtifacts: boolean;
  notebookFlush: boolean;
};

const KEYS = {
  prLabelTool: "pr_label_tool",
  pullRequestArtifacts: "pull_request_artifacts",
  notebookFlush: "notebook_flush",
} as const;

export function experimentalSettings(home: string): ExperimentalSettings {
  return storedExperimental(readSettingSections(home));
}

function experimentalTable(sections: SettingSections): Record<string, unknown> {
  const section = sections["experimental"];
  return typeof section === "object" && section !== null && !Array.isArray(section)
    ? (section as Record<string, unknown>)
    : {};
}

export function storedExperimental(sections: SettingSections): ExperimentalSettings {
  const table = experimentalTable(sections);
  return {
    prLabelTool: table[KEYS.prLabelTool] === true,
    pullRequestArtifacts: table[KEYS.pullRequestArtifacts] === true,
    notebookFlush: table[KEYS.notebookFlush] === true,
  };
}

export function parseExperimentalSettings(value: unknown): Partial<ExperimentalSettings> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("experimental must be an object");
  const entries = Object.entries(value as Record<string, unknown>);
  if (
    entries.length === 0 ||
    entries.some(([key, enabled]) => !Object.hasOwn(KEYS, key) || typeof enabled !== "boolean")
  )
    throw new Error(
      "experimental takes prLabelTool, pullRequestArtifacts or notebookFlush, true or false",
    );
  return Object.fromEntries(entries) as Partial<ExperimentalSettings>;
}

export async function writeExperimentalSettings(
  home: string,
  change: Partial<ExperimentalSettings>,
): Promise<{ before: ExperimentalSettings; after: ExperimentalSettings }> {
  let applied = { before: experimentalSettings(home), after: experimentalSettings(home) };
  await saveSettingsSections(home, (stored) => {
    const before = storedExperimental(stored);
    const after = { ...before, ...change };
    applied = { before, after };
    return {
      experimental: {
        // Why: A save changes its own keys and deletes no others.
        ...experimentalTable(stored),
        [KEYS.prLabelTool]: after.prLabelTool,
        [KEYS.pullRequestArtifacts]: after.pullRequestArtifacts,
        [KEYS.notebookFlush]: after.notebookFlush,
      },
    };
  });
  return applied;
}
