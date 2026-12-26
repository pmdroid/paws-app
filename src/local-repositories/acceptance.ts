import { isLocalRepository, type RepositoryId } from "../core";
import {
  beginLocalAcceptanceSteps,
  dropLocalAcceptanceSteps,
  finishedLocalChangeSteps,
  finishLocalAcceptanceSteps,
  localAcceptanceSteps,
  localFolderInUseSteps,
  localRepositorySteps,
  moreWorkSteps,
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
    message:
      "This folder was removed from Paws, and Paws no longer opens it. Add the same folder again first.",
  },
} as const;

const TAKEN = { outcome: "refused", reason: "branch_exists" } as const;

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

  // Security: After its owner removed the folder, Paws no longer opens it, until it is added again.
  const mayOpen = ({ workspaceId, path }: LocalRepository) =>
    store.run((q) => localFolderInUseSteps(q, workspaceId, path));

  async function accepted(
    folder: LocalRepository,
    { branch, headSha }: Pick<LocalAcceptanceRow, "branch" | "headSha">,
  ): Promise<AcceptLocalChangeResult> {
    const lockFile = (await mayOpen(folder)) ? await writer.leftLock(folder, branch) : null;
    return { outcome: "accepted", branch, head: headSha, ...(lockFile ? { lockFile } : {}) };
  }

  const finish = (workspaceId: string, row: Omit<LocalAcceptanceRow, "acceptedAt">) =>
    store.transaction((q) => finishLocalAcceptanceSteps(q, workspaceId, row, now()));

  const receipt = (itemId: string) => store.run((q) => localAcceptanceSteps(q, itemId));

  const drop = (itemId: string) => store.run((q) => dropLocalAcceptanceSteps(q, itemId));

  /* Invariant: Finds out what became of a decision that Paws saved and then stopped. It writes
   * nothing to the folder. While Paws can't tell, the decision stays open.
   */
  async function settle(
    row: LocalAcceptanceRow | null,
    folder: LocalRepository,
  ): Promise<{ row: LocalAcceptanceRow | null; refusal?: AcceptLocalChangeResult }> {
    if (!row || row.acceptedAt !== null) return { row };
    if (!(await mayOpen(folder))) return { row, refusal: REMOVED };
    const { itemId, baseSha, headSha, branch: newBranch } = row;
    const found = await writer.find(folder, { baseSha, headSha, newBranch });
    if (typeof found !== "string") return { row, refusal: found };
    if (found === "unclear") return { row };
    if (found === "written") await finish(folder.workspaceId, row);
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
    try {
      return await inTurn(
        row.repositoryId,
        async () => (await settle(await receipt(itemId), folder)).row,
      );
    } catch (error) {
      journalCaught(error, "local-repositories.settle", itemId);
      return row;
    }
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
    if (earlier && earlier.acceptedAt !== null)
      return earlier.branch === newBranch &&
        earlier.baseSha === baseSha &&
        earlier.headSha === headSha
        ? accepted(folder, earlier)
        : OUTDATED;
    // Why: The owner changed the earlier branch, or it is another one. A new name settles it.
    if (earlier?.branch === newBranch) return TAKEN;
    if (!(await mayOpen(folder))) return REMOVED;
    if (earlier) await drop(itemId);
    const row = {
      ...{ itemId, repositoryId, branch: newBranch, baseSha, headSha },
      ...{ acceptedBy: actor.userId, requestedAt: now() },
    };
    if (!(await store.transaction((q) => beginLocalAcceptanceSteps(q, actor.workspaceId, row))))
      return OUTDATED;
    let tried = false;
    // Why: The branch can be there all the same. If it isn't, the owner may choose again.
    const afterwards = async () => {
      if (!tried) return void (await drop(itemId));
      const { row: after } = await settle({ ...row, acceptedAt: null }, folder);
      return after && after.acceptedAt !== null ? accepted(folder, after) : undefined;
    };
    let result: AcceptLocalChangeResult;
    try {
      result = await writer.write(
        folder,
        { baseSha, headSha, newBranch },
        {
          mayWrite: async () => ((await mayOpen(folder)) ? null : REMOVED),
          tried: () => void (tried = true),
        },
      );
    } catch (error) {
      const found = await afterwards();
      if (found) return found;
      throw error;
    }
    if (result.outcome === "refused") return (await afterwards()) ?? result;
    await finish(actor.workspaceId, row);
    return accepted(folder, row);
  }

  return {
    /* Security: Writes to the owner's folder, and only because its owner asked for exactly this
     * commit under this name. A request that goes away doesn't stop it halfway.
     */
    async accept(actor: Actor, input: AcceptLocalChange): Promise<AcceptLocalChangeResult> {
      // Security: The name goes into the database before Git sees it.
      const name = NewBranchSchema.safeParse(input.newBranch);
      if (!name.success) return { outcome: "refused", reason: "bad_name" };
      const wanted = { ...input, newBranch: name.data };
      if ((await store.run(storedWorkspaceModeSteps)) !== "local") return OUTDATED;
      const change = await store.run((q) => finishedLocalChangeSteps(q, input.itemId));
      if (!change) return OUTDATED;
      return inTurn(change.repositoryId, async () => {
        writing.add(input.itemId);
        try {
          return await acceptInTurn(actor, wanted);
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
      const open = await mayOpen(folder);
      return {
        ...{ itemId, baseSha, headSha },
        folder: { name: folder.name, branch: folder.branch, removed: !open },
        suggestedBranch: suggestedName(item.branchName, item.key),
        accepted: row && { branch: row.branch, at: row.acceptedAt },
        lockFile: row && open ? await writer.leftLock(folder, row.branch) : null,
        moreWork: await store.run((q) => moreWorkSteps(q, itemId)),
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
