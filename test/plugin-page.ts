import { putWorkspaceUser, syncWorkspaceMember, type Db } from "../src/db";
import { PluginConfigError } from "../src/plugins";
import { handlePluginSettings, type PluginAdministration } from "../src/settings";

const origin = "http://127.0.0.1:8787";

export type PluginPageEntry = {
  id: string;
  revision: number;
  workspace: Record<string, unknown>;
  bindings: { id: string; version: number }[];
};

/* Why: What an admin does on a plugin's page, through the same requests. */
export async function pluginPage(
  store: Db,
  home: string,
  workspaceId: string,
  plugins: () => Partial<PluginAdministration>,
) {
  const userId = "page-admin";
  await putWorkspaceUser(store, {
    id: userId,
    linearUserId: "linear-page-admin",
    name: "Ada",
    email: "ada@example.test",
  });
  await syncWorkspaceMember(store, {
    ...{ workspaceId, userId, role: "admin", active: true, teamIds: [], now: 1 },
  });
  const send = async (method: string, body?: unknown, path = "") =>
    (await handlePluginSettings(
      new Request(`${origin}/api/settings/plugins${path}`, {
        method,
        headers: { "content-type": "application/json", "x-paws-csrf": "csrf", origin },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
      {
        home,
        store,
        csrfToken: "csrf",
        trustedOrigin: origin,
        principal: { workspaceId, userId, role: "admin", authenticatedAt: 0, teamIds: [] },
        plugins: {
          installations: [],
          forWorkspace: () => ({
            current: async () => ({}),
            update: async () => {
              throw new PluginConfigError("a VM provider saves through its form");
            },
          }),
          ...plugins(),
        },
      },
    ))!;
  const entry = async (id: string) =>
    ((await (await send("GET")).json()) as { entries: PluginPageEntry[] }).entries.find(
      (found) => found.id === id,
    )!;
  /* Why: Without a secret it presses Remove. */
  const bind = async (id: string, secret?: string, slot = "token") => {
    const version = (await entry(id)).bindings.find((found) => found.id === slot)?.version ?? 0;
    return send(secret === undefined ? "DELETE" : "POST", { id, slot, version, secret });
  };
  const save = async (
    id: string,
    values: Record<string, unknown>,
    secrets?: Record<string, string>,
  ) =>
    send("PUT", {
      ...{ id, values, expectedRevision: (await entry(id)).revision },
      ...(secrets ? { secrets } : {}),
    });
  return { send, entry, bind, save };
}
