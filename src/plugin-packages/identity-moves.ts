import {
  hasPluginScopedValuesSteps,
  lockSettingSectionsSteps,
  renamePluginScopedValuesSteps,
  renameSettingSteps,
  renameWorkspacePluginSwitchSteps,
  settingsNamingSteps,
  workspaceOfPluginSwitches,
  type PluginPackageRow,
  type Q,
} from "../db";
import { pluginSettingsKey, pluginSettingsOwner } from "../plugin-settings";
import type { PluginId } from "../plugins";
import { PluginPackageError, type PluginManifest } from "./manifest";

type IdentityMove = Readonly<{ package: string; from: PluginId; to: PluginId }>;

/* Security: The only packages that may change their kind or ID, each in one direction. */
const IDENTITY_MOVES: readonly IdentityMove[] = [
  {
    package: "@pmdroid/paws-plugin-accessibility",
    from: "stage:accessibility",
    to: "extension:accessibility",
  },
  {
    package: "@pmdroid/paws-plugin-screenshots",
    from: "stage:screenshots",
    to: "extension:screenshots",
  },
  {
    package: "@pmdroid/paws-plugin-page-speed",
    from: "stage:page-speed",
    to: "extension:page-speed",
  },
  {
    package: "@pmdroid/paws-plugin-security-scan",
    from: "stage:security-scan",
    to: "extension:security-scan",
  },
];

/* Invariant: Null unless every stored version has exactly the old identity and the new one is exactly the target. */
export const identityMoveOf = (
  { package: name, kind, id }: Pick<PluginManifest, "package" | "kind" | "id">,
  prior: readonly Pick<PluginPackageRow, "kind" | "pluginId">[],
) =>
  IDENTITY_MOVES.find(
    (move) =>
      move.package === name &&
      move.to === `${kind}:${id}` &&
      prior.every((row) => move.from === `${row.kind}:${row.pluginId}`),
  ) ?? null;

/* Why: A longer ID can hold a shorter one, so "stage:accessibility-old" must not count as "stage:accessibility". */
function* rowsNamingSteps(q: Q, id: PluginId) {
  const whole = new RegExp(`(?<![a-z0-9-])${id}(?![a-z0-9-])`);
  return (yield* settingsNamingSteps(q, id)).filter(
    ({ key, value }) => whole.test(key) || whole.test(value),
  );
}

/* Invariant: Gives one saved plugin its new ID. Every value, scope and switch stays. It looks at all rows before it writes one, and the caller's transaction undoes a move that stops halfway. */
export function* moveIdentitySteps(q: Q, { from, to }: IdentityMove, now: number) {
  yield* lockSettingSectionsSteps(q);
  const taken = yield* rowsNamingSteps(q, to);
  if (taken.length || (yield* hasPluginScopedValuesSteps(q, to)))
    throw new PluginPackageError(
      `Paws already has saved data for "${to}"${taken[0] ? ` in "${taken[0].key}"` : ""}, so the old version stays installed.`,
    );
  const settings: (string | null)[] = [];
  const switches: string[] = [];
  for (const row of yield* rowsNamingSteps(q, from)) {
    const owner = pluginSettingsOwner(row.key);
    const workspaceId = workspaceOfPluginSwitches(row.key);
    if (owner?.pluginId === from) settings.push(owner.workspaceId);
    else if (workspaceId !== null) switches.push(workspaceId);
    else
      throw new PluginPackageError(
        `Paws doesn't know how to move the saved data in "${row.key}", so the old version stays installed.`,
      );
  }
  for (const workspaceId of settings)
    yield* renameSettingSteps(
      q,
      pluginSettingsKey(from, workspaceId),
      pluginSettingsKey(to, workspaceId),
    );
  yield* renamePluginScopedValuesSteps(q, from, to);
  for (const workspaceId of switches)
    yield* renameWorkspacePluginSwitchSteps(q, workspaceId, { from, to }, now);
}
