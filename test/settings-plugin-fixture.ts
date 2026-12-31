import {
  putWorkspaceUser,
  replaceWorkspaceRepositories,
  syncWorkspaceMember,
  type Db,
} from "../src/db";
import { setJournalSink } from "../src/journal";
import { pluginSettings } from "../src/loop";
import { createFakeSettingsPlugin } from "../src/plugins";
import { pluginButtonsOf } from "../src/settings";
import { issueWorkspaceSession, WORKSPACE_COOKIE } from "../src/workspace";
import { startDashboardFixture } from "./dashboard-fixture";

export const id = "extension:sample";
export const workspaceId = "workspace";
export type Who = "admin" | "member" | "other";
type Named = { id: string; [part: string]: unknown };
export type Part = {
  schema: { properties: object };
  defaults: object;
  revision: number;
  values: object;
};
type Status = { connected?: boolean; facts: { name: string; text: string }[] } | null;
type Entry = Pick<Part, "schema" | "revision"> & {
  id: string;
  workspace: object;
  bindings: Named[];
  actions: Named[];
  presets: (Named & { values: object })[];
  links: object[];
  copy: object[];
  status?: Status;
  member: Part & { status: Status; actions: Named[] };
  repository: Part & { rows: object[] };
};
type Answer = Record<string, unknown>;

async function addMember(db: Db, userId: string) {
  await putWorkspaceUser(db, {
    id: userId,
    linearUserId: userId,
    name: "Other",
    email: `${userId}@x.test`,
  });
  await syncWorkspaceMember(db, {
    workspaceId,
    userId,
    role: "member",
    active: true,
    teamIds: ["other-team"],
    now: Date.now(),
  });
  const { token, session } = await issueWorkspaceSession(db, {
    workspaceId,
    userId,
    now: Date.now(),
  });
  return { cookie: `${WORKSPACE_COOKIE}=${token}`, csrf: session.csrfToken };
}

/* Why: One Paws with the plugin that uses every part, an admin and two members. The server and the pages are tested with it. */
export async function settingsPluginFixture(actionTimeoutMs?: number) {
  const fake = createFakeSettingsPlugin();
  const installations = [{ definition: fake.definition }];
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  const site = await startDashboardFixture({
    agentSettings: true,
    plugins: (db) => ({
      installations,
      forWorkspace: (workspace) => pluginSettings(db, async () => workspace, { installations }),
      actions: pluginButtonsOf([fake]),
      addresses: async (workspace) => ({
        "webhook-url": `https://paws.example/webhooks/events/${workspace}/sample`,
      }),
      packages: async () => ({
        plugins: [
          {
            id,
            package: "@acme/paws-plugin-sample",
            label: fake.definition.name,
            version: "1.0.0",
            state: "running",
            problem: null,
            runningVersion: "1.0.0",
            definition: fake.definition,
            ownSettings: true,
          },
        ],
        removed: [],
      }),
      actionTimeoutMs,
    }),
  });
  await replaceWorkspaceRepositories(site.db, {
    workspaceId,
    actorId: "admin",
    repositories: [
      { repository: "acme/web", teamId: "team" },
      { repository: "acme/api", teamId: "other-team" },
    ],
    now: Date.now(),
  });
  const people = {
    admin: { cookie: site.adminCookie, csrf: site.adminCsrfToken },
    member: { cookie: site.cookie, csrf: site.csrfToken },
    other: await addMember(site.db, "other"),
  };
  // Why: Every answer is kept, so a test can look for a secret in all of them.
  const answers: string[] = [];
  async function call(who: Who, method: string, path = "", body?: unknown, csrf?: string) {
    const response = await fetch(`${site.origin}/api/settings/plugins${path}`, {
      method,
      headers: {
        cookie: people[who].cookie,
        origin: site.origin,
        "x-paws-csrf": csrf ?? people[who].csrf,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    answers.push(text);
    return { status: response.status, body: JSON.parse(text) as Answer };
  }
  return {
    ...site,
    fake,
    people,
    lines,
    answers,
    call,
    async entry(who: Who): Promise<Entry> {
      const { body } = await call(who, "GET");
      return (body.entries as Entry[]).find((entry) => entry.id === id)!;
    },
    press: (who: Who, action: string, more: object = {}) =>
      call(who, "POST", "/actions", { pluginId: id, action, ...more }),
    put: (who: Who, expectedRevision: number, values: object, more: object = {}) =>
      call(who, "PUT", "/values", { pluginId: id, expectedRevision, values, ...more }),
    save: (expectedRevision: number, values: object) =>
      call("admin", "PUT", "", { id, expectedRevision, values }),
    async [Symbol.asyncDispose]() {
      restore();
      await site.close();
    },
  };
}
