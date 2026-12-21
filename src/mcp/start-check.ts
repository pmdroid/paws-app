import { auditWorkspaceAccessSteps, type Q, type Steps } from "../db";

/** The one answer when GitHub can't be read, or the read times out. */
export const GITHUB_UNCONFIRMED = "GitHub could not confirm access to this repository. Try again.";

/**
 * Whether the GitHub App can read `owner/repo` now, read live from GitHub. False when it can't;
 * throws when GitHub can't be read at all.
 */
export type ReadRepositoryAccess = (repository: string, signal: AbortSignal) => Promise<boolean>;

/** A reader for a Paws with no GitHub App wired: every repository fails closed. */
export const unconfirmedRepositoryAccess: ReadRepositoryAccess = async () => {
  throw new Error("No GitHub repository reader is configured.");
};

/** How the start was approved: a person's decision in Paws, or the member's advance approval. */
export type StartWayIn = "dashboard" | "mcp_advance";

export type StartAuditEntry = {
  workspaceId: string;
  /** The member who approved the start: the person deciding, or the connection's member. */
  userId: string;
  wayIn: StartWayIn;
  grantId: string;
  itemId: string;
  /** Null for a start that went ahead; a fixed reason code for a refused one. */
  reason: string | null;
  now: number;
};

/**
 * One audit record for one start of MCP-added work, or one refused start. It holds ids and a
 * fixed reason code only: never a token, the brief or a refusal message.
 */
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

/** Read now whether the GitHub App can still read the repository. Nothing is written. */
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
        message: `The GitHub App can no longer read ${repository}. Check Workspace › Integrations.`,
      };
}

/** A refusal thrown out of a start's transaction, so what it wrote rolls back. */
export class StartRefused<T> extends Error {
  constructor(
    readonly reason: string,
    readonly result: T,
  ) {
    super(reason);
  }
}
