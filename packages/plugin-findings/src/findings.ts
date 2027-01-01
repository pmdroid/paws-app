import { z } from "zod";
import { collection, type IssueAnswer, type Paws, type Row } from "../../../src/plugins/api";

export const needs = ["data", "issues", "tools.write"] as const;
export type Host = Paws<typeof needs>;

export const SEVERITIES = ["P0", "P1", "P2", "P3"] as const;
const choice = <const V extends string>(value: V, title: string) =>
  z.literal(value).meta({ title });

const Finding = z.strictObject({
  explanation: z.string().max(1000).meta({ title: "Finding" }),
  severity: z.enum(SEVERITIES).meta({ title: "Severity" }),
  status: z
    .union([
      choice("open", "Open"),
      choice("dismissed", "Dismissed"),
      choice("filed", "Issue filed"),
      choice("unclear", "Issue unclear"),
      choice("gone", "No longer found"),
    ])
    .meta({ title: "Status" }),
  location: z.string().max(500).meta({ title: "Location" }),
  review: z.string().max(200).meta({ title: "Found by" }),
  reason: z
    .union([
      choice("pre-existing", "It was there before"),
      choice("below failOn", "Not serious enough to stop the work"),
      choice("meets failOn", "It did stop the work"),
      choice("noticed", "The agent noticed it while building"),
    ])
    .meta({ title: "Why it didn't stop the work" }),
  seen: z.number().meta({ title: "Last seen", shows: "time" }),
  because: z.string().max(1000).meta({ title: "Dismissed because" }).optional(),
  issue: z.string().max(200).meta({ title: "Issue" }).optional(),
  issueUrl: z.string().max(2000).meta({ title: "Issue link", shows: "link" }).optional(),
});
export type Finding = z.output<typeof Finding>;
export type FindingRow = Row<Finding>;

export const findings = collection({
  name: "findings",
  version: 1,
  value: Finding,
  keepDays: 180,
});

const TRIES = 5;

/* Invariant: What a person decided stays. A finding that comes up again only gets newer facts and the link to that work. */
export async function remember(
  { data }: Host,
  key: string,
  facts: Omit<Finding, "status" | "because" | "issue" | "issueUrl">,
  itemId: string,
): Promise<FindingRow | { reason: string }> {
  for (let turn = 0; turn < TRIES; turn++) {
    const held = await data.get(findings, key);
    const linked = held?.itemIds.includes(itemId);
    // Why: Events can come in another order, so an older review must not replace what a newer one said.
    const newer = !held || facts.seen > held.value.seen;
    if (held && linked && !newer) return held;
    // Why: Only findings from before this plugin are marked as gone. One that comes up again isn't.
    const back = newer && held?.value.status === "gone";
    const status = held?.value.issue ? "filed" : "open";
    const saved = held
      ? await data.change(
          findings,
          key,
          held.revision,
          newer ? { ...facts, ...(back ? { status } : {}) } : {},
          linked ? undefined : itemId,
        )
      : await data.add(findings, key, { ...facts, status: "open" }, itemId);
    if (saved.kind === "saved" || saved.kind === "exists") return saved.row;
    if (saved.kind === "full" || saved.kind === "too_large" || saved.kind === "invalid")
      return { reason: saved.reason };
  }
  throw new Error("The finding kept changing.");
}

/* Why: The issue exists by now, so somebody else's change of the row in between must not lose it. */
async function record({ data, signal }: Host, key: string, patch: Partial<Finding>) {
  for (let turn = 0; turn < TRIES; turn++) {
    signal.throwIfAborted();
    const held = await data.get(findings, key);
    if (!held || held.value.status === "filed") return;
    if ((await data.change(findings, key, held.revision, patch)).kind !== "changed") return;
  }
  throw new Error("The finding kept changing.");
}

function issueText({ explanation, severity, location, review, reason }: Finding) {
  const words = explanation.replace(/\s+/g, " ").trim();
  const [first = words] = words.match(/^.{20,}?[.!?](?= |$)/) ?? [];
  const title = first.length > 120 ? `${first.slice(0, 119).trimEnd()}…` : first;
  const found = `${location}\n\n${explanation}`;
  const ticks = Math.max(2, ...(found.match(/`+/g) ?? []).map(({ length }) => length)) + 1;
  // Security: The text comes from an agent. In a code block it links to nothing and notifies nobody.
  const block = `${"`".repeat(ticks)}text\n${found}\n${"`".repeat(ticks)}`;
  const from =
    reason === "noticed"
      ? "An agent noticed this while it worked on something else."
      : `The review "${review}" found this. ${
          reason === "meets failOn"
            ? "It stopped the work."
            : `It didn't stop the work, because ${
                reason === "pre-existing" ? "it was there before" : "it isn't serious enough"
              }.`
        }`;
  return { title: title || location, body: `${from}\n\nSeverity: ${severity}\n\n${block}` };
}

/* Invariant: The row's key is the request's key, so the same finding gives one issue however often it is asked for. `again` is for a person who looked and found none. */
export async function fileIssue(
  paws: Host,
  row: FindingRow,
  { again = false } = {},
): Promise<IssueAnswer> {
  const key = again ? `${row.key}:${row.revision}` : row.key;
  let answer: IssueAnswer = {
    ...{ kind: "refused", why: "no_tracker" },
    reason: "This finding is linked to no work.",
  };
  // Why: Only some of the work may have come from a tracker.
  for (const itemId of row.itemIds) {
    answer = await paws.issues.create({ key, itemId, ...issueText(row.value) });
    if (answer.kind !== "refused" || answer.why !== "no_tracker") break;
  }
  if ("url" in answer)
    await record(paws, row.key, { status: "filed", issue: answer.key, issueUrl: answer.url });
  // Why: After a conflict an earlier try with an older text may have made the issue, so a person has to look.
  else if (answer.kind === "uncertain" || answer.why === "conflict")
    await record(paws, row.key, { status: "unclear" });
  return answer;
}
