export type PolicyOutageReason = "no-answer" | "unreadable" | "folder";

/* Invariant: For people only. Code decides by the reason, never by this text. */
export function policyOutageCause(
  outage: { reason: PolicyOutageReason; error: string },
  codeHost?: string,
): string {
  switch (outage.reason) {
    case "no-answer":
      return `${codeHost ?? "The code host"} has not answered for 30 min (${outage.error})`;
    case "folder":
      return `Paws could not read its copy of the folder for 30 min (${outage.error})`;
    default:
      return outage.error;
  }
}
