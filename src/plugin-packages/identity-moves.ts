import {
  allWorkspacesSteps,
  deleteSettingSteps,
  hasPluginScopedValuesSteps,
  lockSettingSectionsSteps,
  readSecretSteps,
  renamePluginScopedValuesSteps,
  renameSettingSteps,
  renameWorkspacePluginSwitchSteps,
  replaceSecretSteps,
  settingsNamingSteps,
  updateSettingSteps,
  workspaceOfPluginSwitches,
  type PluginPackageRow,
  type Q,
} from "../db";
import { openSecret, sealSecret } from "../credentials";
import { pluginSettingsKey, pluginSettingsOwner } from "../plugin-settings";
import { secretSlots, type PluginId, type PluginSettingsDeclaration } from "../plugins";
import { bindingName } from "../settings";
import { PluginPackageError, type PluginManifest } from "./manifest";

type IdentityMove = Readonly<{ package: string; from: `${string}:${string}`; to: PluginId }>;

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
  {
    package: "@pmdroid/paws-plugin-ci-main",
    from: "event-source:ci-main",
    to: "extension:ci-main",
  },
  { package: "@pmdroid/paws-plugin-sentry", from: "event-source:sentry", to: "extension:sentry" },
  { package: "@pmdroid/paws-plugin-mcp", from: "agent-tool:mcp", to: "extension:mcp" },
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
function* rowsNamingSteps(q: Q, id: string) {
  const whole = new RegExp(`(?<![a-z0-9-])${id}(?![a-z0-9-])`);
  return (yield* settingsNamingSteps(q, id)).filter(
    ({ key, value }) => whole.test(key) || whole.test(value),
  );
}

/* Why: What Paws keeps about a plugin's reports and servers, under a key that holds the workspace and the plugin. */
const KEPT = ["event-source.v1", "agent-tool-state.v1"] as const;
const POLLED = "event-cursor.v1";
const REPORTED = "event-details.v1:";

/* Security: The name of a secret is part of its encryption, so each one is opened under the old name and sealed under the new one. */
function* moveSecretsSteps(
  q: Q,
  { from, to }: IdentityMove,
  settings: PluginSettingsDeclaration | undefined,
  valuesOf: ReadonlyMap<string | null, Readonly<Record<string, unknown>>>,
  secretsDir: string,
  now: number,
) {
  for (const workspaceId of yield* allWorkspacesSteps(q))
    for (const { id, credentialKind } of secretSlots(settings, valuesOf.get(workspaceId))) {
      const old = bindingName(workspaceId, from, id, credentialKind);
      const row = yield* readSecretSteps(q, old);
      if (!row?.value) continue;
      const next = bindingName(workspaceId, to, id, credentialKind);
      let value: string;
      try {
        value = sealSecret(secretsDir, next, openSecret(secretsDir, old, row.value));
      } catch (cause) {
        throw new PluginPackageError(
          "Paws can't read the plugin's saved keys, so the old version stays installed. Set PAWS_SECRET_KEY or PAWS_HOME as Paws has them.",
          { cause },
        );
      }
      if ((yield* replaceSecretSteps(q, next, value, 0, now)) === null)
        throw new PluginPackageError(
          `Paws already has saved keys for "${to}", so the old version stays installed.`,
        );
      yield* replaceSecretSteps(q, old, null, row.version, now);
    }
}

/* Invariant: Gives one saved plugin its new ID. Every value, scope and switch stays. It looks at all rows before it writes one, and the caller's transaction undoes a move that stops halfway. */
export function* moveIdentitySteps(
  q: Q,
  move: IdentityMove,
  { settings: declared }: Pick<PluginManifest, "settings">,
  secretsDir: string,
  now: number,
) {
  const { from, to } = move;
  yield* lockSettingSectionsSteps(q);
  const taken = yield* rowsNamingSteps(q, to);
  if (taken.length || (yield* hasPluginScopedValuesSteps(q, to)))
    throw new PluginPackageError(
      `Paws already has saved data for "${to}"${taken[0] ? ` in "${taken[0].key}"` : ""}, so the old version stays installed.`,
    );
  const values = new Map<string | null, Readonly<Record<string, unknown>>>();
  const kept: string[] = [];
  const polled: string[] = [];
  const reported: string[] = [];
  const switches: string[] = [];
  for (const row of yield* rowsNamingSteps(q, from)) {
    const owner = pluginSettingsOwner(row.key);
    const workspaceId = workspaceOfPluginSwitches(row.key);
    if (owner?.pluginId === from) values.set(owner.workspaceId, JSON.parse(row.value).values ?? {});
    else if (workspaceId !== null) switches.push(workspaceId);
    else if (KEPT.some((name) => row.key.startsWith(`${name}:`)) && row.key.includes(`:${from}:`))
      kept.push(row.key);
    else if (row.key.startsWith(`${POLLED}:`) && row.key.endsWith(`:${from}`)) polled.push(row.key);
    else if (row.key.startsWith(REPORTED) && JSON.parse(row.value).source === from)
      reported.push(row.key);
    else
      throw new PluginPackageError(
        `Paws doesn't know how to move the saved data in "${row.key}", so the old version stays installed.`,
      );
  }
  yield* moveSecretsSteps(
    q,
    move,
    declared as PluginSettingsDeclaration | undefined,
    values,
    secretsDir,
    now,
  );
  for (const key of kept) yield* renameSettingSteps(q, key, key.replace(`:${from}:`, `:${to}:`));
  for (const key of polled) yield* deleteSettingSteps(q, key);
  for (const key of reported)
    yield* updateSettingSteps(
      q,
      key,
      (stored) => JSON.stringify({ ...JSON.parse(stored!), source: to }),
      now,
    );
  for (const workspaceId of values.keys())
    yield* renameSettingSteps(
      q,
      pluginSettingsKey(from, workspaceId),
      pluginSettingsKey(to, workspaceId),
    );
  yield* renamePluginScopedValuesSteps(q, from, to);
  for (const workspaceId of switches)
    yield* renameWorkspacePluginSwitchSteps(q, workspaceId, { from, to }, now);
}
