import { z } from "zod";
import {
  button,
  collection,
  extension,
  page,
  PLUGIN_API_VERSION,
} from "../../../../src/plugins/api";

const Note = z.strictObject({
  title: z.string().min(1).max(200).meta({ title: "Title" }),
  status: z.enum(["open", "done"]).meta({ title: "Status" }),
  urgent: z.boolean().meta({ title: "Urgent" }),
  count: z.number().int().meta({ title: "Count" }),
  seen: z.number().int().meta({ title: "Seen", shows: "time" }),
  link: z.string().max(500).meta({ title: "Link", shows: "link" }),
  work: z.string().max(100).meta({ title: "Work", shows: "work" }),
  why: z.string().max(1000).optional().meta({ title: "Why" }),
});
const notes = collection({ name: "notes", version: 1, value: Note, keepDays: 180 });
const needs = ["data", "issues", "tools.write"] as const;

const close = button(needs, notes, {
  label: "Close",
  form: z.strictObject({ why: z.string().min(1).max(1000).meta({ title: "Why" }) }),
  when: { status: "open" },
  run: (_paws, { form, change }) => change({ status: "done", why: form.why }),
});

export default () =>
  extension({
    definition: {
      kind: "extension",
      name: "notes",
      apiVersion: PLUGIN_API_VERSION,
      implementationVersion: "1.0.0",
      needs,
      hosts: ["notes.acme.example"],
    },
    data: [notes],
    on: {
      "review.completed": async (paws, event) => {
        for (const finding of event.findings)
          await paws.data.add(
            notes,
            finding.key,
            {
              title: finding.explanation.slice(0, 200),
              status: "open",
              urgent: finding.severity === "P1",
              count: event.findings.length,
              seen: 0,
              link: "https://notes.acme.example/" + finding.key,
              work: event.itemId,
            },
            event.itemId,
          );
      },
      "branch.checked": async (_paws, event) => {
        if (event.branch === "broken") throw new Error("The branch is broken");
        if (event.branch === "ignored") return { again: false, reason: "Nobody reads it" };
      },
    },
    agent: {
      tools: {
        find_note: {
          description: "Read one note.",
          input: {
            type: "object",
            properties: { key: { type: "string" } },
            required: ["key"],
            additionalProperties: false,
          },
          call: async (paws, { args }) => {
            const note = await paws.data.get(notes, String(args.key));
            return note ? note.value.title : { text: "There is no such note.", isError: true };
          },
        },
        file_note: {
          description: "File an issue for one note.",
          input: {
            type: "object",
            properties: { key: { type: "string" } },
            required: ["key"],
            additionalProperties: false,
          },
          changes: true,
          call: async (paws, { args, itemId }) => {
            const key = String(args.key);
            const note = await paws.data.get(notes, key);
            if (!note) return { text: "There is no such note.", isError: true };
            const { title } = note.value;
            const answer = await paws.issues.create({ key, itemId, title, body: title });
            return "url" in answer ? answer.url : { text: answer.reason, isError: true };
          },
        },
      },
      skills: {
        "file-notes": {
          "SKILL.md":
            "---\nname: file-notes\ndescription: When to file a note.\n---\nFile what matters.\n",
          "examples/good.md": "A good note.\n",
        },
      },
    },
    page: page(needs, {
      title: "Notes",
      icon: "note",
      shows: notes,
      columns: ["title", "status", "urgent", "count", "seen", "link", "work"],
      filters: ["status", "urgent"],
      sort: { by: "title", order: "up" },
      buttons: {
        close,
        reopen: {
          label: "Reopen",
          question: "Open this note again?",
          when: { status: "done" },
          run: (_paws, { change }) => change({ status: "open" }),
        },
      },
    }),
  });
