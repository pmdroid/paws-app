import { z } from "zod";
import { checkGitHubSignature, hasGitHubSignatureFormat, type GitHubDelivery } from "../github";
import { journalCaught } from "../../../../src/plugins/bundled-host";
import type {
  CodeHostContext,
  CodeHostEvent,
  CodeHostWebhookResult,
  IssueWebhookRequest,
} from "../../../../src/plugins/api";

const repositorySchema = z.object({ full_name: z.string() });
const payloadSchema = z.object({
  installation: z.object({ id: z.number() }).nullish().catch(null),
});
const pullSchema = z.object({
  repository: repositorySchema,
  pull_request: z.object({ number: z.number() }),
});
const pushSchema = z.object({
  repository: repositorySchema,
  ref: z.string().startsWith("refs/heads/"),
  after: z.string(),
  deleted: z.boolean().optional(),
});
const commitSchema = z.object({ head_sha: z.string() });
const checksSchema = z.object({
  repository: repositorySchema,
  sha: z.string().optional(),
  check_run: commitSchema.optional(),
  check_suite: commitSchema.optional(),
  workflow_run: commitSchema.optional(),
});

const parsedBodies = new WeakMap<Uint8Array, { payload: string; body: unknown }>();

/* Why: A payload can have megabytes, so the check and the inbox share one parse. */
function payloadOf({ body }: IssueWebhookRequest) {
  const known = parsedBodies.get(body);
  if (known) return known;
  const payload = Buffer.from(body).toString("utf8");
  const read = { payload, body: JSON.parse(payload) as unknown };
  parsedBodies.set(body, read);
  return read;
}

/* Invariant: Call it only for a request that the plugin's `webhook` verified. */
export function gitHubDelivery(request: IssueWebhookRequest): GitHubDelivery {
  return {
    deliveryId: request.headers["x-github-delivery"] ?? "",
    event: request.headers["x-github-event"] ?? "",
    ...payloadOf(request),
  };
}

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
    payload = payloadOf(request).body;
  } catch (error) {
    journalCaught(error, "code-host.github-webhook.parse", null);
    return { verified: false, reason: "bad_payload" };
  }
  const installation = payloadSchema.safeParse(payload).data?.installation;
  return {
    verified: true,
    deliveryId,
    connection: installation ? await connectionOf(context, String(installation.id)) : null,
    events: event ? eventsOf(event, payload) : [],
  };
}

async function connectionOf(context: CodeHostContext, installationId: string) {
  const details = z.object({ installationId: z.literal(installationId) });
  const connections = await context.connections.list();
  return connections.find((found) => details.safeParse(found.details).success)?.id ?? null;
}

/* Invariant: Names what to read again. Nothing in it says what the change or its checks are now. */
function eventsOf(event: string, payload: unknown): CodeHostEvent[] {
  if (event === "installation" || event === "installation_repositories")
    return [{ kind: "repositories" }];
  if (event === "issues") return [{ kind: "issues" }];
  const pull = pullSchema.safeParse(payload).data;
  if (pull) {
    const change = { repository: pull.repository.full_name, number: pull.pull_request.number };
    return [{ kind: "change", change }];
  }
  const push = event === "push" ? pushSchema.safeParse(payload).data : undefined;
  if (push)
    return [
      {
        kind: "branch",
        repository: push.repository.full_name,
        branch: push.ref.slice("refs/heads/".length),
        commit: push.deleted ? null : push.after,
      },
    ];
  const checks = checksSchema.safeParse(payload).data;
  const commit =
    checks?.sha ?? (checks?.check_run ?? checks?.check_suite ?? checks?.workflow_run)?.head_sha;
  return checks && commit
    ? [{ kind: "checks", repository: checks.repository.full_name, commit }]
    : [];
}
