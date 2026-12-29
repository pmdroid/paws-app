import { ContractResponseError, readBody, send } from "../../../http-contract";
import { JsonBodyError } from "../../../webhook-body";
import { dashboardContracts as routes } from "../../http-contracts";
import { journalCaught } from "../journal";
import { timingSafeEqual } from "node:crypto";
import { ISSUE_STARTS_API_PATH, type IssueStartTracker } from "../issue-starts";
import { processCsrfToken } from "./csrf";
import { dashboardOrigin } from "./request-origin";
import { dashboardUrl } from "../../../dashboard-links";

export type IssueStartsOption = {
  trackers(): Promise<IssueStartTracker[]>;
  start(
    input: { source: string; target: string },
    dashboardUrl: string,
    signal?: AbortSignal,
  ): Promise<
    { refused: string } | { existing: string } | { id: string; url: string | null; label: string }
  >;
};

const MAX_BYTES = 4096;

async function readInput(request: Request): Promise<{ source: string; target: string } | string> {
  try {
    return await readBody(routes.start, request, MAX_BYTES);
  } catch (error) {
    if (error instanceof JsonBodyError && error.reason === "size") return "The link is too long.";
    return "Enter an issue.";
  }
}

export async function handleIssueStartsRequest(
  request: Request,
  options: { issueStarts?: IssueStartsOption; csrfToken?: string; trustedOrigin?: string },
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== ISSUE_STARTS_API_PATH) return null;
  if (!dashboardOrigin(request, options.trustedOrigin))
    return send(request.method === "GET" ? routes.trackers : routes.start, 403, {
      error: "Start work from the Paws dashboard.",
    });
  if (request.method === "GET")
    return send(routes.trackers, 200, { trackers: (await options.issueStarts?.trackers()) ?? [] });
  if (request.method !== "POST")
    return Response.json(
      { error: "Method not allowed" },
      {
        status: 405,
        headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
      },
    );
  const received = Buffer.from(request.headers.get("x-paws-csrf") ?? "");
  const expected = Buffer.from(options.csrfToken ?? processCsrfToken());
  if (received.length !== expected.length || !timingSafeEqual(received, expected))
    return send(routes.start, 403, { error: "Reload the dashboard and try again." });
  if (options.issueStarts === undefined)
    return send(routes.start, 503, { error: "Connect a tracker in Settings, then try again." });
  const input = await readInput(request);
  if (typeof input === "string") return send(routes.start, 400, { error: input });
  try {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]);
    const result = await options.issueStarts.start(input, dashboardUrl(url.origin), signal);
    if ("refused" in result) return send(routes.start, 409, { error: result.refused });
    return send(routes.start, "existing" in result ? 200 : 201, result);
  } catch (error) {
    if (error instanceof ContractResponseError) throw error;
    // Security: What the tracker answered can hold a credential, so a person never sees it.
    journalCaught(error, "issue-starts.handleIssueStartsRequest.start", null);
    return send(routes.start, 502, {
      error: "The work could not be started. Check the issue and the tracker's connection.",
    });
  }
}
