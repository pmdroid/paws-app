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
  const wrong = "Enter an issue.";
  if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json")
    return wrong;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_BYTES) return "The link is too long.";
    chunks.push(chunk);
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (error) {
    journalCaught(error, "issue-starts.readInput", null);
    return wrong;
  }
  if (typeof body !== "object" || body === null || Object.keys(body).length !== 2) return wrong;
  const { source, target } = body as Record<string, unknown>;
  return typeof source === "string" && typeof target === "string" && target.trim() !== ""
    ? { source, target }
    : wrong;
}

export async function handleIssueStartsRequest(
  request: Request,
  options: { issueStarts?: IssueStartsOption; csrfToken?: string; trustedOrigin?: string },
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== ISSUE_STARTS_API_PATH) return null;
  if (!dashboardOrigin(request, options.trustedOrigin))
    return json({ error: "Start work from the Paws dashboard." }, 403);
  if (request.method === "GET")
    return json({ trackers: (await options.issueStarts?.trackers()) ?? [] });
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  const received = Buffer.from(request.headers.get("x-paws-csrf") ?? "");
  const expected = Buffer.from(options.csrfToken ?? processCsrfToken());
  if (received.length !== expected.length || !timingSafeEqual(received, expected))
    return json({ error: "Reload the dashboard and try again." }, 403);
  if (options.issueStarts === undefined)
    return json({ error: "Connect a tracker in Settings, then try again." }, 503);
  const input = await readInput(request);
  if (typeof input === "string") return json({ error: input }, 400);
  try {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]);
    const result = await options.issueStarts.start(input, dashboardUrl(url.origin), signal);
    if ("refused" in result) return json({ error: result.refused }, 409);
    return json(result, "existing" in result ? 200 : 201);
  } catch (error) {
    // Security: What the tracker answered can hold a credential, so a person never sees it.
    journalCaught(error, "issue-starts.handleIssueStartsRequest.start", null);
    return json(
      { error: "The work could not be started. Check the issue and the tracker's connection." },
      502,
    );
  }
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
}
