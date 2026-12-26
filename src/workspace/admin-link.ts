import { saveAdminLinkSteps, signedInAdminsSteps, type Db } from "../db";
import { workspaceSecret, workspaceTokenHash } from "./session";

export const ADMIN_LINK_PATH = "/auth/admin";
export const ADMIN_LINK_MINUTES = 15;

/* Security: For whoever runs commands on the server, when the usual sign-in is broken. The link signs in one existing admin once. It never makes anyone an admin. */
export async function createAdminLink(
  store: Db,
  input: { publicUrl: string; person: string | null; now?: number },
): Promise<{ link: string; name: string } | { error: string }> {
  const now = input.now ?? Date.now();
  const admins = await store.run(signedInAdminsSteps);
  if (admins.length === 0)
    return { error: "This Paws has no admin who can sign in. Run paws setup-link to set it up." };
  const wanted = input.person?.trim().toLowerCase();
  const found = admins.filter(
    (admin) => wanted === undefined || admin.email.toLowerCase() === wanted,
  );
  if (found.length !== 1)
    return {
      error: [
        wanted === undefined || found.length > 1
          ? "Choose an admin: paws admin-link <email>"
          : `No admin has the email ${input.person}. Choose one: paws admin-link <email>`,
        ...admins.map((admin) => `  ${admin.email}  ${admin.name}`),
      ].join("\n"),
    };
  const { workspaceId, userId, name } = found[0]!;
  const token = workspaceSecret();
  await store.transaction((q) =>
    saveAdminLinkSteps(q, {
      tokenHash: workspaceTokenHash(token),
      workspaceId,
      userId,
      expiresAt: now + ADMIN_LINK_MINUTES * 60_000,
      now,
    }),
  );
  return { link: `${new URL(input.publicUrl).origin}${ADMIN_LINK_PATH}?token=${token}`, name };
}
