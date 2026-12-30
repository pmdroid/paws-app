export function githubUrl(value: string): string {
  const url = new URL(value);
  if (
    url.origin !== "https://github.com" ||
    url.username ||
    url.password ||
    url.pathname !== "/login/oauth/authorize"
  )
    throw new Error("GitHub returned an invalid connection link. Refresh status to try again.");
  return url.href;
}

type App = { permissions: Record<string, string>; events: string[]; webhookUrl: string | null };

export function appRegistration(origin: string, app: App, local: boolean, organization = "") {
  if (
    organization &&
    (!/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i.test(organization) || organization.includes("--"))
  )
    return null;
  const owner = organization ? "/organizations/" + organization : "";
  const url = new URL("https://github.com" + owner + "/settings/apps/new");
  const q = url.searchParams;
  q.set("public", "false");
  q.set("url", origin);
  const callbacks = [
    ...(local ? [] : ["/auth/github/callback"]),
    "/auth/github-app/callback",
    "/auth/github-attribution/callback",
  ].map((path) => origin + path);
  for (const callback of callbacks) q.append("callback_urls[]", callback);
  const permissions = {
    statuses: "read",
    merge_queues: "read",
    actions: "read",
    ...app.permissions,
  };
  for (const [key, value] of Object.entries(permissions))
    if (key !== "workflows" && key !== "metadata") q.set(key, value);
  const hook = app.webhookUrl && new URL(app.webhookUrl);
  const publish =
    !!hook &&
    hook.protocol === "https:" &&
    !hook.search &&
    !hook.hash &&
    !hook.username &&
    !hook.password &&
    hook.origin !== origin;
  q.set("webhook_active", String(publish));
  if (publish) {
    q.set("webhook_url", hook.href);
    for (const event of app.events) q.append("events[]", event);
  }
  const instructions = [
    "Register a private GitHub App for Paws. Confirm the " +
      (organization ? "organization " + organization : "personal account") +
      " before submitting.",
    url.href,
    "Callback URLs",
    ...callbacks,
    ...Object.entries(permissions)
      .filter(([key]) => key !== "workflows")
      .map(([key, value]) => key + " · " + value),
    publish
      ? "Webhook " + hook.href + " · " + app.events.join(", ")
      : "Leave webhooks inactive until a separate public address is ready.",
    "Leave Workflows off. Let the owner enter secrets and upload the PEM directly in Paws. Do not select repositories yet.",
  ].join("\n");
  return { url: url.href, instructions, callbacks, manage: new URL("./", url).href };
}
export const issueVmManual =
  "https://github.com/pmdroid/paws-app/blob/main/deploy/issue-vm/README.md";
