import { saveSettingsSections } from "./file";
import {
  readAuthoritativeSettingSections,
  readSettingSections,
  type SettingSections,
} from "./settings-store";

export type ExperimentalSettings = {
  prLabelTool: boolean;
  linkedPullRequests: boolean;
  moveStoredSessions: boolean;
  connections: boolean;
  pullRequestArtifacts: boolean;
  itemSpendBudget: boolean;
  agentTurnLimit: boolean;
};

const KEYS = {
  prLabelTool: "pr_label_tool",
  linkedPullRequests: "linked_pull_requests",
  moveStoredSessions: "move_stored_sessions",
  connections: "connections",
  pullRequestArtifacts: "pull_request_artifacts",
  itemSpendBudget: "item_spend_budget",
  agentTurnLimit: "agent_turn_limit",
} as const;

/** Counts every change of `connections`, so work stamped before a change never runs after it. */
const CONNECTIONS_REVISION = "connections_revision";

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
    linkedPullRequests: table[KEYS.linkedPullRequests] === true,
    moveStoredSessions: table[KEYS.moveStoredSessions] === true,
    connections: (table[KEYS.connections] ?? table["slack_agent"]) === true,
    pullRequestArtifacts: table[KEYS.pullRequestArtifacts] === true,
    itemSpendBudget: table[KEYS.itemSpendBudget] === true,
    agentTurnLimit: table[KEYS.agentTurnLimit] === true,
  };
}

function storedConnectionsRevision(sections: SettingSections): number {
  const revision =
    experimentalTable(sections)[CONNECTIONS_REVISION] ??
    experimentalTable(sections)["slack_agent_revision"];
  return typeof revision === "number" && Number.isSafeInteger(revision) && revision > 0
    ? revision
    : 0;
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
      "experimental takes prLabelTool, linkedPullRequests, moveStoredSessions, connections, pullRequestArtifacts, itemSpendBudget or agentTurnLimit, true or false",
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
    const revision = storedConnectionsRevision(stored);
    applied = { before, after };
    return {
      experimental: {
        // Preserve stored experimental keys we no longer expose, so a code rollback can read them.
        ...experimentalTable(stored),
        [KEYS.prLabelTool]: after.prLabelTool,
        [KEYS.linkedPullRequests]: after.linkedPullRequests,
        [KEYS.moveStoredSessions]: after.moveStoredSessions,
        [KEYS.connections]: after.connections,
        [KEYS.pullRequestArtifacts]: after.pullRequestArtifacts,
        [KEYS.itemSpendBudget]: after.itemSpendBudget,
        [KEYS.agentTurnLimit]: after.agentTurnLimit,
        ...(before.connections !== after.connections
          ? { [CONNECTIONS_REVISION]: revision + 1 }
          : revision > 0
            ? { [CONNECTIONS_REVISION]: revision }
            : {}),
      },
    };
  });
  return applied;
}

/** The Connections switch as stored, and the revision new work records when it starts. */
export type ConnectionsGate = { enabled: boolean; revision: number };

/**
 * Reads the Connections switch from the settings store itself, not this process's cached
 * snapshot, so a sensitive operation sees a change another process just saved.
 */
export async function readConnectionsGate(home: string): Promise<ConnectionsGate> {
  const sections = await readAuthoritativeSettingSections(home);
  return {
    enabled: storedExperimental(sections).connections,
    revision: storedConnectionsRevision(sections),
  };
}

/**
 * Whether work stamped with `revision` may still call out or send. Turning the switch off
 * bumps the revision, and turning it back on bumps it again, so old work never revives.
 */
export async function connectionsRevisionCurrent(home: string, revision: number): Promise<boolean> {
  const gate = await readConnectionsGate(home);
  return gate.enabled && gate.revision === revision;
}
