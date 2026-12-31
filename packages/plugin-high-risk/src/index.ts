import { z } from "zod";
import {
  optionsSchema,
  type ApprovalItem,
  type CheckExtension,
  type FileChange,
  type ReviewOutcome,
} from "../../../src/plugins/api";
import { version } from "../package.json";

type HighRisk = CheckExtension<["changes", "reviews"]>;

/* Why: Paws shows at most 20,000 characters in one text and 41 entries in one request. One is for the reviews. */
const TEXT_LIMIT = 20_000;
const LIST_LIMIT = 40;

const options = z.strictObject({
  approve_when_reviews_are_clean: z
    .boolean()
    .default(false)
    .meta({ title: "Approve when reviews are clean" }),
});

const definition: HighRisk["definition"] = {
  kind: "extension",
  name: "high-risk",
  apiVersion: 1,
  implementationVersion: version,
  needs: ["changes", "reviews"],
  configSchema: optionsSchema(options),
};

function fileLists(files: readonly FileChange[]): string[] {
  const lists: string[] = [];
  for (const { path, change } of files) {
    const line = change === "changed" ? path : `${path} (${change})`;
    const last = lists.at(-1);
    if (last !== undefined && last.length + 1 + line.length <= TEXT_LIMIT)
      lists[lists.length - 1] = `${last}\n${line}`;
    else lists.push(line);
  }
  return lists;
}

/* Security: Only a review that read this very commit and left a list can stand in for a person. */
function notClean({ id, state, carried, findings }: ReviewOutcome): string | null {
  if (state === "skipped") return `${id} was skipped.`;
  if (state !== "passed") return `${id} did not pass.`;
  if (carried) return `${id} read an earlier commit, not this one.`;
  if (findings === null) return `${id} has no list of findings that Paws can read.`;
  const worst = [...findings].sort()[0];
  return worst === undefined || worst === "P3" ? null : `${id} reported a ${worst} finding.`;
}

const check: HighRisk["check"] = {
  async run(paws, input) {
    const files = await paws.changes.matched();
    if (files.length === 0) return { kind: "pass", evidence: [] };
    const lists = fileLists(files);
    if (lists.length > LIST_LIMIT)
      return {
        kind: "blocked",
        reason: `${files.length} changed files match this check, more than one request can show. Split the change.`,
      };
    const show: ApprovalItem[] = lists.map((text, at) => ({
      kind: "text",
      title: at === 0 ? "Changed files" : `Changed files, part ${at + 1}`,
      text,
    }));
    const { approve_when_reviews_are_clean: byReviews } = input.config as z.output<typeof options>;
    if (byReviews === true) {
      const reviews = await paws.reviews.results();
      const reasons =
        reviews.length === 0
          ? ["This check names no review under `after`."]
          : reviews.map(notClean).filter((reason) => reason !== null);
      if (reasons.length === 0) return { kind: "pass", evidence: [] };
      show.push({
        kind: "text",
        title: "Why the reviews don't decide",
        text: reasons.join("\n").slice(0, TEXT_LIMIT),
        once: true,
      });
    }
    // Invariant: The same words every time. A new wording would ask again about files that a person already approved.
    return {
      kind: "needs_approval",
      question: "This work changes high-risk files. Is each of these changes right?",
      show,
    };
  },
};

export default (): HighRisk => ({ definition, check });
