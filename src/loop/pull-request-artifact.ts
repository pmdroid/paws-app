import { publishedPullRequestBody } from "../core";
import { readyValue } from "../git";
import { journalCaught } from "../journal";
import type { ChangeRef, CodeHost } from "../plugins";
import { publishedMarker, samePullText, type PullText } from "./publish-change";

type ReportHost = Pick<CodeHost, "changes">;

export type CloseoutReport = Record<
  "closeout" | "visualReview" | "screenshots" | "credit" | "findings",
  string
>;

const join = (parts: string[]) => parts.filter(Boolean).join("\n\n");

export const closeoutEvidence = (r: CloseoutReport) =>
  join([r.closeout, r.visualReview, r.screenshots, r.credit, r.findings]);

function shortCloseoutEvidence(shown: string, report: CloseoutReport, link: string): string | null {
  const moved = join([report.closeout, report.visualReview]);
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

export async function publishCloseoutArtifact(input: {
  host: ReportHost;
  pull: ChangeRef;
  live: PullText;
  publishReport: (body: string) => Promise<{ url: string }>;
  itemId: string;
  issue: string;

  closes?: boolean | string;
  head: string;
  title: string;
  description?: string;
  linked?: boolean;
  report: CloseoutReport;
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
  const show = async (evidence: string) => {
    const text = { title, body: bodyOf(evidence) };
    if (!samePullText(input.live, text)) readyValue(await host.changes.edit(pull, text));
    return evidence;
  };
  const caught = (error: unknown) =>
    journalCaught(
      error,
      "orchestrator.pullRequestArtifact",
      itemId,
      "keeping the report in the description",
      input.journal,
    );
  try {
    const artifact = await input.publishReport(
      join([report.closeout, report.visualReview, report.findings]),
    );
    const link = ` · [Closeout report](<${artifact.url}>)`;
    const evidence = shortCloseoutEvidence(shown, report, link);
    if (!input.linked) return await show(evidence ?? shown);
    return evidence !== null && (await writeLinkedComment(host, pull, head, bodyOf(evidence), link))
      ? evidence
      : shown;
  } catch (error) {
    caught(error);
    // Why: The publication leaves the short text of the last pass in place, and its report can be out of date now.
    const full = input.linked ? writeLinkedComment(host, pull, head, bodyOf(shown)) : show(shown);
    await full.catch(caught);
    return shown;
  }
}
