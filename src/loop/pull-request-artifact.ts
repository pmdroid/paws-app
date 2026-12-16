import {
  editPullRequestComment,
  listPullRequestComments,
  publishedPullRequestBody,
  publishPullRequestArtifact,
  updatePullRequestText,
  type PublishPullRequestArtifactInput,
} from "../github";
import { journalCaught } from "../journal";

type PullTarget = PublishPullRequestArtifactInput extends infer T
  ? T extends unknown
    ? Omit<T, "name" | "body" | "commitOid">
    : never
  : never;

const CLOSEOUT_ARTIFACT_NAME = "Paws Closeout";

export type CloseoutReport = Record<
  "closeout" | "visualReview" | "screenshots" | "credit" | "findings",
  string
>;

const join = (parts: string[]) => parts.filter(Boolean).join("\n\n");

export const closeoutEvidence = (r: CloseoutReport) =>
  join([r.closeout, r.visualReview, r.screenshots, r.credit, r.findings]);

function shortCloseoutEvidence(shown: string, report: CloseoutReport, link: string): string | null {
  const moved = join([report.closeout, report.visualReview, report.screenshots]);
  if (!moved || !shown.startsWith(moved)) return null;
  return `${report.closeout.split("\n", 1)[0]}${link}${shown.slice(moved.length)}`;
}

async function writeLinkedComment(
  pull: PullTarget,
  head: string,
  body: string,
  link?: string,
): Promise<boolean> {
  const marker = `<!-- paws:published:${head} -->`;
  const edits = (await listPullRequestComments({ ...pull, prNumber: pull.number })).map((each) => ({
    each,
    next: each.body.includes(marker)
      ? `${body.trim()}\n\n${marker}`
      : link && each.body.includes("<!-- paws:published:")
        ? each.body.replace(link, " · superseded by a later Closeout report")
        : each.body,
  }));
  for (const { each, next } of edits)
    if (next !== each.body)
      await editPullRequestComment({ ...pull, commentId: each.id, body: next });
  return edits.some(({ each }) => each.body.includes(marker));
}

export async function publishCloseoutArtifact(input: {
  pull: PullTarget;
  itemId: string;
  issue: string;
  head: string;
  title: string;
  description?: string;
  linked?: boolean;
  report: CloseoutReport;
  shown: string;
  publishable?: () => Promise<boolean>;
  journal?: (line: string) => void;
}): Promise<string> {
  const { pull, itemId, issue, head, title, description, report, shown, publishable } = input;
  const bodyOf = (evidence: string) =>
    publishedPullRequestBody({ issue, ...(description ? { description } : {}), evidence });
  const caught = (error: unknown) =>
    journalCaught(
      error,
      "orchestrator.pullRequestArtifact",
      itemId,
      "keeping the report in the description",
      input.journal,
    );
  try {
    const artifact = await publishPullRequestArtifact({
      ...pull,
      name: CLOSEOUT_ARTIFACT_NAME,
      body: join([report.closeout, report.visualReview, report.screenshots, report.findings]),
      commitOid: head,
    });
    const link = ` · [Closeout report](<${artifact.url}>)`;
    const evidence = shortCloseoutEvidence(shown, report, link);
    if (evidence === null) return shown;
    if (input.linked)
      return (await writeLinkedComment(pull, head, bodyOf(evidence), link)) ? evidence : shown;
    await updatePullRequestText({
      ...pull,
      title,
      body: bodyOf(evidence),
      ...(publishable ? { publishable } : {}),
    });
    return evidence;
  } catch (error) {
    caught(error);
    if (input.linked) await writeLinkedComment(pull, head, bodyOf(shown)).catch(caught);
    return shown;
  }
}
