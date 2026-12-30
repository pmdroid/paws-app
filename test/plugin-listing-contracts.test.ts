import { expect, test } from "bun:test";
import { openApi, send } from "../src/http-contract";
import { pluginContracts } from "../src/settings";

import { pluginFixture } from "./plugin-admin-fixture";

const { list } = pluginContracts;
const identity = { id: "agent-provider:demo", label: "Demo" };
const slot = { id: "auth", label: "Access", help: "Use the account page." };
const binding = { ...slot, input: "file", version: 2 };
const schema = {
  type: "object",
  properties: { region: { type: "string", enum: ["eu", "us"] } },
  required: ["region"],
  additionalProperties: false,
};
const fields = [
  {
    id: "region",
    label: "Region",
    help: "Deployment",
    scope: "repository",
    workspaceDefault: true,
  },
];
const form = { schema, fields, defaults: { region: "us" } };
const status = { connected: true, facts: [{ name: "Account", text: "[redacted]" }] };
const actions = [{ id: "check", label: "Check", kind: "check", confirm: "Proceed?" }];
const values = { region: "eu" };
const member = { ...form, revision: 1, values, status, actions };
const row = { repository: "org/project", revision: 2, values, note: "Changed", checkAgain: true };
const entry = {
  ...identity,
  version: "2",
  package: "demo",
  state: "failed",
  reason: "Stopped",
  runningVersion: "1",
  ...form,
  schemaVersion: 1,
  scope: "workspace",
  restartRequired: true,
  repositoryKeys: ["region"],
  ownSettings: true,
  canEdit: true,
  problem: "Reload",
  secrets: [slot],
  revision: 1,
  workspace: values,
  bindings: [binding],
  canCheck: true,
  defaultProvider: { current: "demo", choices: [identity] },
  status,
  actions,
  presets: [{ id: "eu", label: "Europe", help: "Choose Europe", values }],
  links: [{ label: "Docs", url: "https://example.org" }],
  copy: [{ id: "webhook-url", label: "Webhook", value: "https://example.org/hook" }],
  member,
  repository: { ...form, rows: [row] },
};
const switches = { revision: 3, entries: [{ ...identity, enabled: true }] };
const admin = { entries: [entry], repositories: [row.repository], switches };
const role = { tools: ["read"], notes: ["Local only"] };
const access = {
  commit: "abc",
  agent: ["ACCOUNT"],
  checks: ["TEST"],
  preview: ["PREVIEW"],
  implementer: role,
  reviewer: role,
};
const health = {
  demo: { state: "attention", checkedAt: 100, text: "Disconnected", fix: "Connect" },
};
const log = [
  {
    id: 1,
    actorId: "u",
    actorName: "Admin",
    action: "settings.plugins",
    subject: "demo",
    createdAt: 1,
  },
];
const samples = {
  admin,
  member: { entries: [{ ...identity, member }] },
  health: { health },
  audit: { log },
  repository: { access },
  unavailable: { access: null },
};
for (const [name, body] of Object.entries(samples)) {
  test("plugin settings preserve the " + name + " view", async () => {
    const response = send(list, 200, body);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(body);
  });
}
test("only descriptors leave the plugin credential store", async () => {
  const extra = {
    ...entry,
    bindings: [{ ...binding, value: "private" }],
    secrets: [{ ...slot, value: "private" }],
  };
  expect(await send(list, 200, { ...admin, entries: [extra] }).json()).toEqual(admin);
  expect(
    await send(list, 200, { access: { ...access, values: { ACCOUNT: "private" } } }).json(),
  ).toEqual({ access });
});
test("the member view cannot mask a malformed admin listing", () => {
  expect(
    list.responses[200].safeParse({ ...admin, entries: [{ ...entry, revision: "old" }] }).success,
  ).toBe(false);
});
test("plugin JSON Schema references resolve within the response schema", () => {
  const path = openApi([list]).paths[list.path]!;
  const report = path.get!.responses[200]!.content["application/json"].schema;
  expect(report.$id).toBe("urn:paws:plugin-settings-listing");
  expect(report.$defs).toBeDefined();
});
test("repository inspection checks admin and repository access before returning names", async () => {
  const calls: string[] = [];
  const site = await pluginFixture(undefined, async (workspace, repository) => {
    calls.push(workspace + "/" + repository);
    return access;
  });
  try {
    const request = (repository: string, cookie: string) =>
      fetch(site.origin + list.path + "?repository=" + encodeURIComponent(repository), {
        headers: { cookie, origin: site.origin },
      });
    expect((await request("acme/web", site.cookie)).status).toBe(403);
    expect((await request("acme/private", site.adminCookie)).status).toBe(403);
    expect(calls).toEqual([]);
    const response = await request("acme/web", site.adminCookie);
    expect(await response.json()).toEqual({ access });
    expect(calls).toEqual(["workspace/acme/web"]);
  } finally {
    await site.close();
  }
}, 30000);
