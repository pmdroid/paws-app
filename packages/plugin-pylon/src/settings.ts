import { z } from "zod";
import { pluginSettings } from "../../../src/plugins/api";

const secrets = z.strictObject({
  "signing-key": z.string().meta({
    title: "Webhook secret",
    description: "Pylon shows it once, when you create the webhook.",
    credentialKind: "pylon-webhook-secret",
  }),
});

export const settings = pluginSettings({
  ...{ schemaVersion: 1, scope: "workspace", values: z.strictObject({}), secrets },
  copy: [{ id: "webhook-url", label: "Webhook URL" }],
});
