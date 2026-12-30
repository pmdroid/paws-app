/* Why: The signed-in reader identity, kept apart from workspace.ts so the draft store can scope browser drafts without importing the workspace module that clears them on logout. */
let signedInReader = "";
let standalone = false;
let local = false;
let projects = false;
export function hasProjects() {
  return projects && !local;
}
export function localWorkspace(): boolean {
  return local;
}

export function standaloneWorkspace(): boolean {
  return standalone;
}

export function workspaceReader(): string {
  return signedInReader;
}

export function setWorkspaceReader(
  value: string,
  signedIn = false,
  localOwner = false,
  trackerProjects = false,
): void {
  standalone = signedIn;
  local = localOwner;
  projects = trackerProjects;
  signedInReader = value;
}

export function preferenceKey(name: string): string {
  const { workspaceId, userId } = workspaceScope();
  return name + "." + JSON.stringify([workspaceId, userId]);
}

export function workspaceUserId(): string | null {
  return signedInReader.startsWith("[")
    ? ((JSON.parse(signedInReader) as (string | null)[])[0] ?? "")
    : null;
}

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
