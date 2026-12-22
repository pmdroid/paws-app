/**
 * The signed-in reader identity, kept apart from workspace.ts so the draft store can scope
 * browser drafts without importing the workspace module that clears them on logout.
 */
let signedInReader = "";

export function workspaceReader(): string {
  return signedInReader;
}

export function setWorkspaceReader(value: string): void {
  signedInReader = value;
}

/** The signed-in person's id, or null when this Paws has no workspace sign-in. */
export function workspaceUserId(): string | null {
  return signedInReader.startsWith("[")
    ? ((JSON.parse(signedInReader) as (string | null)[])[0] ?? "")
    : null;
}

/** The workspace and user that own this tab's private drafts. */
export function workspaceScope(): { workspaceId: string; userId: string } {
  if (signedInReader.startsWith("[")) {
    try {
      const [userId, workspaceId] = JSON.parse(signedInReader) as (string | null)[];
      return { workspaceId: workspaceId ?? "", userId: userId ?? "" };
    } catch {
      return { workspaceId: "", userId: "" };
    }
  }
  return { workspaceId: signedInReader, userId: signedInReader };
}
