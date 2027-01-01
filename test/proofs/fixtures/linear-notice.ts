import {
  createFakeTracker,
  createLinearSource,
  type IssueAttachment,
} from "../../../packages/plugin-linear/src/linear";
import type { ProgressUpdate } from "../../../src/core";
import { contextOf } from "../../source-context";

type Activity = {
  id: string;
  agentSessionId: string;
  content: { type: ProgressUpdate["kind"]; body: string };
  ephemeral?: boolean;
};

export async function linearNoticeSource() {
  const tracker = createFakeTracker();
  const failures = { activity: false, create: false, delete: false };
  const answer = async (query: string, id: string, input: unknown) => {
    if (query.includes("query ArtifactAttachment(")) {
      const nodes = tracker.attachments.filter((attachment) => attachment.id === id);
      return {
        attachments: { nodes: nodes.map((row) => ({ ...row, issue: { id: row.issueId } })) },
      };
    }
    if (query.includes("attachmentCreate")) {
      const sent = input as IssueAttachment;
      const row = tracker.attachments.find(({ url }) => url === sent.url) ?? sent;
      if (row === sent) await tracker.createIssueAttachment!({ ...row, evidence: true });
      if (failures.create) throw new Error("The response was lost");
      return {
        attachmentCreate: { success: true, attachment: { ...row, issue: { id: row.issueId } } },
      };
    }
    if (query.includes("attachmentDelete")) {
      if (!failures.delete) await tracker.deleteIssueAttachment!(id);
      return { attachmentDelete: { success: !failures.delete } };
    }
    if (query.includes("agentActivityCreate")) {
      if (failures.activity) throw new Error("Linear is down");
      const { agentSessionId: sessionId, content, ...row } = input as Activity;
      const { type: kind, body } = content;
      await tracker.createActivity({ ...row, sessionId, kind, body });
      return { agentActivityCreate: { success: true, agentActivity: { id: row.id } } };
    }
    const found = tracker.progress.filter((activity) => activity.id === id);
    const activities = found.map(({ sessionId, kind, body, ephemeral = false }) => {
      const session = { agentSession: { id: sessionId }, ephemeral };
      return { id, ...session, content: { type: kind, body } };
    });
    const none = { nodes: [], pageInfo: { hasNextPage: false } };
    const issue = { id, identifier: "WID-7", title: "Count widgets", description: null };
    const links = { children: none, relations: none, inverseRelations: none };
    return {
      viewer: { id: "app-user", app: true, organization: { id: "org", name: "Acme" } },
      user: { id, name: "Ada", email: null, active: true, app: false },
      agentActivities: { ...none, nodes: activities },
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
  const provider = source.provider(context);
  const errors = () => tracker.progress.filter(({ kind }) => kind === "error");
  return { tracker, failures, context, provider, errors };
}
