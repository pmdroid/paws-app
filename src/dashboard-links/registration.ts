export function trackerRegistration(base: string, callback: string, webhook: string | null) {
  if (!URL.canParse(base) || !URL.canParse(callback) || (webhook && !URL.canParse(webhook)))
    return null;
  const url = new URL(base);
  if (url.protocol !== "https:" || url.search || url.hash || url.username || url.password)
    return null;
  const q = url.searchParams;
  const redirect = new URL(callback);
  if (
    redirect.search ||
    redirect.hash ||
    redirect.username ||
    redirect.password ||
    !["http:", "https:"].includes(redirect.protocol)
  )
    return null;
  q.set("distribution", "private");
  q.set("developer.name", "Paws");
  q.set("oauth.client_name", "Paws");
  q.set("oauth.client_uri", redirect.origin);
  q.set("oauth.grant_types", "authorization_code");
  q.append("oauth.redirect_uris", redirect.href);
  const hook = webhook && new URL(webhook);
  if (
    hook &&
    hook.protocol === "https:" &&
    !hook.search &&
    !hook.hash &&
    !hook.username &&
    !hook.password &&
    hook.origin !== redirect.origin
  ) {
    q.set("webhook.enabled", "true");
    q.set("webhook.url", hook.href);
    for (const resource of ["AgentSessionEvent", "Issue", "Comment", "AppUserNotification"])
      q.append("webhook.resourceTypes", resource);
  }
  const grants =
    "Workspace · actor=app · read, write, app:assignable, app:mentionable\nPersonal · actor=user · read";
  return {
    url: url.href,
    grants,
    instructions: [
      "Confirm the tracker workspace before registering a private OAuth app for Paws.",
      url.href,
      "Redirect URL " + redirect.href,
      q.has("webhook.url")
        ? "Webhook " + q.get("webhook.url") + " · " + q.getAll("webhook.resourceTypes").join(", ")
        : "Keep polling enabled. Do not enable webhooks yet.",
      "The owner enters credentials directly in Paws. Check scopes during authorization.",
      grants,
    ].join("\n"),
  };
}

/* Why: A fresh app follows the delivery choice made in setup. Never enable delivery again for a workspace that selected polling. */
export function trackerSetupRegistration(
  base: string,
  callback: string,
  webhook: string | null,
  saved: Record<string, unknown>,
) {
  const receive = saved.webhooks === true || (saved.webhooks === undefined && !saved.clientId);
  const registration = trackerRegistration(base, callback, receive ? webhook : null);
  return (
    registration && {
      ...registration,
      includesWebhook: new URL(registration.url).searchParams.has("webhook.url"),
    }
  );
}

type App = { permissions: Record<string, string>; events: string[]; webhookUrl: string | null };

export function registrationForHost(
  base: string,
  origin: string,
  app: App,
  local: boolean,
  organization = "",
) {
  if (
    organization &&
    (!/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i.test(organization) || organization.includes("--"))
  )
    return null;
  const owner = organization ? "/organizations/" + organization : "";
  const url = new URL(base + owner + "/settings/apps/new");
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
