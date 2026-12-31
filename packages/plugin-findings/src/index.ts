import { z } from "zod";
import {
  button,
  extension,
  page,
  PLUGIN_API_VERSION,
  pluginSettings,
  type Pressed,
} from "../../../src/plugins/api";
import skill from "../skills/file-findings/SKILL.md" with { type: "text" };
import {
  fileIssue,
  findings,
  needs,
  remember,
  SEVERITIES,
  type Finding,
  type FindingRow,
  type Host,
} from "./findings";

const values = z.strictObject({
  default_for_repositories: z.boolean().default(false).meta({
    title: "Use by default",
    description:
      "Also for repositories without a list of plugins in .agents/paws.yaml. A repository with a list has to name this plugin.",
  }),
  file_issues: z.array(z.enum(SEVERITIES)).max(SEVERITIES.length).default([]).meta({
    title: "File issues automatically",
    description:
      "Paws files an issue for each new finding with one of these severities. P0 is the most serious one. Without any, people decide on the page.",
  }),
});

const unclear =
  "The tracker's answer got lost, so nobody knows if the issue exists. Look in the tracker.";

async function press(paws: Host, row: FindingRow, again: boolean): Promise<Pressed<Finding>> {
  const answer = await fileIssue(paws, row, { again });
  if ("url" in answer)
    return {
      kind: "done",
      message: answer.kind === "created" ? `Filed as ${answer.key}.` : `It is ${answer.key}.`,
    };
  if (answer.kind === "uncertain" || answer.why === "conflict")
    return { kind: "done", message: unclear };
  return { kind: "refused", reason: answer.reason };
}

const dismiss = (status: Finding["status"]) =>
  button(needs, findings, {
    label: "Dismiss",
    form: z.strictObject({ because: z.string().min(1).max(1000).meta({ title: "Reason" }) }),
    when: { status },
    run: (_paws, { form, change }) => change({ status: "dismissed", because: form.because }),
  });

export default () =>
  extension({
    definition: {
      kind: "extension",
      name: "findings",
      apiVersion: PLUGIN_API_VERSION,
      implementationVersion: "0.1.0",
      needs,
      settings: pluginSettings({ schemaVersion: 1, scope: "workspace", values }),
    },
    data: [findings],
    on: {
      "review.completed": async (paws, event, { at }) => {
        const rows: FindingRow[] = [];
        let left: string | null = null;
        for (const { key, ...facts } of event.findings) {
          const row = await remember(
            paws,
            `${facts.review}:${key}`,
            { ...facts, seen: at },
            event.itemId,
          );
          if ("reason" in row) left = row.reason;
          else rows.push(row);
        }
        const { file_issues } = (await paws.settings()) as z.output<typeof values>;
        let later: string | null = null;
        for (const row of rows) {
          if (row.value.status !== "open" || !file_issues.includes(row.value.severity)) continue;
          const answer = await fileIssue(paws, row);
          if (answer.kind !== "refused") continue;
          if (answer.why === "unavailable") later = answer.reason;
          if (answer.why === "daily_limit" || answer.why === "unsupported") left = answer.reason;
        }
        if (later) throw new Error(later);
        if (left) return { again: false, reason: left };
      },
    },
    agent: {
      tools: {
        file_issue: {
          description:
            "File an issue for a problem that you noticed and that isn't part of your task.",
          input: {
            type: "object",
            properties: {
              location: { type: "string", minLength: 1, maxLength: 500 },
              explanation: { type: "string", minLength: 20, maxLength: 1000 },
              severity: { enum: [...SEVERITIES] },
            },
            required: ["location", "explanation", "severity"],
            additionalProperties: false,
          },
          changes: true,
          call: async (paws, { key, itemId, args }) => {
            const said = args as Pick<Finding, "location" | "explanation" | "severity">;
            const facts = {
              ...said,
              review: "Agent",
              reason: "noticed",
              seen: paws.now(),
            } as const;
            const row = await remember(paws, `agent:${key}`, facts, itemId);
            if ("reason" in row) return { text: row.reason, isError: true };
            const answer = await fileIssue(paws, row);
            if ("url" in answer) return `Filed ${answer.key}: ${answer.url}`;
            const kept = "The finding is on the Findings page, where a person can decide.";
            return { text: `${answer.reason} ${kept}`, isError: true };
          },
        },
      },
      skills: { "file-findings": skill },
    },
    page: page(needs, {
      title: "Findings",
      icon: "search",
      shows: findings,
      columns: ["explanation", "severity", "status", "location", "review", "seen"],
      filters: ["status", "severity", "reason"],
      sort: { by: "seen", order: "down" },
      buttons: {
        file: {
          label: "File issue",
          when: { status: "open" },
          run: (paws, { row }) => press(paws, row, false),
        },
        again: {
          label: "File again",
          question: "Did you look in the tracker? If the issue is there, this makes a second one.",
          when: { status: "unclear" },
          run: (paws, { row }) => press(paws, row, true),
        },
        dismiss: dismiss("open"),
        dismiss_unclear: dismiss("unclear"),
        reopen: {
          label: "Open again",
          when: { status: "dismissed" },
          run: (_paws, { change }) => change({ status: "open", because: undefined }),
        },
      },
    }),
  });
