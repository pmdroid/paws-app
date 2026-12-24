import {
  isLinearSessionDetail,
  linearQuestionMirror,
  linearSessionDetail,
  readSettingSections,
  writeLinearQuestionMirror,
  writeLinearSessionDetail,
} from "../config";
import { memberLinearSessionDetailSteps, setMemberLinearSessionDetailSteps, type Db } from "../db";
import { journalCaught } from "../journal";
import { isWorkspaceAdmin } from "../workspace";
import { json, localRequest, readJson, sameToken } from "./handler";

export const LINEAR_SESSION_SETTINGS_PATH = "/api/settings/linear-session";

export type LinearSessionSettingsOptions = {
  home: string;
  csrfToken: string;
  trustedOrigin?: string;
  role?: string;
  store: Db;
  workspaceId: string | null;
  userId: string | null;
  audit: (action: string, subject: string) => Promise<void>;
};

export async function handleLinearSessionSettingsRequest(
  request: Request,
  options: LinearSessionSettingsOptions,
): Promise<Response | null> {
  if (new URL(request.url).pathname !== LINEAR_SESSION_SETTINGS_PATH) return null;
  if (!localRequest(request, options.trustedOrigin))
    return json(
      { error: "Linear session settings are only available on the local Paws origin" },
      403,
    );
  const { workspaceId, userId, store } = options;
  const listing = async () =>
    json({
      detail:
        workspaceId && userId
          ? await store.run((q) => memberLinearSessionDetailSteps(q, workspaceId, userId))
          : null,
      workspaceDefault: linearSessionDetail(readSettingSections(options.home)["linear_session"]),
      mirrorQuestions: linearQuestionMirror(readSettingSections(options.home)["linear_session"]),
    });
  if (request.method === "GET") return listing();
  if (request.method !== "PUT") return json({ error: "Method not allowed" }, 405);
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return json({ error: "CSRF token missing" }, 403);
  let body: Record<string, unknown>;
  try {
    const read = await readJson(request);
    if (typeof read !== "object" || read === null || Array.isArray(read))
      throw new Error("The body must be an object");
    body = read as Record<string, unknown>;
  } catch (error) {
    journalCaught(error, "settings.handleLinearSessionSettingsRequest.parse", null);
    return json({ error: error instanceof Error ? error.message : "Invalid body" }, 400);
  }
  const unknown = Object.keys(body).find(
    (name) => name !== "detail" && name !== "workspaceDefault" && name !== "mirrorQuestions",
  );
  if (unknown !== undefined)
    return json(
      { error: `Unknown field: ${unknown} (use detail, workspaceDefault, mirrorQuestions)` },
      400,
    );
  const detail = body["detail"];
  const fallback = body["workspaceDefault"];
  const mirror = body["mirrorQuestions"];
  if (detail !== undefined && detail !== null && !isLinearSessionDetail(detail))
    return json({ error: "detail must be quiet, standard, detailed or null" }, 400);
  if (fallback !== undefined && !isLinearSessionDetail(fallback))
    return json({ error: "workspaceDefault must be quiet, standard or detailed" }, 400);
  if (fallback !== undefined && options.role !== undefined && !isWorkspaceAdmin(options.role))
    return json({ error: "Only workspace admins can change the workspace default." }, 403);
  if (mirror !== undefined && typeof mirror !== "boolean")
    return json({ error: "mirrorQuestions must be true or false" }, 400);
  if (mirror !== undefined && options.role !== undefined && !isWorkspaceAdmin(options.role))
    return json({ error: "Only workspace admins can change whether questions go to Linear." }, 403);
  if (detail !== undefined) {
    if (!workspaceId || !userId) return json({ error: "Sign in to Paws." }, 401);
    await store.transaction((q) =>
      setMemberLinearSessionDetailSteps(q, workspaceId, userId, detail),
    );
  }
  if (fallback !== undefined) {
    await writeLinearSessionDetail(options.home, fallback);
    await options.audit("settings.linear_session", `Set the Linear session default to ${fallback}`);
  }
  if (mirror !== undefined) {
    await writeLinearQuestionMirror(options.home, mirror);
    await options.audit(
      "settings.linear_question_mirror",
      mirror
        ? "Turned on mirroring questions to the Linear agent session"
        : "Turned off mirroring questions to the Linear agent session",
    );
  }
  return listing();
}
