import { knownWorkspaceModeSteps, openLocalWorkspace, type Db } from "../db";
import { ulid } from "../core";

export const WORKSPACE_MODES = ["local", "connected"] as const;
/* Invariant: `local` has one owner, on this computer, and no sign-in. In `connected` people sign in with Linear or GitHub. */
export type WorkspaceMode = (typeof WORKSPACE_MODES)[number];

/* Invariant: The stored mode always wins. The setting only counts while the database is empty. A database that can't be read stops the start, it never counts as empty. */
export type WorkspaceModeAtStart =
  | Readonly<{ mode: WorkspaceMode; from: "stored" | "setting" }>
  | Readonly<{
      refused: "already_connected" | "public_dashboard" | "sign_in_missing";
      message: string;
    }>;

const PUBLIC_DASHBOARD = {
  refused: "public_dashboard",
  message:
    "A local Paws has no sign-in, so it can't use the public dashboard. Remove PAWS_PUBLIC_DASHBOARD, or use a new Paws with sign-in.",
} as const;
const ALREADY_CONNECTED = {
  refused: "already_connected",
  message:
    "This Paws was already connected to Linear or GitHub, so it can't open as local. Remove PAWS_SIGN_IN=local and restore its sign-in settings, or start a new Paws with an empty database.",
} as const;
const SIGN_IN_LOST = {
  refused: "sign_in_missing",
  message:
    "This Paws is connected, but its sign-in settings are missing. It stays closed until PAWS_PUBLIC_DASHBOARD=1 and the sign-in settings are back.",
} as const;
const SIGN_IN_NOT_CHOSEN = {
  refused: "sign_in_missing",
  message:
    "Choose how people open this Paws, then restart it. Set PAWS_SIGN_IN=local for one owner on this computer, or set up the public dashboard with sign-in.",
} as const;

const credentialsFound = (credential: string) =>
  ({
    refused: "already_connected",
    message: `A local Paws can't use GitHub or a sign-in, but ${credential} is set or saved. Remove it, or set up the public dashboard with sign-in.`,
  }) as const;

export async function decideWorkspaceMode(input: {
  store: Db;
  local: boolean;
  publicDashboard: boolean;
  /* Why: SQL can't see saved sign-in or GitHub App files. Names what it finds, or null. */
  credential: () => Promise<string | null>;
  now?: number;
}): Promise<WorkspaceModeAtStart> {
  if (input.local && input.publicDashboard) return PUBLIC_DASHBOARD;
  const stored = await input.store.transaction(knownWorkspaceModeSteps);
  if (stored !== null) return storedMode(stored, input);
  if (!input.local)
    return input.publicDashboard ? { mode: "connected", from: "setting" } : SIGN_IN_NOT_CHOSEN;
  const credential = await input.credential();
  if (credential !== null) return credentialsFound(credential);
  const now = input.now ?? Date.now();
  const opened = await openLocalWorkspace(input.store, {
    workspaceId: ulid(now),
    userId: ulid(now),
    now,
  });
  // Why: Another start can win the first write with a different mode.
  return opened === "local" ? { mode: "local", from: "setting" } : storedMode(opened, input);
}

async function storedMode(
  mode: WorkspaceMode,
  input: Pick<
    Parameters<typeof decideWorkspaceMode>[0],
    "local" | "publicDashboard" | "credential"
  >,
): Promise<WorkspaceModeAtStart> {
  if (mode === "connected") {
    if (input.local) return ALREADY_CONNECTED;
    return input.publicDashboard ? { mode, from: "stored" } : SIGN_IN_LOST;
  }
  if (input.publicDashboard) return PUBLIC_DASHBOARD;
  const credential = await input.credential();
  return credential === null ? { mode, from: "stored" } : credentialsFound(credential);
}
