export type HootConfig = {
  appId?: string;
  digest: Buffer;
  workspaceId: string;
  callback: string;
  origin: string;
};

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
    PAWS_HOOT_CALLBACK_URL,
    PAWS_HOOT_WORKSPACE_ID: workspaceId,
    PAWS_HOOT_CREATES: creates,
  } = env;
  if (!PAWS_HOOT_TOKEN_SHA256 && !PAWS_HOOT_CALLBACK_URL && !workspaceId && !creates) return null;
  const callback = httpsUrl(PAWS_HOOT_CALLBACK_URL, callbackPath);
  const origin = httpsUrl(env.PAWS_PUBLIC_URL, "/")?.origin;
  if (creates !== undefined && creates !== "paws_work")
    throw new Error("Set PAWS_HOOT_CREATES to paws_work.");
  if (
    !PAWS_HOOT_TOKEN_SHA256 ||
    !hex.test(PAWS_HOOT_TOKEN_SHA256) ||
    !workspaceId ||
    !workspaceIdPattern.test(workspaceId) ||
    !callback ||
    !origin
  )
    throw new Error(
      "Configure the Hoot verifier, Paws workspace ID, and exact HTTPS callback/origin together.",
    );
  return {
    digest: Buffer.from(PAWS_HOOT_TOKEN_SHA256, "hex"),
    workspaceId,
    callback: callback.href,
    origin,
  };
}
