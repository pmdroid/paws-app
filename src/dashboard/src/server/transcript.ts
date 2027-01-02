import { journalCaught } from "../journal";
import { getRunSteps, getWorkItemSteps, itemVisibleWith } from "../../../db";
import { fullAgentTranscript, readLocalAgentTranscript } from "../../../runner-transcripts";
import { dashboardOrigin } from "./request-origin";
import type { StatusServerOptions } from "./handler";

export async function handleAgentTranscriptRequest(
  request: Request,
  options: StatusServerOptions,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== "/api/runs/transcript") return null;
  const headers = {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Type": "text/plain; charset=utf-8",
    "Cross-Origin-Resource-Policy": "same-origin",
  };
  if (!dashboardOrigin(request, options.trustedOrigin))
    return new Response("Forbidden", { status: 403, headers });
  if (request.method !== "GET" && request.method !== "HEAD")
    return new Response("Method not allowed", { status: 405, headers });
  const runId = url.searchParams.get("run") ?? "";
  if (!options.store || !/^[A-Za-z0-9_-]{1,128}$/.test(runId))
    return new Response("Not found", { status: 404, headers });
  const { store } = options;
  const run = await store.run((q) => getRunSteps(q, runId));
  const item = run ? await store.run((q) => getWorkItemSteps(q, run.itemId)) : null;
  if (
    !run ||
    !item ||
    (options.sessionIds !== undefined && !itemVisibleWith(item, options.sessionIds))
  )
    return new Response("Not found", { status: 404, headers });
  const asJson = (request.headers.get("accept") ?? "").includes("application/json");
  const bodyHeaders = asJson
    ? { ...headers, "Content-Type": "application/json; charset=utf-8" }
    : headers;
  if (request.method === "HEAD") return new Response(null, { headers: bodyHeaders });
  const home = options.closeoutHome ?? options.env?.PAWS_HOME;
  const classify = readLocalAgentTranscript(home, `${runId}-classify`);
  let bytes: Buffer | undefined = readLocalAgentTranscript(home, runId);
  if (bytes === undefined) {
    try {
      bytes = await options.readAgentTranscript?.(runId);
    } catch (error) {
      journalCaught(error, "transcript.readAccepted", run.itemId);
      return new Response(asJson ? "[]" : "", { headers: bodyHeaders });
    }
  }
  const entries = fullAgentTranscript(
    [classify, bytes],
    new Date(run.createdAt).toISOString(),
    options.env ?? process.env,
  );
  const iterator = entries[Symbol.iterator]();
  const encoder = new TextEncoder();
  let first = true;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      try {
        const entry = iterator.next();
        if (entry.done) {
          if (asJson) controller.enqueue(encoder.encode(first ? "[]" : "]"));
          controller.close();
        } else if (asJson) {
          const { at, kind, text, session: sessionNumber, pawsUpdate, turnEnded } = entry.value;
          const body = JSON.stringify({
            at,
            kind,
            text,
            session: sessionNumber,
            pawsUpdate,
            turnEnded,
          });
          controller.enqueue(encoder.encode(`${first ? "[" : ","}${body}`));
        } else
          controller.enqueue(
            encoder.encode(`${entry.value.at} ${entry.value.kind}\n${entry.value.text}\n\n`),
          );
        first = false;
      } catch (error) {
        journalCaught(error, "transcript.pull.next", run.itemId);
        iterator.return(undefined);
        controller.error(error);
      }
    },
    cancel() {
      iterator.return(undefined);
    },
  });
  return new Response(stream, { headers: bodyHeaders });
}
