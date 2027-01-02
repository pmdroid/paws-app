import { linearSourceDefinition } from "../packages/plugin-linear/src/linear";
import { postgresDb, type Db, type Q } from "../src/db";
import {
  readScopedPluginSettingsSteps,
  savePluginSettingsSteps,
  saveScopedPluginSettingsSteps,
  trackerSessionReader,
  trackerWordsReader,
  type PluginValues,
} from "../src/plugin-settings";
import type { PluginDefinition } from "../src/plugins";
import { TEST_AGENTS, TEST_SIGN_INS } from "./agent-facts";
import { TEST_INFERENCE } from "./inference-catalogue";
import { TEST_VMS } from "./vm-providers";

/* Why: The tracker that `startTestWork` starts work from, with the settings that the Linear plugin declares. */
export const TEST_TRACKER: PluginDefinition = { ...linearSourceDefinition, name: "tracker" };

/* Why: The database as Paws opens it while these trackers run. */
export function withTrackers(db: Db, trackers: readonly PluginDefinition[] = [TEST_TRACKER]): Db {
  return postgresDb(
    db.orm,
    TEST_AGENTS,
    TEST_VMS,
    TEST_SIGN_INS,
    undefined,
    TEST_INFERENCE,
    undefined,
    trackerSessionReader(trackers),
    trackerWordsReader(trackers),
  );
}

/* Why: The database as Paws opens it while a tracker takes new issues. */
export const withNewIssues = (db: Db, newIssues: Q["newIssues"]): Db =>
  postgresDb(
    ...([db.orm, TEST_AGENTS, TEST_VMS, TEST_SIGN_INS, undefined, TEST_INFERENCE] as const),
    ...([undefined, undefined, undefined, newIssues] as const),
  );

type Saved = { definition?: PluginDefinition; workspaceId?: string; now?: number };

/* Why: What an admin saves on the tracker's page. */
export async function saveTrackerValues(
  db: Db,
  values: PluginValues,
  { definition = TEST_TRACKER, workspaceId = "ws", now = 0 }: Saved = {},
) {
  await db.transaction((q) =>
    savePluginSettingsSteps(q, {
      definition,
      workspaceId,
      now,
      next: (current) => ({ ...current, ...values }),
    }),
  );
}

/* Why: What a member saves for themselves under Connections. */
export async function saveOwnTrackerValues(
  db: Db,
  userId: string,
  values: PluginValues,
  { definition = TEST_TRACKER, workspaceId = "ws" }: Saved = {},
) {
  const target = { definition, workspaceId, scope: "member" as const };
  await db.transaction(function* (q) {
    const { rows } = (yield* readScopedPluginSettingsSteps(q, target, [userId]))!;
    const expectedRevision = rows[0]!.revision;
    yield* saveScopedPluginSettingsSteps(q, { ...target, id: userId, expectedRevision }, values);
  });
}
