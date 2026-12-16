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

export function closeoutEvidence(report: CloseoutReport): string {
  return [report.closeout, report.visualReview, report.screenshots, report.credit, report.findings]
    .filter(Boolean)
    .join("\n\n");
}

function closeoutArtifactBody(report: CloseoutReport): string {
  return [report.closeout, report.visualReview, report.screenshots, report.findings]
    .filter(Boolean)
    .join("\n\n");
}

function shortCloseoutEvidence(shown: string, report: CloseoutReport, url: string): string | null {
  const moved = [report.closeout, report.visualReview, report.screenshots]
    .filter(Boolean)
    .join("\n\n");
  if (!moved || !shown.startsWith(moved)) return null;
  const headline = `${report.closeout.split("\n", 1)[0]} · [Closeout report](<${url}>)`;
  return `${headline}${shown.slice(moved.length)}`;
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
  try {
    const artifact = await publishPullRequestArtifact({
      ...pull,
      name: CLOSEOUT_ARTIFACT_NAME,
      body: closeoutArtifactBody(report),
      commitOid: head,
    });
    const evidence = shortCloseoutEvidence(shown, report, artifact.url);
    if (evidence === null) return shown;
    const body = publishedPullRequestBody({
      issue,
      ...(description ? { description } : {}),
      evidence,
    });
    if (input.linked) {
      const marker = `<!-- paws:published:${head} -->`;
      const comments = await listPullRequestComments({ ...pull, prNumber: pull.number });
      const comment = comments.find((each) => each.body.includes(marker));
      if (!comment) return shown;
      await editPullRequestComment({
        ...pull,
        commentId: comment.id,
        body: `${body.trim()}\n\n${marker}`,
      });
      return evidence;
    }
    await updatePullRequestText({
      ...pull,
      title,
      body,
      ...(publishable ? { publishable } : {}),
    });
    return evidence;
  } catch (error) {
    journalCaught(
      error,
      "orchestrator.pullRequestArtifact",
      itemId,
      "keeping the report in the description",
      input.journal,
    );
    return shown;
  }
}
