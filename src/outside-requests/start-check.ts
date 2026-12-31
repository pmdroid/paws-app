import { auditWorkspaceAccessSteps, type Q, type Steps } from "../db";

export const GITHUB_UNCONFIRMED = "GitHub could not confirm access to this repository. Try again.";

export type ReadRepositoryAccess = (repository: string, signal: AbortSignal) => Promise<boolean>;

export const unconfirmedRepositoryAccess: ReadRepositoryAccess = async () => {
  throw new Error("No GitHub repository reader is configured.");
};

export type StartWayIn = "dashboard" | "mcp_advance";

export type StartAuditEntry = {
  workspaceId: string;
  userId: string;
  wayIn: StartWayIn;
  grantId: string;
  itemId: string;
  reason: string | null;
  now: number;
};

/* Invariant: One audit record for one start of MCP-added work, or one refused start. It holds ids and a fixed reason code only: never a token, the brief or a refusal message. */
export function* auditStartSteps(q: Q, entry: StartAuditEntry): Steps<void> {
  yield* auditWorkspaceAccessSteps(q, {
    workspaceId: entry.workspaceId,
    userId: entry.userId,
    action: entry.reason === null ? "mcp.start.allowed" : "mcp.start.denied",
    subject: JSON.stringify({
      way: entry.wayIn,
      connection: entry.grantId,
      item: entry.itemId,
      reason: entry.reason,
    }),
    now: entry.now,
  });
}

const GITHUB_READ_MS = 15_000;

export type GitHubCheck =
  | { ok: true }
  | {
      ok: false;
      reason: "github_unconfirmed" | "github_unreadable";
      status: 409 | 503;
      message: string;
    };

export async function checkGitHubRead(
  read: ReadRepositoryAccess,
  repository: string,
): Promise<GitHubCheck> {
  let readable: boolean;
  try {
    readable = await read(repository, AbortSignal.timeout(GITHUB_READ_MS));
  } catch (caughtError) {
    void caughtError;
    return { ok: false, reason: "github_unconfirmed", status: 503, message: GITHUB_UNCONFIRMED };
  }
  return readable
    ? { ok: true }
    : {
        ok: false,
        reason: "github_unreadable",
        status: 409,
        message: `The GitHub App can no longer read ${repository}. An admin can check the GitHub page in Workspace › Plugins.`,
      };
}

export class StartRefused<T> extends Error {
  constructor(
    readonly reason: string,
    readonly result: T,
  ) {
    super(reason);
  }
}
