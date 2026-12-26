import { isLocalRepository, type RepositoryId } from "../core";
import {
  beginLocalAcceptanceSteps,
  dropLocalAcceptanceSteps,
  finishedLocalChangeSteps,
  finishLocalAcceptanceSteps,
  localAcceptanceSteps,
  localRepositorySteps,
  openLocalAcceptancesSteps,
  storedWorkspaceModeSteps,
  type Db,
  type LocalAcceptanceRow,
} from "../db";
import { journalCaught } from "../journal";
import { createBranchWriter } from "./accept";
import { createChangeReader } from "./change-view";
import type { FolderCopies } from "./copies";
import { refused } from "./folder-check";
import {
  NewBranchSchema,
  type AcceptLocalChange,
  type AcceptLocalChangeResult,
  type LocalChangeView,
  type LocalRepository,
} from "./types";

type Actor = Readonly<{ workspaceId: string; userId: string }>;

const OUTDATED = { outcome: "refused", reason: "outdated_review" } as const;
const REMOVED = {
  outcome: "refused",
  reason: "folder",
  check: {
    ...refused("not_a_repository"),
    message: "This folder was removed from Paws, and Paws no longer opens it.",
  },
} as const;

const suggestedName = (branchName: string, key: string) =>
  branchName || `paws/${key.toLowerCase()}`;

export function createLocalAcceptance(options: {
  store: Db;
  copies: FolderCopies;
  now: () => number;
}) {
  const { store, copies, now } = options;
  const writer = createBranchWriter(copies);
  const content = createChangeReader(copies);

  const writing = new Set<string>();

  const folderOf = (id: RepositoryId) => store.run((q) => localRepositorySteps(q, id));

  const accepted = ({ branch, headSha }: LocalAcceptanceRow): AcceptLocalChangeResult => ({
    ...{ outcome: "accepted", branch, head: headSha },
  });

  const finish = (workspaceId: string, row: Omit<LocalAcceptanceRow, "acceptedAt">) =>
    store.transaction((q) => finishLocalAcceptanceSteps(q, workspaceId, row, now()));

  const receipt = (itemId: string) => store.run((q) => localAcceptanceSteps(q, itemId));

  const drop = (itemId: string) => store.run((q) => dropLocalAcceptanceSteps(q, itemId));

  /* Invariant: Finds out what became of a decision that Paws saved and then stopped. It writes
   * nothing to the folder. While the folder can't be read, the decision stays open.
   */
  async function settle(
    row: LocalAcceptanceRow | null,
    folder: LocalRepository,
  ): Promise<{ row: LocalAcceptanceRow | null; refusal?: AcceptLocalChangeResult }> {
    if (!row || row.acceptedAt !== null) return { row };
    // Security: After its owner removed the folder, Paws no longer opens it.
    if (folder.removedAt !== null) return { row, refusal: REMOVED };
    const { itemId, baseSha, headSha, branch: newBranch } = row;
    const found = await writer.find(folder, { baseSha, headSha, newBranch });
    if (typeof found !== "boolean")
      return { row, refusal: { outcome: "refused", reason: "folder", check: found } };
    if (found) await finish(folder.workspaceId, row);
    else await drop(itemId);
    return { row: await receipt(itemId) };
  }

  const inTurn = <T>(id: RepositoryId, work: () => Promise<T>): Promise<T> => {
    if (!isLocalRepository(id)) throw new Error("Not a registered folder");
    return copies.inTurn(id, work);
  };

  // Why: A page that only looks doesn't wait for a write that takes minutes.
  async function settled(
    itemId: string,
    folder: LocalRepository,
  ): Promise<LocalAcceptanceRow | null> {
    const row = await receipt(itemId);
    if (!row || row.acceptedAt !== null || writing.has(itemId)) return row;
    return inTurn(row.repositoryId, async () => (await settle(await receipt(itemId), folder)).row);
  }

  async function acceptInTurn(
    actor: Actor,
    input: AcceptLocalChange,
  ): Promise<AcceptLocalChangeResult> {
    const { itemId, baseSha, headSha, newBranch } = input;
    const change = await store.run((q) => finishedLocalChangeSteps(q, itemId));
    if (change?.baseSha !== baseSha || change.headSha !== headSha) return OUTDATED;
    const { repositoryId } = change;
    const folder = await folderOf(repositoryId);
    if (folder?.workspaceId !== actor.workspaceId) return OUTDATED;
    const { row: earlier, refusal } = await settle(await receipt(itemId), folder);
    if (refusal) return refusal;
    if (earlier) return earlier.branch === newBranch ? accepted(earlier) : OUTDATED;
    if (folder.removedAt !== null) return REMOVED;
    const row = {
      ...{ itemId, repositoryId, branch: newBranch, baseSha, headSha },
      ...{ acceptedBy: actor.userId, requestedAt: now() },
    };
    if (!(await store.transaction((q) => beginLocalAcceptanceSteps(q, actor.workspaceId, row))))
      return OUTDATED;
    let result: AcceptLocalChangeResult;
    try {
      result = await writer.write(folder, { baseSha, headSha, newBranch });
    } catch (error) {
      // Why: The branch can be there all the same. If it isn't, the owner may choose again.
      const { row: after } = await settle({ ...row, acceptedAt: null }, folder);
      if (after && after.acceptedAt !== null) return accepted(after);
      throw error;
    }
    if (result.outcome === "accepted") await finish(actor.workspaceId, row);
    else await drop(itemId);
    return result;
  }

  return {
    /* Security: Writes to the owner's folder, and only because its owner asked for exactly this
     * commit under this name. A request that goes away doesn't stop it halfway.
     */
    async accept(actor: Actor, input: AcceptLocalChange): Promise<AcceptLocalChangeResult> {
      // Security: The name goes into the database before Git sees it.
      if (!NewBranchSchema.safeParse(input.newBranch).success)
        return { outcome: "refused", reason: "bad_name" };
      if ((await store.run(storedWorkspaceModeSteps)) !== "local") return OUTDATED;
      const change = await store.run((q) => finishedLocalChangeSteps(q, input.itemId));
      if (!change) return OUTDATED;
      return inTurn(change.repositoryId, async () => {
        writing.add(input.itemId);
        try {
          return await acceptInTurn(actor, input);
        } finally {
          writing.delete(input.itemId);
        }
      });
    },

    // Invariant: Null when the item has no finished change of a folder of this workspace.
    async change(
      workspaceId: string,
      itemId: string,
      signal?: AbortSignal,
    ): Promise<LocalChangeView | null> {
      const change = await store.run((q) => finishedLocalChangeSteps(q, itemId));
      const folder = change && (await folderOf(change.repositoryId));
      if (folder?.workspaceId !== workspaceId || !change) return null;
      const row = await settled(itemId, folder);
      const { baseSha, headSha, item } = change;
      return {
        ...{ itemId, baseSha, headSha },
        folder: { name: folder.name, branch: folder.branch, removed: folder.removedAt !== null },
        suggestedBranch: suggestedName(item.branchName, item.key),
        accepted: row && { branch: row.branch, at: row.acceptedAt },
        ...(await content(change.repositoryId, { baseSha, headSha }, signal)),
      };
    },

    /* Why: After a crash, work that waits for a change that was written may start without anyone
     * opening the page of that change.
     */
    async recover(): Promise<void> {
      for (const { itemId, repositoryId } of await store.run(openLocalAcceptancesSteps))
        try {
          const folder = await folderOf(repositoryId);
          if (folder) await settled(itemId, folder);
        } catch (error) {
          journalCaught(error, "local-repositories.recover", itemId);
        }
    },
  };
}
