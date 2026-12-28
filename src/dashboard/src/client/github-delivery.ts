import { ago } from "./format";

export type GitHubDelivery = { event: string; receivedAt: number } | null;

export function githubDeliveryLine(
  label: string,
  delivery: GitHubDelivery | undefined,
  now = Date.now(),
): string {
  if (delivery === undefined) return "";
  if (delivery === null) return ` No ${label} webhook has arrived yet.`;
  const when = ago(new Date(delivery.receivedAt).toISOString(), new Date(now).toISOString());
  return ` Last ${label} webhook: ${delivery.event}, ${when}.`;
}
