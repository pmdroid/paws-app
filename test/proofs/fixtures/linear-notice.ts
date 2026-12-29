import { createFakeTracker, createLinearSource } from "../../../packages/plugin-linear/src/linear";
import type { ProgressUpdate } from "../../../src/core";
import { contextOf } from "../../source-context";

export async function linearNoticeSource() {
  const tracker = createFakeTracker();
  const failures = { create: false, delete: false };
  const answer = async (query: string, id: string, input: Record<string, string>) => {
    if (query.includes("query ArtifactAttachment(")) {
      const nodes = tracker.attachments.filter((attachment) => attachment.id === id);
      return {
        attachments: { nodes: nodes.map((row) => ({ ...row, issue: { id: row.issueId } })) },
      };
    }
    if (query.includes("attachmentCreate")) {
      const {
        id: attachmentId,
        issueId,
        title,
        url,
      } = input as Record<"id" | "issueId" | "title" | "url", string>;
      await tracker.createIssueAttachment!({
        id: attachmentId,
        issueId,
        title,
        url,
        evidence: true,
      });
      if (failures.create) throw new Error("The response was lost");
      return {
        attachmentCreate: { success: true, attachment: { ...input, issue: { id: issueId } } },
      };
    }
    if (query.includes("attachmentDelete")) {
      if (!failures.delete) await tracker.deleteIssueAttachment!(id);
      return { attachmentDelete: { success: !failures.delete } };
    }
    if (query.includes("agentActivityCreate")) {
      const { type, body } = input["content"] as unknown as {
        type: ProgressUpdate["kind"];
        body: string;
      };
      await tracker.createActivity({
        id: input["id"],
        sessionId: input["agentSessionId"]!,
        kind: type,
        body,
      });
      return { agentActivityCreate: { success: true, agentActivity: { id: input["id"] } } };
    }
    const none = { nodes: [], pageInfo: { hasNextPage: false } };
    const issue = { id, identifier: "WID-7", title: "Count widgets", description: null };
    const links = { children: none, relations: none, inverseRelations: none };
    return {
      viewer: { id: "app-user", app: true, organization: { id: "org", name: "Acme" } },
      user: { id, name: "Ada", email: null, active: true, app: false },
      agentActivities: none,
      issue: { ...issue, ...links, delegate: { id: "app-user" }, state: { type: "started" } },
    };
  };
  const source = createLinearSource({
    env: { LINEAR_ACCESS_TOKEN: "fake-access" },
    fetch: (async (_url: unknown, init?: RequestInit) => {
      const { query, variables } = JSON.parse(String(init?.body));
      return Response.json({ data: await answer(query, variables?.id, variables?.input) });
    }) as typeof fetch,
  });
  const context = contextOf(undefined, "workspace", undefined, Date.now);
  await source.start(context, { callbackUrl: "https://paws.example.test/callback", state: "s" });
  return { tracker, failures, context, provider: source.provider(context) };
}
