import {
  PLUGIN_API_VERSION,
  type PluginActionContext,
  type PluginActionResult,
  type PluginActions,
  type PluginDefinition,
  type PluginSettingsStatus,
} from "./api";

export type FakeSettingsPlugin = Required<PluginActions> & {
  readonly definition: PluginDefinition & { kind: "event-source" };
  pressed: { id: string; context: PluginActionContext }[];
  // Invariant: What the next press answers. A test replaces it to hang, fail or give a wrong answer.
  answer: (id: string, context: PluginActionContext) => Promise<PluginActionResult>;
  status: (context: PluginActionContext) => Promise<PluginSettingsStatus>;
};

/* Why: Uses every part of a settings declaration at once, so a test or a page can go through all of them. Offline: it keeps what it gets in memory. */
export function createFakeSettingsPlugin(name = "sample"): FakeSettingsPlugin {
  let connected = false;
  const linked = new Set<string>();
  const fake: FakeSettingsPlugin = {
    definition: {
      kind: "event-source",
      name,
      apiVersion: PLUGIN_API_VERSION,
      implementationVersion: "1.0.0",
      needs: [],
      hosts: ["app.sample.example", "sample.example:8443"],
      settings: {
        schemaVersion: 1,
        scope: "workspace",
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            interval: { type: "integer", title: "Minutes between checks", minimum: 1 },
            region: { type: "string", title: "Region", enum: ["eu", "us"] },
            team: { type: "string", title: "Team", maxLength: 40 },
            language: { type: "string", title: "Language", enum: ["en", "de"] },
            nickname: { type: "string", title: "Nickname", maxLength: 40 },
            label: { type: "string", title: "Start label", maxLength: 40 },
            branch: { type: "string", title: "Branch", maxLength: 40 },
          },
          required: ["region"],
        },
        defaults: { interval: 5, region: "eu", language: "en", label: "paws" },
        secrets: [
          { id: "access", credentialKind: "sample-key", label: "Access key" },
          { id: "signing", credentialKind: "sample-pem", label: "Signing key", input: "text" },
          { id: "account", credentialKind: "sample-file", label: "Account file", input: "file" },
        ],
        fields: [
          { id: "interval", label: "Minutes between checks", scope: "installation" },
          { id: "region", label: "Region" },
          { id: "team", label: "Team", help: "The team that gets the messages." },
          { id: "language", label: "Language", scope: "member", workspaceDefault: true },
          { id: "nickname", label: "Nickname", scope: "member" },
          { id: "label", label: "Start label", scope: "repository", workspaceDefault: true },
          { id: "branch", label: "Branch", scope: "repository" },
        ],
        actions: [
          { id: "test", label: "Test connection", kind: "check" },
          { id: "connect", label: "Connect", kind: "connect", when: "disconnected" },
          {
            id: "disconnect",
            label: "Disconnect",
            kind: "run",
            when: "connected",
            confirm: "Paws stops getting messages.",
          },
          { id: "refresh", label: "Refresh", kind: "run", adminOnly: false },
          { id: "link", label: "Link", kind: "connect", scope: "member", when: "disconnected" },
          { id: "unlink", label: "Unlink", kind: "run", scope: "member", when: "connected" },
        ],
        presets: [
          { id: "us", label: "Sample US", values: { region: "us", team: "core", language: "en" } },
        ],
        links: [{ label: "Open Sample", url: "https://app.sample.example/settings" }],
        copy: [
          { id: "webhook-url", label: "Webhook address" },
          { id: "callback-url", label: "Callback address" },
        ],
      },
    },
    pressed: [],
    async answer(id, { memberId }) {
      if (id === "test")
        return { kind: "status", state: "working", facts: [{ name: "Region", text: "Reached" }] };
      if (id === "connect" || id === "link") {
        if (memberId === undefined) connected = true;
        else linked.add(memberId);
        return { kind: "open", url: "https://app.sample.example/connect" };
      }
      if (id === "disconnect") connected = false;
      if (id === "unlink") linked.delete(memberId!);
      return { kind: "message", text: "Done." };
    },
    async status({ memberId }) {
      return memberId === undefined
        ? { connected, facts: [{ name: "Workspace", text: connected ? "Sample" : "None" }] }
        : { connected: linked.has(memberId) };
    },
    runAction(id, context) {
      fake.pressed.push({ id, context });
      return fake.answer(id, context);
    },
    settingsStatus: (context) => fake.status(context),
  };
  return fake;
}
