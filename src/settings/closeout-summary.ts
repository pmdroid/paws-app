import { NOT_FETCHED_MESSAGE, type PolicySummary } from "../closeout-spec";
import {
  closeoutPolicySummariesSteps,
  enqueueCloseoutPolicyRefresh,
  listWorkspaceRepositoryNamesSteps,
  type Db,
} from "../db";
import { journalCaught } from "../journal";
import { isWorkspaceAdmin } from "../workspace";
import { json, localRequest } from "./handler";

export const CLOSEOUT_SUMMARY_PATH = "/api/settings/closeout-summary";

export type CloseoutSummaryOptions = {
  store: Db;
  workspaceId: string;
  trustedOrigin?: string;
  role?: string;
  now?: () => number;
};

export async function handleCloseoutSummaryRequest(
  request: Request,
  options: CloseoutSummaryOptions,
): Promise<Response | null> {
  if (new URL(request.url).pathname !== CLOSEOUT_SUMMARY_PATH) return null;
  if (!localRequest(request, options.trustedOrigin))
    return json({ error: "Closeout settings are only available on the local Paws origin" }, 403);
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return json({ error: "Only workspace admins can read Closeout settings." }, 403);
  if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
  try {
    const { names, summaries } = await options.store.run(function* (q) {
      return {
        names: yield* listWorkspaceRepositoryNamesSteps(q, options.workspaceId),
        summaries: yield* closeoutPolicySummariesSteps(q, options.workspaceId),
      };
    });
    const now = (options.now ?? Date.now)();
    let missing = false;
    const repositories = names
      .sort((a, b) => a.localeCompare(b))
      .map((repository) => {
        const row = summaries.get(repository.toLowerCase());
        if (!row) {
          missing = true;
          return { repository, readAt: now, error: NOT_FETCHED_MESSAGE };
        }
        const summary = row.summary as PolicySummary;
        return {
          repository,
          commit: summary.commit,
          readAt: row.readAt,
          ...(summary.ok
            ? { rerun: summary.rerun, checks: summary.checks }
            : { error: summary.message }),
        };
      });
    if (missing) await enqueueCloseoutPolicyRefresh(options.store, now);
    return json({ repositories });
  } catch (error) {
    journalCaught(error, "closeout-summary.handleRequest", null);
    return json({ error: "Closeout settings could not be read" }, 503);
  }
}
