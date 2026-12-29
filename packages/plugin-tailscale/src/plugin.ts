import { z } from "zod";
import {
  definePlugin,
  PLUGIN_API_VERSION,
  pluginSettings,
  type NetworkPlugin,
  type PluginHost,
} from "../../../src/plugins/api";
import { tailscaleCredentialKind, type TailscaleFetch } from "./api";
import { createTailnetKeys } from "./keys";
import { checkTailnetSetup } from "./check";
import { tailscaleComputer } from "./computer";
import { networkJoin } from "./join";
import { tailscalePreview } from "./preview";

const values = z.strictObject({
  tag: z
    .string()
    .regex(/^tag:[a-z0-9-]+$/)
    .default("tag:paws-runner")
    .meta({ title: "Tag for runner VMs" }),
  keyExpirySeconds: z.int().min(120).max(3600).default(600).meta({ title: "Key life in seconds" }),
  ephemeral: z.boolean().default(false).meta({ title: "Join as ephemeral devices" }),
});
const secrets = z.strictObject({
  credential: z.string().meta({
    title: "OAuth client secret or auth key",
    description:
      "An OAuth client for the tag with auth_keys and devices:core, plus policy_file:read and dns:read for the full check. A reusable, pre-approved auth key also works.",
    credentialKind: "tailscale",
  }),
});
const settingsForm = pluginSettings({
  schemaVersion: 1,
  scope: "installation",
  values,
  secrets,
  links: [
    { label: "Create an OAuth client", url: "https://login.tailscale.com/admin/settings/oauth" },
  ],
});

export const tailscaleDefinition = definePlugin({
  kind: "network",
  name: "tailscale",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "0.1.2",
  needs: [],
  hosts: ["login.tailscale.com"],
  settings: settingsForm,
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
    const settings = {
      ...settingsForm.defaults,
      ...(await network!.settings()),
    } as z.output<typeof values>;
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
    computer: tailscaleComputer,
    preview: tailscalePreview,
  };
}
