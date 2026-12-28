import type { Db } from "../src/db";
import { readSecretSteps, replaceSecretSteps } from "../src/db";
import { trackerButtons, type IssueSources } from "../src/issue-sources";
import { pluginSettings } from "../src/loop";
import { pluginIdOf } from "../src/plugin-settings";
import { PluginConfigError } from "../src/plugins";
import {
  bindingName,
  handlePluginSettings,
  pluginButtonsOf,
  PLUGINS_SETTINGS_PATH,
  type PluginAdministration,
} from "../src/settings";
import type { WorkspacePrincipal } from "../src/workspace";

/* Why: The plugin pages of a Paws with only trackers. */
export function trackerAdministration(db: Db, host: IssueSources): PluginAdministration {
  const installations = host.plugins.map(({ definition }) => ({ definition }));
  return {
    installations,
    availableSources: host.available,
    forWorkspace: (id) =>
      pluginSettings(db, async () => id, { installations, saving: host.savingSteps }),
    changed: host.settingsChanged,
    actions: pluginButtonsOf(trackerButtons(host)),
    addresses: (workspaceId, id, origin) =>
      host.addresses(workspaceId, id.replace("issue-provider:", ""), origin),
  };
}

/* Why: The answers of the plugin pages, as a browser of the given person gets them. */
export async function callPluginPage(
  store: Db,
  plugins: PluginAdministration,
  who: Pick<WorkspacePrincipal, "workspaceId" | "userId" | "role">,
  method: string,
  path: string,
  {
    body,
    csrf = "csrf",
    home = "/tmp/paws-wire-sources",
  }: { body?: unknown; csrf?: string; home?: string } = {},
) {
  const origin = "https://paws.example.test";
  const response = await handlePluginSettings(
    new Request(origin + PLUGINS_SETTINGS_PATH + path, {
      method,
      headers: { origin, "x-paws-csrf": csrf, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    {
      home,
      store,
      principal: who as WorkspacePrincipal,
      csrfToken: "csrf",
      trustedOrigin: origin,
      plugins,
    },
  );
  const text = await response.text();
  return { status: response.status, text, answer: JSON.parse(text) };
}

/* Why: A site that changed without the check that Paws makes on every save. */
export async function savePastSiteCheck(
  db: Db,
  host: IssueSources,
  workspaceId: string,
  name: string,
  values: Record<string, unknown>,
) {
  const { definition } = host.plugins.find((source) => source.definition.name === name)!;
  const settings = pluginSettings(db, async () => workspaceId, { installations: [{ definition }] });
  const id = pluginIdOf(definition);
  await settings.update("admin", id, (await settings.current())[id]!.revision, values);
}

type Slot = { id: string; version: number };
type Shown = { status: { connected: boolean; facts: { name: string; text: string }[] } | null };
export type TrackerEntry = Shown & {
  id: string;
  revision: number;
  workspace: Record<string, unknown>;
  bindings: Slot[];
  actions: { id: string }[];
  copy: { id: string; value: string | null }[];
  member: Shown & { actions: { id: string }[] };
};
type Result = { kind: string; url: string; text: string; state: string; facts: { text: string }[] };

/* Why: A tracker's page and buttons as a browser uses them, over whatever way the test reaches Paws. */
export function trackerPage(
  name: string,
  send: (method: string, path: string, body?: unknown) => Promise<{ status: number; text: string }>,
) {
  const id = `issue-provider:${name}`;
  const answers: string[] = [];
  async function call(method: string, path: string, body?: unknown) {
    const { status, text } = await send(method, PLUGINS_SETTINGS_PATH + path, body);
    answers.push(text);
    return { status, answer: JSON.parse(text) };
  }
  async function entry(): Promise<TrackerEntry> {
    const { entries } = (await call("GET", "")).answer as { entries: TrackerEntry[] };
    return entries.find((shown) => shown.id === id)!;
  }
  const press = (action: string) => call("POST", "/actions", { pluginId: id, action });
  return {
    // Security: Every answer so far, to look for a secret in them.
    answers,
    entry,
    press,
    async save(values: object, secrets: Record<string, string> = {}) {
      const { revision } = await entry();
      const saved = await call("PUT", "", { id, expectedRevision: revision, values });
      if (saved.status !== 200) throw new Error(saved.answer.error);
      for (const [slot, secret] of Object.entries(secrets)) {
        const { version } = (await entry()).bindings.find((shown) => shown.id === slot)!;
        const bound = await call("POST", "", { id, slot, version, secret });
        if (bound.status !== 200) throw new Error(bound.answer.error);
      }
    },
    async result(action: string): Promise<Result> {
      const { answer } = await press(action);
      if (!answer.result) throw new Error(answer.error);
      return answer.result;
    },
    async address(kind: "webhook-url" | "callback-url") {
      return (await entry()).copy.find((shown) => shown.id === kind)!.value;
    },
  };
}

export type SavedTracker = { ok: true } | { ok: false; message: string };

/* Why: Saves values and secrets like the plugin's page does, in two steps. */
export async function saveTracker(
  db: Db,
  host: Pick<IssueSources, "plugins" | "settingsChanged"> &
    Partial<Pick<IssueSources, "savingSteps">>,
  seal: (name: string, value: string) => string,
  workspaceId: string,
  name: string,
  config: Readonly<Record<string, unknown>>,
): Promise<SavedTracker> {
  const { definition } = host.plugins.find((source) => source.definition.name === name)!;
  const id = pluginIdOf(definition);
  const slots = definition.settings?.secrets ?? [];
  const values = Object.fromEntries(
    Object.entries(config).filter(([key]) => !slots.some((slot) => slot.id === key)),
  );
  const settings = pluginSettings(db, async () => workspaceId, {
    installations: [{ definition }],
    saving: host.savingSteps,
  });
  try {
    const { revision } = (await settings.current())[id]!;
    await settings.update("admin", id, revision, values);
  } catch (error) {
    if (!(error instanceof PluginConfigError)) throw error;
    return { ok: false, message: error.message };
  }
  for (const slot of slots) {
    const value = config[slot.id];
    if (typeof value !== "string") continue;
    const secret = bindingName(workspaceId, id, slot.id, slot.credentialKind);
    await db.transaction(function* (q) {
      const row = yield* readSecretSteps(q, secret);
      const version = row?.value ? row.version : 0;
      yield* replaceSecretSteps(q, secret, seal(secret, value), version);
    });
  }
  await host.settingsChanged(workspaceId, id);
  return { ok: true };
}
