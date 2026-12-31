import { z } from "zod";
import { button, collection, extension, page } from "../../src/plugins/api";

const notes = collection({
  name: "notes",
  version: 1,
  value: z.strictObject({
    title: z.string().max(200).meta({ title: "Title" }),
    pid: z.number().meta({ title: "Process" }).optional(),
  }),
});
const needs = ["data", "tools.write"] as const;
const input = {
  ...{ type: "object", properties: { what: { type: "string" } } },
  ...{ required: ["what"], additionalProperties: false },
};
const forever = () => {
  for (;;);
};

const crash = () => process.exit(1);

/* Why: Each part of the general kind, and one way for each to end the plugin's process. */
export default () =>
  extension({
    definition: {
      ...{ kind: "extension", name: "notes", apiVersion: 1, implementationVersion: "1.0.0" },
      needs,
    },
    data: [notes],
    on: {
      "review.completed": async (paws, event, { id, attempt }) => {
        if (event.findings.length === 0) forever();
        await paws.data.add(notes, `${id}-${attempt}`, { title: "Reviewed", pid: process.pid });
      },
    },
    agent: {
      tools: {
        count: {
          description: "Counts the notes.",
          input,
          call: async (paws, { args }) => {
            if (args.what === "wait")
              await new Promise((done) => paws.signal.addEventListener("abort", done));
            if (args.what === "write") await paws.data.add(notes, "sneaky", { title: "Sneaky" });
            return `${(await paws.data.list(notes)).rows.length} in ${process.pid}`;
          },
        },
        note: {
          ...{ description: "Adds a note.", changes: true },
          input,
          call: async (paws, { key, args }) => {
            const saved = await paws.data.add(notes, key, { title: String(args.what) });
            if (args.what === "crash") crash();
            return { text: saved.kind, isError: false };
          },
        },
      },
    },
    page: page(needs, {
      ...{ title: "Notes", icon: "bell", shows: notes, columns: ["title"], filters: [] },
      buttons: {
        rename: button(needs, notes, {
          label: "Rename",
          form: z.strictObject({ title: z.string().max(200).meta({ title: "New title" }) }),
          run: (_paws, { form, change }) => change({ ...form, pid: process.pid }),
        }),
        crash: button(needs, notes, { label: "Crash", run: async () => crash() }),
      },
    }),
  });
