import { hostPart } from "../code-host";
import { publishedPullRequestBody } from "../core";
import { readyValue } from "../git";
import { journalCaught } from "../journal";
import type { ChangeRef, CodeHost } from "../plugins";
import type { AttachScreenshot } from "./pull-screenshots";
import { publishedMarker } from "./publish-change";

type ReportHost = Pick<CodeHost, "changes" | "attach">;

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
  { changes }: ReportHost,
  ref: ChangeRef,
  head: string,
  body: string,
  link?: string,
): Promise<boolean> {
  const marker = publishedMarker(head);
  const edits = readyValue(await changes.comments(ref))
    .filter(({ kind }) => kind === "conversation")
    .map((each) => ({
      each,
      next: each.body.includes(marker)
        ? `${body.trim()}\n\n${marker}`
        : link && each.body.includes("<!-- paws:published:")
          ? each.body.replace(link, " · superseded by a later Closeout report")
          : each.body,
    }));
  for (const { each, next } of edits)
    if (next !== each.body) readyValue(await changes.editComment(ref, each.id, next));
  return edits.some(({ each }) => each.body.includes(marker));
}

function attachTo(host: ReportHost, ref: ChangeRef): AttachScreenshot | null {
  const attach = hostPart(host, "attach");
  if ("state" in attach) return null;
  return async (file) => readyValue(await attach(ref, file)).url;
}

export async function publishCloseoutArtifact(input: {
  host: ReportHost;
  pull: ChangeRef;
  publishReport: (body: string) => Promise<{ url: string }>;
  itemId: string;
  issue: string;

  closes?: boolean | string;
  head: string;
  title: string;
  description?: string;
  linked?: boolean;
  report: CloseoutReport;
  attachments?: (attach: AttachScreenshot) => Promise<string>;
  shown: string;
  journal?: (line: string) => void;
}): Promise<string> {
  const { host, pull, itemId, issue, head, title, description, report, shown } = input;
  const bodyOf = (evidence: string) =>
    publishedPullRequestBody({
      issue,
      closes: input.closes ?? true,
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
    const attach = attachTo(host, pull);
    const screenshots =
      input.attachments && attach ? await input.attachments(attach) : report.screenshots;
    const artifact = await input.publishReport(
      join([report.closeout, report.visualReview, screenshots, report.findings]),
    );
    const link = ` · [Closeout report](<${artifact.url}>)`;
    const evidence = shortCloseoutEvidence(shown, report, link);
    if (evidence === null) return shown;
    if (input.linked)
      return (await writeLinkedComment(host, pull, head, bodyOf(evidence), link))
        ? evidence
        : shown;
    readyValue(await host.changes.edit(pull, { title, body: bodyOf(evidence) }));
    return evidence;
  } catch (error) {
    caught(error);
    if (input.linked) await writeLinkedComment(host, pull, head, bodyOf(shown)).catch(caught);
    return shown;
  }
}
