import { z } from "zod";
import {
  collection,
  extension,
  PLUGIN_API_VERSION,
  pluginSettings,
} from "../../../../src/plugins/api";

const Card = z.strictObject({
  sequence: z.number().int().meta({ title: "Number" }),
  text: z.string().max(2_000).meta({ title: "Text" }),
});
const cards = collection({ name: "cards", version: 1, value: Card });

const SWITCHES = {
  share_workflow_words: "Share the words of workflow files",
  share_issue_keys: "Share issue keys",
  share_issue_titles: "Share issue titles",
} as const;
export type Switch = keyof typeof SWITCHES;

/* Why: A third place beside Linear, as small as a chat plugin can be. It keeps one card for each piece of work. */
export default (name: string, switches: readonly Switch[]) => {
  const off = (title: string) => z.boolean().default(false).meta({ title });
  const values = z.strictObject(
    Object.fromEntries(switches.map((one) => [one, off(SWITCHES[one])])),
  );
  return extension({
    definition: {
      ...{
        kind: "extension",
        name,
        apiVersion: PLUGIN_API_VERSION,
        implementationVersion: "1.0.0",
      },
      needs: ["data"],
      settings: pluginSettings({ schemaVersion: 1, scope: "workspace", values }),
    },
    data: [cards],
    on: {
      "status.changed": async ({ data }, { sequence, itemId, issue, status }) => {
        const text = [issue.key, issue.title, status.line].filter(Boolean).join(": ");
        const held = await data.get(cards, itemId);
        if (!held) await data.add(cards, itemId, { sequence, text }, itemId);
        else if (held.value.sequence < sequence)
          await data.change(cards, itemId, held.revision, { sequence, text });
      },
    },
  });
};
