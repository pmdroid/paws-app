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
