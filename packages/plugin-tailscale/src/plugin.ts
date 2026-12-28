import {
  definePlugin,
  PLUGIN_API_VERSION,
  type NetworkPlugin,
  type PluginHost,
  type PluginSettingsDeclaration,
} from "../../../src/plugins/api";
import { tailscaleCredentialKind, type TailscaleFetch } from "./api";
import { createTailnetKeys } from "./keys";
import { checkTailnetSetup } from "./check";
import { networkJoin } from "./join";
import { tailscalePreview } from "./preview";

export const tailscaleSettings = {
  schemaVersion: 1,
  scope: "installation",
  schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      tag: { type: "string", pattern: "^tag:[a-z0-9-]+$" },
      keyExpirySeconds: { type: "integer", minimum: 120, maximum: 3600 },
      ephemeral: { type: "boolean" },
    },
  },
  defaults: { tag: "tag:paws-runner", keyExpirySeconds: 600, ephemeral: false },
  secrets: [
    {
      id: "credential",
      credentialKind: "tailscale",
      label: "OAuth client secret or auth key",
      help: "An OAuth client for the tag with auth_keys and devices:core, plus policy_file:read and dns:read for the full check. A reusable, pre-approved auth key also works.",
    },
  ],
  fields: [
    { id: "tag", label: "Tag for runner VMs" },
    { id: "keyExpirySeconds", label: "Key life in seconds" },
    { id: "ephemeral", label: "Join as ephemeral devices" },
  ],
} as const satisfies PluginSettingsDeclaration;

export const tailscaleDefinition = definePlugin({
  kind: "network",
  name: "tailscale",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "0.1.0",
  needs: [],
  settings: tailscaleSettings,
});

export function createTailscalePackage(
  { network }: PluginHost,
  options: { fetch?: TailscaleFetch } = {},
): NetworkPlugin {
  if (!network) throw new Error("Missing network host.");
  let current: ReturnType<typeof createTailnetKeys> | undefined;
  let previous: string | null = null;
  async function keys() {
    const value = await network!.readSecret("credential");
    const settings = { ...tailscaleSettings.defaults, ...(await network!.settings()) };
    const identity = JSON.stringify([value, settings]);
    if (!current || identity !== previous) {
      previous = identity;
      current = createTailnetKeys({ ...options, read: () => value, ...settings });
    }
    return current;
  }
  return {
    definition: tailscaleDefinition,
    acceptsSecret: (slot, value) =>
      slot === "credential" && tailscaleCredentialKind(value) !== "unknown",
    async check(signal) {
      const source = await keys();
      const client = source.api();
      return client ? checkTailnetSetup(client, signal, source.tag) : null;
    },
    join: {
      ...networkJoin,
      configured: async () => (await keys()).configured(),
      credential: async (machine, signal) => {
        const value = await (await keys()).authKey(machine.name, signal, machine.previewTag);
        if (value && !/^tskey-[A-Za-z0-9_-]{8,240}$/.test(value))
          throw new Error("Invalid Tailscale key.");
        return value;
      },
    },
    forgetMachine: async ({ vmId }, signal) => (await keys()).forgetDevice(vmId, signal),
    addresses: {
      hosts: ["*.ts.net"],
      ranges: ["100.64.0.0/10", "fd7a:115c:a1e0::/48"],
      label: "your tailnet",
    },
    preview: tailscalePreview,
  };
}
