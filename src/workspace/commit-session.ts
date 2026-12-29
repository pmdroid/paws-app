import { commitSession, journalCaught, type CommitSessionLine } from "../core";
import { dashboardIssuePath } from "../dashboard-links";

export async function commitSessionForItem(
  itemId: string,
  options: {
    publicUrl: string | null;
    readConfig: () => Promise<{
      error?: string;
      missing?: true;
      commits?: { session_line?: CommitSessionLine };
    }>;
    // Invariant: Null when Paws can't tell.
    isPrivate: () => Promise<boolean | null>;
  },
): Promise<string | null> {
  const base = options.publicUrl?.trim().replace(/\/+$/, "");
  const setting = await options.readConfig().then(
    // Security: A file that can't be read may forbid the address, so the line holds only the id.
    (file) => (file.error && !file.missing ? "id" : file.commits?.session_line),
    (error: unknown) => {
      journalCaught(error, "commit-session.readConfig", itemId, "using only the id");
      return "id" as const;
    },
  );
  return commitSession({
    itemId,
    address: base ? `${base}${dashboardIssuePath(itemId)}` : null,
    private: setting === undefined && base ? await options.isPrivate() : null,
    setting,
  });
}
