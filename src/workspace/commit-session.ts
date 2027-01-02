import { journalCaught } from "../core";

type Settings = { commits?: { session_line?: boolean } };

/* Why: The line holds only the id, never the address of this Paws, because commits can be public. */
export async function commitSession(
  itemId: string,
  readConfig: () => Promise<Settings>,
): Promise<{ session?: string }> {
  const file = await readConfig().catch((error: unknown) => {
    journalCaught(error, "commit-session.readConfig", itemId, "writing the session line");
    return {} as Settings;
  });
  return file.commits?.session_line === false ? {} : { session: itemId };
}
