import { readyValue } from "../git";
import type { CodeHost, RepositoryId } from "../plugins";

const BASE = "main";
const closedMarker = (number: number): string => `<!-- paws:closed:${number} -->`;

/* Why: Runs again after a failure, so the comment carries a marker and is posted once. */
export async function closeStoppedChange(input: {
  changes: CodeHost["changes"];
  repository: RepositoryId;
  branch: string;
  comment?: string;
  signal?: AbortSignal;
}): Promise<boolean> {
  const { changes, repository, branch, comment, signal } = input;
  signal?.throwIfAborted();
  const call = signal ? { signal } : {};
  const open = readyValue(await changes.find(repository, branch, call)).filter(
    (change) => change.state === "open" && change.base.branch === BASE,
  );
  const [change] = open;
  if (!change) return false;
  if (open.length > 1) throw new Error("Could not identify the stopped Paws pull request");
  if (comment !== undefined) {
    const marker = closedMarker(change.ref.number);
    const comments = readyValue(await changes.comments(change.ref, call));
    signal?.throwIfAborted();
    if (!comments.some(({ body }) => body.includes(marker)))
      readyValue(await changes.comment(change.ref, `${comment}\n\n${marker}`, call));
  }
  signal?.throwIfAborted();
  if (readyValue(await changes.close(change.ref, call)).state === "open")
    throw new Error("Closing the stopped Paws pull request failed");
  return true;
}
