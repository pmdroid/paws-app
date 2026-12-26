export type HootConfig = {
  appId?: string;
  digest: Buffer;
  linear: {
    scope: { organizationId: string; teamId: string; projectId: string };
    clientId: string;
  } | null;
  workspaceId: string | null;
  creates: "paws_work" | null;
  callback: string;
  origin: string;
};

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const hex = /^[0-9a-f]{64}$/;
function httpsUrl(value: string | undefined, path: string) {
  try {
    const url = new URL(value ?? "");
    return url.protocol === "https:" &&
      url.pathname === path &&
      !url.search &&
      !url.hash &&
      !url.username &&
      !url.password
      ? url
      : null;
  } catch {
    return null;
  }
}

const workspaceIdPattern = /^[A-Za-z0-9_-]{1,64}$/;

export function loadHootIntegration(
  env: Record<string, string | undefined>,
  callbackPath: string,
): HootConfig | null {
  const {
    PAWS_HOOT_TOKEN_SHA256,
    PAWS_HOOT_ORGANIZATION_ID: organizationId,
    PAWS_HOOT_TEAM_ID: teamId,
    PAWS_HOOT_PROJECT_ID: projectId,
    PAWS_HOOT_CALLBACK_URL,
    PAWS_HOOT_LINEAR_CLIENT_ID: clientId,
    PAWS_HOOT_WORKSPACE_ID: workspaceId,
    PAWS_HOOT_CREATES: creates,
  } = env;
  if (
    !PAWS_HOOT_TOKEN_SHA256 &&
    !organizationId &&
    !teamId &&
    !projectId &&
    !PAWS_HOOT_CALLBACK_URL &&
    !clientId &&
    !workspaceId &&
    !creates
  )
    return null;
  const callback = httpsUrl(PAWS_HOOT_CALLBACK_URL, callbackPath);
  const origin = httpsUrl(env.PAWS_PUBLIC_URL, "/")?.origin;
  if (creates !== undefined && creates !== "linear_issue" && creates !== "paws_work")
    throw new Error("Set PAWS_HOOT_CREATES to paws_work.");
  if (!organizationId && !teamId && !projectId && !clientId) {
    if (
      !PAWS_HOOT_TOKEN_SHA256 ||
      !hex.test(PAWS_HOOT_TOKEN_SHA256) ||
      !workspaceId ||
      !workspaceIdPattern.test(workspaceId) ||
      creates === "linear_issue" ||
      !callback ||
      !origin
    )
      throw new Error(
        "Configure the Hoot verifier, Paws workspace ID, and exact HTTPS callback/origin together.",
      );
    return {
      digest: Buffer.from(PAWS_HOOT_TOKEN_SHA256, "hex"),
      linear: null,
      workspaceId,
      creates: "paws_work",
      callback: callback.href,
      origin,
    };
  }
  if (workspaceId)
    throw new Error(
      "PAWS_HOOT_WORKSPACE_ID is only for a Hoot setup with no Linear values. With Linear, Hoot uses the workspace of the Linear organization.",
    );
  if (
    !PAWS_HOOT_TOKEN_SHA256 ||
    !hex.test(PAWS_HOOT_TOKEN_SHA256) ||
    !organizationId ||
    !uuid.test(organizationId) ||
    !teamId ||
    !uuid.test(teamId) ||
    !projectId ||
    !uuid.test(projectId) ||
    !callback ||
    !origin ||
    !clientId ||
    !/^[A-Za-z0-9_-]{8,200}$/.test(clientId)
  )
    throw new Error(
      "Configure the Hoot verifier, Linear organization, team, project and client ID, and exact HTTPS callback/origin together.",
    );
  return {
    digest: Buffer.from(PAWS_HOOT_TOKEN_SHA256, "hex"),
    linear: { scope: { organizationId, teamId, projectId }, clientId },
    workspaceId: null,
    creates: creates === "paws_work" ? creates : null,
    callback: callback.href,
    origin,
  };
}
