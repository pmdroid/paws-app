import { z } from "zod";
import { checkGitHubSignature, hasGitHubSignatureFormat, GITHUB_APP_EVENTS } from "../github";
import { gitHubDelivery } from "./github-delivery";
import { journalCaught } from "../runtime";
import type {
  CodeHostContext,
  CodeHostEvent,
  CodeHostWebhookResult,
  IssueWebhookRequest,
} from "../../../../src/plugins/api";

const supported = new Set<string>([
  ...GITHUB_APP_EVENTS,
  "ping",
  "issues",
  "installation",
  "installation_repositories",
  "workflow_run",
]);
const payloadSchema = z.object({
  installation: z.object({ id: z.number() }).nullish().catch(null),
});

export async function gitHubWebhook(
  context: CodeHostContext,
  request: IssueWebhookRequest,
): Promise<CodeHostWebhookResult> {
  // Why: While the secret is being changed, GitHub signs with the old or the new one.
  const secrets = (
    await Promise.all([
      context.shared.secret("webhook-secret"),
      context.shared.secret("pending-webhook-secret"),
    ])
  ).filter((secret): secret is string => !!secret);
  if (!secrets.length) return { verified: false, reason: "missing_secret" };
  const signature = request.headers["x-hub-signature-256"] ?? null;
  if (!hasGitHubSignatureFormat(signature)) return { verified: false, reason: "missing_signature" };
  const { body } = request;
  if (!secrets.some((secret) => checkGitHubSignature({ signature, secret, body }).ok))
    return { verified: false, reason: "bad_signature" };
  const event = request.headers["x-github-event"];
  const deliveryId = (event && request.headers["x-github-delivery"]) || null;
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(body).toString("utf8")) as unknown;
  } catch (error) {
    journalCaught(error, "code-host.github-webhook.parse", null);
    return { verified: false, reason: "bad_payload" };
  }
  const installation = payloadSchema.safeParse(payload).data?.installation;
  const connection = installation ? await connectionOf(context, String(installation.id)) : null;
  // Why: A signed ping attests to the receiver even though it has no events to dispatch.
  if (!event || !supported.has(event))
    return { verified: true, ignored: true, deliveryId, connection, events: [] };
  const delivery = gitHubDelivery(event, payload);
  return {
    verified: true,
    deliveryId,
    connection,
    delivery,
    events: eventsOf(delivery),
    ...(event === "issues" ? { issueBody: payload } : {}),
  };
}

async function connectionOf(context: CodeHostContext, installationId: string) {
  const details = z.object({ installationId: z.literal(installationId) });
  const connections = await context.connections.list();
  return connections.find((found) => details.safeParse(found.details).success)?.id ?? null;
}

/* Invariant: Names what to read again. Nothing in it says what the change or its checks are now. */
function eventsOf({
  event,
  repository,
  pullNumber,
  detail,
}: ReturnType<typeof gitHubDelivery>): CodeHostEvent[] {
  if (event === "installation" || event === "installation_repositories")
    return [{ kind: "repositories" }];
  if (event === "issues") return [{ kind: "issues" }];
  if (!repository) return [];
  if (
    (detail.kind === "change" ||
      (detail.kind === "feedback" && detail.source !== "conversation")) &&
    pullNumber
  )
    return [{ kind: "change", change: { repository, number: pullNumber } }];
  if (detail.kind === "branch" && (detail.deleted || detail.commit))
    return [{ kind: "branch", repository, branch: detail.branch, commit: detail.commit }];
  return detail.kind === "checks" && detail.commit
    ? [{ kind: "checks", repository, commit: detail.commit }]
    : [];
}
