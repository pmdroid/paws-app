import { z } from "zod";
import {
  Evidence,
  extension,
  one,
  Passed,
  PLUGIN_API_VERSION,
  step,
  type StepParts,
  Work,
  type WorkflowKit,
} from "../../../src/plugins/api";

type ReadChange = Awaited<ReturnType<StepParts["change"]["read"]>>;

const words = (most: number) => z.string().trim().min(1).max(most);
/* Why: The model writes its reasons first, so the number comes from them. */
const Answer = z.strictObject({
  missing: z.array(z.strictObject({ what: words(300), why: words(500) })).max(20),
  extra: z.array(z.strictObject({ file: words(300), what: words(300) })).max(20),
  reason: words(1500),
  confidence: z.int().min(0).max(100),
});
type Answer = z.output<typeof Answer>;
const SHOWN = 5;

const TASK = [
  "Compare a change to a codebase with the issue that asked for it.",
  "First list what the issue asks for and the change lacks, and why you think so. Then list what the change does that the issue doesn't ask for, with the file. Tests, docs and small helpers that the work needs are not extra. Leave a list empty when nothing belongs there.",
  "Then give your reason in two or three sentences. If the issue says very little, say that there.",
  "At the end, say from 0 to 100 how sure you are that the change is what the issue asks for: all of it and nothing else.",
  "Judge only that. Don't judge the quality of the code, and don't look for bugs. Some files may come without their patch. Say so if it matters for your answer, and don't guess what is in them.",
].join("\n\n");

const changeText = ({ files, whole }: ReadChange) =>
  [
    "The files of the change:",
    files
      .map(
        ({ path, added, removed, patch }) =>
          `- ${path} (+${added} -${removed})${patch === undefined ? ", its patch isn't here" : ""}`,
      )
      .join("\n"),
    whole ? "All patches follow." : "Only some patches follow.",
    ...files.flatMap(({ patch }) => (patch === undefined ? [] : [patch])),
  ].join("\n\n");

function resultText({ reason, confidence }: Answer, by: string, whole: boolean) {
  return [
    `${confidence}% sure that the change is what the issue asks for.`,
    reason,
    ...(whole ? [] : ["The model didn't see every part of the change."]),
    `Compared by ${by}.`,
  ].join("\n\n");
}

const check = step(["change", "helper"], {
  title: "Compare the change with its issue",
  takes: { issue: one(Work), change: one(Passed) },
  gives: Evidence,
  settings: z.strictObject({
    at_least: z.int().min(1).max(100).default(70).meta({ title: "Lowest confidence for high" }),
    instructions: z.string().max(2000).default("").meta({ title: "More instructions" }),
  }),
  choices: () => ["high", "low"],
  states: {
    running: { means: "working", line: "Comparing the change with its issue" },
    compared: {
      ...{
        means: "result",
        line: "{percent}% sure it is what the issue asks for, {missing} missing",
      },
      facts: { percent: "count", missing: "count" },
    },
  },
  run: async (paws, { takes: { issue, change }, settings: { at_least, instructions } }) => {
    const read = await paws.change.read(change);
    const { answer, provider, model } = await paws.helper.ask({
      task: [TASK, instructions].filter(Boolean).join("\n\n"),
      data: [`The issue: ${issue.title}`, issue.text, changeText(read)].join("\n\n"),
      answer: Answer,
    });
    const { missing, extra, confidence } = answer;
    await paws.say("compared", { percent: confidence, missing: missing.length });
    return {
      gives: {
        text: resultText(answer, `${provider}, ${model}`, read.whole),
        things: [
          ...missing
            .slice(0, SHOWN)
            .map(({ what, why }) => ({ title: cut(`${what}: ${why}`), group: "Missing" })),
          ...extra
            .slice(0, SHOWN)
            .map(({ file, what }) => ({ title: cut(`${file}: ${what}`), group: "Not asked for" })),
        ],
      },
      /* Why: Nobody can be sure about a part that the model didn't see, so a person looks. */
      choice: read.whole && confidence >= at_least ? "high" : "low",
    };
  },
});
const cut = (text: string) => (text.length > 300 ? `${text.slice(0, 299)}…` : text);

const workflows = { steps: { check } } satisfies WorkflowKit;

export default () =>
  extension({
    definition: {
      ...{ kind: "extension", name: "issue-match", apiVersion: PLUGIN_API_VERSION },
      ...{ implementationVersion: "0.1.0", needs: ["change", "helper"] },
      worksWith: [
        {
          ...{ with: "background-helpers", label: "Background helpers" },
          for: "They compare each change with its issue. The text of the issue and the changed code go to the provider that you choose there, or to the one that a workflow file names.",
        },
      ],
    },
    workflows,
  });
