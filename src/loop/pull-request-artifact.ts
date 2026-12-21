import {
  acquireOperationToken,
  editPullRequestComment,
  listPullRequestComments,
  publishedPullRequestBody,
  publishPullRequestArtifact,
  updatePullRequestText,
  uploadPullRequestArtifactAttachment,
  type PublishPullRequestArtifactInput,
} from "../github";
import { journalCaught } from "../journal";
import type { AttachScreenshot } from "./pull-screenshots";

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

async function readRepositoryId(pull: PullTarget): Promise<number> {
  const read = await pull.client.request({
    method: "GET",
    path: `/repos/${encodeURIComponent(pull.owner)}/${encodeURIComponent(pull.repo)}`,
    token: await acquireOperationToken(pull, "pr"),
    ...(pull.signal ? { signal: pull.signal } : {}),
  });
  const id = (read.body as { id?: unknown } | null)?.id;
  if (read.status !== 200 || typeof id !== "number")
    throw new Error(`Could not read ${pull.owner}/${pull.repo} (${read.status})`);
  return id;
}

function attachTo(pull: PullTarget): AttachScreenshot {
  let repositoryId: Promise<number> | undefined;
  return async (file) => {
    repositoryId ??= readRepositoryId(pull);
    const uploaded = await uploadPullRequestArtifactAttachment({
      ...pull,
      ...file,
      repositoryId: await repositoryId,
    });
    return uploaded.url;
  };
}

export async function publishCloseoutArtifact(input: {
  pull: PullTarget;
  itemId: string;
  issue: string;
  /** `false` for work that has no issue to close: the body has no closing line. */
  closes?: boolean;
  head: string;
  title: string;
  description?: string;
  linked?: boolean;
  report: CloseoutReport;
  attachments?: (attach: AttachScreenshot) => Promise<string>;
  shown: string;
  publishable?: () => Promise<boolean>;
  journal?: (line: string) => void;
}): Promise<string> {
  const { pull, itemId, issue, head, title, description, report, shown, publishable } = input;
  const bodyOf = (evidence: string) =>
    publishedPullRequestBody({
      issue,
      ...(input.closes === false ? { closes: false } : {}),
      ...(description ? { description } : {}),
      evidence,
    });
  const caught = (error: unknown) =>
    journalCaught(
      error,
      "orchestrator.pullRequestArtifact",
      itemId,
      "keeping the report in the description",
      input.journal,
    );
  try {
    const screenshots = input.attachments
      ? await input.attachments(attachTo(pull))
      : report.screenshots;
    const artifact = await publishPullRequestArtifact({
      ...pull,
      name: CLOSEOUT_ARTIFACT_NAME,
      body: join([report.closeout, report.visualReview, screenshots, report.findings]),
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
