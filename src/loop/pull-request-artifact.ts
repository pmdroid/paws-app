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

export type CloseoutReport = {
  closeout: string;
  visualReview: string;
  screenshots: string;
  credit: string;
  findings: string;
};

const join = (parts: string[]) => parts.filter(Boolean).join("\n\n");

export function closeoutEvidence(report: CloseoutReport): string {
  return join([
    report.closeout,
    report.visualReview,
    report.screenshots,
    report.credit,
    report.findings,
  ]);
}

function shortCloseoutEvidence(shown: string, report: CloseoutReport, url: string): string | null {
  const moved = join([report.closeout, report.visualReview, report.screenshots]);
  if (!moved || !shown.startsWith(moved)) return null;
  return `${report.closeout.split("\n", 1)[0]} · [Closeout report](<${url}>)${shown.slice(moved.length)}`;
}

async function writeLinkedComment(pull: PullTarget, head: string, body: string): Promise<boolean> {
  const marker = `<!-- paws:published:${head} -->`;
  const comments = await listPullRequestComments({ ...pull, prNumber: pull.number });
  const comment = comments.find((each) => each.body.includes(marker));
  const next = `${body.trim()}\n\n${marker}`;
  if (comment && comment.body !== next)
    await editPullRequestComment({ ...pull, commentId: comment.id, body: next });
  return comment !== undefined;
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
    const evidence = shortCloseoutEvidence(shown, report, artifact.url);
    if (evidence === null) return shown;
    if (input.linked)
      return (await writeLinkedComment(pull, head, bodyOf(evidence))) ? evidence : shown;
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
