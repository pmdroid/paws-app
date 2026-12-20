import type { WebhookSubscription } from "../db";

export const secretName = (workspaceId: string, id: string) =>
  `outbound-webhook:${workspaceId}:${id}`;
export function reveal(row: WebhookSubscription) {
  return {
    id: row.id,
    url: row.url,
    projectId: row.projectId,
    events: row.events,
    enabled: row.enabled,
    verified: row.verified,
  };
}
