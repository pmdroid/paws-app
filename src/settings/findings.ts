import { send, readBody, ContractBodyError } from "../http-contract";
import { workflowContracts as routes } from "./http-contracts";
import { loadSettings, writeFindingsGroupingTime } from "../config";
import { findingGroupingEnabledSteps, setFindingGroupingSteps, type Db } from "../db";
import { journalCaught } from "../journal";
import { isWorkspaceAdmin } from "../workspace";
import { isRecord, json, localRequest, readJson, sameToken } from "./handler";

export const FINDING_SETTINGS_PATH = "/api/settings/findings";

export type FindingSettingsOptions = {
  store: Db;
  csrfToken: string;
  workspaceId: string;
  home?: string;
  trustedOrigin?: string;
  role?: string;
  audit: (action: string, subject: string) => Promise<void>;
};

export async function handleFindingSettingsRequest(
  request: Request,
  options: FindingSettingsOptions,
): Promise<Response | null> {
  if (new URL(request.url).pathname !== FINDING_SETTINGS_PATH) return null;
  const op = request.method === "PUT" ? routes.saveFindings : routes.findings;
  if (!localRequest(request, options.trustedOrigin))
    return send(op, 403, { error: "Finding settings are only available on the local Paws origin" });
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return send(op, 403, { error: "Only workspace admins can change finding settings." });
  const { store } = options;
  const listing = async () => {
    const body = {
      grouping: await store.run((q) => findingGroupingEnabledSteps(q, options.workspaceId)),
      groupingTime: (options.home && loadSettings(options.home).findingsGroupingTime) || "06:00",
    };
    return request.method === "POST" ? json(body) : send(op, 200, body);
  };
  if (request.method === "GET") return listing();
  if (request.method !== "POST" && request.method !== "PUT")
    return send(op, 405, { error: "Method not allowed" });
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return request.method === "POST"
      ? json({ error: "CSRF token missing" }, 403)
      : send(op, 403, { error: "CSRF token missing" });
  let body: unknown;
  try {
    body =
      request.method === "PUT"
        ? await readBody(routes.saveFindings, request, 128 * 1024)
        : await readJson(request);
  } catch (error) {
    if (error instanceof ContractBodyError && error.issues.length)
      return send(op, 400, { error: "Send groupingTime as HH:MM (24-hour, UTC)." });
    journalCaught(error, "findings.handleFindingSettingsRequest.readJson", null);
    const problem = { error: "Expected a JSON body of at most 128 KiB" };
    return request.method === "POST" ? json(problem, 400) : send(op, 400, problem);
  }
  if (request.method === "PUT") {
    if (!isRecord(body) || typeof body.groupingTime !== "string")
      return send(op, 400, { error: "Send groupingTime as HH:MM (24-hour, UTC)." });
    if (!options.home) return send(op, 503, { error: "Settings storage is not available." });
    const groupingTime = body.groupingTime;
    try {
      await writeFindingsGroupingTime(options.home, groupingTime);
    } catch (error) {
      journalCaught(error, "findings.handleFindingSettingsRequest.write", null);
      return send(op, 400, { error: "Send groupingTime as HH:MM (24-hour, UTC)." });
    }
    await options.audit(
      "settings.findings.grouping_time",
      `Set daily finding grouping time to ${groupingTime} UTC`,
    );
    return listing();
  }
  if (!isRecord(body) || typeof body.grouping !== "boolean")
    return json({ error: "Send grouping as true or false." }, 400);
  const grouping = body.grouping;
  await store.run((q) => setFindingGroupingSteps(q, options.workspaceId, grouping));
  await options.audit(
    "settings.findings.grouping",
    `Turned daily finding grouping ${body.grouping ? "on" : "off"}`,
  );
  return listing();
}
