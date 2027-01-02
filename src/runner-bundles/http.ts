import { journalCaught } from "../journal";
import { createRunFileHttp, RunFileStorageError, runFileToken } from "../run-files";
import { runnerFailureStatus, runnerRefusal } from "../runner-protocol";
import type { RunBundleAccess, RunBundles } from "./store";

const PUBLICATION = /^\/v1\/(runs|repository-commands)\/([^/]+)\/bundles\/([^/]+)\/publication$/;
const JOURNAL = "runner-bundles.http";
const FAILURE = "Run bundle request failed";
const headers = { "cache-control": "no-store" };

export function createRunBundlesHttp(bundles: RunBundles) {
  const uploads = (owner: "runs" | "repository-commands") =>
    createRunFileHttp({
      ...{ owner, kind: "run_bundle", segment: "bundles", actions: ["chunks", "finish"] },
      ...{ failure: FAILURE, journal: JOURNAL },
      async handle(action, raw, { runnerId, runId, token }) {
        const access = accessOf(owner, runnerId, runId, token);
        const result =
          action === "chunks"
            ? await bundles.upload(access, raw)
            : await bundles.finish(access, raw);
        return Response.json(result, { headers });
      },
    });
  const runs = uploads("runs");
  const commands = uploads("repository-commands");
  return async (request: Request, runnerId: string): Promise<Response | null> => {
    const match = PUBLICATION.exec(new URL(request.url).pathname);
    if (!match) return (await runs(request, runnerId)) ?? (await commands(request, runnerId));
    try {
      const token = runFileToken(request);
      if (request.method !== "GET" || !token) throw new Error("Run bundle grant is required");
      const [owner, id, receiptId] = match.slice(1).map(decodeURIComponent);
      const access = accessOf(owner!, runnerId, id!, token);
      return Response.json(await bundles.publication(access, receiptId!), { headers });
    } catch (error) {
      journalCaught(error, JOURNAL, null);
      const status = error instanceof RunFileStorageError ? 503 : runnerFailureStatus(error);
      return Response.json({ error: FAILURE, ...runnerRefusal(error) }, { status, headers });
    }
  };
}

const accessOf = (owner: string, runnerId: string, id: string, token: string): RunBundleAccess =>
  owner === "runs" ? { runnerId, runId: id, token } : { runnerId, commandId: id, token };
