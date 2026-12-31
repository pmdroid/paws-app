import { z } from "zod";
import { pluginSettings } from "../../../src/plugins/api";

const values = z.strictObject({
  tag: z
    .string()
    .regex(/^[^,\s](?:[^,]*[^,\s])?$/)
    .max(100)
    .default("engineering-review")
    .meta({
      title: "Tag",
      description: "Only tickets with this tag in Pylon arrive here.",
    }),
  repositories: z.array(z.string().min(1).max(300)).max(50).default([]).meta({
    title: "Repositories",
    description:
      "The repositories that a plan can choose from, such as acme/web. Without any, a person chooses for each ticket.",
  }),
});
export type Settings = z.output<typeof values>;

const secrets = z.strictObject({
  "signing-key": z.string().meta({
    title: "Webhook secret",
    description: "Pylon shows it once, when you create the webhook.",
    credentialKind: "pylon-webhook-secret",
  }),
});

export const settings = pluginSettings({
  ...{ schemaVersion: 1, scope: "workspace", values, secrets },
  copy: [{ id: "webhook-url", label: "Webhook URL" }],
});
